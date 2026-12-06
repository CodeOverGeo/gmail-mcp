/**
 * Gmail REST client for one account (SPEC §6, §9, §11).
 *
 * Handles access tokens (encrypted KV cache, refresh, relink marking),
 * up to two jittered retries on rate limits, and mapping failures to ToolError codes.
 * It refuses every send endpoint, so no code path can send mail.
 */
import { decryptJson, type EncryptedRecord, encryptJson, importKey } from "./crypto";
import { type ErrorCode, ToolError } from "./errors";
import { kvKeys, loadLinkedAccount } from "./token-store";
import { GOOGLE_TOKEN_URL } from "./utils";

const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me/";
const GMAIL_UPLOAD_BASE = "https://gmail.googleapis.com/upload/gmail/v1/users/me/";
const DRIVE_BASE = "https://www.googleapis.com/drive/v3/";
const EXPIRY_MARGIN_MS = 60_000;
const KV_MIN_TTL_SECONDS = 60;
// Truncated exponential backoff on rate limits: about 1s, then 4s, each plus up
// to 1s of jitter so parallel requests don't retry in lockstep.
const RATE_LIMIT_RETRIES = 2;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_FACTOR = 4;
const MAX_JITTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 20_000;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

type ClientEnv = Pick<
	Env,
	"TOKENS_KV" | "TOKEN_ENCRYPTION_KEY" | "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "PUBLIC_BASE_URL"
>;

/** The only fields ever logged (SPEC §11). */
export type LogEntry = {
	ts: string;
	tool: string;
	account: string;
	status: number | null;
	duration_ms: number;
	error_code: ErrorCode | null;
};

export type GmailClientOptions = {
	/** Tool name, for logs. */
	tool: string;
	sleep?: (ms: number) => Promise<void>;
	/** Source of backoff jitter, in [0, 1). */
	random?: () => number;
	log?: (entry: LogEntry) => void;
};

export type Query = Record<string, string | number | boolean | string[] | undefined>;

type CachedAccessToken = { access_token: string; expires_at: number };

function assertSafePath(path: string): void {
	if (path.split(/[/?#]/).includes("send")) {
		throw new Error("Refusing to call a Gmail send endpoint");
	}
	if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(path)) {
		throw new Error("Invalid Gmail API path");
	}
}

function assertSafeDrivePath(path: string): void {
	if (!/^files\/[A-Za-z0-9_-]{1,256}(\/export)?$/.test(path)) {
		throw new Error("Invalid Google Drive API path");
	}
}

function buildMultipartRelated(metadata: unknown, rfc822: string): { contentType: string; body: string } {
	const hex = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, "0")).join("");
	const boundary = `gmail_mcp_${hex}`;
	const body = [
		`--${boundary}`,
		"Content-Type: application/json; charset=UTF-8",
		"",
		JSON.stringify(metadata),
		`--${boundary}`,
		"Content-Type: message/rfc822",
		"",
		rfc822,
		`--${boundary}--`,
	].join("\r\n");
	return { contentType: `multipart/related; boundary="${boundary}"`, body };
}

async function errorInfo(response: Response): Promise<{ reasons: string[]; status?: string }> {
	try {
		const body = (await response.clone().json()) as {
			error?: { status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] };
		};
		const reasons = [
			...(body.error?.errors ?? []).map((e) => e.reason ?? ""),
			...(body.error?.details ?? []).map((d) => d.reason ?? ""),
		].filter(Boolean);
		return { reasons, status: body.error?.status };
	} catch {
		return { reasons: [] };
	}
}

/** Google's Retry-After when it's short enough to wait for, otherwise jittered exponential backoff. */
function retryDelay(response: Response, retry: number, random: () => number): number {
	const seconds = Number(response.headers.get("Retry-After"));
	if (Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= MAX_RETRY_AFTER_MS) return seconds * 1000;
	return BACKOFF_BASE_MS * BACKOFF_FACTOR ** retry + Math.floor(random() * MAX_JITTER_MS);
}

export class GmailClient {
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly random: () => number;
	private readonly log: (entry: LogEntry) => void;
	private keyPromise?: Promise<CryptoKey>;

	constructor(
		private readonly env: ClientEnv,
		private readonly alias: string,
		private readonly options: GmailClientOptions,
	) {
		this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.random = options.random ?? Math.random;
		this.log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
	}

	get<T>(path: string, query?: Query): Promise<T> {
		return this.gmailRequest<T>(GMAIL_BASE, "GET", path, query);
	}

	post<T>(path: string, body: unknown, query?: Query): Promise<T> {
		return this.gmailRequest<T>(GMAIL_BASE, "POST", path, query, {
			contentType: "application/json",
			body: JSON.stringify(body),
		});
	}

	put<T>(path: string, body: unknown, query?: Query): Promise<T> {
		return this.gmailRequest<T>(GMAIL_BASE, "PUT", path, query, {
			contentType: "application/json",
			body: JSON.stringify(body),
		});
	}

	async uploadMultipart<T>(
		method: "POST" | "PUT",
		path: string,
		metadata: unknown,
		rfc822: string,
		query?: Query,
	): Promise<T> {
		assertSafePath(path);
		return this.gmailRequest<T>(
			GMAIL_UPLOAD_BASE,
			method,
			path,
			{ ...query, uploadType: "multipart" },
			buildMultipartRelated(metadata, rfc822),
		);
	}

	driveGetJson<T>(path: string, query?: Query): Promise<T> {
		return this.driveRequest<T>(path, query, "json");
	}

	driveGetBytes(path: string, query?: Query): Promise<Uint8Array> {
		return this.driveRequest<Uint8Array>(path, query, "bytes");
	}

	private error(code: ErrorCode, message: string): ToolError {
		const details: Record<string, unknown> = { account: this.alias };
		if (code === "ACCOUNT_NOT_LINKED" || code === "ACCOUNT_NEEDS_RELINK") {
			details.relink_url = `${this.env.PUBLIC_BASE_URL}/link/${this.alias}`;
		}
		return new ToolError(code, message, details);
	}

	private needsRelink(): ToolError {
		return this.error(
			"ACCOUNT_NEEDS_RELINK",
			`The ${this.alias} inbox needs to be re-linked before it can be used. Open relink_url to fix it.`,
		);
	}

	private async markNeedsRelink(): Promise<void> {
		await this.env.TOKENS_KV.put(kvKeys.status(this.alias), "needs_relink");
		await this.env.TOKENS_KV.delete(kvKeys.accessToken(this.alias));
	}

	private key(): Promise<CryptoKey> {
		this.keyPromise ??= importKey(this.env.TOKEN_ENCRYPTION_KEY);
		return this.keyPromise;
	}

	private record(status: number | null, started: number, errorCode: ErrorCode | null) {
		this.log({
			ts: new Date().toISOString(),
			tool: this.options.tool,
			account: this.alias,
			status,
			duration_ms: Date.now() - started,
			error_code: errorCode,
		});
	}

	private async cachedAccessToken(): Promise<string | null> {
		const raw = await this.env.TOKENS_KV.get(kvKeys.accessToken(this.alias));
		if (!raw) return null;
		try {
			const cached = await decryptJson<CachedAccessToken>(await this.key(), JSON.parse(raw) as EncryptedRecord);
			return cached.expires_at - EXPIRY_MARGIN_MS > Date.now() ? cached.access_token : null;
		} catch {
			return null;
		}
	}

	private async refreshAccessToken(): Promise<string> {
		if ((await this.env.TOKENS_KV.get(kvKeys.status(this.alias))) === "needs_relink") {
			throw this.needsRelink();
		}
		const account = await loadLinkedAccount(this.env, this.alias);
		if (!account) {
			throw this.error("ACCOUNT_NOT_LINKED", `The ${this.alias} inbox isn't linked yet. Open relink_url to link it.`);
		}

		const started = Date.now();
		let response: Response;
		try {
			response = await fetch(GOOGLE_TOKEN_URL, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: this.env.GOOGLE_CLIENT_ID,
					client_secret: this.env.GOOGLE_CLIENT_SECRET,
					grant_type: "refresh_token",
					refresh_token: account.refresh_token,
				}).toString(),
			});
		} catch {
			this.record(null, started, "UPSTREAM_ERROR");
			throw this.error("UPSTREAM_ERROR", "Couldn't reach Google to refresh access.");
		}

		const body = (await response.json().catch(() => ({}))) as {
			access_token?: string;
			expires_in?: number;
			error?: string;
		};
		if (!response.ok || !body.access_token) {
			if (body.error === "invalid_grant") {
				await this.markNeedsRelink();
				this.record(response.status, started, "ACCOUNT_NEEDS_RELINK");
				throw this.needsRelink();
			}
			this.record(response.status, started, "UPSTREAM_ERROR");
			throw this.error("UPSTREAM_ERROR", "Google couldn't refresh access for this inbox.");
		}

		const expiresIn = body.expires_in ?? 0;
		const ttl = expiresIn - EXPIRY_MARGIN_MS / 1000;
		if (ttl >= KV_MIN_TTL_SECONDS) {
			const sealed = await encryptJson(await this.key(), {
				access_token: body.access_token,
				expires_at: Date.now() + expiresIn * 1000,
			} satisfies CachedAccessToken);
			await this.env.TOKENS_KV.put(kvKeys.accessToken(this.alias), JSON.stringify(sealed), { expirationTtl: ttl });
		}
		return body.access_token;
	}

	private async gmailRequest<T>(
		base: string,
		method: string,
		path: string,
		query?: Query,
		payload?: { contentType: string; body: string },
	): Promise<T> {
		assertSafePath(path);

		const url = new URL(path, base);
		for (const [name, value] of Object.entries(query ?? {})) {
			if (value === undefined) continue;
			for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(v));
		}

		let token = await this.cachedAccessToken();
		let fromCache = token !== null;
		token ??= await this.refreshAccessToken();
		let rateLimitRetries = 0;

		for (;;) {
			const started = Date.now();
			let response: Response;
			try {
				response = await fetch(url, {
					method,
					headers: {
						Authorization: `Bearer ${token}`,
						...(payload !== undefined ? { "Content-Type": payload.contentType } : {}),
					},
					body: payload?.body,
				});
			} catch {
				this.record(null, started, "UPSTREAM_ERROR");
				throw this.error("UPSTREAM_ERROR", "Couldn't reach Gmail.");
			}

			if (response.ok) {
				this.record(response.status, started, null);
				const text = await response.text();
				return (text ? JSON.parse(text) : undefined) as T;
			}

			// A cached token can be revoked before it expires: drop it and refresh once.
			if (response.status === 401 && fromCache) {
				this.record(response.status, started, null);
				await this.env.TOKENS_KV.delete(kvKeys.accessToken(this.alias));
				token = await this.refreshAccessToken();
				fromCache = false;
				continue;
			}

			const { reasons } = response.status === 403 ? await errorInfo(response) : { reasons: [] };
			const rateLimited = response.status === 429 || reasons.some((r) => RATE_LIMIT_REASONS.has(r));
			if (rateLimited && rateLimitRetries < RATE_LIMIT_RETRIES) {
				this.record(response.status, started, null);
				await this.sleep(retryDelay(response, rateLimitRetries, this.random));
				rateLimitRetries++;
				continue;
			}

			let error: ToolError;
			if (rateLimited) {
				error = this.error("GMAIL_RATE_LIMITED", "Gmail is rate limiting this inbox. Try again shortly.");
			} else if (reasons.includes("insufficientPermissions")) {
				await this.markNeedsRelink();
				error = this.needsRelink();
			} else if (response.status === 404) {
				error = this.error("NOT_FOUND", "Gmail couldn't find that thread or message.");
			} else if (response.status === 409) {
				error = this.error("INVALID_INPUT", "Gmail rejected the request because a resource with that name already exists.");
			} else if (response.status === 400) {
				error = this.error("INVALID_INPUT", "Gmail rejected the request as invalid.");
			} else {
				error = this.error("UPSTREAM_ERROR", "The Gmail request failed.");
			}
			this.record(response.status, started, error.code);
			throw error;
		}
	}

	private async driveRequest<T>(path: string, query: Query | undefined, responseType: "json" | "bytes"): Promise<T> {
		assertSafeDrivePath(path);

		const url = new URL(path, DRIVE_BASE);
		for (const [name, value] of Object.entries(query ?? {})) {
			if (value === undefined) continue;
			for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(v));
		}

		let token = await this.cachedAccessToken();
		let fromCache = token !== null;
		token ??= await this.refreshAccessToken();
		let rateLimitRetries = 0;

		for (;;) {
			const started = Date.now();
			let response: Response;
			try {
				response = await fetch(url, {
					method: "GET",
					headers: { Authorization: `Bearer ${token}` },
				});
			} catch {
				this.record(null, started, "UPSTREAM_ERROR");
				throw this.error("UPSTREAM_ERROR", "Couldn't reach Google Drive.");
			}

			if (response.ok) {
				this.record(response.status, started, null);
				if (responseType === "bytes") {
					return new Uint8Array(await response.arrayBuffer()) as T;
				}
				const text = await response.text();
				return (text ? JSON.parse(text) : undefined) as T;
			}

			if (response.status === 401 && fromCache) {
				this.record(response.status, started, null);
				await this.env.TOKENS_KV.delete(kvKeys.accessToken(this.alias));
				token = await this.refreshAccessToken();
				fromCache = false;
				continue;
			}

			const { reasons } = response.status === 403 ? await errorInfo(response) : { reasons: [] };
			const wwwAuth = response.headers.get("WWW-Authenticate") ?? "";
			const rateLimited = response.status === 429 || reasons.some((r) => RATE_LIMIT_REASONS.has(r));
			if (rateLimited && rateLimitRetries < RATE_LIMIT_RETRIES) {
				this.record(response.status, started, null);
				await this.sleep(retryDelay(response, rateLimitRetries, this.random));
				rateLimitRetries++;
				continue;
			}

			let error: ToolError;
			if (rateLimited) {
				error = this.error("GMAIL_RATE_LIMITED", "Google Drive is rate limiting this account. Try again shortly.");
			} else if (
				response.status === 403 &&
				(reasons.includes("insufficientPermissions") ||
					reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
					wwwAuth.includes("insufficient_scope"))
			) {
				// Do not mark the whole inbox as needs_relink: regular Gmail tools still work
				// until the user re-links with Drive access.
				error = this.error(
					"ACCOUNT_NEEDS_RELINK",
					`The ${this.alias} inbox needs to be re-linked with Google Drive access to attach Drive files. Open relink_url to fix it.`,
				);
			} else if (response.status === 403 && reasons.includes("accessNotConfigured")) {
				error = this.error(
					"UPSTREAM_ERROR",
					"Google Drive API is not enabled for this connector's Google Cloud project.",
				);
			} else if (response.status === 404) {
				error = this.error("NOT_FOUND", "Google Drive couldn't find that file, or this account doesn't have access to it.");
			} else if (response.status === 400) {
				error = this.error("INVALID_INPUT", "Google Drive rejected the file request as invalid.");
			} else {
				error = this.error("UPSTREAM_ERROR", "The Google Drive request failed.");
			}
			this.record(response.status, started, error.code);
			throw error;
		}
	}
}
