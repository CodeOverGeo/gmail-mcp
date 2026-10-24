/** Shapes of the Gmail API responses this server reads. */

export type GmailHeader = { name: string; value: string };

/** A MIME part; a message's `payload` is the root part. */
export type GmailPart = {
	mimeType?: string;
	filename?: string;
	headers?: GmailHeader[];
	body?: { size?: number; data?: string; attachmentId?: string };
	parts?: GmailPart[];
};

export type GmailMessage = {
	id: string;
	threadId: string;
	labelIds?: string[];
	internalDate?: string;
	snippet?: string;
	payload?: GmailPart;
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
