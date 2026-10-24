/**
 * Builds the RFC 2822 message for `create_draft` (SPEC §7). Pure: the caller
 * fetches the thread's last message and passes the result to `drafts.create`.
 * Nothing here, or anywhere in this server, sends mail.
 */
import { ToolError } from "./errors";
import { type GmailMessage, header } from "./gmail";

export type DraftInput = {
	body: string;
	to?: string;
	cc?: string;
	subject?: string;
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
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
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
	return (base64(new TextEncoder().encode(normalized)).match(/.{1,76}/g) ?? []).join("\r\n");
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

	headers.push(
		["MIME-Version", "1.0"],
		["Content-Type", 'text/plain; charset="UTF-8"'],
		["Content-Transfer-Encoding", "base64"],
	);

	const message = `${headers.map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n${encodeBody(input.body)}`;
	return { raw: base64url(message), threadId };
}
