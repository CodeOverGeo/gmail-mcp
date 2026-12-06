import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolError } from "../src/errors";
import { GmailClient, type LogEntry } from "../src/gmail-client";
import { loadLinkedAccount, saveLinkedAccount } from "../src/token-store";
import { parseMultipartRelated } from "./fake-gmail";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/";
const GMAIL_UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me/";

type Route = (request: Request) => Response | Promise<Response>;

/** Routes fetches to Google's token endpoint and the Gmail API; anything else fails the test. */
function mockGoogle({ token, gmail, upload }: { token?: Route; gmail?: Route; upload?: Route }) {
	const calls = { token: [] as Request[], gmail: [] as Request[], upload: [] as Request[] };
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url === TOKEN_URL && token) {
			calls.token.push(request.clone());
			return token(request);
		}
		if (request.url.startsWith(GMAIL) && gmail) {
			calls.gmail.push(request.clone());
			return gmail(request);
		}
		if (request.url.startsWith(GMAIL_UPLOAD) && upload) {
			calls.upload.push(request.clone());
			return upload(request);
		}
		throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
	});
	return calls;
}

const okToken: Route = () => Response.json({ access_token: "ya29.fresh", expires_in: 3599, scope: "x", token_type: "Bearer" });
const okGmail: Route = () => Response.json({ labels: [] });

function gmailError(status: number, reason?: string, message = "secret upstream detail") {
	return () =>
		Response.json(
			{ error: { code: status, message, errors: reason ? [{ reason, message }] : [] } },
			{ status },
		);
}

let logs: LogEntry[];
let sleep: ReturnType<typeof vi.fn<(ms: number) => Promise<void>>>;

function client(alias = "personal", tool = "test_tool") {
	return new GmailClient(env, alias, { tool, sleep, random: () => 0.5, log: (entry) => logs.push(entry) });
}

async function link(alias = "personal") {
	await saveLinkedAccount(env, alias, {
		refresh_token: "1//refresh-secret",
		email: "alex.personal@example.com",
		scopes: ["https://www.googleapis.com/auth/gmail.modify"],
		linked_at: "2026-10-23T12:00:00.000Z",
	});
}

async function errorOf(promise: Promise<unknown>): Promise<ToolError> {
	try {
		await promise;
	} catch (e) {
		if (e instanceof ToolError) return e;
		throw e;
	}
	throw new Error("expected a ToolError");
}

beforeEach(async () => {
	logs = [];
	sleep = vi.fn(async () => {});
	for (const prefix of ["gmail:", "gmail-access:", "gmail-status:"]) {
		for (const alias of ["personal", "professional"]) await env.TOKENS_KV.delete(`${prefix}${alias}`);
	}
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("account state", () => {
	it("reports ACCOUNT_NOT_LINKED without calling Google", async () => {
		const calls = mockGoogle({ token: okToken, gmail: okGmail });
		const err = await errorOf(client().get("labels"));
		expect(err.code).toBe("ACCOUNT_NOT_LINKED");
		expect(err.details).toEqual({ account: "personal", relink_url: "https://mcp.example.com/link/personal" });
		expect(calls.token).toHaveLength(0);
		expect(calls.gmail).toHaveLength(0);
	});

	it("reports ACCOUNT_NEEDS_RELINK from the marker without calling Google", async () => {
		await link();
		await env.TOKENS_KV.put("gmail-status:personal", "needs_relink");
		const calls = mockGoogle({ token: okToken, gmail: okGmail });

		const err = await errorOf(client().get("labels"));

		expect(err.code).toBe("ACCOUNT_NEEDS_RELINK");
		expect(err.details.relink_url).toBe("https://mcp.example.com/link/personal");
		expect(calls.token).toHaveLength(0);
	});

	it("keeps accounts independent", async () => {
		await link("personal");
		await env.TOKENS_KV.put("gmail-status:professional", "needs_relink");
		mockGoogle({ token: okToken, gmail: okGmail });

		await expect(client("personal").get("labels")).resolves.toEqual({ labels: [] });
		expect((await errorOf(client("professional").get("labels"))).code).toBe("ACCOUNT_NEEDS_RELINK");
	});
});

describe("access tokens", () => {
	it("refreshes with the stored refresh token and calls Gmail with it", async () => {
		await link();
		const calls = mockGoogle({ token: okToken, gmail: okGmail });

		await client().get("labels");

		const form = new URLSearchParams(await calls.token[0].text());
		expect(Object.fromEntries(form)).toEqual({
			client_id: "test-client-id.apps.googleusercontent.com",
			client_secret: "test-client-secret",
			grant_type: "refresh_token",
			refresh_token: "1//refresh-secret",
		});
		expect(calls.gmail[0].headers.get("authorization")).toBe("Bearer ya29.fresh");
	});

	it("caches the access token encrypted in KV and reuses it", async () => {
		await link();
		const calls = mockGoogle({ token: okToken, gmail: okGmail });

		await client().get("labels");
		await client().get("labels");

		expect(calls.token).toHaveLength(1);
		expect(calls.gmail).toHaveLength(2);
		const raw = await env.TOKENS_KV.get("gmail-access:personal");
		expect(raw).not.toBeNull();
		expect(raw).not.toContain("ya29");
	});

	it("refreshes when the cached token is within 60s of expiry", async () => {
		await link();
		const calls = mockGoogle({ token: okToken, gmail: okGmail });
		await client().get("labels");

		vi.spyOn(Date, "now").mockReturnValue(Date.now() + (3599 - 30) * 1000);
		await client().get("labels");

		expect(calls.token).toHaveLength(2);
	});

	it("does not cache tokens too short-lived for KV's 60s minimum TTL", async () => {
		await link();
		mockGoogle({ token: () => Response.json({ access_token: "ya29.short", expires_in: 90 }), gmail: okGmail });
		await client().get("labels");
		expect(await env.TOKENS_KV.get("gmail-access:personal")).toBeNull();
	});

	it("marks the account needs_relink on invalid_grant and keeps the stored record", async () => {
		await link();
		await env.TOKENS_KV.put("gmail-access:personal", "stale");
		const calls = mockGoogle({
			token: () => Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }),
			gmail: okGmail,
		});

		const err = await errorOf(client().get("labels"));

		expect(err.code).toBe("ACCOUNT_NEEDS_RELINK");
		expect(await env.TOKENS_KV.get("gmail-status:personal")).toBe("needs_relink");
		expect(await env.TOKENS_KV.get("gmail-access:personal")).toBeNull();
		expect(await loadLinkedAccount(env, "personal")).not.toBeNull();
		expect(calls.gmail).toHaveLength(0);

		await errorOf(client().get("labels"));
		expect(calls.token).toHaveLength(1);
	});

	it("reports other refresh failures as UPSTREAM_ERROR without marking the account", async () => {
		await link();
		mockGoogle({ token: () => new Response("internal details", { status: 500 }), gmail: okGmail });

		const err = await errorOf(client().get("labels"));

		expect(err.code).toBe("UPSTREAM_ERROR");
		expect(err.message).not.toContain("internal details");
		expect(await env.TOKENS_KV.get("gmail-status:personal")).toBeNull();
	});

	it("reports network errors during refreshAccessToken as UPSTREAM_ERROR", async () => {
		await link();
		mockGoogle({
			token: () => {
				throw new TypeError("network down");
			},
			gmail: okGmail,
		});

		const err = await errorOf(client().get("labels"));

		expect(err.code).toBe("UPSTREAM_ERROR");
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ status: null, error_code: "UPSTREAM_ERROR" });
	});

	it("falls back to refresh when the cached access token in KV is corrupted", async () => {
		await link();
		await env.TOKENS_KV.put("gmail-access:personal", "{not-valid-encrypted-record");
		const calls = mockGoogle({ token: okToken, gmail: okGmail });

		await expect(client().get("labels")).resolves.toEqual({ labels: [] });
		expect(calls.token).toHaveLength(1);
		expect(calls.gmail).toHaveLength(1);
	});

	it("drops a rejected cached token, refreshes once and retries", async () => {
		await link();
		let gmailCalls = 0;
		const calls = mockGoogle({
			token: okToken,
			gmail: () => (++gmailCalls === 2 ? gmailError(401)() : okGmail(new Request(GMAIL))),
		});
		await client().get("labels");

		await expect(client().get("labels")).resolves.toEqual({ labels: [] });
		expect(calls.token).toHaveLength(2);
		expect(calls.gmail).toHaveLength(3);
	});

	it("does not loop when a fresh token is also rejected", async () => {
		await link();
		const calls = mockGoogle({ token: okToken, gmail: gmailError(401) });
		expect((await errorOf(client().get("labels"))).code).toBe("UPSTREAM_ERROR");
		expect(calls.gmail).toHaveLength(1);
	});
});

describe("requests", () => {
	beforeEach(() => link());

	it("builds the URL with repeated query params and sends JSON bodies", async () => {
		const calls = mockGoogle({ token: okToken, gmail: okGmail });

		await client().get("threads/t1", { format: "metadata", metadataHeaders: ["From", "Subject"], skip: undefined });
		await client().post("threads/t1/modify", { addLabelIds: ["STARRED"] });

		const url = new URL(calls.gmail[0].url);
		expect(url.pathname).toBe("/gmail/v1/users/me/threads/t1");
		expect(url.searchParams.get("format")).toBe("metadata");
		expect(url.searchParams.getAll("metadataHeaders")).toEqual(["From", "Subject"]);
		expect(url.searchParams.has("skip")).toBe(false);
		expect(calls.gmail[1].method).toBe("POST");
		expect(calls.gmail[1].headers.get("content-type")).toBe("application/json");
		expect(await calls.gmail[1].json()).toEqual({ addLabelIds: ["STARRED"] });
	});

	it.each(["drafts/send", "messages/send", "/messages/send", "drafts/send?x=1", "messages/abc/../send"])(
		"refuses to call a send endpoint: %s",
		async (path) => {
			const calls = mockGoogle({ token: okToken, gmail: okGmail });
			await expect(client().post(path, {})).rejects.toThrow(/send/i);
			expect(calls.gmail).toHaveLength(0);
		},
	);

	it.each(["../profile", "threads/a b", "https://evil.example/x"])("refuses odd paths: %s", async (path) => {
		const calls = mockGoogle({ token: okToken, gmail: okGmail });
		await expect(client().get(path)).rejects.toThrow();
		expect(calls.gmail).toHaveLength(0);
	});

	it("retries after a 429 and succeeds", async () => {
		let n = 0;
		mockGoogle({ token: okToken, gmail: () => (++n === 1 ? gmailError(429)() : okGmail(new Request(GMAIL))) });

		await expect(client().get("labels")).resolves.toEqual({ labels: [] });
		expect(sleep).toHaveBeenCalledOnce();
		expect(sleep).toHaveBeenCalledWith(1500);
	});

	it("honours a short Retry-After", async () => {
		let n = 0;
		mockGoogle({
			token: okToken,
			gmail: () => (++n === 1 ? new Response("", { status: 429, headers: { "Retry-After": "3" } }) : okGmail(new Request(GMAIL))),
		});
		await client().get("labels");
		expect(sleep).toHaveBeenCalledWith(3000);
	});

	it("backs off about 1s then 4s with jitter, then reports GMAIL_RATE_LIMITED", async () => {
		const calls = mockGoogle({ token: okToken, gmail: gmailError(429) });
		expect((await errorOf(client().get("labels"))).code).toBe("GMAIL_RATE_LIMITED");
		expect(calls.gmail).toHaveLength(3);
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1500, 4500]);
	});

	it("succeeds on the second retry", async () => {
		let n = 0;
		mockGoogle({ token: okToken, gmail: () => (++n <= 2 ? gmailError(429)() : okGmail(new Request(GMAIL))) });
		await expect(client().get("labels")).resolves.toEqual({ labels: [] });
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it("uses up to a second of random jitter by default", async () => {
		mockGoogle({ token: okToken, gmail: gmailError(429) });
		const delays: number[] = [];
		const plain = new GmailClient(env, "personal", { tool: "t", log: () => {}, sleep: async (ms) => void delays.push(ms) });
		await errorOf(plain.get("labels"));
		expect(delays[0]).toBeGreaterThanOrEqual(1000);
		expect(delays[0]).toBeLessThan(2000);
		expect(delays[1]).toBeGreaterThanOrEqual(4000);
		expect(delays[1]).toBeLessThan(5000);
	});

	it("honours Retry-After up to 20 seconds", async () => {
		let n = 0;
		mockGoogle({
			token: okToken,
			gmail: () => (++n === 1 ? new Response("", { status: 429, headers: { "Retry-After": "20" } }) : okGmail(new Request(GMAIL))),
		});
		await client().get("labels");
		expect(sleep).toHaveBeenCalledWith(20_000);
	});

	it("falls back to backoff when Retry-After is too long", async () => {
		let n = 0;
		mockGoogle({
			token: okToken,
			gmail: () => (++n === 1 ? new Response("", { status: 429, headers: { "Retry-After": "60" } }) : okGmail(new Request(GMAIL))),
		});
		await client().get("labels");
		expect(sleep).toHaveBeenCalledWith(1500);
	});

	it.each(["rateLimitExceeded", "userRateLimitExceeded"])("treats a 403 %s as a rate limit", async (reason) => {
		const calls = mockGoogle({ token: okToken, gmail: gmailError(403, reason) });
		expect((await errorOf(client().get("labels"))).code).toBe("GMAIL_RATE_LIMITED");
		expect(calls.gmail).toHaveLength(3);
	});

	it("marks the account needs_relink on insufficient permissions", async () => {
		mockGoogle({ token: okToken, gmail: gmailError(403, "insufficientPermissions") });
		expect((await errorOf(client().get("labels"))).code).toBe("ACCOUNT_NEEDS_RELINK");
		expect(await env.TOKENS_KV.get("gmail-status:personal")).toBe("needs_relink");
	});

	it.each([
		[404, "NOT_FOUND"],
		[409, "INVALID_INPUT"],
		[400, "INVALID_INPUT"],
		[403, "UPSTREAM_ERROR"],
		[500, "UPSTREAM_ERROR"],
		[503, "UPSTREAM_ERROR"],
	])("maps Gmail %i to %s with a generic message", async (status, code) => {
		mockGoogle({ token: okToken, gmail: gmailError(status) });
		const err = await errorOf(client().get("threads/t1"));
		expect(err.code).toBe(code);
		expect(err.message).not.toContain("secret upstream detail");
		expect(err.details.account).toBe("personal");
	});

	it("reports network failures as UPSTREAM_ERROR", async () => {
		mockGoogle({
			token: okToken,
			gmail: () => {
				throw new TypeError("network down");
			},
		});
		expect((await errorOf(client().get("labels"))).code).toBe("UPSTREAM_ERROR");
	});

	it("maps a non-JSON 403 response to UPSTREAM_ERROR", async () => {
		mockGoogle({
			token: okToken,
			gmail: () => new Response("<html>Forbidden</html>", { status: 403, headers: { "Content-Type": "text/html" } }),
		});
		expect((await errorOf(client().get("labels"))).code).toBe("UPSTREAM_ERROR");
	});

	it.each([200, 204])("handles an empty %i response body", async (status) => {
		mockGoogle({
			token: okToken,
			gmail: () => new Response(null, { status }),
		});
		await expect(client().post("threads/t1/modify", {})).resolves.toBeUndefined();
	});
});

describe("uploadMultipart", () => {
	beforeEach(() => link());

	it("POSTs and PUTs multipart/related payloads to the Gmail upload endpoint", async () => {
		const okDraft: Route = () => Response.json({ id: "r-1", message: { id: "m-1", threadId: "t-1" } });
		const calls = mockGoogle({ token: okToken, upload: okDraft });
		const rfc822 = "To: alice@example.com\r\nSubject: Report\r\n\r\nHello world";

		await client().uploadMultipart("POST", "drafts", { message: { threadId: "t-1" } }, rfc822);
		await client().uploadMultipart("PUT", "drafts/r-1", { message: {} }, rfc822);

		expect(calls.upload).toHaveLength(2);

		const postUrl = new URL(calls.upload[0].url);
		expect(calls.upload[0].method).toBe("POST");
		expect(postUrl.pathname).toBe("/upload/gmail/v1/users/me/drafts");
		expect(postUrl.searchParams.get("uploadType")).toBe("multipart");
		const postParsed = parseMultipartRelated(
			calls.upload[0].headers.get("content-type") ?? "",
			new TextDecoder().decode(await calls.upload[0].arrayBuffer()),
		);
		expect(postParsed.metadata).toEqual({ message: { threadId: "t-1" } });
		expect(postParsed.rfc822).toBe(rfc822);

		const putUrl = new URL(calls.upload[1].url);
		expect(calls.upload[1].method).toBe("PUT");
		expect(putUrl.pathname).toBe("/upload/gmail/v1/users/me/drafts/r-1");
		expect(putUrl.searchParams.get("uploadType")).toBe("multipart");
		const putParsed = parseMultipartRelated(
			calls.upload[1].headers.get("content-type") ?? "",
			new TextDecoder().decode(await calls.upload[1].arrayBuffer()),
		);
		expect(putParsed.metadata).toEqual({ message: {} });
		expect(putParsed.rfc822).toBe(rfc822);
	});

	it.each(["drafts/send", "messages/send", "/messages/send", "drafts/send?x=1", "messages/abc/../send"])(
		"refuses to upload to a send endpoint: %s",
		async (path) => {
			const calls = mockGoogle({ token: okToken, upload: okGmail });
			await expect(client().uploadMultipart("POST", path, {}, "raw")).rejects.toThrow(/send/i);
			expect(calls.upload).toHaveLength(0);
			expect(calls.token).toHaveLength(0);
		},
	);

	it.each(["../profile", "drafts/a b", "https://evil.example/x"])("refuses odd upload paths: %s", async (path) => {
		const calls = mockGoogle({ token: okToken, upload: okGmail });
		await expect(client().uploadMultipart("POST", path, {}, "raw")).rejects.toThrow();
		expect(calls.upload).toHaveLength(0);
	});

	it("drops a rejected cached token on upload, refreshes once, and retries", async () => {
		let uploadCalls = 0;
		const calls = mockGoogle({
			token: okToken,
			gmail: okGmail,
			upload: () => (++uploadCalls === 1 ? gmailError(401)() : Response.json({ id: "r-1" })),
		});
		// Seed cached token in KV via a normal call first.
		await client().get("labels");

		await expect(client().uploadMultipart("POST", "drafts", { message: {} }, "To: a@example.com\r\n\r\nHi")).resolves.toEqual({
			id: "r-1",
		});
		expect(calls.token).toHaveLength(2);
		expect(calls.upload).toHaveLength(2);
	});

	it("retries 429 rate limits on upload with backoff and succeeds", async () => {
		let n = 0;
		const calls = mockGoogle({
			token: okToken,
			upload: () => (++n === 1 ? gmailError(429)() : Response.json({ id: "r-1" })),
		});

		await expect(client().uploadMultipart("POST", "drafts", { message: {} }, "To: a@example.com\r\n\r\nHi")).resolves.toEqual({
			id: "r-1",
		});
		expect(calls.upload).toHaveLength(2);
		expect(sleep).toHaveBeenCalledOnce();
		expect(sleep).toHaveBeenCalledWith(1500);
	});

	it("reports GMAIL_RATE_LIMITED after exhausting upload retries and logs no content", async () => {
		const calls = mockGoogle({ token: okToken, upload: gmailError(429) });

		const err = await errorOf(
			client("personal", "create_draft").uploadMultipart("POST", "drafts", { message: {} }, "Subject: top-secret-body"),
		);

		expect(err.code).toBe("GMAIL_RATE_LIMITED");
		expect(calls.upload).toHaveLength(3);
		expect(JSON.stringify(logs)).not.toContain("top-secret-body");
	});
});

describe("logging", () => {
	beforeEach(() => link());

	it("logs only timestamp, tool, account, status, duration and error code", async () => {
		mockGoogle({ token: okToken, gmail: okGmail });
		await client("personal", "search_threads").get("threads", { q: "from:silva@clinic.example secret" });

		expect(logs).toHaveLength(1);
		expect(Object.keys(logs[0]).sort()).toEqual(["account", "duration_ms", "error_code", "status", "tool", "ts"]);
		expect(logs[0]).toMatchObject({ tool: "search_threads", account: "personal", status: 200, error_code: null });
		expect(typeof logs[0].duration_ms).toBe("number");
	});

	it("logs each attempt with its error code and nothing sensitive", async () => {
		mockGoogle({ token: okToken, gmail: gmailError(429) });
		await errorOf(client().get("threads", { q: "from:silva secret" }));

		expect(logs.map((l) => [l.status, l.error_code])).toEqual([
			[429, null],
			[429, null],
			[429, "GMAIL_RATE_LIMITED"],
		]);
		const text = JSON.stringify(logs);
		for (const secret of ["silva", "secret", "ya29", "refresh", "threads", "upstream detail"]) {
			expect(text).not.toContain(secret);
		}
	});

	it("writes JSON lines to console.log by default", async () => {
		mockGoogle({ token: okToken, gmail: okGmail });
		const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		await new GmailClient(env, "personal", { tool: "list_accounts" }).get("labels");
		expect(consoleSpy).toHaveBeenCalledOnce();
		expect(JSON.parse(consoleSpy.mock.calls[0][0] as string)).toMatchObject({ tool: "list_accounts", status: 200 });
	});
});
