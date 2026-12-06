import { describe, expect, it } from "vitest";
import { buildDraft, buildUpdatedDraft, replySubject } from "../src/draft";
import { ToolError } from "../src/errors";
import type { GmailMessage } from "../src/gmail";

function lastMessage(headers: Record<string, string>): GmailMessage {
	return {
		id: "m2",
		threadId: "thread-1",
		payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
	};
}

/** Decodes a base64url `raw` draft into headers and a UTF-8 body. */
function parse(raw: string) {
	expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
	const message = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
	expect(message.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
	const [head, body] = message.split("\r\n\r\n");
	const headers = new Map<string, string>();
	for (const line of head.replace(/\r\n[ \t]/g, " ").split("\r\n")) {
		const i = line.indexOf(":");
		headers.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim());
	}
	const bytes = Uint8Array.from(atob(body.replace(/\r\n/g, "")), (c) => c.charCodeAt(0));
	return { headers, body: new TextDecoder().decode(bytes) };
}

const parent = {
	From: "Dr. Silva <silva@clinic.example>",
	Subject: "Appointment on Friday",
	"Message-ID": "<abc@clinic.example>",
};

describe("replySubject", () => {
	it.each([
		["Appointment", "Re: Appointment"],
		["Re: Appointment", "Re: Appointment"],
		["RE: Appointment", "RE: Appointment"],
		["re:Appointment", "re:Appointment"],
		["Fwd: Appointment", "Re: Fwd: Appointment"],
		["Regarding Friday", "Re: Regarding Friday"],
		["", "Re:"],
	])("%j → %j", (original, expected) => {
		expect(replySubject(original)).toBe(expected);
	});
});

describe("buildDraft (reply)", () => {
	it("threads the reply with In-Reply-To and References", () => {
		const draft = buildDraft({ body: "Thanks!" }, lastMessage(parent));
		const { headers } = parse(draft.raw);
		expect(draft.threadId).toBe("thread-1");
		expect(headers.get("in-reply-to")).toBe("<abc@clinic.example>");
		expect(headers.get("references")).toBe("<abc@clinic.example>");
		expect(headers.get("subject")).toBe("Re: Appointment on Friday");
	});

	it("extends an existing References chain", () => {
		const draft = buildDraft(
			{ body: "x" },
			lastMessage({ From: parent.From, Subject: parent.Subject, "Message-Id": "<c@x>", References: "<a@x> <b@x>" }),
		);
		const { headers } = parse(draft.raw);
		expect(headers.get("in-reply-to")).toBe("<c@x>");
		expect(headers.get("references")).toBe("<a@x> <b@x> <c@x>");
	});

	it("addresses the reply to Reply-To before From", () => {
		const withReplyTo = buildDraft({ body: "x" }, lastMessage({ ...parent, "Reply-To": "front-desk@clinic.example" }));
		expect(parse(withReplyTo.raw).headers.get("to")).toBe("front-desk@clinic.example");

		const withoutReplyTo = buildDraft({ body: "x" }, lastMessage(parent));
		expect(parse(withoutReplyTo.raw).headers.get("to")).toBe("Dr. Silva <silva@clinic.example>");
	});

	it("lets an explicit to and cc override the defaults", () => {
		const draft = buildDraft(
			{ body: "x", to: "other@example.com", cc: "geo@example.com" },
			lastMessage({ ...parent, "Reply-To": "front-desk@clinic.example" }),
		);
		const { headers } = parse(draft.raw);
		expect(headers.get("to")).toBe("other@example.com");
		expect(headers.get("cc")).toBe("geo@example.com");
	});

	it("falls back to In-Reply-To when References is absent", () => {
		const draft = buildDraft(
			{ body: "x" },
			lastMessage({
				From: parent.From,
				Subject: parent.Subject,
				"Message-ID": "<m2@x>",
				"In-Reply-To": "<m1@x>",
			}),
		);
		const { headers } = parse(draft.raw);
		expect(headers.get("in-reply-to")).toBe("<m2@x>");
		expect(headers.get("references")).toBe("<m1@x> <m2@x>");
	});

	it("omits In-Reply-To and References when the parent has no Message-ID", () => {
		const draft = buildDraft({ body: "x" }, lastMessage({ From: parent.From, Subject: parent.Subject }));
		const { headers } = parse(draft.raw);
		expect(draft.threadId).toBe("thread-1");
		expect(headers.has("in-reply-to")).toBe(false);
		expect(headers.has("references")).toBe(false);
	});
});

describe("buildDraft (new email)", () => {
	it("requires to and subject", () => {
		for (const input of [{ body: "x", subject: "Hi" }, { body: "x", to: "a@example.com" }, { body: "x", to: " ", subject: "Hi" }]) {
			let error: unknown;
			try {
				buildDraft(input);
			} catch (e) {
				error = e;
			}
			expect(error).toBeInstanceOf(ToolError);
			expect((error as ToolError).code).toBe("INVALID_INPUT");
		}
	});

	it("builds a plain-text message with no thread headers", () => {
		const draft = buildDraft({ body: "Hello", to: "a@example.com", subject: "Hi" });
		const { headers, body } = parse(draft.raw);
		expect(draft.threadId).toBeUndefined();
		expect(headers.has("in-reply-to")).toBe(false);
		expect(headers.has("references")).toBe(false);
		expect(headers.get("content-type")).toBe('text/plain; charset="UTF-8"');
		expect(headers.get("mime-version")).toBe("1.0");
		expect(body).toBe("Hello");
	});

	it("includes Cc on a new email when provided", () => {
		const draft = buildDraft({ body: "Hello", to: "a@example.com", cc: "b@example.com", subject: "Hi" });
		const { headers } = parse(draft.raw);
		expect(headers.get("cc")).toBe("b@example.com");
	});
});

describe("buildDraft (encoding)", () => {
	it("encodes non-ASCII subjects and bodies", () => {
		const subject = "Consulta médica — confirmação ✅ ".repeat(3).trim();
		const body = "Olá Dr. Silva,\nObrigado! 😀";
		const draft = buildDraft({ body, to: "a@example.com", subject });
		const parsed = parse(draft.raw);
		const encoded = parsed.headers.get("subject")!;
		expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
		const decoded = encoded
			.split(" ")
			.map((w) => w.match(/^=\?UTF-8\?B\?(.*)\?=$/)![1])
			.map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
		const bytes = new Uint8Array(decoded.reduce((n, b) => n + b.length, 0));
		decoded.reduce((offset, b) => (bytes.set(b, offset), offset + b.length), 0);
		expect(new TextDecoder().decode(bytes)).toBe(subject);
		for (const word of encoded.split(" ")) expect(word.length).toBeLessThanOrEqual(75);
		expect(parsed.body).toBe(body.replace(/\n/g, "\r\n"));
	});

	it("strips line breaks from header values so nothing can be injected", () => {
		const draft = buildDraft({
			body: "x",
			to: "a@example.com\r\nBcc: evil@example.com",
			subject: "Hi\nBcc: evil@example.com",
		});
		const { headers } = parse(draft.raw);
		expect(headers.has("bcc")).toBe(false);
		expect(headers.get("subject")).toBe("Hi Bcc: evil@example.com");
	});
});

describe("buildDraft (attachments)", () => {
	it("builds a multipart/mixed message with base64 attachments", () => {
		const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
		const draft = buildDraft(
			{
				body: "Attached is the prescription.",
				attachments: [{ filename: "Cubby sheet prescription.pdf", mimeType: "application/pdf", bytes: pdfBytes }],
			},
			lastMessage(parent),
		);
		const raw = atob(draft.raw.replace(/-/g, "+").replace(/_/g, "/"));
		expect(draft.threadId).toBe("thread-1");
		const boundaryMatch = raw.match(/Content-Type: multipart\/mixed; boundary="([^"]+)"/);
		expect(boundaryMatch).not.toBeNull();
		const boundary = boundaryMatch![1];
		expect(raw).toContain(`--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"`);
		expect(raw).toContain(
			`--${boundary}\r\nContent-Type: application/pdf; name="Cubby sheet prescription.pdf"\r\nContent-Disposition: attachment; filename="Cubby sheet prescription.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjc=\r\n--${boundary}--`,
		);
	});

	it("sanitizes unsafe MIME types and filenames", () => {
		const draft = buildDraft({
			body: "Hi",
			to: "a@example.com",
			subject: "Test",
			attachments: [{ filename: 'evil"\r\nBcc: x/y.pdf', mimeType: "bad\r\nmime", bytes: new Uint8Array([1, 2, 3]) }],
		});
		const raw = atob(draft.raw.replace(/-/g, "+").replace(/_/g, "/"));
		expect(raw).not.toMatch(/\r\nBcc:/i);
		expect(raw).toContain("Content-Type: application/octet-stream;");
	});
});

describe("buildUpdatedDraft", () => {
	const existingDraft = lastMessage({
		To: "front-desk@clinic.example",
		Cc: "nurse@clinic.example",
		Subject: "Re: Appointment on Friday",
		"In-Reply-To": "<abc@clinic.example>",
		References: "<abc@clinic.example>",
	});

	it("preserves existing headers, threadId, and body when only adding attachments", () => {
		const draft = buildUpdatedDraft(
			{ attachments: [{ filename: "rx.pdf", mimeType: "application/pdf", bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }] },
			existingDraft,
			"Original body text",
		);
		const raw = atob(draft.raw.replace(/-/g, "+").replace(/_/g, "/"));
		expect(draft.threadId).toBe("thread-1");
		expect(raw).toContain("To: front-desk@clinic.example\r\n");
		expect(raw).toContain("Cc: nurse@clinic.example\r\n");
		expect(raw).toContain("Subject: Re: Appointment on Friday\r\n");
		expect(raw).toContain("In-Reply-To: <abc@clinic.example>\r\n");
		expect(raw).toContain("References: <abc@clinic.example>\r\n");
		expect(raw).toContain('filename="rx.pdf"');
	});

	it("allows overriding body, recipients, subject, and clearing Cc", () => {
		const draft = buildUpdatedDraft(
			{ body: "Updated body", to: "other@clinic.example", cc: "", subject: "Updated subject" },
			existingDraft,
			"Original body text",
		);
		const { headers, body } = parse(draft.raw);
		expect(headers.get("to")).toBe("other@clinic.example");
		expect(headers.has("cc")).toBe(false);
		expect(headers.get("subject")).toBe("Updated subject");
		expect(body).toBe("Updated body");
	});
});
