/** Inbox aliases and their expected emails, from the ACCOUNTS var (SPEC §2, §8). */

export type Accounts = Record<string, string>;

/** Throws on malformed config, so a typo fails loudly instead of linking the wrong inbox. */
export function parseAccounts(json: string): Accounts {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw new Error("ACCOUNTS is not valid JSON");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("ACCOUNTS must be an object of alias → email");
	}

	const accounts: Accounts = Object.create(null);
	for (const [alias, email] of Object.entries(value)) {
		if (!/^[a-z][a-z0-9_-]*$/.test(alias)) throw new Error(`ACCOUNTS has an invalid alias: ${alias}`);
		if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(email)) {
			throw new Error(`ACCOUNTS has an invalid email for ${alias}`);
		}
		accounts[alias] = email.toLowerCase();
	}
	if (Object.keys(accounts).length === 0) throw new Error("ACCOUNTS is empty");
	return { ...accounts };
}

/** The expected email for an alias, or undefined if the alias isn't configured. */
export function expectedEmail(accounts: Accounts, alias: string): string | undefined {
	return Object.hasOwn(accounts, alias) ? accounts[alias] : undefined;
}
