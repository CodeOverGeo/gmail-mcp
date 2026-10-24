/** TOKENS_KV layout and the encrypted refresh-token record (SPEC §6). */
import { decryptJson, type EncryptedRecord, encryptJson, importKey } from "./crypto";

export const kvKeys = {
	refreshToken: (alias: string) => `gmail:${alias}`,
	accessToken: (alias: string) => `gmail-access:${alias}`,
	status: (alias: string) => `gmail-status:${alias}`,
	linkState: (state: string) => `link-state:${state}`,
	labels: (alias: string) => `gmail-labels:${alias}`,
};

export type LinkedAccount = {
	refresh_token: string;
	email: string;
	scopes: string[];
	linked_at: string;
};

type TokenEnv = Pick<Env, "TOKENS_KV" | "TOKEN_ENCRYPTION_KEY">;

/** Replaces the alias's record and clears its relink marker and cached access token. */
export async function saveLinkedAccount(env: TokenEnv, alias: string, account: LinkedAccount): Promise<void> {
	const sealed = await encryptJson(await importKey(env.TOKEN_ENCRYPTION_KEY), account);
	await env.TOKENS_KV.put(kvKeys.refreshToken(alias), JSON.stringify(sealed));
	await Promise.all([env.TOKENS_KV.delete(kvKeys.status(alias)), env.TOKENS_KV.delete(kvKeys.accessToken(alias))]);
}

export async function loadLinkedAccount(env: TokenEnv, alias: string): Promise<LinkedAccount | null> {
	const raw = await env.TOKENS_KV.get(kvKeys.refreshToken(alias));
	if (!raw) return null;
	return decryptJson<LinkedAccount>(await importKey(env.TOKEN_ENCRYPTION_KEY), JSON.parse(raw) as EncryptedRecord);
}
