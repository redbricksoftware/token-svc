import { Injectable, Logger, Optional } from '@nestjs/common';
import { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { fetchPinned } from '../../shared/fetch-pinned.js';
import { webhookAllowedHosts } from '../../shared/webhook-url-policy.js';
import { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { MailService } from '../../notifications/mail.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { resolvePublicBaseUrl } from '../../shared/public-base-url.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { SignedUrlService } from './signed-url.service.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { BREAKDOWN_SQL, BreakdownRow, mapBreakdownRows } from '../utils/breakdown-query.js';
import { isOldRun, payloadOf } from '../utils/run-contents.js';
import { URL_PLACEHOLDER } from '../utils/url-placeholder.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { deriveBillingExportEventId } from '../../shared/billing-event-id.helper.js';
import { signedWebhookHeaders } from '../../shared/signed-webhook-headers.helper.js';
import { safeOrgName } from '../../notifications/safe-mail-text.helper.js';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Maximum byte length for `last_error` stored in the DB (BILL-7).
 * Prevents runaway stack traces from bloating the row.
 */
const LAST_ERROR_MAX_BYTES = 2048;

/** Truncate an error string to at most LAST_ERROR_MAX_BYTES UTF-8 bytes (BILL-7). */
function truncateError(msg: string): string {
  const buf = Buffer.from(msg, 'utf8');
  if (buf.length <= LAST_ERROR_MAX_BYTES) return msg;
  return buf.subarray(0, LAST_ERROR_MAX_BYTES).toString('utf8') + '…[truncated]';
}

/**
 * Stable, machine-readable failure codes for the throws in `deliver()` that map
 * to a *specific* customer-facing summary (billingdeliv-1-5). Previously
 * `customerSafeFailureSummary` classified by REGEX-matching `failedReason`
 * substrings ('missing for org', 'payload_hash mismatch', 'webhook returned N'),
 * so rewording any throw message silently degraded the specific summary to the
 * generic default. The code is embedded as a leading `[CODE] ` token in the
 * Error message (via BillingDeliveryError) so it survives the BullMQ boundary —
 * `failedReason` is only `error.message`, not the Error object — and the
 * classifier keys off the code, never the free-text remainder.
 */
export enum BillingDeliveryFailureCode {
  /** billing_webhook_url / billing_webhook_secret not configured on the org. */
  WEBHOOK_CONFIG_MISSING = 'WEBHOOK_CONFIG_MISSING',
  /** Empty/absent payload_hash or a stored↔recomputed hash mismatch (BILL-5). */
  HASH_INTEGRITY = 'HASH_INTEGRITY',
  /** The customer webhook endpoint returned a non-2xx status. */
  WEBHOOK_NON_2XX = 'WEBHOOK_NON_2XX',
}

/**
 * Error whose `message` carries a stable `[CODE] ` prefix (billingdeliv-1-5).
 * Throw sites keep a human-readable `detail`; the code is what
 * `customerSafeFailureSummary` classifies on, so the detail can be reworded
 * freely without silently changing the customer email.
 */
export class BillingDeliveryError extends Error {
  constructor(
    readonly code: BillingDeliveryFailureCode,
    detail: string,
  ) {
    super(`[${code}] ${detail}`);
    this.name = 'BillingDeliveryError';
  }
}

/** Extract the leading `[CODE]` token from a `failedReason` string, if present. */
const FAILURE_CODE_PREFIX_RE = /^\[([A-Z0-9_]+)\]/;

/**
 * Map an internal delivery-failure detail to a customer-safe summary before it
 * is emailed to `org.emailRecipients` (TOKSVC-XUX-003). `error` is BullMQ's
 * `failedReason`, which can be ANY internal throw from `deliver()`: SSRF
 * policy rejections (`fetchPinned`'s "host not allowed"), the payload-hash
 * mismatch message, missing-config errors, raw TypeORM/undici error strings,
 * etc. None of that internal diagnostic detail belongs in a customer's inbox.
 * The raw (truncated) `error` is still stored verbatim in `lastError`
 * (admin-only, via serializeRun) and logged — only the outbound EMAIL is
 * redacted to one of a small allow-listed set of summaries.
 *
 * billingdeliv-1-5: classification is now by the structured
 * BillingDeliveryFailureCode carried in the message prefix, NOT free-text
 * substring matching. Anything without a recognised code (SSRF rejections, raw
 * driver errors, run/org-not-found) falls to the generic default — the safe
 * fallback.
 */
function customerSafeFailureSummary(error: string): string {
  const code = FAILURE_CODE_PREFIX_RE.exec(error)?.[1];
  switch (code) {
    case BillingDeliveryFailureCode.WEBHOOK_CONFIG_MISSING:
      return 'Your billing webhook is not fully configured (a URL or secret is missing). Please check your webhook settings.';
    case BillingDeliveryFailureCode.HASH_INTEGRITY:
      return 'An internal consistency check prevented delivery — no billing data was sent. Please contact support.';
    case BillingDeliveryFailureCode.WEBHOOK_NON_2XX:
      return 'Your billing webhook endpoint did not return a success response. Please verify it is reachable and returns a 2xx status.';
    default:
      return 'Billing export delivery failed after multiple attempts due to an internal or connectivity issue. Please contact support if this persists.';
  }
}

/**
 * Delivers a previously-built billing export to the org's billingWebhookUrl.
 *
 * BillingExportService persists the run row, payload_hash, and breakdown_json
 * at build time. This service reads the stored breakdown (BILL-4) rather than
 * re-deriving it from usage_events, then verifies that the recomputed hash
 * matches the stored payload_hash before POSTing (BILL-5).
 *
 * On 2xx → mark `delivered`. On any other outcome → throw, BullMQ retries.
 * After retries are exhausted, BillingFailureListener calls recordFailure().
 *
 * lineItemsUrl (TOKSVC-ARCH-003): embeds a signed, admin-guard-free download
 * link the CUSTOMER's billing system fetches directly — see main.ts's HOST
 * comment for the explicit public-ingress carve-out this requires.
 */
@Injectable()
export class BillingDeliveryService {
  private readonly logger = new Logger(BillingDeliveryService.name);

  constructor(
    @InjectRepository(BillingExportRun) private readonly runRepo: Repository<BillingExportRun>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly signedUrl: SignedUrlService,
    private readonly mail: MailService,
    @Optional() private readonly tenantCrypto?: TenantCryptoService,
  ) {}

  private async resolveBillingWebhookSecret(org: Organization): Promise<string | null> {
    if (org.billingWebhookSecretEnc && this.tenantCrypto) {
      return this.tenantCrypto.decryptForOrg(org.id, 'organizations.billing_webhook_secret', org.billingWebhookSecretEnc);
    }
    return org.billingWebhookSecret ?? null;
  }

  /**
   * Called by JobsDispatcher for each deliver-billing job. Throws to retry.
   *
   * @param attempt The 1-based attempt number (BullMQ `job.attemptsMade + 1`),
   *   threaded from the dispatcher (billingdeliv-1-4). Persisted verbatim on the
   *   delivered row's `attempts` column so a delivery that recovers after N
   *   intermediate BullMQ retries records the AUTHORITATIVE count — not the
   *   stale `run.attempts + 1` (which was always 1, since `run.attempts` is
   *   never bumped between retries).
   */
  async deliver(job: DeliverBillingJob, attempt = 1): Promise<void> {
    const run = await this.runRepo.findOne({ where: { id: job.exportRunId } });
    if (!run) throw new Error(`BillingExportRun ${job.exportRunId} not found`);
    const org = await this.orgRepo.findOne({ where: { id: job.orgId } });
    if (!org) throw new Error(`Organization ${job.orgId} not found`);
    if (!org.billingWebhookUrl) throw new BillingDeliveryError(BillingDeliveryFailureCode.WEBHOOK_CONFIG_MISSING, `billing_webhook_url missing for org ${org.id}`);
    const billingSecret = await this.resolveBillingWebhookSecret(org);
    if (!billingSecret) throw new BillingDeliveryError(BillingDeliveryFailureCode.WEBHOOK_CONFIG_MISSING, `billing_webhook_secret missing for org ${org.id}`);

    // BILL-4: use the stored breakdown (persisted at build time) rather than
    // re-querying usage_events. If the column is NULL (pre-migration rows),
    // fall back to a live query for backwards compatibility.
    let breakdownByModel: ReturnType<typeof mapBreakdownRows>;
    if (run.breakdownJson != null) {
      breakdownByModel = run.breakdownJson;
    } else {
      this.logger.warn(`BillingExportRun ${run.id}: breakdown_json is null (pre-migration row) — falling back to live query`);
      const breakdownRows: BreakdownRow[] = await this.runRepo.manager.query(BREAKDOWN_SQL, [job.orgId, new Date(job.periodStart), new Date(job.periodEnd)]);
      breakdownByModel = mapBreakdownRows(breakdownRows);
    }

    const base = resolvePublicBaseUrl();
    // token-svc-03-F2: use signForWebhook (7-day TTL) for the URL embedded in the
    // outbound webhook so billing systems that process webhooks asynchronously can
    // still fetch the CSV after the short resign-URL window (300s default).
    const sig = this.signedUrl.signForWebhook({ exportRunId: run.id, orgId: org.id });
    const lineItemsUrl = `${base}/v1/admin/organizations/${org.id}/exports/${run.id}.csv?sig=${sig}`;

    // The version before had neither of the two, and leaves them there when it sends a month again.
    const payload = payloadOf(
      { ...run, ...(isOldRun(run) ? { lateJson: null, notBilledJson: null } : {}), orgId: org.id, breakdownJson: breakdownByModel, periodStart: new Date(job.periodStart), periodEnd: new Date(job.periodEnd) },
      org.currency,
      lineItemsUrl,
    );

    // BILL-5 (billingdeliv-1-1): an empty/absent payload_hash is NOT "nothing to
    // verify" — the column is NOT NULL and seeded to '' by
    // BillingExportService.upsertAndEnqueue's INSERT *before* the real hash
    // UPDATE. A row still carrying '' means the build crashed in that window, so
    // there is no integrity anchor to check against. We must REFUSE rather than
    // deliver an unverified billing export. Throwing routes through the normal
    // failure path (BullMQ retries → BillingFailureListener → recordFailure),
    // marking the row failed and alerting ops instead of silently shipping it.
    if (!run.payloadHash) {
      const msg = `BillingExportRun ${run.id}: payload_hash is empty — the export build did not complete (crashed between INSERT and the hash UPDATE). Refusing to deliver an unverified billing export.`;
      this.logger.error(msg);
      throw new BillingDeliveryError(BillingDeliveryFailureCode.HASH_INTEGRITY, msg);
    }

    // BILL-5: verify the recomputed canonical hash matches the stored payload_hash.
    // The lineItemsUrl is replaced with a stable placeholder (same as build time).
    const hashable = { ...payload, lineItemsUrl: `${URL_PLACEHOLDER}${run.id}` };
    const recomputedHash = createHash('sha256').update(canonicalJson(hashable)).digest('hex');
    if (recomputedHash !== run.payloadHash) {
      // Do NOT deliver a payload that diverges from the stored hash.
      // This is a logic bug or data tampering — fail hard so the operator notices.
      const msg = `BillingExportRun ${run.id}: payload_hash mismatch — stored=${run.payloadHash} ` + `recomputed=${recomputedHash}. Refusing delivery to prevent divergent billing.`;
      this.logger.error(msg);
      throw new BillingDeliveryError(BillingDeliveryFailureCode.HASH_INTEGRITY, msg);
    }

    const body = JSON.stringify(payload);

    // BILL-16 + XC-injection-sandbox-F5: use fetchPinned (single-resolution
    // IP-pinning + redirect:'error') instead of the two-step assertWebhookTargetAllowed
    // + fetch pattern that has a DNS-rebinding TOCTOU window.
    const timeoutMs = parsePositiveIntEnv('WEBHOOK_TIMEOUT_MS', DEFAULT_WEBHOOK_TIMEOUT_MS);
    const httpStatus = await fetchPinned(
      org.billingWebhookUrl,
      {
        method: 'POST',
        headers: signedWebhookHeaders(body, billingSecret, deriveBillingExportEventId(run.id, run.payloadHash)),
        body,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => Promise.resolve(res.status),
      'billingWebhookUrl',
      { allowedHosts: webhookAllowedHosts() },
    );
    if (httpStatus < 200 || httpStatus >= 300) {
      throw new BillingDeliveryError(BillingDeliveryFailureCode.WEBHOOK_NON_2XX, `billing webhook returned ${httpStatus}`);
    }

    await this.runRepo.update(
      { id: run.id },
      {
        status: 'delivered',
        deliveredAt: new Date(),
        // billingdeliv-1-4: record the AUTHORITATIVE attempt count threaded from
        // the dispatcher (job.attemptsMade + 1), not the never-bumped
        // `run.attempts + 1` which always evaluated to 1 on a recovered delivery.
        attempts: attempt,
        lastError: null,
      },
    );
  }

  /**
   * Called by BillingFailureListener once BullMQ has exhausted all attempts.
   * Marks the run row failed and emails ops, once however often it is called. NEVER throws on mail failure —
   * the row update is the source of truth.
   */
  async recordFailure(job: DeliverBillingJob, attempts: number, error: string): Promise<void> {
    const run = await this.runRepo.findOne({ where: { id: job.exportRunId } });
    if (!run) return;

    // BILL-7: truncate error to at most LAST_ERROR_MAX_BYTES to prevent bloating the row.
    const safeError = truncateError(error);

    // Every pod hears of the failed job. The one that marks the row sends the mail;
    // a row that is no longer pending was marked, delivered or started again already.
    const { affected } = await this.runRepo.update(
      { id: run.id, status: 'pending' },
      {
        status: 'failed',
        attempts,
        lastError: safeError,
      },
    );
    if (!affected) return;

    const org = await this.orgRepo.findOne({ where: { id: job.orgId } });
    if (!org || !org.emailRecipients || org.emailRecipients.length === 0) return;

    // ARJ-8: sanitise org.name against SMTP/SES CRLF header-injection — mirrors
    // AlertDeliveryService.deliver() (TOKSVC-QUAL-007, previously only that path did this).
    const safeName = safeOrgName(org.name);
    // TOKSVC-XUX-003: never put the raw internal error (SSRF policy detail,
    // payload-hash tamper wording, config errors, etc.) in a customer-facing
    // email — lastError above already carries the full raw detail for admins.
    const customerSafeError = customerSafeFailureSummary(safeError);

    const subject = `[token-svc] billing export FAILED for ${safeName}`;
    const body =
      `Billing export for org ${safeName} (period ${job.periodStart} -> ${job.periodEnd}) ` + `failed after ${attempts} attempts.\n${customerSafeError}\n\nManual re-run: ` + `POST /v1/admin/organizations/${org.id}/billing-export/run?period=<YYYY-MM>`;
    for (const to of org.emailRecipients) {
      try {
        await this.mail.send({ to, subject, body });
      } catch (err) {
        this.logger.warn(`billing failure mail send failed for ${to}: ${String(err)}`);
      }
    }
  }
}
