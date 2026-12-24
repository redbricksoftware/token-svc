import { isDeployedEnv } from './isDeployedEnv.js';

/**
 * TOKSVC-SEC-012 (port of svc's SVC-SEC-009): isDeployedEnv() used to be a
 * fail-open DENYLIST (`NODE_ENV === 'production' || NODE_ENV === 'staging'`,
 * exact match, no normalization) — an unset or unrecognized NODE_ENV silently
 * resolved to "not deployed", relaxing every dev-only SSRF/validation carve-out
 * with no boot failure. It now delegates to shared-dto's `isProductionLike()`,
 * a fail-safe ALLOWLIST: only a normalized (trim + lowercase) `development` or
 * `test` resolves to "not deployed"; everything else — including unset — is
 * "deployed" (strict).
 *
 * isDeployedEnv() reads `process.env.NODE_ENV` at CALL time (not import/
 * module-eval time — isProductionLike's default parameter re-reads it on every
 * invocation), so plain process.env manipulation per-test is sufficient; no
 * jest.isolateModules / dynamic re-import is needed here.
 */
describe('isDeployedEnv', () => {
  const orig = process.env.NODE_ENV;

  afterEach(() => {
    if (orig === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = orig;
  });

  it('unset NODE_ENV resolves to deployed (fail-safe allowlist — the closed gap)', () => {
    delete process.env.NODE_ENV;
    expect(isDeployedEnv()).toBe(true);
  });

  it('an unrecognized value (typo) resolves to deployed', () => {
    process.env.NODE_ENV = 'prod';
    expect(isDeployedEnv()).toBe(true);
  });

  it('empty string resolves to deployed', () => {
    process.env.NODE_ENV = '';
    expect(isDeployedEnv()).toBe(true);
  });

  it('whitespace-only resolves to deployed', () => {
    process.env.NODE_ENV = '   ';
    expect(isDeployedEnv()).toBe(true);
  });

  it('production resolves to deployed', () => {
    process.env.NODE_ENV = 'production';
    expect(isDeployedEnv()).toBe(true);
  });

  it('staging resolves to deployed', () => {
    process.env.NODE_ENV = 'staging';
    expect(isDeployedEnv()).toBe(true);
  });

  it('a case/whitespace variant of production still resolves to deployed (normalization protects this direction too)', () => {
    process.env.NODE_ENV = ' Production ';
    expect(isDeployedEnv()).toBe(true);
  });

  // Negative controls: the allowlisted dev values — and only those, even under
  // case/whitespace variation — must still resolve to NOT deployed. Without
  // these, a test double that always returns true (or a broken normalized-set
  // check) would pass every assertion above and go undetected.
  it('negative control: development resolves to NOT deployed', () => {
    process.env.NODE_ENV = 'development';
    expect(isDeployedEnv()).toBe(false);
  });

  it('negative control: test resolves to NOT deployed', () => {
    process.env.NODE_ENV = 'test';
    expect(isDeployedEnv()).toBe(false);
  });

  it('negative control: a case/whitespace variant of development still resolves to NOT deployed', () => {
    process.env.NODE_ENV = ' Development ';
    expect(isDeployedEnv()).toBe(false);
  });
});
