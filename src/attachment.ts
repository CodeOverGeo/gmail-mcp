/**
 * Reusable helpers for fetching Gmail message attachments and extracting
 * sanitized text content for the `get_attachment` tool.
 */
import { ToolError } from "./errors";
import type { GmailPart } from "./gmail";
import type { GmailClient } from "./gmail-client";
import { type AttachmentPart, decodeBase64Url, decodeTextBytes, extractAttachmentParts } from "./message";
import { truncate } from "./sanitize";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_MAX_CHARS = 20_000;
export const MAX_ATTACHMENT_MAX_CHARS = 40_000;

const TEXT_EXTENSIONS = new Set([
	".txt",
	".csv",
	".md",
	".markdown",
	".json",
	".xml",
	".yaml",
	".yml",
	".log",
	".tsv",
]);

const TEXT_MIME_TYPES = new Set([
	"application/json",
	"application/xml",
	"application/yaml",
	"application/x-yaml",
]);

// Zero-width and bidirectional Unicode control characters (same set as src/sanitize.ts).
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
// ASCII control characters except tab (\x09), LF (\x0A), and CR (\x0D).
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/** Finds the first attachment part on a message matching `filename`. */
export function findAttachmentPart(payload: GmailPart, filename: string): AttachmentPart | undefined {
	return extractAttachmentParts(payload).find((part) => part.filename === filename);
}

/** Returns true if the attachment is a supported text-based format. */
export function isSupportedTextAttachment(part: Pick<AttachmentPart, "filename" | "mimeType">): boolean {
	const mime = part.mimeType.toLowerCase().split(";")[0].trim();
	if (mime.startsWith("text/") || TEXT_MIME_TYPES.has(mime)) return true;
	const ext = /\.[^./\\]+$/.exec(part.filename.toLowerCase())?.[0];
	return ext !== undefined && TEXT_EXTENSIONS.has(ext);
}

function sizeLimitError(filename: string, maxBytes: number): ToolError {
	const limit = maxBytes >= 1024 * 1024 ? `${Math.floor(maxBytes / (1024 * 1024))} MB` : `${maxBytes} bytes`;
	const label = filename ? `Attachment "${filename}"` : "Attachment";
	return new ToolError("INVALID_INPUT", `${label} exceeds the ${limit} size limit.`);
}

/**
 * Fetches and base64url-decodes the raw bytes of a Gmail attachment part,
 * either from inline `part.data` or via `messages/{messageId}/attachments/{attachmentId}`.
 * Enforces `maxBytes` both before and after fetching.
 */
export async function fetchAttachmentBytes(
	gmail: GmailClient,
	messageId: string,
	part: AttachmentPart,
	maxBytes = MAX_ATTACHMENT_BYTES,
): Promise<Uint8Array> {
	if (part.size > maxBytes) {
		throw sizeLimitError(part.filename, maxBytes);
	}

	if (part.data !== undefined) {
		const bytes = decodeBase64Url(part.data);
		if (bytes.byteLength > maxBytes) {
			throw sizeLimitError(part.filename, maxBytes);
		}
		return bytes;
	}

	if (part.attachmentId) {
		if (!/^[A-Za-z0-9_-]+$/.test(part.attachmentId)) {
			throw new ToolError("INVALID_INPUT", "Invalid Gmail attachment ID.");
		}
		const response = await gmail.get<{ size?: number; data?: string }>(
			`messages/${messageId}/attachments/${part.attachmentId}`,
		);
		if (response.size !== undefined && response.size > maxBytes) {
			throw sizeLimitError(part.filename, maxBytes);
		}
		if (!response.data) {
			return new Uint8Array();
		}
		const bytes = decodeBase64Url(response.data);
		if (bytes.byteLength > maxBytes) {
			throw sizeLimitError(part.filename, maxBytes);
		}
		return bytes;
	}

	return new Uint8Array();
}

/** Strips control and invisible Unicode characters and normalizes line endings. */
export function sanitizeAttachmentText(raw: string): string {
	return raw.replace(INVISIBLE, "").replace(CONTROL_CHARS, "").replace(/\r\n?/g, "\n");
}

/** Decodes, sanitizes, and truncates raw bytes of a text attachment. */
export function extractTextAttachment(
	bytes: Uint8Array,
	contentType: string | undefined,
	maxChars = DEFAULT_ATTACHMENT_MAX_CHARS,
): { text: string; truncated: boolean } {
	const decoded = decodeTextBytes(bytes, contentType);
	const cleaned = sanitizeAttachmentText(decoded);
	const truncated = cleaned.length > maxChars;
	return { text: truncate(cleaned, maxChars), truncated };
}
