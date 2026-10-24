/** Tool error codes (SPEC §9). */
export type ErrorCode =
	| "ACCOUNT_NOT_LINKED"
	| "ACCOUNT_NEEDS_RELINK"
	| "GMAIL_RATE_LIMITED"
	| "NOT_FOUND"
	| "INVALID_INPUT"
	| "LABEL_NOT_ALLOWED"
	| "UPSTREAM_ERROR";

/** Thrown inside tool code; the tool layer turns it into a structured MCP error result. */
export class ToolError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
		readonly details: Record<string, unknown> = {},
	) {
		super(message);
		this.name = "ToolError";
	}
}
