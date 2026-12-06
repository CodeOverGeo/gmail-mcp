import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	fetchDriveAttachments,
	JSON_UPLOAD_MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENTS,
	MAX_TOTAL_ATTACHMENT_BYTES,
} from "../src/drive";
import { GmailClient } from "../src/gmail-client";
import { saveLinkedAccount } from "../src/token-store";
import { type FakeGmail, installFakeGmail } from "./fake-gmail";

describe("fetchDriveAttachments", () => {
	let gmail: FakeGmail;
	let client: GmailClient;

	beforeEach(async () => {
		await saveLinkedAccount(env, "personal", {
			refresh_token: "refresh-personal",
			email: "alex.personal@example.com",
			scopes: ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/drive.readonly"],
			linked_at: "2026-10-23T12:00:00.000Z",
		});
		gmail = installFakeGmail();
		client = new GmailClient(env, "personal", { tool: "test", log: () => {}, sleep: async () => {} });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("enforces combined attachment count with initialCount before making Drive requests", async () => {
		await expect(
			fetchDriveAttachments(client, ["f1", "f2"], { initialCount: MAX_ATTACHMENTS - 1 }),
		).rejects.toMatchObject({ code: "INVALID_INPUT" });
		expect(gmail.driveRequests).toHaveLength(0);
	});

	it("enforces combined declared size with initialBytes before downloading bytes", async () => {
		gmail.driveFiles.set("f1", {
			name: "file.bin",
			mimeType: "application/octet-stream",
			bytes: new Uint8Array(10),
			size: "100",
		});

		await expect(
			fetchDriveAttachments(client, ["f1"], { initialBytes: MAX_TOTAL_ATTACHMENT_BYTES - 50 }),
		).rejects.toMatchObject({ code: "INVALID_INPUT" });
		// Only metadata request was made; media download was skipped.
		expect(gmail.driveRequests).toHaveLength(1);
		expect(gmail.driveRequests[0].params.get("alt")).toBeNull();
	});

	it("enforces combined actual downloaded size with initialBytes when declared size is understated", async () => {
		gmail.driveFiles.set("f1", {
			name: "sneaky.bin",
			mimeType: "application/octet-stream",
			bytes: new Uint8Array(100).fill(65),
			size: "10",
		});

		await expect(
			fetchDriveAttachments(client, ["f1"], { initialBytes: MAX_TOTAL_ATTACHMENT_BYTES - 50 }),
		).rejects.toMatchObject({ code: "INVALID_INPUT" });
	});

	it("allows attachments up to 15 MB total and exports a safe JSON upload threshold", async () => {
		expect(MAX_TOTAL_ATTACHMENT_BYTES).toBe(15 * 1024 * 1024);
		expect(JSON_UPLOAD_MAX_ATTACHMENT_BYTES).toBe(2 * 1024 * 1024);

		const bytes = new Uint8Array(6 * 1024 * 1024).fill(0x25);
		gmail.driveFiles.set("six-mb", {
			name: "large-scan.pdf",
			mimeType: "application/pdf",
			bytes,
		});

		const fetched = await fetchDriveAttachments(client, ["six-mb"]);
		expect(fetched).toHaveLength(1);
		expect(fetched[0].bytes.byteLength).toBe(6 * 1024 * 1024);
	});
});
