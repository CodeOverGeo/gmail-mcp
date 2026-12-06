import { describe, expect, it } from "vitest";
import { decodeBase64Url, decodeTextBytes, extractAttachmentParts, extractMessage, type GmailPart } from "../src/message";

function b64url(bytes: Uint8Array | string): string {
	const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
	return btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function part(mimeType: string, data: string, extra: Partial<GmailPart> = {}): GmailPart {
	return { mimeType, filename: "", headers: [], body: { size: data.length, data: b64url(data) }, ...extra };
}

describe("extractMessage", () => {
	it("reads a single-part plain message", () => {
		expect(extractMessage(part("text/plain", "Olá, tudo bem? 😀"))).toEqual({
			text: "Olá, tudo bem? 😀",
			html: undefined,
			attachments: [],
		});
	});

	it("finds both alternatives inside multipart/mixed", () => {
		const payload: GmailPart = {
			mimeType: "multipart/mixed",
			filename: "",
			body: { size: 0 },
			parts: [
				{
					mimeType: "multipart/alternative",
					filename: "",
					body: { size: 0 },
					parts: [part("text/plain", "plain body"), part("text/html", "<p>html body</p>")],
				},
				{
					mimeType: "application/pdf",
					filename: "exam-results.pdf",
					body: { size: 48213, attachmentId: "ANGjdJ8" },
				},
			],
		};
		expect(extractMessage(payload)).toEqual({
			text: "plain body",
			html: "<p>html body</p>",
			attachments: [{ filename: "exam-results.pdf", mime_type: "application/pdf", size: 48213 }],
		});
	});

	it("does not treat a text attachment as the body", () => {
		const payload: GmailPart = {
			mimeType: "multipart/mixed",
			filename: "",
			body: { size: 0 },
			parts: [
				part("text/html", "<p>the body</p>"),
				part("text/plain", "attached notes", { filename: "notes.txt" }),
				part("text/plain", "inline-disposition attachment", {
					headers: [{ name: "Content-Disposition", value: 'attachment; filename="x.txt"' }],
				}),
			],
		};
		const out = extractMessage(payload);
		expect(out.text).toBeUndefined();
		expect(out.html).toBe("<p>the body</p>");
		expect(out.attachments.map((a) => a.filename)).toEqual(["notes.txt", ""]);
	});

	it("decodes the declared charset", () => {
		const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
		const payload: GmailPart = {
			mimeType: "text/plain",
			filename: "",
			headers: [{ name: "Content-Type", value: 'text/plain; charset="ISO-8859-1"' }],
			body: { size: 4, data: b64url(latin1) },
		};
		expect(extractMessage(payload).text).toBe("café");
	});

	it("falls back to UTF-8 for an unknown charset", () => {
		const payload = part("text/plain", "hello", {
			headers: [{ name: "Content-Type", value: "text/plain; charset=x-made-up" }],
		});
		expect(extractMessage(payload).text).toBe("hello");
	});

	it("handles a payload with no body data", () => {
		expect(extractMessage({ mimeType: "text/plain", filename: "", body: { size: 0 } })).toEqual({
			text: undefined,
			html: undefined,
			attachments: [],
		});
	});
});

describe("extractAttachmentParts", () => {
	it("walks nested MIME parts and preserves attachmentId, inline data, and Content-Type", () => {
		const inlineData = b64url("hello world");
		const payload: GmailPart = {
			mimeType: "multipart/mixed",
			parts: [
				{
					mimeType: "multipart/alternative",
					parts: [part("text/plain", "body")],
				},
				{
					mimeType: "TEXT/CSV",
					filename: "report.csv",
					headers: [{ name: "Content-Type", value: 'text/csv; charset="ISO-8859-1"' }],
					body: { size: 120, attachmentId: "ATT_1" },
				},
				{
					mimeType: "text/plain",
					filename: "notes.txt",
					body: { size: 11, data: inlineData },
				},
			],
		};

		expect(extractAttachmentParts(payload)).toEqual([
			{
				filename: "report.csv",
				mimeType: "text/csv",
				size: 120,
				attachmentId: "ATT_1",
				contentType: 'text/csv; charset="ISO-8859-1"',
			},
			{
				filename: "notes.txt",
				mimeType: "text/plain",
				size: 11,
				data: inlineData,
			},
		]);
	});

	it("returns an empty array when there are no attachments", () => {
		expect(extractAttachmentParts(part("text/plain", "just a body"))).toEqual([]);
	});
});

describe("decodeBase64Url and decodeTextBytes", () => {
	it("decodes base64url bytes and respects declared charset with UTF-8 fallback", () => {
		const utf8Bytes = decodeBase64Url(b64url("Olá 😀"));
		expect(decodeTextBytes(utf8Bytes, "text/plain; charset=utf-8")).toBe("Olá 😀");

		const latin1Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
		expect(decodeTextBytes(latin1Bytes, 'text/plain; charset="ISO-8859-1"')).toBe("café");
		expect(decodeTextBytes(utf8Bytes, "text/plain; charset=unknown-charset")).toBe("Olá 😀");
	});
});
