/**
 * Outbound webhook URL policy.
 *
 * PRODUCTION: webhook targets must be public HTTPS endpoints. Two layers enforce
 * this — the `UpdateWebhooksDto` `@IsUrl` decorator on input, and `fetchPinned`
 * (the DNS-pinning SSRF guard, src/shared/fetch-pinned.ts) at delivery time.
 * Neither may be removed; both are mandatory. The one exception is a host that the operator lists in
 * WEBHOOK_ALLOWED_HOSTS: it may be on a private network and may use http. Both layers read the list, and
 * the address is still resolved once and pinned. (This file
 * previously also exported `assertWebhookTargetAllowed`, a two-step
 * assert-then-fetch guard with a DNS-rebinding TOCTOU window; both delivery
 * services migrated to fetchPinned and it had no remaining callers, so it was
 * deleted rather than left as reusable-looking dead security surface.)
 *
 * E2E ONLY: the e2e suite boots the full Nest app and posts a webhook URL that
 * points at an in-process `http://127.0.0.1:<port>` listener so it can assert the
 * real signing + delivery wire bytes. A loopback HTTP target can never satisfy the
 * production policy (fetchPinned rejects 127.0.0.1 as a blocked IP and the DTO
 * rejects non-HTTPS / TLD-less URLs), so the e2e harness sets
 * `WEBHOOK_URL_POLICY_RELAXED=true` (see `test/e2e/setup-env.ts`) to relax BOTH
 * layers in this one place. This mirrors the codebase's other env-gated relaxations
 * of prod security controls (`installMissingOrgFilterGuard`, the Ollama SSRF
 * blocklist) and matches what the delivery int-specs already do by mocking the
 * guard.
 *
 * NOTE: this is deliberately a DEDICATED flag, NOT `NODE_ENV === 'test'`. The
 * `update-webhooks.dto.spec.ts` unit test runs under `NODE_ENV=test` and asserts
 * the DTO still REJECTS http / TLD-less URLs — gating on `NODE_ENV` would silently
 * break that production-behavior contract. The flag is set only by the e2e setup.
 *
 * Flux D Task 27 review (SEV-M1): the flag is honored ONLY when
 * `!isDeployedEnv()` — production/staging always get the strict https+TLD
 * validator regardless of this env var, mirroring the same gate now applied
 * to `fetchPinned` (src/shared/fetch-pinned.ts). Both layers documented above
 * must stay consistent: an operator error that sets this flag in a deployed
 * env must not loosen either one.
 */
import { isURL } from 'class-validator';
import { isDeployedEnv } from './config/isDeployedEnv.js';
import { type AllowedHost, findAllowedHost, parseAllowedHosts } from './network/allowedHosts.js';
import { isPublicUrlLiteral } from './validators/isPublicUrl.validator.js';

export function isWebhookUrlPolicyRelaxed(): boolean {
  return process.env.WEBHOOK_URL_POLICY_RELAXED === 'true' && !isDeployedEnv();
}

let parsed: { raw: string | undefined; hosts: AllowedHost[] } | undefined;

/** The hosts in WEBHOOK_ALLOWED_HOSTS. A bad list has already stopped the start, see validateEnv. */
export function webhookAllowedHosts(): readonly AllowedHost[] {
  const raw = process.env.WEBHOOK_ALLOWED_HOSTS;
  if (!parsed || parsed.raw !== raw) parsed = { raw, hosts: parseAllowedHosts(raw) };
  return parsed.hosts;
}

function isOnAllowedHost(value: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && findAllowedHost(url, webhookAllowedHosts()) !== undefined;
}

/** Whether a webhook address may be saved. What its name resolves to is checked at each delivery. */
export function isAcceptableWebhookUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (isWebhookUrlPolicyRelaxed()) return isURL(value, { require_tld: false, require_protocol: true, protocols: ['http', 'https'] });
  if (isOnAllowedHost(value)) return true;
  return isURL(value, { require_tld: true, require_protocol: true, protocols: ['https'] }) && isPublicUrlLiteral(value, ['https']);
}

export function webhookUrlMessage(field: string): string {
  if (isWebhookUrlPolicyRelaxed()) return `${field} must be a valid http(s) URL`;
  return `${field}: must be a public https URL without embedded credentials or private IP addresses, or be on a host that the operator has listed in WEBHOOK_ALLOWED_HOSTS`;
}
