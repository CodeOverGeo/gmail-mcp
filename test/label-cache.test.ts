import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GmailClient } from "../src/gmail-client";
import { getLabels } from "../src/label-cache";
import { saveLinkedAccount } from "../src/token-store";

const labelsResponse = {
	labels: [
		{ id: "INBOX", name: "INBOX", type: "system", messagesTotal: 10 },
		{ id: "Label_1", name: "Jobs", type: "user" },
	],
};

let gmailCalls: number;

function client() {
	return new GmailClient(env, "personal", { tool: "test", log: () => {} });
}

beforeEach(async () => {
	gmailCalls = 0;
	await env.TOKENS_KV.delete("gmail-labels:personal");
	await saveLinkedAccount(env, "personal", {
		refresh_token: "r",
		email: "alex.personal@example.com",
		scopes: [],
		linked_at: "2026-10-23T00:00:00.000Z",
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = new Request(input).url;
		if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "a", expires_in: 3599 });
		if (url === "https://gmail.googleapis.com/gmail/v1/users/me/labels") {
			gmailCalls++;
			return Response.json(labelsResponse);
		}
		throw new Error(`unexpected fetch: ${url}`);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("getLabels", () => {
	it("returns id, name and type for each label", async () => {
		expect(await getLabels(client(), env, "personal")).toEqual([
			{ id: "INBOX", name: "INBOX", type: "system" },
			{ id: "Label_1", name: "Jobs", type: "user" },
		]);
	});

	it("caches labels encrypted in KV per account", async () => {
		await getLabels(client(), env, "personal");
		await getLabels(client(), env, "personal");
		expect(gmailCalls).toBe(1);
		const raw = await env.TOKENS_KV.get("gmail-labels:personal");
		expect(raw).not.toBeNull();
		expect(raw).not.toContain("Jobs");
	});

	it("bypasses and refreshes the cache when asked", async () => {
		await getLabels(client(), env, "personal");
		await getLabels(client(), env, "personal", { fresh: true });
		expect(gmailCalls).toBe(2);
	});
});
