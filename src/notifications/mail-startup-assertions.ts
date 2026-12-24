import { isDeployedEnv } from '../shared/config/isDeployedEnv.js';

/**
 * TOK-BUG-006: refuse to boot in a deployed env (production or staging) if no
 * real mail provider is selected. The default LogMailerService writes email
 * metadata to stdout only (body intentionally omitted) — that made the ops
 * integrity-drift alert (IntegrityCheckService.alertOps, a money-integrity
 * control: the human signal for a rollup-vs-events cost mismatch) and the
 * customer-facing billing-export-failure email (BillingDeliveryService
 * .recordFailure) silent no-ops in production, while `emailSent`-style
 * bookkeeping elsewhere could still read as "delivered". Ported from svc's
 * `mail/mailStartupAssertions.ts::assertMailProductionConfig` (same shape),
 * using token-svc's own local `isDeployedEnv` copy (token-svc cannot import
 * from the svc package).
 */
export function assertMailProductionConfig(): void {
  if (!isDeployedEnv()) return;
  const provider = (process.env.MAILER_PROVIDER ?? '').toLowerCase().trim();
  if (!provider) {
    throw new Error(`FATAL: MAILER_PROVIDER must be set in a deployed env (got: <unset>).`);
  }
  if (provider === 'log') {
    throw new Error(`FATAL: MAILER_PROVIDER='log' is the dev log mailer and must not run in a deployed env.`);
  }
  if (provider === 'ses') {
    if (!process.env.AWS_REGION) {
      throw new Error(`FATAL: AWS_REGION must be set in a deployed env when MAILER_PROVIDER='ses'.`);
    }
    if (!process.env.MAIL_FROM_ADDRESS) {
      throw new Error(`FATAL: MAIL_FROM_ADDRESS must be set in a deployed env when MAILER_PROVIDER='ses'.`);
    }
  }
}
