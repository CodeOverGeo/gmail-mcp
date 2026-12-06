/**
 * Builds the RFC 2822 message for `create_draft` (SPEC §7). Pure: the caller
 * fetches the thread's last message and passes the result to `drafts.create`.
 * Nothing here, or anywhere in this server, sends mail.
 */
import { ToolError } from "./errors";
import { type GmailMessage, header } from "./gmail";

export type DraftAttachment = {
	filename: string;
	mimeType: string;
	bytes: Uint8Array;
};

export type DraftInput = {
	body: string;
	to?: string;
	cc?: string;
	bcc?: string;
	subject?: string;
	replyAll?: boolean;
	selfEmail?: string;
	attachments?: DraftAttachment[];
};

export type UpdateDraftInput = {
	body?: string;
	to?: string;
	cc?: string;
	bcc?: string;
	subject?: string;
	attachments?: DraftAttachment[];
};

export type DraftMessage = {
	/** Raw RFC 2822 message (ASCII), used directly for multipart media uploads. */
	rfc822: string;
	/** Lazily computed base64url-encoded RFC 2822 message, for the Gmail JSON `raw` field. */
	readonly raw: string;
	threadId?: string;
};

export function replySubject(original: string): string {
	const subject = original.trim();
	return /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim();
}

/** Header values come from Claude or from other people's mail: no line breaks allowed. */
function headerValue(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Splits a comma-separated RFC 2822 address list while respecting quoted display
 * names, escaped characters, angle brackets, and parenthesized comments.
 */
export function splitAddresses(value: string): string[] {
	const cleaned = headerValue(value);
	if (!cleaned) return [];

	const entries: string[] = [];
	let current = "";
	let inQuotes = false;
	let escaped = false;
	let angleDepth = 0;
	let parenDepth = 0;

	for (const ch of cleaned) {
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (inQuotes) {
			if (ch === "\\") escaped = true;
			else if (ch === '"') inQuotes = false;
			current += ch;
			continue;
		}
		if (ch === '"' && parenDepth === 0) {
			inQuotes = true;
			current += ch;
		} else if (ch === "(") {
			parenDepth++;
			current += ch;
		} else if (ch === ")" && parenDepth > 0) {
			parenDepth--;
			current += ch;
		} else if (ch === "<" && parenDepth === 0) {
			angleDepth++;
			current += ch;
		} else if (ch === ">" && parenDepth === 0 && angleDepth > 0) {
			angleDepth--;
			current += ch;
		} else if (ch === "," && angleDepth === 0 && parenDepth === 0) {
			const trimmed = current.trim();
			if (trimmed) entries.push(trimmed);
			current = "";
		} else {
			current += ch;
		}
	}

	const trimmed = current.trim();
	if (trimmed) entries.push(trimmed);
	return entries;
}

/** Extracts the normalized lowercase email address from one RFC 2822 address entry. */
export function extractEmail(entry: string): string {
	const cleaned = headerValue(entry);
	if (!cleaned) return "";

	let inQuotes = false;
	let escaped = false;
	let parenDepth = 0;
	let inAngle = false;
	let currentAngle = "";
	let lastAngle = "";

	for (const ch of cleaned) {
		if (escaped) {
			if (inAngle) currentAngle += ch;
			escaped = false;
			continue;
		}
		if (inQuotes) {
			if (ch === "\\") escaped = true;
			else if (ch === '"') inQuotes = false;
			if (inAngle) currentAngle += ch;
			continue;
		}
		if (ch === '"' && parenDepth === 0) {
			inQuotes = true;
			if (inAngle) currentAngle += ch;
		} else if (ch === "(") {
			parenDepth++;
		} else if (ch === ")" && parenDepth > 0) {
			parenDepth--;
		} else if (ch === "<" && parenDepth === 0) {
			inAngle = true;
			currentAngle = "";
		} else if (ch === ">" && parenDepth === 0 && inAngle) {
			inAngle = false;
			lastAngle = currentAngle.trim();
		} else if (inAngle) {
			currentAngle += ch;
		}
	}

	return (lastAngle || cleaned).trim().toLowerCase();
}

function buildReplyAllCc(replyTo: GmailMessage, draftTo: string, explicitCc?: string, selfEmail?: string): string {
	const selfNormalized = selfEmail ? extractEmail(selfEmail) : "";
	const seen = new Set<string>();
	for (const entry of splitAddresses(draftTo)) {
		const email = extractEmail(entry);
		if (email) seen.add(email);
	}

	const ccEntries: string[] = [];
	for (const rawHeader of [header(replyTo, "To"), header(replyTo, "Cc")]) {
		if (!rawHeader) continue;
		for (const entry of splitAddresses(rawHeader)) {
			const email = extractEmail(entry);
			if (!email || !email.includes("@") || email === selfNormalized || seen.has(email)) continue;
			seen.add(email);
			ccEntries.push(entry);
		}
	}

	if (explicitCc?.trim()) {
		for (const entry of splitAddresses(explicitCc)) {
			const key = extractEmail(entry) || entry.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			ccEntries.push(entry);
		}
	}

	return ccEntries.join(", ");
}

function base64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary);
}

function wrapBase64(b64: string): string {
	return (b64.match(/.{1,76}/g) ?? []).join("\r\n");
}

function randomBoundary(): string {
	const hex = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, "0")).join("");
	return `----=_Part_${hex}`;
}

function safeMimeType(mimeType: string): string {
	const cleaned = headerValue(mimeType).split(";")[0]?.trim() ?? "";
	return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(cleaned) ? cleaned : "application/octet-stream";
}

function safeParamValue(filename: string): string {
	const cleaned = headerValue(filename).replace(/[/\\]+/g, "_");
	const encoded = encodeHeaderText(cleaned);
	return encoded.replace(/[\r\n]+/g, " ").replace(/([\\"])/g, "\\$1");
}

/** RFC 2047 encoded words, each at most 75 chars, split on character boundaries. */
function encodeHeaderText(text: string): string {
	if (/^[\x20-\x7e]*$/.test(text)) return text;
	const encoder = new TextEncoder();
	const words: string[] = [];
	let chunk = "";
	for (const char of text) {
		// 45 bytes of UTF-8 → 60 chars of base64, plus 12 for =?UTF-8?B?…?=
		if (chunk && encoder.encode(chunk + char).length > 45) {
			words.push(chunk);
			chunk = "";
		}
		chunk += char;
	}
	if (chunk) words.push(chunk);
	return words.map((w) => `=?UTF-8?B?${base64(encoder.encode(w))}?=`).join("\r\n ");
}

function encodeBody(body: string): string {
	const normalized = body.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
	return wrapBase64(base64(new TextEncoder().encode(normalized)));
}

function assembleMessage(headers: [string, string][], body: string, attachments?: DraftAttachment[]): string {
	if (!attachments || attachments.length === 0) {
		headers.push(
			["MIME-Version", "1.0"],
			["Content-Type", 'text/plain; charset="UTF-8"'],
			["Content-Transfer-Encoding", "base64"],
		);
		return `${headers.map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n${encodeBody(body)}`;
	}

	const boundary = randomBoundary();
	headers.push(["MIME-Version", "1.0"], ["Content-Type", `multipart/mixed; boundary="${boundary}"`]);

	const parts: string[] = [
		[
			`--${boundary}`,
			'Content-Type: text/plain; charset="UTF-8"',
			"Content-Transfer-Encoding: base64",
			"",
			encodeBody(body),
		].join("\r\n"),
	];

	for (const attachment of attachments) {
		const mime = safeMimeType(attachment.mimeType);
		const name = safeParamValue(attachment.filename);
		parts.push(
			[
				`--${boundary}`,
				`Content-Type: ${mime}; name="${name}"`,
				`Content-Disposition: attachment; filename="${name}"`,
				"Content-Transfer-Encoding: base64",
				"",
				wrapBase64(base64(attachment.bytes)),
			].join("\r\n"),
		);
	}

	return `${headers.map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n--${boundary}--`;
}

function base64url(ascii: string): string {
	return btoa(ascii).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function makeDraftMessage(rfc822: string, threadId?: string): DraftMessage {
	let cachedRaw: string | undefined;
	return {
		rfc822,
		get raw(): string {
			cachedRaw ??= base64url(rfc822);
			return cachedRaw;
		},
		threadId,
	};
}

/**
 * With `replyTo` (the thread's last message), builds a threaded reply.
 * Without it, builds a new email, which requires `to` and `subject`.
 */
export function buildDraft(input: DraftInput, replyTo?: GmailMessage): DraftMessage {
	const headers: [string, string][] = [];
	let threadId: string | undefined;

	if (replyTo) {
		const to = input.to?.trim() || header(replyTo, "Reply-To") || header(replyTo, "From") || "";
		const cc = input.replyAll
			? buildReplyAllCc(replyTo, to, input.cc, input.selfEmail)
			: (input.cc?.trim() ?? "");
		const messageId = header(replyTo, "Message-ID")?.trim();
		const parentRefs = header(replyTo, "References") ?? header(replyTo, "In-Reply-To") ?? "";

		headers.push(["To", headerValue(to)]);
		if (cc) headers.push(["Cc", headerValue(cc)]);
		if (input.bcc?.trim()) headers.push(["Bcc", headerValue(input.bcc)]);
		headers.push(["Subject", encodeHeaderText(headerValue(replySubject(header(replyTo, "Subject") ?? "")))]);
		if (messageId) {
			headers.push(["In-Reply-To", headerValue(messageId)]);
			headers.push(["References", headerValue(`${parentRefs} ${messageId}`)]);
		}
		threadId = replyTo.threadId;
	} else {
		if (input.replyAll) {
			throw new ToolError("INVALID_INPUT", "`reply_all` can only be used with `reply_to_thread_id`.");
		}
		if (!input.to?.trim() || !input.subject?.trim()) {
			throw new ToolError("INVALID_INPUT", "A new email needs both `to` and `subject`.");
		}
		headers.push(["To", headerValue(input.to)]);
		if (input.cc?.trim()) headers.push(["Cc", headerValue(input.cc)]);
		if (input.bcc?.trim()) headers.push(["Bcc", headerValue(input.bcc)]);
		headers.push(["Subject", encodeHeaderText(headerValue(input.subject))]);
	}

	const message = assembleMessage(headers, input.body, input.attachments);
	return makeDraftMessage(message, threadId);
}

/**
 * Rebuilds an existing draft, preserving headers and thread linkage unless
 * explicitly overridden by `input`.
 */
export function buildUpdatedDraft(
	input: UpdateDraftInput,
	existing: GmailMessage,
	existingBody: string,
): DraftMessage {
	const to = (input.to !== undefined ? input.to : header(existing, "To") ?? "").trim();
	const cc = (input.cc !== undefined ? input.cc : header(existing, "Cc") ?? "").trim();
	const bcc = (input.bcc !== undefined ? input.bcc : header(existing, "Bcc") ?? "").trim();
	const subject = (input.subject !== undefined ? input.subject : header(existing, "Subject") ?? "").trim();
	const inReplyTo = header(existing, "In-Reply-To")?.trim();
	const references = header(existing, "References")?.trim();
	const body = input.body !== undefined ? input.body : existingBody;

	if (!to) {
		throw new ToolError("INVALID_INPUT", "Draft must have a `to` recipient.");
	}
	if (!subject && !existing.threadId) {
		throw new ToolError("INVALID_INPUT", "A new email draft needs a `subject`.");
	}
	if (!body) {
		throw new ToolError("INVALID_INPUT", "Draft body cannot be empty.");
	}

	const headers: [string, string][] = [["To", headerValue(to)]];
	if (cc) headers.push(["Cc", headerValue(cc)]);
	if (bcc) headers.push(["Bcc", headerValue(bcc)]);
	if (subject) headers.push(["Subject", encodeHeaderText(headerValue(subject))]);
	if (inReplyTo) headers.push(["In-Reply-To", headerValue(inReplyTo)]);
	if (references) headers.push(["References", headerValue(references)]);

	const message = assembleMessage(headers, body, input.attachments);
	return makeDraftMessage(message, existing.threadId);
}
