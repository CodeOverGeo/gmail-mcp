import { describe, expect, it } from "vitest";
import { ToolError } from "../src/errors";
import { type GmailLabel, resolveLabelChange } from "../src/labels";

const labels: GmailLabel[] = [
	{ id: "INBOX", name: "INBOX", type: "system" },
	{ id: "SENT", name: "SENT", type: "system" },
	{ id: "TRASH", name: "TRASH", type: "system" },
	{ id: "SPAM", name: "SPAM", type: "system" },
	{ id: "STARRED", name: "STARRED", type: "system" },
	{ id: "UNREAD", name: "UNREAD", type: "system" },
	{ id: "IMPORTANT", name: "IMPORTANT", type: "system" },
	{ id: "CATEGORY_PROMOTIONS", name: "CATEGORY_PROMOTIONS", type: "system" },
	{ id: "Label_1", name: "Jobs", type: "user" },
	{ id: "Label_2", name: "Medical/Dr Silva", type: "user" },
];

function errorOf(fn: () => unknown): ToolError {
	try {
		fn();
	} catch (e) {
		if (e instanceof ToolError) return e;
		throw e;
	}
	throw new Error("expected a ToolError");
}

describe("resolveLabelChange", () => {
	it("resolves user labels and allowed system labels to ids", () => {
		expect(resolveLabelChange(labels, ["Jobs", "starred"], ["UNREAD", "Medical/Dr Silva"])).toEqual({
			addLabelIds: ["Label_1", "STARRED"],
			removeLabelIds: ["UNREAD", "Label_2"],
		});
	});

	it("matches user label names case-insensitively", () => {
		expect(resolveLabelChange(labels, ["jobs"], [])).toEqual({ addLabelIds: ["Label_1"], removeLabelIds: [] });
	});

	it("allows IMPORTANT both ways", () => {
		expect(resolveLabelChange(labels, ["IMPORTANT"], [])).toEqual({ addLabelIds: ["IMPORTANT"], removeLabelIds: [] });
		expect(resolveLabelChange(labels, [], ["IMPORTANT"])).toEqual({ addLabelIds: [], removeLabelIds: ["IMPORTANT"] });
	});

	it.each([
		["adding TRASH", ["TRASH"], []],
		["adding SPAM", ["spam"], []],
		["removing INBOX (archive)", [], ["INBOX"]],
	])("refuses %s", (_, add, remove) => {
		expect(errorOf(() => resolveLabelChange(labels, add, remove)).code).toBe("LABEL_NOT_ALLOWED");
	});

	it("applies nothing when any label in the request is forbidden", () => {
		const err = errorOf(() => resolveLabelChange(labels, ["Jobs", "STARRED"], ["INBOX"]));
		expect(err.code).toBe("LABEL_NOT_ALLOWED");
	});

	it.each([
		["adding INBOX", ["INBOX"], []],
		["adding SENT", ["SENT"], []],
		["removing TRASH", [], ["TRASH"]],
		["removing a category", [], ["CATEGORY_PROMOTIONS"]],
	])("refuses system labels outside the allowlist: %s", (_, add, remove) => {
		expect(errorOf(() => resolveLabelChange(labels, add, remove)).code).toBe("LABEL_NOT_ALLOWED");
	});

	it("reports unknown labels with the available user labels", () => {
		const err = errorOf(() => resolveLabelChange(labels, ["Recruiters"], []));
		expect(err.code).toBe("INVALID_INPUT");
		expect(err.details.available_labels).toEqual(["Jobs", "Medical/Dr Silva"]);
	});

	it("checks forbidden labels before unknown ones", () => {
		expect(errorOf(() => resolveLabelChange(labels, ["Recruiters", "TRASH"], [])).code).toBe("LABEL_NOT_ALLOWED");
	});

	it("rejects an empty change", () => {
		expect(errorOf(() => resolveLabelChange(labels, [], [])).code).toBe("INVALID_INPUT");
	});

	it("rejects a label that is both added and removed", () => {
		expect(errorOf(() => resolveLabelChange(labels, ["Jobs"], ["jobs"])).code).toBe("INVALID_INPUT");
	});

	it("deduplicates repeated labels", () => {
		expect(resolveLabelChange(labels, ["Jobs", "JOBS"], [])).toEqual({ addLabelIds: ["Label_1"], removeLabelIds: [] });
	});
});
