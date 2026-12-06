/**
 * Fetches Google Drive files for draft attachments using the linked account's
 * OAuth token (`drive.readonly`). Regular files are downloaded directly; native
 * Google Workspace files (Docs, Sheets, Slides, Drawings) are exported as PDF.
 */
import type { DraftAttachment } from "./draft";
import { ToolError } from "./errors";
import type { GmailClient } from "./gmail-client";

export const MAX_ATTACHMENTS = 10;
export const MAX_TOTAL_ATTACHMENT_BYTES = 15 * 1024 * 1024;
/**
 * Maximum total raw attachment size sent via the JSON `POST/PUT drafts` endpoint.
 * Inside JSON, attachments are base64-encoded in MIME (~1.37x) and then the entire
 * RFC 2822 message is base64url-encoded again (~1.33x), for ~1.825x total expansion.
 * Capping JSON drafts at 2 MB raw (~3.65 MB JSON plus body) stays comfortably below
 * Gmail's 5 MB JSON payload limit; larger drafts switch to `uploadType=multipart`.
 */
export const JSON_UPLOAD_MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;

export type FetchedDriveAttachment = DraftAttachment & {
	fileId: string;
};

type DriveFileMetadata = {
	id: string;
	name?: string;
	mimeType?: string;
	size?: string;
};

const WORKSPACE_EXPORT_MIME: Record<string, { mimeType: string; ext: string }> = {
	"application/vnd.google-apps.document": { mimeType: "application/pdf", ext: ".pdf" },
	"application/vnd.google-apps.spreadsheet": { mimeType: "application/pdf", ext: ".pdf" },
	"application/vnd.google-apps.presentation": { mimeType: "application/pdf", ext: ".pdf" },
	"application/vnd.google-apps.drawing": { mimeType: "application/pdf", ext: ".pdf" },
};

const MIME_EXTENSIONS: Record<string, string> = {
	"application/pdf": ".pdf",
	"image/jpeg": ".jpg",
	"image/png": ".png",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"text/plain": ".txt",
	"text/csv": ".csv",
	"text/markdown": ".md",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

/** Ensures the attachment filename has an extension when the MIME type has a common one. */
export function normalizeFilename(name: string, mimeType: string): string {
	const cleaned = name.replace(/[\r\n\0/\\]+/g, " ").trim() || "attachment";
	const ext = MIME_EXTENSIONS[mimeType.toLowerCase()];
	if (ext && !cleaned.toLowerCase().endsWith(ext) && !/\.[A-Za-z0-9]{1,8}$/.test(cleaned)) {
		return `${cleaned}${ext}`;
	}
	return cleaned;
}

export type FetchDriveAttachmentsOptions = {
	initialCount?: number;
	initialBytes?: number;
};

export async function fetchDriveAttachments(
	gmail: GmailClient,
	fileIds: string[],
	options: FetchDriveAttachmentsOptions = {},
): Promise<FetchedDriveAttachment[]> {
	if (fileIds.length === 0) return [];
	const initialCount = options.initialCount ?? 0;
	const initialBytes = options.initialBytes ?? 0;
	if (initialCount + fileIds.length > MAX_ATTACHMENTS) {
		throw new ToolError("INVALID_INPUT", `At most ${MAX_ATTACHMENTS} attachments are allowed per draft.`);
	}
	if (initialBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
		throw new ToolError(
			"INVALID_INPUT",
			`Total attachment size exceeds the ${Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`,
		);
	}

	const attachments: FetchedDriveAttachment[] = [];
	let totalBytes = initialBytes;

	for (const fileId of fileIds) {
		const meta = await gmail.driveGetJson<DriveFileMetadata>(`files/${fileId}`, {
			fields: "id,name,mimeType,size",
			supportsAllDrives: true,
		});
		const rawMime = meta.mimeType ?? "application/octet-stream";

		if (rawMime === "application/vnd.google-apps.folder") {
			throw new ToolError("INVALID_INPUT", "Cannot attach a Google Drive folder to a draft.");
		}

		const workspaceExport = WORKSPACE_EXPORT_MIME[rawMime];
		if (rawMime.startsWith("application/vnd.google-apps.") && !workspaceExport) {
			throw new ToolError("INVALID_INPUT", `Unsupported Google Workspace file type for attachment: ${rawMime}.`);
		}

		const declaredSize = meta.size !== undefined ? Number(meta.size) : undefined;
		if (declaredSize !== undefined && Number.isFinite(declaredSize) && totalBytes + declaredSize > MAX_TOTAL_ATTACHMENT_BYTES) {
			throw new ToolError(
				"INVALID_INPUT",
				`Total attachment size exceeds the ${Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`,
			);
		}

		const bytes = workspaceExport
			? await gmail.driveGetBytes(`files/${fileId}/export`, { mimeType: workspaceExport.mimeType })
			: await gmail.driveGetBytes(`files/${fileId}`, { alt: "media", supportsAllDrives: true });

		totalBytes += bytes.byteLength;
		if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
			throw new ToolError(
				"INVALID_INPUT",
				`Total attachment size exceeds the ${Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`,
			);
		}

		const mimeType = workspaceExport ? workspaceExport.mimeType : rawMime;
		const filename = normalizeFilename(meta.name ?? fileId, mimeType);
		attachments.push({ fileId, filename, mimeType, bytes });
	}

	return attachments;
}
