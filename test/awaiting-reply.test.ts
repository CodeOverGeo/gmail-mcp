import { describe, expect, it } from "vitest";
import {
	automatedHint,
	awaitingReplyQuery,
	exclusionReason,
	filterAwaitingReply,
	type GmailMessage,
	type GmailThread,
} from "../src/awaiting-reply";

const OWN = "alex.personal@example.com";

function message(
	headers: Record<string, string>,
	{ labels = ["INBOX"], internalDate = "1760000000000", id = "m1" } = {},
): GmailMessage {
	return {
		id,
		threadId: "t1",
		labelIds: labels,
		internalDate,
		payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
	};
}

const human = { From: "Dr. Silva <silva@clinic.example>", Subject: "Your appointment", Date: "Mon, 6 Oct 2025 10:00:00 -0300" };

describe("awaitingReplyQuery", () => {
	it("builds the inbox query with category exclusions", () => {
		expect(awaitingReplyQuery(14)).toBe(
			"in:inbox newer_than:14d -category:promotions -category:social -category:updates -category:forums",
		);
	});
});

describe("exclusionReason", () => {
	it("keeps a message from a person", () => {
		expect(exclusionReason(message(human), OWN)).toBeNull();
	});

	it("excludes messages sent by the account itself", () => {
		expect(exclusionReason(message({ ...human, From: "Geo <Alex.Personal@Example.com>" }), OWN)).toBe("own");
		expect(exclusionReason(message({ ...human, From: OWN }), OWN)).toBe("own");
	});

	it("excludes messages labelled SENT", () => {
		expect(exclusionReason(message(human, { labels: ["SENT"] }), OWN)).toBe("own");
	});

	it.each([
		"noreply@bank.example",
		"no-reply@bank.example",
		"donotreply@shop.example",
		"do-not-reply@shop.example",
		"notification@site.example",
		"notifications@github.com",
		"MAILER-DAEMON@googlemail.com",
		"postmaster@example.com",
		"Bank <NoReply@bank.example>",
		"alerts@bank.example",
		"alert@bank.example",
		"receipts@shop.example",
		"Carvana Receipts <notify@carvanareceipt.bridgecrest.com>",
		"Ancestry <Updates@updates.ancestry.com>",
		"update@app.example",
		"account@service.example",
		"accounts@google.com",
		"security@service.example",
		"news@paper.example",
		"newsletter@paper.example",
		"newsletters@paper.example",
		"marketing@shop.example",
		"mailer@service.example",
		"bounces@service.example",
	])("excludes automated sender %s", (from) => {
		expect(exclusionReason(message({ ...human, From: from }), OWN)).toBe("automated_sender");
	});

	it.each(["hello@duolingo.com", "info@clinic.example", "team@startup.example", "support@vendor.example", "jane@example.com"])(
		"keeps %s, which people do write from",
		(from) => {
			expect(exclusionReason(message({ ...human, From: from }), OWN)).toBeNull();
		},
	);

	it("matches automated senders on the address, not the display name", () => {
		expect(exclusionReason(message({ ...human, From: '"noreply@x.example" <ana@friend.example>' }), OWN)).toBeNull();
	});

	it("excludes mailing-list messages", () => {
		expect(exclusionReason(message({ ...human, "List-Unsubscribe": "<mailto:u@x.example>" }), OWN)).toBe("list");
		expect(exclusionReason(message({ ...human, "list-id": "<news.x.example>" }), OWN)).toBe("list");
	});

	it.each(["bulk", "list", "junk", " Bulk "])("excludes Precedence: %s", (value) => {
		expect(exclusionReason(message({ ...human, Precedence: value }), OWN)).toBe("precedence");
	});

	it("keeps other Precedence values", () => {
		expect(exclusionReason(message({ ...human, Precedence: "first-class" }), OWN)).toBeNull();
	});

	it.each(["auto-replied", "auto-generated", "auto-notified"])("excludes Auto-Submitted: %s", (value) => {
		expect(exclusionReason(message({ ...human, "Auto-Submitted": value }), OWN)).toBe("auto_submitted");
	});

	it("keeps Auto-Submitted: no", () => {
		expect(exclusionReason(message({ ...human, "Auto-Submitted": "No" }), OWN)).toBeNull();
	});
});

describe("automatedHint", () => {
	it("flags mail carrying a Feedback-ID header", () => {
		expect(automatedHint(message({ ...human, "Feedback-ID": "1.us-west-2.abc:AmazonSES" }))).toMatch(/bulk-mail service/);
	});

	it.each([
		"<bounces+12345-abcd-alex.personal=example.com@em.duolingo.com>",
		"<0101019a16b19bb83-3c94718b@us-west-2.amazonses.com>",
		"<bounce-mc.us5_123.456-alex.personal=example.com@mail123.mcsv.net>",
		"<abc123@sendgrid.net>",
		"<msprvs1=abc=bounces-123@mailgun.example>",
	])("flags a bulk-mail bounce address in Return-Path: %s", (returnPath) => {
		expect(automatedHint(message({ ...human, "Return-Path": returnPath }))).toMatch(/bulk-mail service/);
	});

	it.each(["<silva@clinic.example>", "silva@clinic.example", "<>"])("does not flag a person's Return-Path %s", (returnPath) => {
		expect(automatedHint(message({ ...human, "Return-Path": returnPath }))).toBeNull();
	});

	it("does not flag mail with neither signal", () => {
		expect(automatedHint(message(human))).toBeNull();
	});
});

describe("filterAwaitingReply", () => {
	function thread(id: string, messages: GmailMessage[]): GmailThread {
		return { id, messages };
	}

	it("judges each thread by its last message only", () => {
		const theyWrote = thread("a", [message({ ...human, From: OWN }, { labels: ["SENT"] }), message(human)]);
		const iReplied = thread("b", [message(human), message({ ...human, From: OWN }, { labels: ["SENT"] })]);
		expect(filterAwaitingReply([theyWrote, iReplied], OWN, 25).map((t) => t.thread_id)).toEqual(["a"]);
	});

	it("returns metadata only, sorted newest first and capped", () => {
		const threads = [
			thread("old", [message(human, { internalDate: "1000" })]),
			thread("new", [
				message(human, { internalDate: "2000", labels: ["INBOX"] }),
				message({ ...human, Subject: "Re: Your‮ appointment" }, { internalDate: "3000", labels: ["INBOX", "UNREAD"] }),
			]),
			thread("mid", [message(human, { internalDate: "2500" })]),
		];

		const result = filterAwaitingReply(threads, OWN, 2);

		expect(result).toEqual([
			{
				thread_id: "new",
				from: "Dr. Silva <silva@clinic.example>",
				subject: "Re: Your appointment",
				last_message_date: new Date(3000).toISOString(),
				message_count: 2,
				unread: true,
				likely_automated: false,
			},
			{
				thread_id: "mid",
				from: "Dr. Silva <silva@clinic.example>",
				subject: "Your appointment",
				last_message_date: new Date(2500).toISOString(),
				message_count: 1,
				unread: false,
				likely_automated: false,
			},
		]);
	});

	it("keeps flagged threads but lists them after people's, with the reason", () => {
		const threads = [
			thread("bulk-new", [message({ ...human, "Feedback-ID": "x:AmazonSES" }, { internalDate: "9000" })]),
			thread("person-old", [message(human, { internalDate: "1000" })]),
			thread("person-new", [message(human, { internalDate: "2000" })]),
		];

		const result = filterAwaitingReply(threads, OWN, 25);

		expect(result.map((t) => t.thread_id)).toEqual(["person-new", "person-old", "bulk-new"]);
		expect(result[2]).toMatchObject({ likely_automated: true, automated_reason: expect.stringMatching(/bulk-mail service/) });
		expect(result[0]).not.toHaveProperty("automated_reason");
	});

	it("drops flagged threads first when capping", () => {
		const threads = [
			thread("bulk", [message({ ...human, "Feedback-ID": "x" }, { internalDate: "9000" })]),
			thread("person", [message(human, { internalDate: "1000" })]),
		];
		expect(filterAwaitingReply(threads, OWN, 1).map((t) => t.thread_id)).toEqual(["person"]);
	});

	it("skips threads with no messages", () => {
		expect(filterAwaitingReply([{ id: "empty", messages: [] }, { id: "none" }], OWN, 25)).toEqual([]);
	});
});
