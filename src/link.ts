/**
 * Per-inbox linking: Worker → Gmail (SPEC §5.2). Kept apart from the Claude
 * login flow. No session is needed here: the ID token's email must equal the
 * alias's configured email, so nobody else's inbox can be linked.
 */
import { Hono } from "hono";
import { expectedEmail, parseAccounts } from "./accounts";
import { verifiedIdentity } from "./id-token";
import { kvKeys, saveLinkedAccount } from "./token-store";
import { fetchUpstreamAuthToken, GOOGLE_AUTHORIZE_URL, GOOGLE_TOKEN_URL, getUpstreamAuthorizeUrl } from "./utils";

export const GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
export const DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const LINK_SCOPES = `openid email ${GMAIL_MODIFY_SCOPE} ${DRIVE_READONLY_SCOPE}`;
const STATE_TTL_SECONDS = 600;

type LinkState = { alias: string; created_at: number };

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(status: number, title: string, message: string): Response {
	return new Response(
		`<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`,
		{ status, headers: { "Content-Type": "text/html; charset=utf-8" } },
	);
}

function log(alias: string | undefined, outcome: string) {
	console.log(JSON.stringify({ event: "link", alias, outcome }));
}

function randomState(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const app = new Hono<{ Bindings: Env }>();

// Registered before /:alias so "callback" is never treated as an alias.
app.get("/callback", async (c) => {
	const state = c.req.query("state");
	const expired = page(400, "Link expired", "This link has expired or was already used. Start again from /link/<alias>.");
	if (!state) return expired;

	// Consume the state before anything else, so it can't be replayed.
	const stored = await c.env.TOKENS_KV.get(kvKeys.linkState(state));
	if (!stored) return expired;
	await c.env.TOKENS_KV.delete(kvKeys.linkState(state));

	const { alias, created_at } = JSON.parse(stored) as LinkState;
	if (Date.now() - created_at > STATE_TTL_SECONDS * 1000) {
		log(alias, "state_expired");
		return expired;
	}

	const expected = expectedEmail(parseAccounts(c.env.ACCOUNTS), alias);
	if (!expected) return expired;

	if (c.req.query("error")) {
		log(alias, "google_error");
		return page(400, "Linking cancelled", "Google didn't grant access. Nothing was saved.");
	}

	const [tokens, errorResponse] = await fetchUpstreamAuthToken({
		clientId: c.env.GOOGLE_CLIENT_ID,
		clientSecret: c.env.GOOGLE_CLIENT_SECRET,
		code: c.req.query("code"),
		grantType: "authorization_code",
		redirectUri: new URL("/link/callback", c.req.url).href,
		upstreamUrl: GOOGLE_TOKEN_URL,
	});
	if (errorResponse) {
		log(alias, "token_exchange_failed");
		return errorResponse;
	}

	const identity = verifiedIdentity(tokens.id_token ?? "", c.env.GOOGLE_CLIENT_ID);
	if (!identity || identity.email !== expected) {
		log(alias, "email_mismatch");
		return page(403, "Wrong account", "That Google account doesn't match the inbox being linked. Nothing was saved.");
	}

	const scopes = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
	if (!scopes.includes(GMAIL_MODIFY_SCOPE)) {
		log(alias, "scope_missing");
		return page(
			403,
			"Gmail access not granted",
			"Gmail access wasn't granted. Start again and allow access to read, compose and label email. Nothing was saved.",
		);
	}

	if (!tokens.refresh_token) {
		log(alias, "no_refresh_token");
		return page(502, "Linking failed", "Google didn't return a long-lived token. Nothing was saved; please try again.");
	}

	await saveLinkedAccount(c.env, alias, {
		refresh_token: tokens.refresh_token,
		email: identity.email,
		scopes,
		linked_at: new Date().toISOString(),
	});
	log(alias, "linked");
	return page(200, "Inbox linked", `${alias} linked as ${identity.email}`);
});

app.get("/:alias", async (c) => {
	const alias = c.req.param("alias");
	const expected = expectedEmail(parseAccounts(c.env.ACCOUNTS), alias);
	if (!expected) return c.notFound();

	const state = randomState();
	await c.env.TOKENS_KV.put(kvKeys.linkState(state), JSON.stringify({ alias, created_at: Date.now() } satisfies LinkState), {
		expirationTtl: STATE_TTL_SECONDS,
	});

	return c.redirect(
		getUpstreamAuthorizeUrl({
			upstreamUrl: GOOGLE_AUTHORIZE_URL,
			clientId: c.env.GOOGLE_CLIENT_ID,
			redirectUri: new URL("/link/callback", c.req.url).href,
			scope: LINK_SCOPES,
			state,
			extraParams: {
				access_type: "offline",
				prompt: "consent",
				include_granted_scopes: "false",
				login_hint: expected,
			},
		}),
		302,
	);
});

export { app as LinkHandler };
