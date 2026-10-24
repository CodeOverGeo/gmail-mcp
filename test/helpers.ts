function base64url(value: string): string {
	return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const TEST_CLIENT_ID = "test-client-id.apps.googleusercontent.com";

/** An unsigned Google-shaped ID token; the server trusts it because it arrives over TLS from Google's token endpoint. */
export function fakeIdToken(claims: Record<string, unknown> = {}): string {
	const payload = {
		iss: "https://accounts.google.com",
		aud: TEST_CLIENT_ID,
		sub: "1234567890",
		email: "alex.personal@example.com",
		email_verified: true,
		iat: Math.floor(Date.now() / 1000),
		exp: Math.floor(Date.now() / 1000) + 3600,
		...claims,
	};
	return `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(payload))}.sig`;
}
