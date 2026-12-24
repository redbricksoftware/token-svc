/**
 * Outbound webhook URL policy.
 *
 * PRODUCTION: webhook targets must be public HTTPS endpoints. Two layers enforce
 * this — the `UpdateWebhooksDto` `@IsUrl` decorator on input, and `fetchPinned`
 * (the DNS-pinning SSRF guard, src/shared/fetch-pinned.ts) at delivery time.
 * Neither may be removed; both are mandatory. (TOKSVC-QUAL-013: this file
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
import { isDeployedEnv } from './config/isDeployedEnv.js';

export function isWebhookUrlPolicyRelaxed(): boolean {
  return process.env.WEBHOOK_URL_POLICY_RELAXED === 'true' && !isDeployedEnv();
}
