import { assertMailProductionConfig } from './mail-startup-assertions.js';

describe('assertMailProductionConfig', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  it('production + unset MAILER_PROVIDER throws', () => {
    process.env = { ...orig, NODE_ENV: 'production' };
    delete process.env.MAILER_PROVIDER;
    expect(() => assertMailProductionConfig()).toThrow(/MAILER_PROVIDER/);
  });

  it('production + MAILER_PROVIDER=log throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'log' };
    expect(() => assertMailProductionConfig()).toThrow(/log mailer/i);
  });

  it('production + MAILER_PROVIDER=ses + AWS_REGION unset throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'ses', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' };
    delete process.env.AWS_REGION;
    expect(() => assertMailProductionConfig()).toThrow(/AWS_REGION/);
  });

  it('production + MAILER_PROVIDER=ses + AWS_REGION set but MAIL_FROM_ADDRESS unset throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'ses', AWS_REGION: 'us-east-1' };
    delete process.env.MAIL_FROM_ADDRESS;
    expect(() => assertMailProductionConfig()).toThrow(/MAIL_FROM_ADDRESS/);
  });

  it('production + MAILER_PROVIDER=ses + both AWS_REGION and MAIL_FROM_ADDRESS set passes', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'ses', AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' };
    expect(() => assertMailProductionConfig()).not.toThrow();
  });

  it('non-production/staging skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.MAILER_PROVIDER;
    expect(() => assertMailProductionConfig()).not.toThrow();
  });

  // staging is a deployed env just like production — mirrors svc's
  // mailStartupAssertions.spec.ts (Flux D Task 27 review SEV-L1 there).
  describe('staging (deployed env, same posture as production)', () => {
    it('staging + unset MAILER_PROVIDER throws', () => {
      process.env = { ...orig, NODE_ENV: 'staging' };
      delete process.env.MAILER_PROVIDER;
      expect(() => assertMailProductionConfig()).toThrow(/MAILER_PROVIDER/);
    });

    it('staging + MAILER_PROVIDER=log throws', () => {
      process.env = { ...orig, NODE_ENV: 'staging', MAILER_PROVIDER: 'log' };
      expect(() => assertMailProductionConfig()).toThrow(/log mailer/i);
    });

    it('staging + MAILER_PROVIDER=ses + both AWS_REGION and MAIL_FROM_ADDRESS set passes', () => {
      process.env = { ...orig, NODE_ENV: 'staging', MAILER_PROVIDER: 'ses', AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' };
      expect(() => assertMailProductionConfig()).not.toThrow();
    });
  });

  // TOKSVC-SEC-012 (was a KNOWN GAP flagged in the TOK-BUG-006 report): ported
  // svc's SVC-SEC-009 fail-safe ALLOWLIST into token-svc's local
  // `isDeployedEnv()` (src/shared/config/isDeployedEnv.ts), which now
  // delegates to shared-dto's `isProductionLike()`. Unset/unrecognized
  // NODE_ENV now resolves to "deployed" (strict) here too, so this boot guard
  // — and every other isDeployedEnv consumer in token-svc — fails closed
  // instead of silently no-op'ing. This replaces the old test that pinned the
  // stale fail-open behavior; it now asserts the CLOSED behavior directly.
  // Negative control is the existing 'non-production/staging skips assertions'
  // test above (explicit NODE_ENV=development still no-ops) — this fix only
  // flips the UNSET/unrecognized case, not the legitimate local-dev path.
  it('unset NODE_ENV now trips the guard (fail-safe allowlist — SVC-SEC-009 port closes the old fail-open gap)', () => {
    process.env = { ...orig };
    delete process.env.NODE_ENV;
    delete process.env.MAILER_PROVIDER;
    expect(() => assertMailProductionConfig()).toThrow(/MAILER_PROVIDER/);
  });
});
