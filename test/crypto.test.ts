import { describe, expect, it } from "vitest";
import { decryptJson, encryptJson, importKey } from "../src/crypto";

function randomKeyBase64(): string {
	return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

const record = {
	refresh_token: "1//0g-secret",
	email: "alex.personal@example.com",
	scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.modify"],
	linked_at: "2026-10-23T12:00:00.000Z",
};

describe("token encryption", () => {
	it("round-trips a JSON value", async () => {
		const key = await importKey(randomKeyBase64());
		const sealed = await encryptJson(key, record);
		expect(sealed.v).toBe(1);
		expect(JSON.stringify(sealed)).not.toContain("secret");
		expect(await decryptJson(key, sealed)).toEqual(record);
	});

	it("uses a fresh IV for every encryption", async () => {
		const key = await importKey(randomKeyBase64());
		const a = await encryptJson(key, record);
		const b = await encryptJson(key, record);
		expect(a.iv).not.toBe(b.iv);
		expect(a.ct).not.toBe(b.ct);
	});

	it("fails to decrypt with the wrong key", async () => {
		const sealed = await encryptJson(await importKey(randomKeyBase64()), record);
		await expect(decryptJson(await importKey(randomKeyBase64()), sealed)).rejects.toThrow();
	});

	it("fails to decrypt tampered ciphertext", async () => {
		const key = await importKey(randomKeyBase64());
		const sealed = await encryptJson(key, record);
		const bytes = Uint8Array.from(atob(sealed.ct), (c) => c.charCodeAt(0));
		bytes[0] ^= 1;
		const tampered = { ...sealed, ct: btoa(String.fromCharCode(...bytes)) };
		await expect(decryptJson(key, tampered)).rejects.toThrow();
	});

	it("rejects an unknown record version", async () => {
		const key = await importKey(randomKeyBase64());
		const sealed = await encryptJson(key, record);
		await expect(decryptJson(key, { ...sealed, v: 2 } as never)).rejects.toThrow(/version/);
	});

	it.each([
		["too short", btoa("x".repeat(16))],
		["not base64", "%%%"],
		["empty", ""],
	])("rejects a key that is %s", async (_, key) => {
		await expect(importKey(key)).rejects.toThrow(/TOKEN_ENCRYPTION_KEY/);
	});
});
