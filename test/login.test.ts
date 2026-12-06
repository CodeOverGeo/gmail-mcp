import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleHandler } from "../src/google-handler";
import { isAllowedLogin } from "../src/login";
import { addApprovedClient, bindStateToSession, createOAuthState, generateCSRFProtection } from "../src/workers-oauth-utils";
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

	it("clears the session binding cookie on success", async () => {
		const { response } = await callback({});
		expect(response.status).toBe(302);
		const setCookie = response.headers.get("set-cookie");
		expect(setCookie).toContain("__Host-CONSENTED_STATE=");
		expect(setCookie).toContain("Max-Age=0");
	});

	it("returns 400 when code is missing", async () => {
		const { stateToken } = await createOAuthState(oauthReqInfo, env.OAUTH_KV);
		const { setCookie } = await bindStateToSession(stateToken);

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/callback?state=${stateToken}`, {
				headers: { Cookie: setCookie.split(";")[0] },
			}),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(response.status).toBe(400);
		expect(await response.text()).toBe("Missing code");
	});

	it("returns 400 when the __Host-CONSENTED_STATE cookie is missing or mismatched", async () => {
		const { stateToken: state1 } = await createOAuthState(oauthReqInfo, env.OAUTH_KV);
		const missingCookieResp = await GoogleHandler.fetch(
			new Request(`${BASE}/callback?state=${state1}&code=auth-code`),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(missingCookieResp.status).toBe(400);

		const { stateToken: state2 } = await createOAuthState(oauthReqInfo, env.OAUTH_KV);
		const { setCookie: wrongCookie } = await bindStateToSession("different-state");
		const mismatchResp = await GoogleHandler.fetch(
			new Request(`${BASE}/callback?state=${state2}&code=auth-code`, {
				headers: { Cookie: wrongCookie.split(";")[0] },
			}),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(mismatchResp.status).toBe(400);
	});

	it("returns 400 when stored oauthReqInfo is missing clientId", async () => {
		const { stateToken } = await createOAuthState({ ...oauthReqInfo, clientId: "" }, env.OAUTH_KV);
		const { setCookie } = await bindStateToSession(stateToken);

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/callback?state=${stateToken}&code=auth-code`, {
				headers: { Cookie: setCookie.split(";")[0] },
			}),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(response.status).toBe(400);
		expect(await response.text()).toBe("Invalid OAuth request data");
	});

	it("returns 502 when upstream Google token exchange fails", async () => {
		const { stateToken } = await createOAuthState(oauthReqInfo, env.OAUTH_KV);
		const { setCookie } = await bindStateToSession(stateToken);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream failure", { status: 500 }));
		const provider = fakeProvider();

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/callback?state=${stateToken}&code=auth-code`, {
				headers: { Cookie: setCookie.split(";")[0] },
			}),
			{ ...env, OAUTH_PROVIDER: provider },
		);
		expect(response.status).toBe(502);
		expect(provider.completeAuthorization).not.toHaveBeenCalled();
	});
});

describe("GET /authorize", () => {
	it("renders the approval dialog with a CSRF cookie for an unapproved client", async () => {
		const provider = fakeProvider();
		const response = await GoogleHandler.fetch(new Request(`${BASE}/authorize`), {
			...env,
			OAUTH_PROVIDER: provider,
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toMatch(/^text\/html/);
		expect(response.headers.get("set-cookie")).toContain("__Host-CSRF_TOKEN=");
		const html = await response.text();
		expect(html).toContain("Claude");
		expect(html).toContain('name="csrf_token"');
		expect(html).toContain('name="state"');
		expect(provider.lookupClient).toHaveBeenCalledWith("claude-client");
	});

	it("skips the approval dialog and redirects to Google for an already-approved client", async () => {
		const approvedCookie = await addApprovedClient(
			new Request(`${BASE}/authorize`),
			oauthReqInfo.clientId,
			env.COOKIE_ENCRYPTION_KEY,
		);
		const provider = fakeProvider();

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/authorize`, {
				headers: { Cookie: approvedCookie.split(";")[0] },
			}),
			{ ...env, OAUTH_PROVIDER: provider },
		);

		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("location")!);
		expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(location.searchParams.get("state")).toBeTruthy();
		expect(response.headers.get("set-cookie")).toContain("__Host-CONSENTED_STATE=");
		expect(provider.lookupClient).not.toHaveBeenCalled();
	});

	it("returns 400 when clientId is missing from the auth request", async () => {
		const provider = fakeProvider();
		provider.parseAuthRequest.mockResolvedValueOnce({ ...oauthReqInfo, clientId: "" });

		const response = await GoogleHandler.fetch(new Request(`${BASE}/authorize`), {
			...env,
			OAUTH_PROVIDER: provider,
		});

		expect(response.status).toBe(400);
		expect(await response.text()).toBe("Invalid request");
	});
});

describe("POST /authorize", () => {
	it("asks Google for openid email only and sets all required cookies", async () => {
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

		const cookies = response.headers.getSetCookie();
		expect(cookies.some((c) => c.startsWith("__Host-APPROVED_CLIENTS="))).toBe(true);
		expect(cookies.some((c) => c.startsWith("__Host-CONSENTED_STATE="))).toBe(true);
		expect(cookies.some((c) => c.startsWith("__Host-CSRF_TOKEN=") && c.includes("Max-Age=0"))).toBe(true);
	});

	it("returns 400 when CSRF token is missing from form data", async () => {
		const { setCookie } = generateCSRFProtection();
		const form = new FormData();
		form.set("state", btoa(JSON.stringify({ oauthReqInfo })));

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/authorize`, { method: "POST", body: form, headers: { Cookie: setCookie.split(";")[0] } }),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(response.status).toBe(400);
	});

	it("returns 400 when CSRF cookie is missing", async () => {
		const form = new FormData();
		form.set("csrf_token", "some-token");
		form.set("state", btoa(JSON.stringify({ oauthReqInfo })));

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/authorize`, { method: "POST", body: form }),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(response.status).toBe(400);
	});

	it("returns 400 when CSRF token mismatches cookie", async () => {
		const { setCookie } = generateCSRFProtection();
		const form = new FormData();
		form.set("csrf_token", "wrong-token");
		form.set("state", btoa(JSON.stringify({ oauthReqInfo })));

		const response = await GoogleHandler.fetch(
			new Request(`${BASE}/authorize`, { method: "POST", body: form, headers: { Cookie: setCookie.split(";")[0] } }),
			{ ...env, OAUTH_PROVIDER: fakeProvider() },
		);
		expect(response.status).toBe(400);
	});

	it("returns 400 when state is missing, malformed, or missing clientId", async () => {
		const postWithState = async (stateValue?: string) => {
			const { token, setCookie } = generateCSRFProtection();
			const form = new FormData();
			form.set("csrf_token", token);
			if (stateValue !== undefined) form.set("state", stateValue);
			return GoogleHandler.fetch(
				new Request(`${BASE}/authorize`, { method: "POST", body: form, headers: { Cookie: setCookie.split(";")[0] } }),
				{ ...env, OAUTH_PROVIDER: fakeProvider() },
			);
		};

		expect((await postWithState(undefined)).status).toBe(400);
		expect((await postWithState("!!!not-base64!!!")).status).toBe(400);
		expect((await postWithState(btoa("{not-json"))).status).toBe(400);
		expect((await postWithState(btoa(JSON.stringify({ oauthReqInfo: { ...oauthReqInfo, clientId: "" } })))).status).toBe(
			400,
		);
	});
});

describe("isAllowedLogin", () => {
	it("rejects all emails when the allowlist CSV is empty or only whitespace/commas", () => {
		expect(isAllowedLogin("alex@example.com", "")).toBe(false);
		expect(isAllowedLogin("alex@example.com", " , , ")).toBe(false);
	});

	it("trims whitespace, ignores trailing commas, and matches case-insensitively", () => {
		const csv = "  Alex.Personal@Example.com , , alex.work@example.com , ";
		expect(isAllowedLogin("alex.personal@example.com", csv)).toBe(true);
		expect(isAllowedLogin("  ALEX.WORK@EXAMPLE.COM  ", csv)).toBe(true);
		expect(isAllowedLogin("other@example.com", csv)).toBe(false);
	});
});
