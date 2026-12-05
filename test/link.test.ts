import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptJson, importKey } from "../src/crypto";
import { GoogleHandler } from "../src/google-handler";
import { loadLinkedAccount } from "../src/token-store";
import { fakeIdToken } from "./helpers";

const BASE = "https://mcp.example.com";
const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";

type TokenResponse = Record<string, unknown>;

function tokenResponse(overrides: { email?: string; scope?: string; refresh_token?: string | undefined } = {}): TokenResponse {
	const body: TokenResponse = {
		access_token: "ya29.gmail",
		expires_in: 3599,
		refresh_token: "1//refresh-secret",
		scope: `openid ${GMAIL_MODIFY} https://www.googleapis.com/auth/userinfo.email`,
		id_token: fakeIdToken({ email: overrides.email ?? "alex.personal@example.com" }),
	};
	if (overrides.scope !== undefined) body.scope = overrides.scope;
	if ("refresh_token" in overrides) body.refresh_token = overrides.refresh_token;
	return body;
}

function mockGoogleToken(body: TokenResponse) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = new Request(input).url;
		if (url === "https://oauth2.googleapis.com/token") return Response.json(body);
		throw new Error(`unexpected fetch: ${url}`);
	});
}

function get(path: string) {
	return GoogleHandler.fetch(new Request(`${BASE}${path}`), env);
}

async function startLink(alias: string): Promise<string> {
	const response = await get(`/link/${alias}`);
	expect(response.status).toBe(302);
	return new URL(response.headers.get("location")!).searchParams.get("state")!;
}

async function putState(state: string, alias: string, createdAt: number) {
	await env.TOKENS_KV.put(`link-state:${state}`, JSON.stringify({ alias, created_at: createdAt }));
}

beforeEach(async () => {
	for (const key of ["gmail:personal", "gmail:professional", "gmail-status:personal", "gmail-access:personal"]) {
		await env.TOKENS_KV.delete(key);
	}
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("GET /link/:alias", () => {
	it("redirects to Google with Gmail scope, offline access and a login hint", async () => {
		const response = await get("/link/personal");
		expect(response.status).toBe(302);

		const location = new URL(response.headers.get("location")!);
		expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		const params = Object.fromEntries(location.searchParams);
		expect(params).toMatchObject({
			client_id: "test-client-id.apps.googleusercontent.com",
			redirect_uri: `${BASE}/link/callback`,
			response_type: "code",
			scope: `openid email ${GMAIL_MODIFY} ${DRIVE_READONLY}`,
			access_type: "offline",
			prompt: "consent",
			include_granted_scopes: "false",
			login_hint: "alex.personal@example.com",
		});
		expect(params.state).toMatch(/^[0-9a-f]{64}$/);
	});

	it("stores the state for 10 minutes with its alias", async () => {
		const before = Date.now();
		const state = await startLink("professional");
		const stored = JSON.parse((await env.TOKENS_KV.get(`link-state:${state}`))!);
		expect(stored.alias).toBe("professional");
		expect(stored.created_at).toBeGreaterThanOrEqual(before);
	});

	it.each(["work", "callbackx", "__proto__", "Personal"])("returns 404 for unknown alias %s", async (alias) => {
		const response = await get(`/link/${alias}`);
		expect(response.status).toBe(404);
	});
});

describe("GET /link/callback", () => {
	it("stores the encrypted refresh token and shows which account was linked", async () => {
		await env.TOKENS_KV.put("gmail-status:personal", "needs_relink");
		await env.TOKENS_KV.put("gmail-access:personal", "stale");
		const state = await startLink("personal");
		mockGoogleToken(tokenResponse({ email: "Alex.Personal@Example.com" }));

		const response = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(response.status).toBe(200);
		expect(await response.text()).toContain("personal linked as alex.personal@example.com");

		const raw = await env.TOKENS_KV.get("gmail:personal");
		expect(raw).not.toContain("refresh-secret");
		expect(JSON.parse(raw!)).toMatchObject({ v: 1 });

		const record = await loadLinkedAccount(env, "personal");
		expect(record).toMatchObject({ refresh_token: "1//refresh-secret", email: "alex.personal@example.com" });
		expect(record!.scopes).toContain(GMAIL_MODIFY);
		expect(Date.parse(record!.linked_at)).not.toBeNaN();

		expect(await env.TOKENS_KV.get("gmail-status:personal")).toBeNull();
		expect(await env.TOKENS_KV.get("gmail-access:personal")).toBeNull();
	});

	it("exchanges the code with the link redirect URI", async () => {
		const state = await startLink("personal");
		const fetchSpy = mockGoogleToken(tokenResponse());
		await get(`/link/callback?state=${state}&code=auth-code`);

		const body = new URLSearchParams(await new Request(fetchSpy.mock.calls[0][0], fetchSpy.mock.calls[0][1]).text());
		expect(body.get("code")).toBe("auth-code");
		expect(body.get("redirect_uri")).toBe(`${BASE}/link/callback`);
		expect(body.get("grant_type")).toBe("authorization_code");
	});

	it("overwrites only the alias being linked", async () => {
		const key = await importKey(env.TOKEN_ENCRYPTION_KEY);
		const professional = JSON.stringify(await encryptJson(key, { refresh_token: "prof", email: "alex.work@example.com" }));
		await env.TOKENS_KV.put("gmail:professional", professional);

		const state = await startLink("personal");
		mockGoogleToken(tokenResponse());
		await get(`/link/callback?state=${state}&code=auth-code`);

		expect(await env.TOKENS_KV.get("gmail:professional")).toBe(professional);
	});

	it("rejects a different Google account and stores nothing", async () => {
		const state = await startLink("personal");
		mockGoogleToken(tokenResponse({ email: "stranger@gmail.com" }));

		const response = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(response.status).toBe(403);
		expect(await response.text()).not.toContain("alex.personal");
		expect(await env.TOKENS_KV.get("gmail:personal")).toBeNull();
	});

	it("rejects the other alias's account and keeps the existing record", async () => {
		await env.TOKENS_KV.put("gmail:professional", "existing");
		const state = await startLink("professional");
		mockGoogleToken(tokenResponse({ email: "alex.personal@example.com" }));

		const response = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(response.status).toBe(403);
		expect(await env.TOKENS_KV.get("gmail:professional")).toBe("existing");
		expect(await env.TOKENS_KV.get("gmail:personal")).toBeNull();
	});

	it("rejects a grant without gmail.modify and stores nothing", async () => {
		const state = await startLink("personal");
		mockGoogleToken(tokenResponse({ scope: "openid https://www.googleapis.com/auth/userinfo.email" }));

		const response = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(response.status).toBe(403);
		expect(await response.text()).toMatch(/Gmail access/);
		expect(await env.TOKENS_KV.get("gmail:personal")).toBeNull();
	});

	it("fails without a refresh token and stores nothing", async () => {
		const state = await startLink("personal");
		mockGoogleToken(tokenResponse({ refresh_token: undefined }));

		const response = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(response.status).toBe(502);
		expect(await env.TOKENS_KV.get("gmail:personal")).toBeNull();
	});

	it("rejects a reused state without calling Google again", async () => {
		const state = await startLink("personal");
		const fetchSpy = mockGoogleToken(tokenResponse());

		expect((await get(`/link/callback?state=${state}&code=auth-code`)).status).toBe(200);
		await env.TOKENS_KV.delete("gmail:personal");
		const second = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(second.status).toBe(400);
		expect(fetchSpy).toHaveBeenCalledOnce();
		expect(await env.TOKENS_KV.get("gmail:personal")).toBeNull();
	});

	it("rejects an expired state without calling Google", async () => {
		const state = "a".repeat(64);
		await putState(state, "personal", Date.now() - 11 * 60 * 1000);
		const fetchSpy = mockGoogleToken(tokenResponse());

		const response = await get(`/link/callback?state=${state}&code=auth-code`);

		expect(response.status).toBe(400);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(await env.TOKENS_KV.get(`link-state:${state}`)).toBeNull();
	});

	it("rejects an unknown or missing state", async () => {
		const fetchSpy = mockGoogleToken(tokenResponse());
		expect((await get(`/link/callback?state=${"b".repeat(64)}&code=auth-code`)).status).toBe(400);
		expect((await get("/link/callback?code=auth-code")).status).toBe(400);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("consumes the state when Google reports an error", async () => {
		const state = await startLink("personal");
		const fetchSpy = mockGoogleToken(tokenResponse());

		const response = await get(`/link/callback?state=${state}&error=access_denied`);

		expect(response.status).toBe(400);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(await env.TOKENS_KV.get(`link-state:${state}`)).toBeNull();
	});

	it("does not reflect Google's error parameter into the page", async () => {
		const state = await startLink("personal");
		const response = await get(`/link/callback?state=${state}&error=%3Cscript%3Ealert(1)%3C/script%3E`);
		expect(await response.text()).not.toContain("<script>");
	});

	it("returns 502 and stores nothing when upstream token exchange fails", async () => {
		const state = await startLink("personal");
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream error", { status: 500 }));

		const response = await get(`/link/callback?state=${state}&code=auth-code`);
		expect(response.status).toBe(502);
		expect(await env.TOKENS_KV.get("gmail:personal")).toBeNull();
	});

	it("rejects stored state referencing an alias removed from ACCOUNTS", async () => {
		const state = "c".repeat(64);
		await putState(state, "removed-alias", Date.now());
		const fetchSpy = mockGoogleToken(tokenResponse());

		const response = await get(`/link/callback?state=${state}&code=auth-code`);
		expect(response.status).toBe(400);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
