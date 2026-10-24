export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/**
 * Constructs an authorization URL for an upstream service.
 * `extraParams` carries provider-specific options such as `access_type`.
 */
export function getUpstreamAuthorizeUrl({
	upstreamUrl,
	clientId,
	scope,
	redirectUri,
	state,
	extraParams = {},
}: {
	upstreamUrl: string;
	clientId: string;
	scope: string;
	redirectUri: string;
	state?: string;
	extraParams?: Record<string, string>;
}) {
	const upstream = new URL(upstreamUrl);
	upstream.searchParams.set("client_id", clientId);
	upstream.searchParams.set("redirect_uri", redirectUri);
	upstream.searchParams.set("scope", scope);
	upstream.searchParams.set("response_type", "code");
	if (state) upstream.searchParams.set("state", state);
	for (const [key, value] of Object.entries(extraParams)) upstream.searchParams.set(key, value);
	return upstream.href;
}

export type UpstreamTokens = {
	access_token: string;
	expires_in?: number;
	id_token?: string;
	refresh_token?: string;
	scope?: string;
};

/**
 * Exchanges an authorization code at the upstream token endpoint.
 * Error responses are generic: the upstream body is never logged or returned (SPEC §11).
 */
export async function fetchUpstreamAuthToken({
	clientId,
	clientSecret,
	code,
	redirectUri,
	upstreamUrl,
	grantType,
}: {
	code: string | undefined;
	upstreamUrl: string;
	clientSecret: string;
	redirectUri: string;
	clientId: string;
	grantType: string;
}): Promise<[UpstreamTokens, null] | [null, Response]> {
	if (!code) {
		return [null, new Response("Missing code", { status: 400 })];
	}

	const resp = await fetch(upstreamUrl, {
		body: new URLSearchParams({
			client_id: clientId,
			client_secret: clientSecret,
			code,
			grant_type: grantType,
			redirect_uri: redirectUri,
		}).toString(),
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
		},
		method: "POST",
	});
	if (!resp.ok) {
		console.log(JSON.stringify({ event: "upstream_token_error", status: resp.status }));
		return [null, new Response("Sign-in failed", { status: 502 })];
	}

	const body = (await resp.json()) as UpstreamTokens;
	if (!body.access_token) {
		return [null, new Response("Sign-in failed", { status: 502 })];
	}
	return [body, null];
}

// Context from the auth process, encrypted & stored in the MCP access token.
// Holds only who signed in; no Google token is kept here.
export type Props = {
	email: string;
};
