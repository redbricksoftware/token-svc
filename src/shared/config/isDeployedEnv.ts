/**
 * Returns true for any environment other than explicit `development` or `test`.
 * Fail-safe allowlist: unset or unrecognized NODE_ENV values are treated as
 * deployed (strict security posture — SSRF pins on, TLS required, etc.).
 */
export function isDeployedEnv(nodeEnv: string | undefined = process.env.NODE_ENV): boolean {
  const normalized = (nodeEnv ?? '').trim().toLowerCase();
  return normalized !== 'development' && normalized !== 'test';
}
