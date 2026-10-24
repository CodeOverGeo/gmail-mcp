/**
 * Public homepage and privacy policy, required by Google for an External
 * OAuth app in production (SPEC §12). Keep the policy accurate to the code.
 */

const LAST_UPDATED = "24 October 2026";

function layout(title: string, body: string): Response {
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
	:root { color-scheme: light dark; }
	body { font: 16px/1.6 system-ui, sans-serif; max-width: 42rem; margin: 2rem auto; padding: 0 1rem; }
	h1 { font-size: 1.6rem; } h2 { font-size: 1.15rem; margin-top: 2rem; }
	footer { margin-top: 3rem; font-size: 0.9rem; opacity: 0.7; }
</style>
</head>
<body>
${body}
</body>
</html>`;
	return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export function homePage(): Response {
	return layout(
		"Gmail MCP",
		`<h1>Gmail MCP</h1>
<p>A private connector that lets Claude search, read, label and draft emails in its owner's own Gmail accounts. It never sends email.</p>
<p>It isn't offered to the public: only its owner's Google accounts can sign in or be linked.</p>
<p><a href="/privacy">Privacy policy</a></p>`,
	);
}

export function privacyPage(): Response {
	return layout(
		"Privacy policy · Gmail MCP",
		`<h1>Privacy policy</h1>
<p>Gmail MCP is a private connector, run by the owner of georufino.com for personal use, that lets the Claude assistant work with the owner's own Gmail accounts. Only the owner's Google accounts can sign in or be linked.</p>

<h2>What it accesses</h2>
<ul>
	<li>Your Google account's email address (scopes <code>openid</code> and <code>email</code>), to check that you're allowed to sign in and that the right inbox is being linked.</li>
	<li>Gmail messages, threads, labels and drafts (scope <code>gmail.modify</code>), to search and read mail, find messages awaiting a reply, add or remove labels, and create drafts.</li>
</ul>

<h2>How it's used</h2>
<p>Gmail data is read only when you ask Claude to do something with your email, and the results are returned to Claude (provided by Anthropic) to answer that request. The connector never sends email, and never trashes, deletes, archives or marks mail as spam. Attachment contents are never read; only their names, types and sizes.</p>
<p>Data is not sold, not used for advertising, and not shared with anyone else. This service doesn't use it to train AI models.</p>

<h2>What's stored</h2>
<ul>
	<li>For each linked inbox: a Google refresh token, its email address, granted scopes and link date, encrypted with AES-256-GCM in Cloudflare Workers KV.</li>
	<li>Short-lived Google access tokens (up to about an hour) and the inbox's label names (up to 10 minutes), encrypted the same way.</li>
	<li>Email content isn't stored. Service logs record only the time, tool name, inbox alias, HTTP status, duration and error code, never email content, addresses, search queries or tokens.</li>
</ul>
<p>The service runs on Cloudflare Workers.</p>

<h2>Your control</h2>
<p>You can revoke access at any time at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>. After that, the stored refresh token no longer works, and it's replaced if you link the inbox again.</p>

<h2>Google API Services User Data Policy</h2>
<p>Gmail MCP's use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

<footer>Last updated ${LAST_UPDATED}. <a href="/">Home</a></footer>`,
	);
}
