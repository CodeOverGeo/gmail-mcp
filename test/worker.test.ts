import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { fakeIdToken } from "./helpers";

const BASE = "https://mcp.example.com";

function fetchWorker(path: string, init?: RequestInit) {
	return worker.fetch(new Request(`${BASE}${path}`, init), env, createExecutionContext());
}

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

afterEach(() => {
	vi.restoreAllMocks();
});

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

	it("handles an authenticated POST /mcp request end to end through apiHandler.fetch", async () => {
		const redirectUri = "https://claude.ai/api/mcp/auth_callback";

		// 1. Dynamic client registration
		const registerResp = await fetchWorker("/register", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Test MCP Client",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
		});
		expect(registerResp.status).toBe(201);
		const { client_id: clientId } = (await registerResp.json()) as { client_id: string };

		// 2. GET /authorize (renders approval dialog with CSRF token and state)
		const codeVerifier = "test-pkce-verifier-string-that-is-at-least-43-characters-long";
		const codeChallenge = await pkceChallenge(codeVerifier);
		const authorizeUrl = `/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=client-state&code_challenge=${codeChallenge}&code_challenge_method=S256`;
		const getAuthResp = await fetchWorker(authorizeUrl);
		expect(getAuthResp.status).toBe(200);
		const html = await getAuthResp.text();
		const csrfToken = html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1];
		const encodedState = html.match(/name="state"\s+value="([^"]+)"/)?.[1];
		const csrfCookie = getAuthResp.headers.get("set-cookie")?.split(";")[0];
		expect(csrfToken).toBeTruthy();
		expect(encodedState).toBeTruthy();
		expect(csrfCookie).toBeTruthy();

		// 3. POST /authorize (approves client and redirects to Google)
		const form = new FormData();
		form.set("csrf_token", csrfToken!);
		form.set("state", encodedState!);
		const postAuthResp = await fetchWorker("/authorize", {
			method: "POST",
			body: form,
			headers: { Cookie: csrfCookie! },
		});
		expect(postAuthResp.status).toBe(302);
		const googleState = new URL(postAuthResp.headers.get("location")!).searchParams.get("state")!;
		const consentedCookie = postAuthResp.headers
			.getSetCookie()
			.find((c) => c.startsWith("__Host-CONSENTED_STATE="))
			?.split(";")[0];
		expect(consentedCookie).toBeTruthy();

		// 4. GET /callback (exchanges Google code and redirects back to client with MCP auth code)
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new Request(input).url;
			if (url === "https://oauth2.googleapis.com/token") {
				return Response.json({
					access_token: "ya29.login",
					id_token: fakeIdToken({ email: "alex.personal@example.com" }),
					expires_in: 3599,
				});
			}
			throw new Error(`unexpected fetch: ${url}`);
		});
		const callbackResp = await fetchWorker(`/callback?state=${encodeURIComponent(googleState)}&code=google-code`, {
			headers: { Cookie: consentedCookie! },
		});
		expect(callbackResp.status).toBe(302);
		const authCode = new URL(callbackResp.headers.get("location")!).searchParams.get("code")!;
		expect(authCode).toBeTruthy();

		// 5. POST /token (exchanges MCP auth code for a Bearer access token)
		const tokenResp = await fetchWorker("/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: authCode,
				redirect_uri: redirectUri,
				client_id: clientId,
				code_verifier: codeVerifier,
			}).toString(),
		});
		expect(tokenResp.status).toBe(200);
		const { access_token: accessToken } = (await tokenResp.json()) as { access_token: string };
		expect(accessToken).toBeTruthy();

		// 6. Authenticated POST /mcp routed through OAuthProvider -> apiHandler.fetch
		const mcpResp = await fetchWorker("/mcp", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(mcpResp.status).toBe(200);
		const body = await mcpResp.text();
		expect(body).toContain("list_accounts");
		expect(body).toContain("search_threads");
	});
});
