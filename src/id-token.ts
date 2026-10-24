/**
 * Reads the identity out of a Google ID token.
 *
 * The signature is not checked: the token is only ever taken straight from
 * Google's token endpoint over TLS, which OpenID Connect Core §3.1.3.7 allows
 * in place of signature validation. The claims are still checked.
 */

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

type IdTokenClaims = {
	iss?: unknown;
	aud?: unknown;
	exp?: unknown;
	sub?: unknown;
	email?: unknown;
	email_verified?: unknown;
};

function decodePayload(idToken: string): IdTokenClaims | null {
	const parts = idToken.split(".");
	if (parts.length !== 3) return null;
	try {
		const json = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
		const bytes = Uint8Array.from(json, (c) => c.charCodeAt(0));
		const claims = JSON.parse(new TextDecoder().decode(bytes));
		return claims && typeof claims === "object" ? claims : null;
	} catch {
		return null;
	}
}

/** The subject and lowercased email, or null unless the token is ours, current and the email verified. */
export function verifiedIdentity(
	idToken: string,
	clientId: string,
	nowSeconds = Date.now() / 1000,
): { sub: string; email: string } | null {
	const claims = decodePayload(idToken);
	if (!claims) return null;
	if (typeof claims.iss !== "string" || !GOOGLE_ISSUERS.has(claims.iss)) return null;
	if (claims.aud !== clientId) return null;
	if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
	if (claims.email_verified !== true) return null;
	if (typeof claims.sub !== "string" || !claims.sub) return null;
	if (typeof claims.email !== "string" || !claims.email) return null;
	return { sub: claims.sub, email: claims.email.toLowerCase() };
}
