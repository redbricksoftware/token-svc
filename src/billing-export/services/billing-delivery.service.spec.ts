/**
 * Unit tests for BillingDeliveryService — SSRF guard + outbound signing.
 * All dependencies mocked; no DB or network required.
 *
 * ESM note: `jest.mock()` does not intercept static ESM imports. We use
 * `jest.unstable_mockModule` + dynamic `import()` (the documented jest-ESM
 * pattern). `signWebhookBody` stays real via the `...actual` spread. The `jest`
 * global comes from the test-support/jest-esm-globals shim.
 *
 * XC-injection-sandbox-F5: the delivery service now uses fetchPinned (single
 * DNS resolution + redirect:'error') instead of two-step assertPublicUrlAsync +
 * fetch. We mock fetchPinned here so the unit test doesn't spin up DNS/network.
 */
import { jest as jestEsm } from '@jest/globals';
import { createHash } from 'node:crypto';
import type { Repository } from 'typeorm';
import type { DeliverBillingJob } from '../../jobs/job-payloads.js';
import type { MailService } from '../../notifications/mail.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { BillingExportRun } from '../entities/billing-export-run.entity.js';
import type { SignedUrlService } from './signed-url.service.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { URL_PLACEHOLDER } from '../utils/url-placeholder.js';

// Mock fetchPinned so the unit test controls SSRF rejection and response status.
type FetchPinnedFn = <T>(rawUrl: string, init: RequestInit, consume: (resp: Response) => Promise<T>, field?: string) => Promise<T>;
const fetchPinnedMock = jest.fn() as jest.MockedFunction<FetchPinnedFn>;
jestEsm.unstable_mockModule('../../shared/fetch-pinned.js', () => ({
  fetchPinned: fetchPinnedMock,
  SsrfPolicyError: class SsrfPolicyError extends Error {
    name = 'SsrfPolicyError';
  },
}));

// SUT + the (real, via spread) signWebhookBody must be imported AFTER the mock.
const { BillingDeliveryService } = await import('./billing-delivery.service.js');
const { signWebhookBody } = await import('@redbricksoftware/token-svc-shared-dto/network');

const job: DeliverBillingJob = {
  exportRunId: 'run-1',
  orgId: 'org-1',
  periodStart: '2026-05-01T00:00:00.000Z',
  periodEnd: '2026-06-01T00:00:00.000Z',
};

// The hash gate (billingdeliv-1-1) now runs BEFORE fetchPinned, so a run that
// should deliver must carry the payload_hash deliver() will recompute. Build it
// with the REAL canonicalJson/URL_PLACEHOLDER the SUT uses so it cannot drift.
// breakdownJson: [] makes deliver() use the stored breakdown (no live-query
// fallback) → empty breakdown, matching this hash.
const RUN_TOTALS = { totalCostCents: 100, eventCount: 5, breakdownJson: [] as unknown[] };
const VALID_PAYLOAD_HASH = createHash('sha256')
  .update(
    canonicalJson({
      orgId: 'org-1',
      currency: 'USD',
      period: { start: job.periodStart, end: job.periodEnd },
      totalCents: String(RUN_TOTALS.totalCostCents),
      eventCount: String(RUN_TOTALS.eventCount),
      breakdownByModel: RUN_TOTALS.breakdownJson,
      lineItemsUrl: `${URL_PLACEHOLDER}run-1`,
    }),
  )
  .digest('hex');

function makeRunRepo(overrides: Partial<BillingExportRun> = {}): jest.Mocked<Repository<BillingExportRun>> {
  return {
    findOne: jest.fn().mockResolvedValue({ id: 'run-1', attempts: 0, payloadHash: VALID_PAYLOAD_HASH, ...RUN_TOTALS, ...overrides }),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    manager: { query: jest.fn().mockResolvedValue([]) },
  } as unknown as jest.Mocked<Repository<BillingExportRun>>;
}

function makeOrgRepo(): jest.Mocked<Repository<Organization>> {
  return {
    findOne: jest.fn().mockResolvedValue({
      id: 'org-1',
      name: 'Org',
      currency: 'USD',
      billingWebhookUrl: 'https://hook.example.com/billing',
      billingWebhookSecret: 'whsec_billing',
      emailRecipients: [],
    }),
  } as unknown as jest.Mocked<Repository<Organization>>;
}

function makeSignedUrl(): jest.Mocked<SignedUrlService> {
  return {
    sign: jest.fn().mockReturnValue('signed-token'),
    signForWebhook: jest.fn().mockReturnValue('signed-webhook-token'),
  } as unknown as jest.Mocked<SignedUrlService>;
}

function makeMail(): MailService {
  return { send: jest.fn().mockResolvedValue(undefined) };
}

describe('BillingDeliveryService — SSRF + signing', () => {
  beforeEach(() => {
    fetchPinnedMock.mockReset();
    // Default: simulate a successful 200 response.
    fetchPinnedMock.mockImplementation(async (_url, _init, consume) => {
      return consume({ status: 200, ok: true } as Response);
    });
  });

  it('throws and never delivers when fetchPinned rejects (SSRF / private IP)', async () => {
    fetchPinnedMock.mockRejectedValueOnce(new Error('billingWebhookUrl: host not allowed'));
    const svc = new BillingDeliveryService(makeRunRepo(), makeOrgRepo(), makeSignedUrl(), makeMail());
    await expect(svc.deliver(job)).rejects.toThrow(/billingWebhookUrl/);
  });

  // billingdeliv-1-1: an empty payload_hash (build crashed between INSERT and the
  // hash UPDATE) must REFUSE, not skip verification and deliver unverified.
  it('refuses (throws HASH_INTEGRITY) and never POSTs when payload_hash is empty', async () => {
    const svc = new BillingDeliveryService(makeRunRepo({ payloadHash: '' }), makeOrgRepo(), makeSignedUrl(), makeMail());
    await expect(svc.deliver(job)).rejects.toThrow(/HASH_INTEGRITY/);
    await expect(svc.deliver(job)).rejects.toThrow(/payload_hash is empty/);
    // The hash gate short-circuits before the outbound webhook call.
    expect(fetchPinnedMock).not.toHaveBeenCalled();
  });

  it('delivers what the version before made of an export of this one: it left late_json and not_billed_json there (token-svc-928-03)', async () => {
    const lateJson = [{ month: '2026-04', totalCents: '20', eventCount: '1', breakdownByModel: [] }];
    const notBilledJson = [{ kind: 'own_key' as const, costCents: '7', eventCount: '1' }];
    const deliver = (builtHash: string) => new BillingDeliveryService(makeRunRepo({ lateJson, notBilledJson, builtHash }), makeOrgRepo(), makeSignedUrl(), makeMail()).deliver(job);
    await deliver('of the export before');
    expect(fetchPinnedMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchPinnedMock.mock.calls[0][1].body as string)).not.toHaveProperty('lateUsage');
    await expect(deliver(VALID_PAYLOAD_HASH)).rejects.toThrow(/payload_hash mismatch/);
  });

  it('signs the body with shared signWebhookBody under the X-TokenSvc-Signature header', async () => {
    let capturedInit: RequestInit | undefined;
    fetchPinnedMock.mockImplementation(async (_url, init, consume) => {
      capturedInit = init;
      return consume({ status: 200, ok: true } as Response);
    });
    const svc = new BillingDeliveryService(makeRunRepo(), makeOrgRepo(), makeSignedUrl(), makeMail());
    await svc.deliver(job);
    expect(fetchPinnedMock).toHaveBeenCalledTimes(1);
    const headers = (capturedInit?.headers ?? {}) as Record<string, string>;
    expect(headers['X-TokenSvc-Signature']).toBe(signWebhookBody(capturedInit?.body as string, 'whsec_billing'));
    expect(headers['x-token-signature']).toBeUndefined();
  });

  it('sends the same event id with every attempt, and another one when the figures of the period have changed (svc-931-01)', async () => {
    const sent: Record<string, string>[] = [];
    fetchPinnedMock.mockImplementation(async (_url, init, consume) => {
      sent.push(init.headers as Record<string, string>);
      return consume({ status: 200, ok: true } as Response);
    });
    const deliver = (run: Partial<BillingExportRun> = {}) => new BillingDeliveryService(makeRunRepo(run), makeOrgRepo(), makeSignedUrl(), makeMail()).deliver(job);
    await deliver();
    await deliver();
    // The same run with one event more, as `hashable` in the export service hashes it.
    const body = { orgId: 'org-1', currency: 'USD', period: { start: job.periodStart, end: job.periodEnd }, totalCents: '100', eventCount: '6', breakdownByModel: [], lineItemsUrl: `${URL_PLACEHOLDER}run-1` };
    await deliver({ eventCount: 6 as unknown as BillingExportRun['eventCount'], payloadHash: createHash('sha256').update(canonicalJson(body)).digest('hex') });

    const ids = sent.map((headers) => headers['X-TokenSvc-Event-Id']);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(sent[0]['X-TokenSvc-Signature-V2']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});
