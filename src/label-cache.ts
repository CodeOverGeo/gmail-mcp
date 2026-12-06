/** Per-account `labels.list` cache, encrypted in TOKENS_KV for 10 minutes (SPEC §7). */
import { decryptJson, type EncryptedRecord, encryptJson, importKey } from "./crypto";
import type { GmailClient } from "./gmail-client";
import type { GmailLabel } from "./labels";
import { kvKeys } from "./token-store";

const TTL_SECONDS = 600;

type CacheEnv = Pick<Env, "TOKENS_KV" | "TOKEN_ENCRYPTION_KEY">;

export async function getLabels(
	client: GmailClient,
	env: CacheEnv,
	alias: string,
	{ fresh = false } = {},
): Promise<GmailLabel[]> {
	const key = await importKey(env.TOKEN_ENCRYPTION_KEY);

	if (!fresh) {
		const raw = await env.TOKENS_KV.get(kvKeys.labels(alias));
		if (raw) {
			try {
				return await decryptJson<GmailLabel[]>(key, JSON.parse(raw) as EncryptedRecord);
			} catch {
				// Unreadable cache (e.g. after a key rotation): fall through and refetch.
			}
		}
	}

	const response = await client.get<{ labels?: GmailLabel[] }>("labels");
	const labels = (response.labels ?? []).map(({ id, name, type }) => ({ id, name, type }));
	await env.TOKENS_KV.put(kvKeys.labels(alias), JSON.stringify(await encryptJson(key, labels)), {
		expirationTtl: TTL_SECONDS,
	});
	return labels;
}

export async function invalidateLabels(env: Pick<Env, "TOKENS_KV">, alias: string): Promise<void> {
	await env.TOKENS_KV.delete(kvKeys.labels(alias));
}
