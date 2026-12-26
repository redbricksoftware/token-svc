import { createHash, randomBytes } from 'node:crypto';

export type Scope = 'org' | 'admin';
export type KeyClass = 'org_runtime' | 'org_admin' | 'platform_ops';

const PREFIX_BY_SCOPE: Record<Scope, string> = { org: 'tok_live_', admin: 'tok_admin_' };
const PREFIX_BY_CLASS: Record<KeyClass, string> = {
  org_runtime: 'tok_live_',
  org_admin: 'tok_orgadmin_',
  platform_ops: 'tok_ops_',
};
// 16-char display prefix: enough entropy to disambiguate keys in the admin UI
// and logs without exposing a guessable fraction of the secret. Display-only.
// Pre-launch: no 12-char-prefix keys exist in any DB; the previous comment
// claiming they "remain valid" was misleading — there is no backfill path and
// verify() performs an exact 16-char match (AUTH-2, AUTH-10).
const KEY_PREFIX_LEN = 16;

// bcrypt work factor shared by every api-key hash in the service — both issued
// org/admin keys (api-key.service.ts) and the bootstrap admin key
// (admin-bootstrap.service.ts). Centralized here so the cost cannot silently
// diverge between the two paths if it is ever tuned (token-svc-02-F6).
export const BCRYPT_COST = 12;

export function generateApiKey(scope: Scope, keyClass?: KeyClass): { plaintext: string; prefix: string } {
  const random = randomBytes(32).toString('base64url');
  const prefixTag = keyClass ? PREFIX_BY_CLASS[keyClass] : PREFIX_BY_SCOPE[scope];
  const plaintext = `${prefixTag}${random}`;
  // Reuse splitApiKey to avoid duplicating the slice logic (AUTH-10).
  return { plaintext, prefix: splitApiKey(plaintext) };
}

/**
 * What a key is looked up by. A fast hash is enough for a random secret of 256 bits: there
 * is nothing to guess. A slow one lets anyone without a key keep the CPU busy.
 */
export function digestApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

export function splitApiKey(plaintext: string): string {
  return plaintext.slice(0, KEY_PREFIX_LEN);
}
