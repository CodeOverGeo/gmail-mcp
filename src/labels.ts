/**
 * Label allowlist for `modify_labels` (SPEC §7). Pure: takes the account's
 * `labels.list` result and the requested names, returns label IDs or throws.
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

const ALLOWED_SYSTEM = new Set(["STARRED", "UNREAD", "IMPORTANT"]);
const FORBIDDEN_ADD = new Set(["TRASH", "SPAM"]);
const FORBIDDEN_REMOVE = new Set(["INBOX"]);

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
