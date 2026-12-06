import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	extractTextAttachment,
	fetchAttachmentBytes,
	findAttachmentPart,
	isSupportedTextAttachment,
	MAX_ATTACHMENT_BYTES,
	sanitizeAttachmentText,
} from "../src/attachment";
import { ToolError } from "../src/errors";
import type { GmailPart } from "../src/gmail";
import { GmailClient } from "../src/gmail-client";
import { saveLinkedAccount } from "../src/token-store";
import { b64url, b64urlBytes, type FakeGmail, installFakeGmail } from "./fake-gmail";

describe("isSupportedTextAttachment", () => {
	it.each([
		{ filename: "notes.txt", mimeType: "text/plain" },
		{ filename: "data.csv", mimeType: "text/csv" },
		{ filename: "README.md", mimeType: "application/octet-stream" },
		{ filename: "doc.markdown", mimeType: "application/octet-stream" },
		{ filename: "config.json", mimeType: "application/json" },
		{ filename: "feed.xml", mimeType: "application/xml" },
		{ filename: "deploy.yaml", mimeType: "application/octet-stream" },
		{ filename: "deploy.yml", mimeType: "application/octet-stream" },
		{ filename: "server.log", mimeType: "application/octet-stream" },
		{ filename: "table.tsv", mimeType: "application/octet-stream" },
		{ filename: "no-extension", mimeType: "text/plain" },
		{ filename: "raw-json", mimeType: "application/json" },
	])("allows text attachment $filename ($mimeType)", (part) => {
		expect(isSupportedTextAttachment(part)).toBe(true);
	});

	it.each([
		{ filename: "exam.pdf", mimeType: "application/pdf" },
		{ filename: "photo.png", mimeType: "image/png" },
		{ filename: "photo.jpg", mimeType: "image/jpeg" },
		{ filename: "archive.zip", mimeType: "application/zip" },
		{ filename: "sheet.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
		{ filename: "blob.bin", mimeType: "application/octet-stream" },
	])("rejects binary attachment $filename ($mimeType)", (part) => {
		expect(isSupportedTextAttachment(part)).toBe(false);
	});
});

describe("findAttachmentPart", () => {
	it("finds an attachment by exact filename across nested parts", () => {
		const payload: GmailPart = {
			mimeType: "multipart/mixed",
			parts: [
				{ mimeType: "text/plain", filename: "", body: { size: 5, data: b64url("hello") } },
				{ mimeType: "text/csv", filename: "a.csv", body: { size: 10, attachmentId: "att-1" } },
				{ mimeType: "text/plain", filename: "b.txt", body: { size: 20, attachmentId: "att-2" } },
			],
		};

		expect(findAttachmentPart(payload, "b.txt")).toEqual({
			filename: "b.txt",
			mimeType: "text/plain",
			size: 20,
			attachmentId: "att-2",
		});
		expect(findAttachmentPart(payload, "missing.txt")).toBeUndefined();
	});
});

describe("sanitizeAttachmentText and extractTextAttachment", () => {
	it("strips invisible Unicode and ASCII control characters while preserving tabs and newlines", () => {
		const raw = "col1\tcol2\r\nval1\u200B\u202E\x00\x07\tval2\rval3\uFEFF";
		expect(sanitizeAttachmentText(raw)).toBe("col1\tcol2\nval1\tval2\nval3");
	});

	it("decodes charset and truncates with truncated flag", () => {
		const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café"
		expect(extractTextAttachment(latin1, 'text/plain; charset="ISO-8859-1"', 100)).toEqual({
			text: "café",
			truncated: false,
		});

		const longText = new TextEncoder().encode("a".repeat(250));
		const result = extractTextAttachment(longText, "text/plain; charset=utf-8", 100);
		expect(result.truncated).toBe(true);
		expect(result.text).toBe(`${"a".repeat(100)}\n[truncated 150 chars]`);
	});
});

describe("fetchAttachmentBytes", () => {
	let gmail: FakeGmail;
	let client: GmailClient;

	beforeEach(async () => {
		await saveLinkedAccount(env, "personal", {
			refresh_token: "refresh-personal",
			email: "alex.personal@example.com",
			scopes: ["https://www.googleapis.com/auth/gmail.modify"],
			linked_at: "2026-10-23T12:00:00.000Z",
		});
		gmail = installFakeGmail();
		client = new GmailClient(env, "personal", { tool: "test", log: () => {}, sleep: async () => {} });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("decodes inline attachment data without calling the attachments endpoint", async () => {
		const bytes = await fetchAttachmentBytes(client, "m1", {
			filename: "inline.txt",
			mimeType: "text/plain",
			size: 5,
			data: b64url("hello"),
		});
		expect(new TextDecoder().decode(bytes)).toBe("hello");
		expect(gmail.requests).toHaveLength(0);
	});

	it("fetches external attachment bytes via messages/{id}/attachments/{attachmentId}", async () => {
		gmail.attachments.set("m1/att-1", { data: b64url("csv,data\n1,2") });

		const bytes = await fetchAttachmentBytes(client, "m1", {
			filename: "data.csv",
			mimeType: "text/csv",
			size: 12,
			attachmentId: "att-1",
		});
		expect(new TextDecoder().decode(bytes)).toBe("csv,data\n1,2");
		expect(gmail.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET messages/m1/attachments/att-1"]);
	});

	it("enforces the size limit before fetching", async () => {
		await expect(
			fetchAttachmentBytes(client, "m1", {
				filename: "huge.txt",
				mimeType: "text/plain",
				size: MAX_ATTACHMENT_BYTES + 1,
				attachmentId: "att-big",
			}),
		).rejects.toThrow(ToolError);
		expect(gmail.requests).toHaveLength(0);
	});

	it("enforces the size limit after fetching when part.size was understated", async () => {
		const overLimit = new Uint8Array(100).fill(65);
		gmail.attachments.set("m1/att-sneaky", { data: b64urlBytes(overLimit), size: 100 });

		await expect(
			fetchAttachmentBytes(
				client,
				"m1",
				{
					filename: "sneaky.txt",
					mimeType: "text/plain",
					size: 10,
					attachmentId: "att-sneaky",
				},
				50,
			),
		).rejects.toMatchObject({ code: "INVALID_INPUT" });
	});
});
