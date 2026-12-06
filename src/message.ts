/** Pulls the readable bodies and attachment metadata out of a Gmail MIME tree. */
import type { GmailPart } from "./gmail";

export type { GmailPart };

export type Attachment = { filename: string; mime_type: string; size: number };

export type AttachmentPart = {
	filename: string;
	mimeType: string;
	size: number;
	attachmentId?: string;
	data?: string;
	contentType?: string;
};

export type ExtractedMessage = {
	text?: string;
	html?: string;
	attachments: Attachment[];
};

function partHeader(part: GmailPart, name: string): string | undefined {
	const lower = name.toLowerCase();
	return part.headers?.find((h) => h.name.toLowerCase() === lower)?.value;
}

function isAttachment(part: GmailPart): boolean {
	return Boolean(part.filename) || /^\s*attachment\b/i.test(partHeader(part, "Content-Disposition") ?? "");
}

const LATIN1 = new Set(["iso-8859-1", "latin1", "us-ascii", "ascii"]);

/** Decodes a Gmail base64url string into raw bytes. */
export function decodeBase64Url(data: string): Uint8Array {
	const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** Decodes raw bytes using the charset from a Content-Type header, defaulting to UTF-8. */
export function decodeTextBytes(bytes: Uint8Array, contentType?: string): string {
	const charset = /charset="?([^";\s]+)"?/i.exec(contentType ?? "")?.[1]?.toLowerCase() ?? "utf-8";
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		// The runtime may not know this label; Latin-1 maps bytes straight to code points.
		if (LATIN1.has(charset)) {
			let out = "";
			for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
			return out;
		}
		return new TextDecoder("utf-8").decode(bytes);
	}
}

function decodeBody(data: string, contentType: string | undefined): string {
	return decodeTextBytes(decodeBase64Url(data), contentType);
}

/** Walks a Gmail MIME tree depth-first and returns every attachment part with its fetch metadata. */
export function extractAttachmentParts(payload: GmailPart): AttachmentPart[] {
	const parts: AttachmentPart[] = [];

	const walk = (part: GmailPart) => {
		if (part.parts?.length) {
			for (const child of part.parts) walk(child);
			return;
		}
		if (!isAttachment(part)) return;
		const contentType = partHeader(part, "Content-Type");
		parts.push({
			filename: part.filename ?? "",
			mimeType: (part.mimeType ?? "").toLowerCase(),
			size: part.body?.size ?? 0,
			...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}),
			...(part.body?.data ? { data: part.body.data } : {}),
			...(contentType ? { contentType } : {}),
		});
	};

	walk(payload);
	return parts;
}

/** Takes the first non-attachment text/plain and text/html parts, depth first. */
export function extractMessage(payload: GmailPart): ExtractedMessage {
	const out: ExtractedMessage = { text: undefined, html: undefined, attachments: [] };

	const walk = (part: GmailPart) => {
		const mimeType = (part.mimeType ?? "").toLowerCase();
		if (part.parts?.length) {
			for (const child of part.parts) walk(child);
			return;
		}
		if (isAttachment(part)) {
			out.attachments.push({ filename: part.filename ?? "", mime_type: mimeType, size: part.body?.size ?? 0 });
			return;
		}
		const data = part.body?.data;
		if (!data) return;
		if (mimeType === "text/plain" && out.text === undefined) {
			out.text = decodeBody(data, partHeader(part, "Content-Type"));
		} else if (mimeType === "text/html" && out.html === undefined) {
			out.html = decodeBody(data, partHeader(part, "Content-Type"));
		}
	};

	walk(payload);
	return out;
}
