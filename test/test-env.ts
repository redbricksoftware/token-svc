/**
 * Shared test-environment defaults consumed by both the e2e setup file and
 * int-spec beforeAll blocks.  Uses `??=` so any value already present in the
 * environment is preserved (e.g., when CI injects real secrets).
 *
 * DATABASE_URL and REDIS_URL are intentionally NOT set here — they are
 * container-scoped and set dynamically by each harness after the container
 * starts.
 */

export function applyTestEnvDefaults(): void {
  process.env.NODE_ENV ??= 'test';
  // MinLength(32) enforced by env validation (token-svc-04-F5); value must be >= 32 chars.
  process.env.ADMIN_BOOTSTRAP_KEY ??= 'tok_admin_test_bootstrap_key_32ch';
  // Renamed from JWT_SIGNING_KEY (2026-06-04 token-svc-12); CI + test env updated to match
  // env.validation.ts (LOW token-svc-03-F5 / token-svc-01-F2).
  process.env.EXPORT_URL_SIGNING_KEY ??= 'test-export-url-signing-key-min-32!';
  // HMAC key for paginated usage-list cursors (usage-cursor.ts:21).
  process.env.CURSOR_SIGNING_SECRET ??= 'test-cursor-signing-secret-min-32-ch';
  // Public base URL for billing CSV download links. localhost is accepted
  // outside production (see resolvePublicBaseUrl).
  process.env.PUBLIC_BASE_URL ??= 'http://localhost:3001';
  // Allow outbound delivery to loopback HTTP listeners in integration tests.
  process.env.WEBHOOK_URL_POLICY_RELAXED ??= 'true';
  // StripeService's constructor throws unconditionally when STRIPE_SECRET_KEY
  // is unset (unlike the "optional at the type level, required in a deployed
  // env" family of env.validation.ts checks) — since BillingModule (Flux C
  // Task 6) is wired into AppModule, every e2e/int suite that boots the full
  // app now eagerly instantiates it. A fake but well-formed test-mode-shaped
  // key is enough; no test in this suite performs a real Stripe network call.
  process.env.STRIPE_SECRET_KEY ??= 'sk_test_fake_key_for_tests';
  process.env.STRIPE_WEBHOOK_SECRET ??= 'whsec_test_fake_secret_for_tests';
  process.env.STRIPE_TOPUP_PRICE_ID ??= 'price_test_topup_fake';
}
