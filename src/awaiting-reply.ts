/**
 * The `find_awaiting_reply` filter (SPEC §7). Pure functions over Gmail
 * `threads.get?format=metadata` responses; fetching lives elsewhere.
 */
import { type GmailMessage, type GmailThread, header } from "./gmail";
import { sanitizeSnippet } from "./sanitize";

export type { GmailMessage, GmailThread };

export type AwaitingReplyThread = {
	thread_id: string;
	from: string;
	subject: string;
	last_message_date: string;
	message_count: number;
	unread: boolean;
	/** Kept but listed after people's threads; see automatedHint. */
	likely_automated: boolean;
	automated_reason?: string;
};

export type ExclusionReason = "own" | "automated_sender" | "list" | "precedence" | "auto_submitted";

/** Headers to request with `format=metadata`. */
export const METADATA_HEADERS = [
	"From",
	"Subject",
	"Date",
	"List-Unsubscribe",
	"List-Id",
	"Precedence",
	"Auto-Submitted",
	"Feedback-ID",
	"Return-Path",
] as const;

// Sender names that are never a person. hello@, info@, team@ and support@ are left
// out on purpose: small offices and people do write from them.
const AUTOMATED_SENDER =
	/(^|[._+-])(no-?reply|do-?not-?reply|notifications?|notify|mailer-daemon|postmaster|alerts?|receipts?|updates?|accounts?|security|news|newsletters?|marketing|mailer|bounces?)@/i;
// Bounce addresses used by bulk-mail services: VERP (=), "bounce", or a known provider.
const BULK_RETURN_PATH = /bounce|=|amazonses\.com|sendgrid\.net|mailgun|mcsv\.net|mandrillapp\.com|sparkpost|postmarkapp/i;
const BULK_PRECEDENCE = new Set(["bulk", "list", "junk"]);

export function awaitingReplyQuery(days: number): string {
	return `in:inbox newer_than:${days}d -category:promotions -category:social -category:updates -category:forums`;
}

/** The address part of a From header: `Name <a@b>` → `a@b`. */
export function senderAddress(from: string): string {
	const angle = from.match(/<([^<>]*)>\s*$/);
	return (angle ? angle[1] : from).trim().toLowerCase();
}

/** Why a thread's last message rules it out, or null if it may need a reply. */
export function exclusionReason(message: GmailMessage, ownEmail: string): ExclusionReason | null {
	const address = senderAddress(header(message, "From") ?? "");

	if (address === ownEmail.toLowerCase() || message.labelIds?.includes("SENT")) return "own";
	if (AUTOMATED_SENDER.test(address)) return "automated_sender";
	if (header(message, "List-Unsubscribe") !== undefined || header(message, "List-Id") !== undefined) return "list";

	const precedence = header(message, "Precedence");
	if (precedence !== undefined && BULK_PRECEDENCE.has(precedence.trim().toLowerCase())) return "precedence";

	const autoSubmitted = header(message, "Auto-Submitted");
	if (autoSubmitted !== undefined && autoSubmitted.trim().toLowerCase() !== "no") return "auto_submitted";

	return null;
}

/**
 * Why a message looks machine-sent even though no exclusion rule matched, or null.
 * These are kept, not excluded: recruiters and medical offices often write through
 * the same bulk-mail services as receipts and login alerts.
 */
export function automatedHint(message: GmailMessage): string | null {
	if (header(message, "Feedback-ID") !== undefined) return "sent via a bulk-mail service (Feedback-ID header)";
	const returnPath = senderAddress(header(message, "Return-Path") ?? "");
	if (returnPath && BULK_RETURN_PATH.test(returnPath)) return "sent via a bulk-mail service (bounce-handling Return-Path)";
	return null;
}

export function filterAwaitingReply(
	threads: GmailThread[],
	ownEmail: string,
	maxResults: number,
): AwaitingReplyThread[] {
	const candidates: { sortKey: number; automated: boolean; item: AwaitingReplyThread }[] = [];

	for (const thread of threads) {
		const messages = thread.messages ?? [];
		const last = messages.at(-1);
		if (!last || exclusionReason(last, ownEmail) !== null) continue;

		const sortKey = Number(last.internalDate ?? 0);
		const hint = automatedHint(last);
		candidates.push({
			sortKey,
			automated: hint !== null,
			item: {
				thread_id: thread.id,
				from: sanitizeSnippet(header(last, "From") ?? ""),
				subject: sanitizeSnippet(header(last, "Subject") ?? ""),
				last_message_date: new Date(sortKey).toISOString(),
				message_count: messages.length,
				unread: messages.some((m) => m.labelIds?.includes("UNREAD")),
				likely_automated: hint !== null,
				...(hint ? { automated_reason: hint } : {}),
			},
		});
	}

	// People first, then likely-automated mail; newest first within each.
	return candidates
		.sort((a, b) => Number(a.automated) - Number(b.automated) || b.sortKey - a.sortKey)
		.slice(0, maxResults)
		.map((c) => c.item);
}
