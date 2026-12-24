/**
 * Returns the admin API key for use in e2e tests.
 *
 * The key is bootstrapped from ADMIN_BOOTSTRAP_KEY via AdminBootstrapService
 * (OnModuleInit) when the Nest app starts.  By the time a test calls this
 * helper the app is already initialised, so we just return the env var —
 * no DB access is performed here (token-svc-08-F7: dropped the unused
 * DataSource parameter that previously implied a DB write).
 */
export function seedAdminApiKey(): Promise<string> {
  const key = process.env.ADMIN_BOOTSTRAP_KEY;
  if (!key) throw new Error('ADMIN_BOOTSTRAP_KEY is not set — cannot seed admin key');
  return Promise.resolve(key);
}
