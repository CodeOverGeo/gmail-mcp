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
	subject?: string;
	attachments?: DraftAttachment[];
};

export type UpdateDraftInput = {
	body?: string;
	to?: string;
	cc?: string;
	subject?: string;
	attachments?: DraftAttachment[];
};

export type DraftMessage = {
	/** base64url-encoded RFC 2822 message, for the Gmail `raw` field. */
	raw: string;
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

/**
 * With `replyTo` (the thread's last message), builds a threaded reply.
 * Without it, builds a new email, which requires `to` and `subject`.
 */
export function buildDraft(input: DraftInput, replyTo?: GmailMessage): DraftMessage {
	const headers: [string, string][] = [];
	let threadId: string | undefined;

	if (replyTo) {
		const to = input.to?.trim() || header(replyTo, "Reply-To") || header(replyTo, "From") || "";
		const messageId = header(replyTo, "Message-ID")?.trim();
		const parentRefs = header(replyTo, "References") ?? header(replyTo, "In-Reply-To") ?? "";

		headers.push(["To", headerValue(to)]);
		if (input.cc?.trim()) headers.push(["Cc", headerValue(input.cc)]);
		headers.push(["Subject", encodeHeaderText(headerValue(replySubject(header(replyTo, "Subject") ?? "")))]);
		if (messageId) {
			headers.push(["In-Reply-To", headerValue(messageId)]);
			headers.push(["References", headerValue(`${parentRefs} ${messageId}`)]);
		}
		threadId = replyTo.threadId;
	} else {
		if (!input.to?.trim() || !input.subject?.trim()) {
			throw new ToolError("INVALID_INPUT", "A new email needs both `to` and `subject`.");
		}
		headers.push(["To", headerValue(input.to)]);
		if (input.cc?.trim()) headers.push(["Cc", headerValue(input.cc)]);
		headers.push(["Subject", encodeHeaderText(headerValue(input.subject))]);
	}

	const message = assembleMessage(headers, input.body, input.attachments);
	return { raw: base64url(message), threadId };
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
	if (subject) headers.push(["Subject", encodeHeaderText(headerValue(subject))]);
	if (inReplyTo) headers.push(["In-Reply-To", headerValue(inReplyTo)]);
	if (references) headers.push(["References", headerValue(references)]);

	const message = assembleMessage(headers, body, input.attachments);
	return { raw: base64url(message), threadId: existing.threadId };
}
