/**
 * Content sanitizing for anything that came out of an email (SPEC §10).
 *
 * Email content is untrusted: it can carry hidden text, invisible characters
 * or fake wrapper tags aimed at the model reading it. Everything here is a
 * pure function of its input; HTML parsing uses the Workers HTMLRewriter.
 */
import { decodeHTML, decodeHTMLAttribute } from "entities";

export type UntrustedContext = {
	account: string;
	messageId: string;
};

export type MessageBody = {
	text?: string;
	html?: string;
};

// Stands in for a meaningful line break while HTML source whitespace is being
// collapsed. Private-use, and stripped from input before parsing.
const NL = "";

const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

const DROPPED_ELEMENTS = "script, style, head, title, template";
const BLOCK_ELEMENTS =
	"address, article, aside, blockquote, dd, div, dl, dt, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, ol, p, pre, section, table, tr, ul";

const HIDDEN_STYLE = [
	/(?:^|;)display:none(?:!important)?(?:;|$)/,
	/(?:^|;)visibility:hidden(?:!important)?(?:;|$)/,
	/(?:^|;)opacity:0*(?:\.0+)?(?:!important)?(?:;|$)/,
	/(?:^|;)font-size:0*(?:\.0+)?(?:px|pt|em|rem|%)?(?:!important)?(?:;|$)/,
	/(?:^|;)max-height:0*(?:\.0+)?(?:px|pt|em|rem|%)?(?:!important)?(?:;|$)/,
];

function isHiddenStyle(style: string): boolean {
	const normalized = style.toLowerCase().replace(/\s+/g, "");
	return HIDDEN_STYLE.some((re) => re.test(normalized));
}

async function rewrite(html: string, rewriter: HTMLRewriter): Promise<string> {
	return rewriter.transform(new Response(html)).text();
}

/**
 * Converts HTML to plain text. Entities are left encoded; `cleanText`
 * decodes them so plain-text and HTML bodies share one path.
 */
export async function htmlToText(html: string): Promise<string> {
	// Pass 1: remove everything that is never shown to a human reader.
	const visible = await rewrite(
		html.replaceAll(NL, ""),
		new HTMLRewriter()
			.on(DROPPED_ELEMENTS, { element: (el) => void el.remove() })
			.on("*", {
				element(el) {
					const style = el.getAttribute("style");
					if (el.hasAttribute("hidden") || (style && isHiddenStyle(style))) {
						el.remove();
					}
				},
			})
			.onDocument({ comments: (c) => void c.remove() }),
	);

	// Pass 2: mark line breaks and append link targets.
	const links: { href: string; text: string }[] = [];
	const structured = await rewrite(
		visible,
		new HTMLRewriter()
			.on("br", { element: (el) => void el.after(NL) })
			.on(BLOCK_ELEMENTS, {
				element(el) {
					el.before(NL);
					el.after(NL);
				},
			})
			.on("td, th", { element: (el) => void el.after(" ") })
			.on("a[href]", {
				element(el) {
					const href = decodeHTMLAttribute(el.getAttribute("href") ?? "").trim();
					const link = { href, text: "" };
					links.push(link);
					el.onEndTag((end) => {
						links.pop();
						const text = decodeHTML(link.text).replace(/\s+/g, " ").trim();
						const bare = href.replace(/^mailto:/i, "");
						if (href && !href.startsWith("#") && text !== href && text !== bare) {
							end.before(` (${href})`);
						}
					});
				},
				text(chunk) {
					const link = links.at(-1);
					if (link) link.text += chunk.text;
				},
			}),
	);

	// Pass 3: keep only text nodes.
	let out = "";
	await rewrite(
		structured,
		new HTMLRewriter().onDocument({
			text(chunk) {
				out += chunk.text;
			},
		}),
	);

	return out
		.replace(/[ \t\r\n\f]+/g, " ")
		.replace(new RegExp(`[ ${NL}]*${NL}[ ${NL}]*`, "g"), "\n")
		.trim();
}

/** SPEC §10 steps 2–4: decode entities, drop invisible characters, collapse whitespace. */
export function cleanText(raw: string): string {
	return decodeHTML(raw)
		.replace(INVISIBLE, "")
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.replace(/[^\S\n]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** SPEC §10 step 5. Never splits a surrogate pair. */
export function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	let end = maxChars;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return `${text.slice(0, end)}\n[truncated ${text.length - end} chars]`;
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Neutralizes anything in email text that could open or close an <untrusted_email> wrapper. */
export function escapeWrapperTags(text: string): string {
	return text.replace(/<(\s*\/?\s*untrusted_email)/gi, "&lt;$1");
}

/** SPEC §10 step 6. Content cannot open or close the wrapper itself. */
export function wrapUntrusted(content: string, { account, messageId }: UntrustedContext): string {
	return `<untrusted_email account="${escapeAttribute(account)}" message_id="${escapeAttribute(messageId)}">\n${escapeWrapperTags(content)}\n</untrusted_email>`;
}

/** Full §10 pipeline for a message body returned by `get_thread`. */
export async function sanitizeBody(
	body: MessageBody,
	options: UntrustedContext & { maxChars: number },
): Promise<string> {
	return wrapUntrusted(truncate(await cleanBody(body), options.maxChars), options);
}

/** SPEC §10 steps 1–4: the readable text of a message, plain part preferred. */
export async function cleanBody(body: MessageBody): Promise<string> {
	return cleanText(body.text ?? (body.html ? await htmlToText(body.html) : ""));
}

/**
 * Cleans a short single-line header such as Subject or From. Not for Gmail's
 * own snippets: Gmail builds those from raw text, hidden elements included.
 */
export function sanitizeSnippet(snippet: string): string {
	return cleanText(snippet).replace(/\s+/g, " ");
}

const SNIPPET_LENGTH = 200;

/**
 * A one-line preview of already-cleaned body text, cut to about 200 characters.
 * Wrapper tags are escaped after the cut, so the cut can't split an escape.
 */
export function snippetFromText(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= SNIPPET_LENGTH) return escapeWrapperTags(flat);
	let end = SNIPPET_LENGTH;
	const last = flat.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return `${escapeWrapperTags(flat.slice(0, end).trimEnd())}…`;
}
