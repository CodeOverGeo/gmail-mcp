import { vi } from "vitest";
import type { GmailMessage, GmailPart } from "../src/gmail";
import type { GmailLabel } from "../src/labels";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/";
const DRIVE = "https://www.googleapis.com/drive/v3/";

export function b64urlBytes(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64url(text: string): string {
	return b64urlBytes(new TextEncoder().encode(text));
}

export function fromB64url(data: string): string {
	const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
	return atob(padded);
}

type MessageSpec = {
	id: string;
	headers: Record<string, string>;
	labels?: string[];
	internalDate?: string;
	text?: string;
	html?: string;
	attachments?: {
		filename: string;
		mimeType: string;
		size: number;
		attachmentId?: string;
		data?: string;
		contentType?: string;
	}[];
};

export function message(threadId: string, spec: MessageSpec): GmailMessage {
	const parts: GmailPart[] = [];
	if (spec.text !== undefined) parts.push({ mimeType: "text/plain", filename: "", body: { size: spec.text.length, data: b64url(spec.text) } });
	if (spec.html !== undefined) parts.push({ mimeType: "text/html", filename: "", body: { size: spec.html.length, data: b64url(spec.html) } });
	for (const a of spec.attachments ?? []) {
		parts.push({
			mimeType: a.mimeType,
			filename: a.filename,
			...(a.contentType ? { headers: [{ name: "Content-Type", value: a.contentType }] } : {}),
			body: {
				size: a.size,
				...(a.data !== undefined ? { data: a.data } : { attachmentId: a.attachmentId ?? "att" }),
			},
		});
	}
	return {
		id: spec.id,
		threadId,
		labelIds: spec.labels ?? ["INBOX"],
		internalDate: spec.internalDate ?? "1760000000000",
		payload: {
			mimeType: "multipart/mixed",
			headers: Object.entries(spec.headers).map(([name, value]) => ({ name, value })),
			body: { size: 0 },
			parts,
		},
	};
}

export type FakeGmail = ReturnType<typeof installFakeGmail>;

export type FakeDriveFile = {
	name: string;
	mimeType: string;
	bytes: Uint8Array;
	size?: string;
};

/**
 * Stands in for Google's token endpoint, the Gmail API, and the Google Drive API.
 * Records every request; any URL it doesn't know fails the test.
 */
export function installFakeGmail() {
	const state = {
		labels: [] as GmailLabel[],
		threads: new Map<string, GmailMessage[]>(),
		drafts: new Map<string, GmailMessage | null>(),
		/** Attachment payloads keyed by `${messageId}/${attachmentId}`. */
		attachments: new Map<string, { data: string; size?: number }>(),
		driveFiles: new Map<string, FakeDriveFile>(),
		driveError: null as { status: number; body: unknown; headers?: Record<string, string> } | null,
		/** Results for threads.list, keyed by the exact `q`. */
		listResults: new Map<string, { threads: { id: string; snippet: string }[]; nextPageToken?: string }>(),
		requests: [] as { method: string; path: string; params: URLSearchParams; body?: unknown; authorization: string | null }[],
		driveRequests: [] as { method: string; path: string; params: URLSearchParams; authorization: string | null }[],
		inFlight: 0,
		peakInFlight: 0,
		threadGetDelayMs: 0,
		/** Thread IDs whose threads.get answers 429, as Gmail does when the per-user quota runs out. */
		rateLimitedThreads: new Set<string>(),
		/** Draft IDs whose drafts.get answers 429, as Gmail does when the per-user quota runs out. */
		rateLimitedDrafts: new Set<string>(),
	};

	const json = (body: unknown, status = 200) => Response.json(body, { status });
	const notFound = () => json({ error: { code: 404, message: "Requested entity was not found.", errors: [] } }, 404);

	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		if (request.url === "https://oauth2.googleapis.com/token") {
			const form = await request.formData();
			const refresh = String(form.get("refresh_token") ?? "test");
			return json({ access_token: `ya29.${refresh}`, expires_in: 3599 });
		}

		if (request.url.startsWith(DRIVE)) {
			const path = url.pathname.slice("/drive/v3/".length);
			state.driveRequests.push({
				method: request.method,
				path,
				params: url.searchParams,
				authorization: request.headers.get("Authorization"),
			});
			if (state.driveError) {
				return new Response(JSON.stringify(state.driveError.body), {
					status: state.driveError.status,
					headers: { "Content-Type": "application/json", ...state.driveError.headers },
				});
			}
			const exportMatch = /^files\/([^/]+)\/export$/.exec(path);
			if (request.method === "GET" && exportMatch) {
				const file = state.driveFiles.get(exportMatch[1]);
				return file ? new Response(file.bytes, { status: 200, headers: { "Content-Type": "application/pdf" } }) : notFound();
			}
			const fileMatch = /^files\/([^/]+)$/.exec(path);
			if (request.method === "GET" && fileMatch) {
				const file = state.driveFiles.get(fileMatch[1]);
				if (!file) return notFound();
				if (url.searchParams.get("alt") === "media") {
					return new Response(file.bytes, { status: 200, headers: { "Content-Type": file.mimeType } });
				}
				return json({
					id: fileMatch[1],
					name: file.name,
					mimeType: file.mimeType,
					size: file.size ?? String(file.bytes.byteLength),
				});
			}
			throw new Error(`fake Drive has no route for ${request.method} ${path}`);
		}

		if (!request.url.startsWith(GMAIL)) throw new Error(`unexpected fetch: ${request.url}`);

		const path = url.pathname.slice("/gmail/v1/users/me/".length);
		const body = request.method === "POST" || request.method === "PUT" ? await request.json() : undefined;
		state.requests.push({
			method: request.method,
			path,
			params: url.searchParams,
			body,
			authorization: request.headers.get("Authorization"),
		});

		if (request.method === "GET" && path === "labels") return json({ labels: state.labels });

		if (request.method === "POST" && path === "labels") {
			const payload = body as { name?: string };
			const name = payload.name ?? "";
			if (state.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
				return json(
					{ error: { code: 409, message: "Label name exists or conflicts", status: "ALREADY_EXISTS", errors: [] } },
					409,
				);
			}
			let n = state.labels.filter((l) => l.type === "user").length + 1;
			while (state.labels.some((l) => l.id === `Label_${n}`)) n++;
			const created: GmailLabel = { id: `Label_${n}`, name, type: "user" };
			state.labels.push(created);
			return json(created);
		}

		if (request.method === "GET" && path === "threads") {
			const result = state.listResults.get(url.searchParams.get("q") ?? "") ?? { threads: [] };
			return json({ ...result, resultSizeEstimate: result.threads.length });
		}

		const threadGet = /^threads\/([^/]+)$/.exec(path);
		if (request.method === "GET" && threadGet) {
			state.inFlight++;
			state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
			try {
				if (state.threadGetDelayMs) await new Promise((r) => setTimeout(r, state.threadGetDelayMs));
				if (state.rateLimitedThreads.has(threadGet[1])) {
					return json({ error: { code: 429, message: "Quota exceeded", errors: [{ reason: "rateLimitExceeded" }] } }, 429);
				}
				const messages = state.threads.get(threadGet[1]);
				return messages ? json({ id: threadGet[1], messages }) : notFound();
			} finally {
				state.inFlight--;
			}
		}

		const messageGet = /^messages\/([^/]+)$/.exec(path);
		if (request.method === "GET" && messageGet) {
			const found = [...state.threads.values()].flat().find((m) => m.id === messageGet[1]);
			return found ? json(found) : notFound();
		}

		const attachmentGet = /^messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
		if (request.method === "GET" && attachmentGet) {
			const found = state.attachments.get(`${attachmentGet[1]}/${attachmentGet[2]}`);
			return found ? json({ size: found.size ?? fromB64url(found.data).length, data: found.data }) : notFound();
		}

		const modify = /^threads\/([^/]+)\/modify$/.exec(path);
		if (request.method === "POST" && modify) {
			return state.threads.has(modify[1]) ? json({ id: modify[1] }) : notFound();
		}

		if (request.method === "GET" && path === "drafts") {
			const all = [...state.drafts.entries()].map(([id, msg]) => ({
				id,
				...(msg ? { message: { id: msg.id, threadId: msg.threadId } } : {}),
			}));
			const maxResults = Number(url.searchParams.get("maxResults") ?? "100");
			const offset = Number(url.searchParams.get("pageToken") ?? "0");
			const slice = all.slice(offset, offset + maxResults);
			const nextOffset = offset + slice.length;
			return json({
				drafts: slice,
				...(nextOffset < all.length ? { nextPageToken: String(nextOffset) } : {}),
				resultSizeEstimate: all.length,
			});
		}

		if (request.method === "POST" && path === "drafts") {
			const draft = body as { message: { threadId?: string } };
			return json({ id: "r-draft-1", message: { id: "m-draft-1", threadId: draft.message.threadId ?? "t-new" } });
		}

		const draftGet = /^drafts\/([^/]+)$/.exec(path);
		if (request.method === "GET" && draftGet) {
			if (state.rateLimitedDrafts.has(draftGet[1])) {
				return json({ error: { code: 429, message: "Quota exceeded", errors: [{ reason: "rateLimitExceeded" }] } }, 429);
			}
			if (!state.drafts.has(draftGet[1])) return notFound();
			const existing = state.drafts.get(draftGet[1]);
			return existing ? json({ id: draftGet[1], message: existing }) : json({ id: draftGet[1] });
		}
		if (request.method === "PUT" && draftGet) {
			if (!state.drafts.has(draftGet[1])) return notFound();
			const draft = body as { message: { threadId?: string } };
			return json({ id: draftGet[1], message: { id: "m-draft-updated", threadId: draft.message.threadId ?? "t-new" } });
		}

		throw new Error(`fake Gmail has no route for ${request.method} ${path}`);
	});

	return state;
}
