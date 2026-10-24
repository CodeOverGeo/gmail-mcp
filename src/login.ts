/** Login allowlist for Claude → Worker sign-in (SPEC §5.1). */

export function isAllowedLogin(email: string, allowedCsv: string): boolean {
	const allowed = allowedCsv
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
	return allowed.includes(email.trim().toLowerCase());
}

/** Deliberately says nothing about why, or who would have been allowed. */
export function forbiddenResponse(): Response {
	return new Response(
		"<!doctype html><title>Access denied</title><h1>Access denied</h1><p>This account can't sign in to this server.</p>",
		{ status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } },
	);
}
