import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleHandler } from "../src/google-handler";
import { bindStateToSession, createOAuthState, generateCSRFProtection } from "../src/workers-oauth-utils";
import { fakeIdToken } from "./helpers";

const BASE = "https://mcp.example.com";
const oauthReqInfo = {
	responseType: "code",
	clientId: "claude-client",
	redirectUri: "https://claude.ai/api/mcp/auth_callback",
	scope: [],
	state: "client-state",
};

function fakeProvider() {
	return {
		parseAuthRequest: vi.fn(async () => oauthReqInfo),
		lookupClient: vi.fn(async () => ({ clientId: "claude-client", clientName: "Claude", redirectUris: [] })),
		completeAuthorization: vi.fn(async (_options: { userId: string; props: object }) => ({
			redirectTo: "https://claude.ai/api/mcp/auth_callback?code=x",
		})),
	};
}

/** Answers Google's token endpoint with an ID token; any other upstream call fails the test. */
function mockGoogleToken(idTokenClaims: Record<string, unknown>) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = new Request(input).url;
		if (url === "https://oauth2.googleapis.com/token") {
			return Response.json({ access_token: "ya29.login", id_token: fakeIdToken(idTokenClaims), expires_in: 3599 });
		}
		throw new Error(`unexpected fetch: ${url}`);
	});
}

async function callback(idTokenClaims: Record<string, unknown>) {
	const { stateToken } = await createOAuthState(oauthReqInfo, env.OAUTH_KV);
	const { setCookie } = await bindStateToSession(stateToken);
	const fetchSpy = mockGoogleToken(idTokenClaims);
	const provider = fakeProvider();

	const response = await GoogleHandler.fetch(
		new Request(`${BASE}/callback?state=${stateToken}&code=auth-code`, {
			headers: { Cookie: setCookie.split(";")[0] },
		}),
		{ ...env, OAUTH_PROVIDER: provider },
	);
	return { response, provider, fetchSpy };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("login callback", () => {
	it("completes authorization for an allowlisted, verified email", async () => {
		const { response, provider } = await callback({ email: "alex.work@example.com" });
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://claude.ai/api/mcp/auth_callback?code=x");
		expect(provider.completeAuthorization).toHaveBeenCalledOnce();
		expect(provider.completeAuthorization.mock.calls[0][0]).toMatchObject({
			userId: "1234567890",
			props: { email: "alex.work@example.com" },
		});
	});

	it("does not put the Google access token into the MCP token props", async () => {
		const { provider } = await callback({});
		const { props } = provider.completeAuthorization.mock.calls[0][0];
		expect(JSON.stringify(props)).not.toContain("ya29");
	});

	it("matches the allowlist case-insensitively", async () => {
		const { response } = await callback({ email: "Alex.Personal@Example.COM" });
		expect(response.status).toBe(302);
	});

	it.each([
		["an unlisted email", { email: "stranger@gmail.com" }],
		["an unverified email", { email_verified: false }],
		["a token for another client", { aud: "other.apps.googleusercontent.com" }],
	])("returns a generic 403 for %s", async (_, claims) => {
		const { response, provider } = await callback(claims);
		expect(response.status).toBe(403);
		const body = await response.text();
		expect(body).not.toMatch(/alex\.personal|alex\.work|allow/i);
		expect(provider.completeAuthorization).not.toHaveBeenCalled();
	});

	it("rejects a reused state", async () => {
		const { stateToken } = await createOAuthState(oauthReqInfo, env.OAUTH_KV);
		const { setCookie } = await bindStateToSession(stateToken);
		mockGoogleToken({});
		const request = () =>
			new Request(`${BASE}/callback?state=${stateToken}&code=auth-code`, { headers: { Cookie: setCookie.split(";")[0] } });

		const first = await GoogleHandler.fetch(request(), { ...env, OAUTH_PROVIDER: fakeProvider() });
		const second = await GoogleHandler.fetch(request(), { ...env, OAUTH_PROVIDER: fakeProvider() });
		expect(first.status).toBe(302);
		expect(second.status).toBe(400);
	});
});

describe("login redirect", () => {
	it("asks Google for openid email only", async () => {
		const { token, setCookie } = generateCSRFProtection();
		const form = new FormData();
		form.set("csrf_token", token);
		form.set("state", btoa(JSON.stringify({ oauthReqInfo })));

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/authorize`, { method: "POST", body: form, headers: { Cookie: setCookie.split(";")[0] } }),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);

		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("location")!);
		expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(location.searchParams.get("scope")).toBe("openid email");
		expect(location.searchParams.get("redirect_uri")).toBe(`${BASE}/callback`);
		expect(location.searchParams.has("hd")).toBe(false);
	});
});
