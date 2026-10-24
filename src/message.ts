/** Pulls the readable bodies and attachment metadata out of a Gmail MIME tree. */
import type { GmailPart } from "./gmail";

export type { GmailPart };

export type Attachment = { filename: string; mime_type: string; size: number };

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

function decodeBody(data: string, contentType: string | undefined): string {
	const bytes = Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
	const charset = /charset="?([^";\s]+)"?/i.exec(contentType ?? "")?.[1]?.toLowerCase() ?? "utf-8";
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		// The runtime may not know this label; Latin-1 maps bytes straight to code points.
		if (LATIN1.has(charset)) return String.fromCharCode(...bytes);
		return new TextDecoder("utf-8").decode(bytes);
	}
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
