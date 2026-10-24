/**
 * AES-GCM-256 sealing for values stored in TOKENS_KV (SPEC §6).
 * The key comes from the TOKEN_ENCRYPTION_KEY secret: 32 random bytes, base64.
 */

export type EncryptedRecord = {
	v: 1;
	iv: string;
	ct: string;
};

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
	return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

export async function importKey(base64: string): Promise<CryptoKey> {
	let raw: Uint8Array;
	try {
		raw = fromBase64(base64);
	} catch {
		throw new Error("TOKEN_ENCRYPTION_KEY is not valid base64");
	}
	if (raw.length !== 32) {
		throw new Error("TOKEN_ENCRYPTION_KEY must decode to 32 bytes");
	}
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<EncryptedRecord> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plaintext = new TextEncoder().encode(JSON.stringify(value));
	const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
	return { v: 1, iv: toBase64(iv), ct: toBase64(ct) };
}

/** Throws if the key is wrong or the record was tampered with. */
export async function decryptJson<T>(key: CryptoKey, record: EncryptedRecord): Promise<T> {
	if (record.v !== 1) {
		throw new Error(`Unsupported encrypted record version: ${record.v}`);
	}
	const plaintext = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: fromBase64(record.iv) },
		key,
		fromBase64(record.ct),
	);
	return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}
