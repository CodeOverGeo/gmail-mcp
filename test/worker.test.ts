import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "https://mcp.example.com";

function fetchWorker(path: string, init?: RequestInit) {
	return worker.fetch(new Request(`${BASE}${path}`, init), env, createExecutionContext());
}

describe("worker routing", () => {
	it("requires an OAuth token for /mcp", async () => {
		const response = await fetchWorker("/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(response.status).toBe(401);
	});

	it("serves the link flow without a token", async () => {
		const response = await fetchWorker("/link/personal");
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toMatch(/^https:\/\/accounts\.google\.com\//);
	});

	it("serves a public homepage that links to the privacy policy", async () => {
		const response = await fetchWorker("/");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toMatch(/^text\/html/);
		const html = await response.text();
		expect(html).toContain('href="/privacy"');
		expect(html).toMatch(/Gmail/);
	});

	it("serves a privacy policy with Google's Limited Use statement", async () => {
		const response = await fetchWorker("/privacy");
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toMatch(/Limited Use/);
		expect(html).toContain("https://developers.google.com/terms/api-services-user-data-policy");
		expect(html).toContain("https://myaccount.google.com/permissions");
		expect(html).toMatch(/never sends/i);
	});

	it("still returns 404 for unknown paths", async () => {
		expect((await fetchWorker("/nope")).status).toBe(404);
	});

	it("publishes OAuth metadata for Claude's connector", async () => {
		const response = await fetchWorker("/.well-known/oauth-authorization-server");
		expect(response.status).toBe(200);
		const metadata = (await response.json()) as { authorization_endpoint: string; token_endpoint: string };
		expect(metadata.authorization_endpoint).toBe(`${BASE}/authorize`);
		expect(metadata.token_endpoint).toBe(`${BASE}/token`);
	});
});
