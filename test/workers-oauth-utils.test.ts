import { env } from "cloudflare:test";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import {
	addApprovedClient,
	bindStateToSession,
	createOAuthState,
	generateCSRFProtection,
	isClientApproved,
	OAuthError,
	sanitizeText,
	sanitizeUrl,
	validateCSRFToken,
	validateOAuthState,
} from "../src/workers-oauth-utils";

const BASE = "https://mcp.example.com";
const SECRET = "test-cookie-secret";

const sampleReqInfo: AuthRequest = {
	responseType: "code",
	clientId: "claude-client",
	redirectUri: "https://claude.ai/api/mcp/auth_callback",
	scope: ["openid"],
	state: "client-state",
};

function cookiePair(setCookie: string): string {
	return setCookie.split(";")[0];
}

describe("OAuthError", () => {
	it("serializes to an OAuth 2.1 JSON error response with the status code", async () => {
		const err = new OAuthError("invalid_grant", "Code expired", 401);
		const resp = err.toResponse();
		expect(resp.status).toBe(401);
		expect(resp.headers.get("content-type")).toBe("application/json");
		expect(await resp.json()).toEqual({
			error: "invalid_grant",
			error_description: "Code expired",
		});
	});

	it("defaults statusCode to 400", () => {
		const err = new OAuthError("invalid_request", "Bad request");
		expect(err.toResponse().status).toBe(400);
	});
});

describe("sanitizeText", () => {
	it("escapes HTML special characters", () => {
		expect(sanitizeText(`<script>alert("x" & 'y')</script>`)).toBe(
			"&lt;script&gt;alert(&quot;x&quot; &amp; &#039;y&#039;)&lt;/script&gt;",
		);
	});
});

describe("sanitizeUrl", () => {
	it("allows http and https URLs and trims surrounding whitespace", () => {
		expect(sanitizeUrl("  https://example.com/path?a=1&b=2  ")).toBe("https://example.com/path?a=1&b=2");
		expect(sanitizeUrl("http://localhost:8788/cb")).toBe("http://localhost:8788/cb");
	});

	it.each([
		"",
		"   ",
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"file:///etc/passwd",
		"not a url",
		"https://example.com/\x00bad",
		"https://example.com/\x7fbad",
	])("rejects unsafe or invalid URL %j", (url) => {
		expect(sanitizeUrl(url)).toBe("");
	});
});

describe("validateCSRFToken", () => {
	it("returns a clearCookie when the form token matches the cookie", () => {
		const { token, setCookie } = generateCSRFProtection();
		const form = new FormData();
		form.set("csrf_token", token);
		const req = new Request(`${BASE}/authorize`, {
			method: "POST",
			headers: { Cookie: cookiePair(setCookie) },
		});

		const result = validateCSRFToken(form, req);
		expect(result.clearCookie).toContain("__Host-CSRF_TOKEN=");
		expect(result.clearCookie).toContain("Max-Age=0");
	});

	it("throws OAuthError when csrf_token is missing from form data", () => {
		const { setCookie } = generateCSRFProtection();
		const req = new Request(`${BASE}/authorize`, {
			method: "POST",
			headers: { Cookie: cookiePair(setCookie) },
		});
		expect(() => validateCSRFToken(new FormData(), req)).toThrow(OAuthError);
	});

	it("throws OAuthError when the CSRF cookie is missing", () => {
		const form = new FormData();
		form.set("csrf_token", "some-token");
		const req = new Request(`${BASE}/authorize`, { method: "POST" });
		expect(() => validateCSRFToken(form, req)).toThrow(OAuthError);
	});

	it("throws OAuthError when the form token and cookie do not match", () => {
		const { setCookie } = generateCSRFProtection();
		const form = new FormData();
		form.set("csrf_token", "different-token");
		const req = new Request(`${BASE}/authorize`, {
			method: "POST",
			headers: { Cookie: cookiePair(setCookie) },
		});
		expect(() => validateCSRFToken(form, req)).toThrow(OAuthError);
	});
});

describe("validateOAuthState", () => {
	it("returns oauthReqInfo, deletes the KV entry, and returns clearCookie on valid state", async () => {
		const { stateToken } = await createOAuthState(sampleReqInfo, env.OAUTH_KV);
		const { setCookie } = await bindStateToSession(stateToken);
		const req = new Request(`${BASE}/callback?state=${stateToken}`, {
			headers: { Cookie: cookiePair(setCookie) },
		});

		const result = await validateOAuthState(req, env.OAUTH_KV);
		expect(result.oauthReqInfo).toEqual(sampleReqInfo);
		expect(result.clearCookie).toContain("__Host-CONSENTED_STATE=");
		expect(result.clearCookie).toContain("Max-Age=0");
		expect(await env.OAUTH_KV.get(`oauth:state:${stateToken}`)).toBeNull();
	});

	it("rejects missing state query parameter", async () => {
		const req = new Request(`${BASE}/callback`);
		await expect(validateOAuthState(req, env.OAUTH_KV)).rejects.toMatchObject({
			code: "invalid_request",
			statusCode: 400,
		});
	});

	it("rejects unknown or expired state", async () => {
		const req = new Request(`${BASE}/callback?state=does-not-exist`);
		await expect(validateOAuthState(req, env.OAUTH_KV)).rejects.toMatchObject({
			code: "invalid_request",
			statusCode: 400,
		});
	});

	it("rejects missing session binding cookie", async () => {
		const { stateToken } = await createOAuthState(sampleReqInfo, env.OAUTH_KV);
		const req = new Request(`${BASE}/callback?state=${stateToken}`);
		await expect(validateOAuthState(req, env.OAUTH_KV)).rejects.toMatchObject({
			code: "invalid_request",
			statusCode: 400,
		});
	});

	it("rejects mismatched session binding cookie", async () => {
		const { stateToken } = await createOAuthState(sampleReqInfo, env.OAUTH_KV);
		const { setCookie: otherCookie } = await bindStateToSession("different-state-token");
		const req = new Request(`${BASE}/callback?state=${stateToken}`, {
			headers: { Cookie: cookiePair(otherCookie) },
		});
		await expect(validateOAuthState(req, env.OAUTH_KV)).rejects.toMatchObject({
			code: "invalid_request",
			statusCode: 400,
		});
	});

	it("returns 500 OAuthError when stored KV state JSON is corrupted", async () => {
		const stateToken = "corrupted-state-token";
		await env.OAUTH_KV.put(`oauth:state:${stateToken}`, "{not-json");
		const { setCookie } = await bindStateToSession(stateToken);
		const req = new Request(`${BASE}/callback?state=${stateToken}`, {
			headers: { Cookie: cookiePair(setCookie) },
		});
		await expect(validateOAuthState(req, env.OAUTH_KV)).rejects.toMatchObject({
			code: "server_error",
			statusCode: 500,
		});
	});
});

describe("isClientApproved and addApprovedClient", () => {
	it("signs, verifies, and accumulates approved clients without duplicates", async () => {
		const req1 = new Request(`${BASE}/authorize`);
		expect(await isClientApproved(req1, "client-a", SECRET)).toBe(false);

		const cookie1 = await addApprovedClient(req1, "client-a", SECRET);
		expect(cookie1).toContain("__Host-APPROVED_CLIENTS=");
		expect(cookie1).toContain("HttpOnly");
		expect(cookie1).toContain("Secure");

		const req2 = new Request(`${BASE}/authorize`, { headers: { Cookie: cookiePair(cookie1) } });
		expect(await isClientApproved(req2, "client-a", SECRET)).toBe(true);
		expect(await isClientApproved(req2, "client-b", SECRET)).toBe(false);

		const cookie2 = await addApprovedClient(req2, "client-b", SECRET);
		const req3 = new Request(`${BASE}/authorize`, { headers: { Cookie: cookiePair(cookie2) } });
		expect(await isClientApproved(req3, "client-a", SECRET)).toBe(true);
		expect(await isClientApproved(req3, "client-b", SECRET)).toBe(true);

		// Re-adding an already approved client keeps it valid without duplicating.
		const cookie3 = await addApprovedClient(req3, "client-a", SECRET);
		const payloadB64 = cookiePair(cookie3).split("=")[1].split(".")[1];
		expect(JSON.parse(atob(payloadB64))).toEqual(["client-a", "client-b"]);
	});

	it("rejects tampered signatures, wrong secrets, and malformed cookies", async () => {
		const cookie = await addApprovedClient(new Request(`${BASE}/authorize`), "client-a", SECRET);
		const [name, value] = cookiePair(cookie).split("=");
		const [sig, payload] = value.split(".");

		const wrongSecretReq = new Request(`${BASE}/authorize`, { headers: { Cookie: cookiePair(cookie) } });
		expect(await isClientApproved(wrongSecretReq, "client-a", "other-secret")).toBe(false);

		const tamperedSig = `${sig.slice(0, -2)}${sig.endsWith("00") ? "ff" : "00"}`;
		const tamperedReq = new Request(`${BASE}/authorize`, {
			headers: { Cookie: `${name}=${tamperedSig}.${payload}` },
		});
		expect(await isClientApproved(tamperedReq, "client-a", SECRET)).toBe(false);

		const malformedReq = new Request(`${BASE}/authorize`, {
			headers: { Cookie: `${name}=no-dot-here` },
		});
		expect(await isClientApproved(malformedReq, "client-a", SECRET)).toBe(false);
	});
});
