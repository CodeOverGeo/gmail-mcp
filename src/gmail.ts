/** Shapes of the Gmail API responses this server reads. */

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

/** Case-insensitive header lookup. */
export function header(message: GmailMessage, name: string): string | undefined {
	const lower = name.toLowerCase();
	return message.payload?.headers?.find((h) => h.name.toLowerCase() === lower)?.value;
}
