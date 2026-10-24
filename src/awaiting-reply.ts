/**
 * The `find_awaiting_reply` filter (SPEC §7). Pure functions over Gmail
 * `threads.get?format=metadata` responses; fetching lives elsewhere.
 */
import { sanitizeSnippet } from "./sanitize";

export type GmailHeader = { name: string; value: string };

export type GmailMessage = {
	id: string;
	threadId: string;
	labelIds?: string[];
	internalDate?: string;
	payload?: { headers?: GmailHeader[] };
};

export type GmailThread = {
	id: string;
	messages?: GmailMessage[];
};

export type AwaitingReplyThread = {
	thread_id: string;
	from: string;
	subject: string;
	last_message_date: string;
	message_count: number;
	unread: boolean;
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
] as const;

const AUTOMATED_SENDER = /(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster)@/i;
const BULK_PRECEDENCE = new Set(["bulk", "list", "junk"]);

export function awaitingReplyQuery(days: number): string {
	return `in:inbox newer_than:${days}d -category:promotions -category:social -category:updates -category:forums`;
}

function header(message: GmailMessage, name: string): string | undefined {
	const lower = name.toLowerCase();
	return message.payload?.headers?.find((h) => h.name.toLowerCase() === lower)?.value;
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

export function filterAwaitingReply(
	threads: GmailThread[],
	ownEmail: string,
	maxResults: number,
): AwaitingReplyThread[] {
	const candidates: { sortKey: number; item: AwaitingReplyThread }[] = [];

	for (const thread of threads) {
		const messages = thread.messages ?? [];
		const last = messages.at(-1);
		if (!last || exclusionReason(last, ownEmail) !== null) continue;

		const sortKey = Number(last.internalDate ?? 0);
		candidates.push({
			sortKey,
			item: {
				thread_id: thread.id,
				from: sanitizeSnippet(header(last, "From") ?? ""),
				subject: sanitizeSnippet(header(last, "Subject") ?? ""),
				last_message_date: new Date(sortKey).toISOString(),
				message_count: messages.length,
				unread: messages.some((m) => m.labelIds?.includes("UNREAD")),
			},
		});
	}

	return candidates
		.sort((a, b) => b.sortKey - a.sortKey)
		.slice(0, maxResults)
		.map((c) => c.item);
}
