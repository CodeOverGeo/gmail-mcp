/**
 * Label allowlist and validation for `list_labels`, `create_label`, and `modify_labels` (SPEC §7).
 * Pure: operates on label names and `labels.list` results, returning filtered/resolved values or throwing.
 */
import { ToolError } from "./errors";

export type GmailLabel = {
	id: string;
	name: string;
	type: "system" | "user";
};

export type LabelChange = {
	addLabelIds: string[];
	removeLabelIds: string[];
};

const MAX_LABEL_NAME_LENGTH = 225;
const ALLOWED_SYSTEM = new Set(["STARRED", "UNREAD", "IMPORTANT"]);
const FORBIDDEN_ADD = new Set(["TRASH", "SPAM"]);
const FORBIDDEN_REMOVE = new Set(["INBOX"]);
const RESERVED_LABEL_NAMES = new Set([
	"INBOX",
	"SENT",
	"DRAFT",
	"DRAFTS",
	"TRASH",
	"SPAM",
	"STARRED",
	"UNREAD",
	"IMPORTANT",
	"CHAT",
	"SNOOZED",
	"SCHEDULED",
	"ALL",
]);

/** Returns user labels plus the allowed system labels (STARRED, UNREAD, IMPORTANT), sorted deterministically. */
export function filterAllowedLabels(labels: GmailLabel[]): GmailLabel[] {
	return labels
		.filter((l) => l.type === "user" || ALLOWED_SYSTEM.has(l.id))
		.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "user" ? -1 : 1));
}

/** Validates and trims a new user label name, refusing empty, oversized, or reserved system names. */
export function validateNewLabelName(raw: string): string {
	const name = raw.trim();
	if (name.length === 0) {
		throw new ToolError("INVALID_INPUT", "Label name cannot be empty.");
	}
	if (name.length > MAX_LABEL_NAME_LENGTH) {
		throw new ToolError("INVALID_INPUT", `Label name must be ${MAX_LABEL_NAME_LENGTH} characters or fewer.`);
	}
	if (/[\r\n\0]/.test(name)) {
		throw new ToolError("INVALID_INPUT", "Label name cannot contain control characters.");
	}
	const upper = name.toUpperCase();
	if (RESERVED_LABEL_NAMES.has(upper) || upper.startsWith("CATEGORY_")) {
		throw new ToolError(
			"LABEL_NOT_ALLOWED",
			`"${name}" is a reserved system label name and cannot be created.`,
		);
	}
	return name;
}

function find(labels: GmailLabel[], name: string): GmailLabel | undefined {
	const upper = name.toUpperCase();
	return (
		labels.find((l) => l.type === "system" && l.id.toUpperCase() === upper) ??
		labels.find((l) => l.type === "user" && l.name === name) ??
		labels.find((l) => l.type === "user" && l.name.toUpperCase() === upper)
	);
}

export function resolveLabelChange(labels: GmailLabel[], add: string[], remove: string[]): LabelChange {
	if (add.length === 0 && remove.length === 0) {
		throw new ToolError("INVALID_INPUT", "Provide at least one label to add or remove.");
	}

	const forbidden = [
		...add.filter((n) => FORBIDDEN_ADD.has(n.trim().toUpperCase())).map((n) => `add ${n}`),
		...remove.filter((n) => FORBIDDEN_REMOVE.has(n.trim().toUpperCase())).map((n) => `remove ${n}`),
	];
	if (forbidden.length > 0) {
		throw new ToolError(
			"LABEL_NOT_ALLOWED",
			`Not allowed: ${forbidden.join(", ")}. Trash, spam and archive are not supported. No labels were changed.`,
		);
	}

	const unknown: string[] = [];
	const disallowed: string[] = [];
	const resolve = (names: string[]) => {
		const ids = new Set<string>();
		for (const name of names) {
			const label = find(labels, name.trim());
			if (!label) unknown.push(name);
			else if (label.type === "system" && !ALLOWED_SYSTEM.has(label.id)) disallowed.push(name);
			else ids.add(label.id);
		}
		return [...ids];
	};
	const addLabelIds = resolve(add);
	const removeLabelIds = resolve(remove);

	if (unknown.length > 0) {
		throw new ToolError("INVALID_INPUT", `Unknown label(s): ${unknown.join(", ")}. No labels were changed.`, {
			available_labels: labels.filter((l) => l.type === "user").map((l) => l.name),
		});
	}
	if (disallowed.length > 0) {
		throw new ToolError(
			"LABEL_NOT_ALLOWED",
			`System label(s) not allowed: ${disallowed.join(", ")}. Only user labels and STARRED, UNREAD, IMPORTANT can be changed. No labels were changed.`,
		);
	}
	if (addLabelIds.some((id) => removeLabelIds.includes(id))) {
		throw new ToolError("INVALID_INPUT", "A label cannot be both added and removed.");
	}

	return { addLabelIds, removeLabelIds };
}
