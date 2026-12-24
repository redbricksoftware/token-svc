const DEV_FALLBACK = 'http://localhost:3001';

/**
 * Resolves the public base URL embedded in billing webhook line-item CSV
 * download links. `PUBLIC_BASE_URL` is validated at boot (see env.validation.ts)
 * — required everywhere, and required to be an https URL with a TLD in
 * production. This helper enforces the no-silent-localhost-fallback rule at the
 * call site: in production a missing value is a hard error (a localhost/http
 * link is unreachable from a customer's billing system), while outside
 * production we fall back to the local dev URL.
 */
export function resolvePublicBaseUrl(): string {
  const fromEnv = process.env.PUBLIC_BASE_URL;
  if (fromEnv) return fromEnv;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('PUBLIC_BASE_URL is required in production (no localhost fallback for billing line-item URLs)');
  }
  return DEV_FALLBACK;
}
