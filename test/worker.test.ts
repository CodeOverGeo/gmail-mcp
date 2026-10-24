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

	it("publishes OAuth metadata for Claude's connector", async () => {
		const response = await fetchWorker("/.well-known/oauth-authorization-server");
		expect(response.status).toBe(200);
		const metadata = (await response.json()) as { authorization_endpoint: string; token_endpoint: string };
		expect(metadata.authorization_endpoint).toBe(`${BASE}/authorize`);
		expect(metadata.token_endpoint).toBe(`${BASE}/token`);
	});
});
