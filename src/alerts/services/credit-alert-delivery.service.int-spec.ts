/**
 * Integration tests for CreditAlertDeliveryService — exercises the full
 * deliver(job) path against TestContainers Postgres, a real loopback
 * `http.createServer` listener for the org webhook leg, and a mocked
 * SvcNotifyClient for the svc-bridge leg.
 *
 * Mirrors alert-delivery.service.int-spec.ts's webhook-testing approach:
 * under native ESM `jest.mock()` does NOT intercept static imports (fetchPinned
 * is a static import inside the SUT), so we use WEBHOOK_URL_POLICY_RELAXED to
 * bypass the SSRF guard and hit a real in-process HTTP server instead of trying
 * to mock fetchPinned directly. SvcNotifyClient, by contrast, IS a NestJS
 * constructor-injected dependency, so it's swapped for a jest.fn() stub via a
 * `{ provide: SvcNotifyClient, useValue: ... }` override — the standard NestJS
 * DI mocking path, no ESM gymnastics needed.
 */
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { signWebhookBody } from '@redbricksoftware/token-svc-shared-dto/network';
import { NotificationTypeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/notificationType.enum';
import type { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import { DeliverCreditAlertJob } from '../../jobs/job-payloads.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { SvcNotifyClient } from '../../shared/svc-notify.client.js';
import { deriveCreditAlertEventId } from '../../shared/billing-event-id.helper.js';
import { CreditAlertState } from '../entities/credit-alert-state.entity.js';
import { CreditAlertDeliveryService } from './credit-alert-delivery.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

process.env.WEBHOOK_URL_POLICY_RELAXED ??= 'true';

jest.setTimeout(180_000);

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface CreditAlertWebhookPayload {
  orgId: string;
  periodKey: string;
  thresholdKind: string;
  spentCredits: string;
  allotmentCredits: string;
  percent?: number;
}

interface CreditAlertStateRow {
  org_id: string;
  period_key: string;
  threshold_kind: string;
  delivered_at: Date | null;
}

describe('CreditAlertDeliveryService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let service: CreditAlertDeliveryService;
  let ds: DataSource;
  let svcNotify: { sendBillingEvent: jest.Mock };

  let server: http.Server;
  let serverPort: number;
  let nextStatus = 200;
  let captured: CapturedRequest[] = [];

  const SECRET = 'whsec_credit_int_test_secret';

  beforeAll(async () => {
    infra = await acquireIntInfra();

    svcNotify = { sendBillingEvent: jest.fn().mockResolvedValue(undefined) };

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, CreditAlertState],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, CreditAlertState]),
      ],
      providers: [CreditAlertDeliveryService, { provide: SvcNotifyClient, useValue: svcNotify }],
    }).compile();

    service = module.get(CreditAlertDeliveryService);
    ds = module.get(DataSource);
    await module.init();

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        captured.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = nextStatus;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    serverPort = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`DELETE FROM credit_alert_state`);
    await ds.query(`DELETE FROM organizations`);
    captured = [];
    nextStatus = 200;
    svcNotify.sendBillingEvent.mockReset();
    svcNotify.sendBillingEvent.mockResolvedValue(undefined);
  });

  const hookUrl = (path = '/hook') => `http://127.0.0.1:${serverPort}${path}`;

  async function insertOrg(
    opts: {
      name?: string;
      alertWebhookUrl?: string | null;
      alertWebhookSecret?: string | null;
      emailRecipients?: string[];
    } = {},
  ): Promise<string> {
    const result: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (
         name, alert_webhook_url, alert_webhook_secret, email_recipients, currency
       ) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [opts.name ?? 'Credit Delivery Test Org', opts.alertWebhookUrl === undefined ? hookUrl() : opts.alertWebhookUrl, opts.alertWebhookSecret === undefined ? SECRET : opts.alertWebhookSecret, opts.emailRecipients ?? ['ops@example.com'], 'USD'],
    );
    return result[0].id;
  }

  async function insertCreditAlertState(orgId: string, periodKey: string, thresholdKind: string): Promise<void> {
    await ds.query(`INSERT INTO credit_alert_state (org_id, period_key, threshold_kind) VALUES ($1, $2, $3)`, [orgId, periodKey, thresholdKind]);
  }

  async function stateRow(orgId: string, periodKey: string, thresholdKind: string): Promise<CreditAlertStateRow | undefined> {
    const rows: CreditAlertStateRow[] = await ds.query(`SELECT org_id, period_key, threshold_kind, delivered_at FROM credit_alert_state WHERE org_id = $1 AND period_key = $2 AND threshold_kind = $3`, [orgId, periodKey, thresholdKind]);
    return rows[0];
  }

  function jobFor(orgId: string, overrides: Partial<DeliverCreditAlertJob> = {}): DeliverCreditAlertJob {
    return {
      orgId,
      periodKey: '2026-07',
      thresholdKind: 'PCT_80',
      type: NotificationTypeENUM.CREDIT_THRESHOLD,
      spentCredits: '800',
      allotmentCredits: '1000',
      percent: 80,
      ...overrides,
    };
  }

  it('happy path: webhook 200 + svc bridge called + delivered_at stamped', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'PCT_80');
    nextStatus = 200;

    await service.deliver(jobFor(orgId));

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe('POST');
    // svc-931-01: the id svc also gets over the bridge, under a signature with the time.
    expect(captured[0].headers['x-kf-event-id']).toBe(deriveCreditAlertEventId(orgId, '2026-07', 'PCT_80'));
    expect(captured[0].headers['x-kf-signature-v2']).toBe(signWebhookBody(`v2.${captured[0].headers['x-kf-timestamp'] as string}.${captured[0].headers['x-kf-event-id'] as string}.${captured[0].body}`, SECRET));

    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);
    const [dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
    expect(dto.organizationId).toBe(orgId);
    expect(dto.type).toBe(NotificationTypeENUM.CREDIT_THRESHOLD);
    expect(dto.emailRecipients).toEqual(['ops@example.com']);
    expect(typeof dto.title).toBe('string');
    expect(typeof dto.body).toBe('string');

    const row = await stateRow(orgId, '2026-07', 'PCT_80');
    expect(row?.delivered_at).toBeInstanceOf(Date);
  });

  it('svc bridge data payload carries only credit numbers + metadata (no secrets/PII)', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'PCT_80');

    await service.deliver(jobFor(orgId));

    const [dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
    expect(dto.data).toEqual({
      orgId,
      periodKey: '2026-07',
      thresholdKind: 'PCT_80',
      spentCredits: '800',
      allotmentCredits: '1000',
      percent: 80,
    });
  });

  it('signature correctness: X-KF-Signature header matches signWebhookBody(body, secret); payload has credit fields', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'PCT_80');

    await service.deliver(jobFor(orgId));

    expect(captured).toHaveLength(1);
    const sigHeader = captured[0].headers['x-kf-signature'];
    expect(typeof sigHeader).toBe('string');
    const expected = signWebhookBody(captured[0].body, SECRET);
    expect(sigHeader).toBe(expected);

    const parsed = JSON.parse(captured[0].body) as CreditAlertWebhookPayload;
    expect(parsed).toEqual({
      orgId,
      periodKey: '2026-07',
      thresholdKind: 'PCT_80',
      spentCredits: '800',
      allotmentCredits: '1000',
      percent: 80,
    });
  });

  it('TOK-BUG-005: 5xx webhook response → service still throws (bounded BullMQ retry), but svc bridge (primary) already fired and delivered_at is already stamped', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'PCT_80');
    nextStatus = 500;

    await expect(service.deliver(jobFor(orgId))).rejects.toThrow(/webhook returned 500/);

    expect(captured).toHaveLength(1);
    // Primary channel is no longer suppressed by a broken optional webhook.
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);

    // delivered_at reflects "primary channel notified", not "webhook succeeded" —
    // this is what lets Task 16's reconcile sweep stop resurrecting the alert
    // once BullMQ's own bounded retry (attempts:6) exhausts (TOK-BUG-011).
    const row = await stateRow(orgId, '2026-07', 'PCT_80');
    expect(row?.delivered_at).toBeInstanceOf(Date);
  });

  it('TOK-BUG-005: a retry after a webhook failure does not re-send a duplicate primary notification', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'PCT_80');
    nextStatus = 500;
    await expect(service.deliver(jobFor(orgId))).rejects.toThrow(/webhook returned 500/);
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);

    // Simulate BullMQ's retry: webhook now healthy.
    nextStatus = 200;
    await service.deliver(jobFor(orgId), 2);

    // Primary channel fired exactly once across both attempts — delivered_at
    // was already set on attempt 1, so attempt 2 skips straight to the webhook.
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(2);
  });

  // token-svc-001-01, token-svc-017-02: the alert counted as delivered, and nobody ever got it.
  describe('while svc is away', () => {
    beforeEach(() => svcNotify.sendBillingEvent.mockRejectedValue(new Error('svc is away')));

    it('the alert stays undelivered and the job fails, so that it is sent again', async () => {
      const orgId = await insertOrg();
      await insertCreditAlertState(orgId, '2026-07', 'PCT_80');
      await expect(service.deliver(jobFor(orgId))).rejects.toThrow('svc is away');
      expect((await stateRow(orgId, '2026-07', 'PCT_80'))!.delivered_at).toBeNull();

      svcNotify.sendBillingEvent.mockResolvedValue(undefined);
      await service.deliver(jobFor(orgId), 2);
      expect((await stateRow(orgId, '2026-07', 'PCT_80'))!.delivered_at).not.toBeNull();
    });

    it('the webhook of the org is called all the same, and once only, however often svc is tried', async () => {
      const orgId = await insertOrg({ alertWebhookUrl: hookUrl(), alertWebhookSecret: SECRET });
      await insertCreditAlertState(orgId, '2026-07', 'PCT_80');
      nextStatus = 500;
      await expect(service.deliver(jobFor(orgId))).rejects.toThrow();
      nextStatus = 200;
      for (const attempt of [2, 3, 4]) await expect(service.deliver(jobFor(orgId), attempt)).rejects.toThrow('svc is away');
      expect(captured).toHaveLength(2); // the one that failed, and one more
    });
  });

  it('a recorded overage goes to svc with the figures of the close, and to no webhook', async () => {
    const orgId = await insertOrg({ alertWebhookUrl: hookUrl(), alertWebhookSecret: SECRET });
    await insertCreditAlertState(orgId, '2026-07', 'OVERAGE_CLOSED');
    await service.deliver(jobFor(orgId, { thresholdKind: 'OVERAGE_CLOSED', type: NotificationTypeENUM.CREDIT_OVERAGE, spentCredits: '30', allotmentCredits: '100', percent: undefined }));
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: orgId,
        eventId: deriveCreditAlertEventId(orgId, '2026-07', 'OVERAGE_CLOSED'),
        type: NotificationTypeENUM.CREDIT_OVERAGE,
        title: 'Credit overage recorded for period 2026-07',
        data: { orgId, periodKey: '2026-07', overageCredits: '30', billingMode: 'POSTPAID', status: 'PENDING' },
      }),
    );
    expect(captured).toHaveLength(0);
  });

  describe('TOK-BUG-011 residual: stable eventId on the svc-bridge payload', () => {
    it('eventId is a valid UUID matching the deterministic derivation for (org, period, kind)', async () => {
      const orgId = await insertOrg();
      await insertCreditAlertState(orgId, '2026-07', 'PCT_80');

      await service.deliver(jobFor(orgId));

      const [dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
      expect(dto.eventId).toBe(deriveCreditAlertEventId(orgId, '2026-07', 'PCT_80'));
    });

    it('a re-send of the SAME logical alert after the delivered_at crash window carries the IDENTICAL eventId', async () => {
      const orgId = await insertOrg();
      await insertCreditAlertState(orgId, '2026-07', 'PCT_80');

      await service.deliver(jobFor(orgId));
      const [firstDto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];

      // Simulate the exact TOK-BUG-011 residual: the process died AFTER
      // sendBillingEvent succeeded but BEFORE the delivered_at UPDATE
      // committed. A BullMQ retry (or Task 16's reconcileUndelivered) then
      // re-enters deliver() with deliveredAt still null.
      await ds.query(`UPDATE credit_alert_state SET delivered_at = NULL WHERE org_id = $1 AND period_key = $2 AND threshold_kind = $3`, [orgId, '2026-07', 'PCT_80']);

      await service.deliver(jobFor(orgId), 2);
      expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(2);
      const [secondDto] = svcNotify.sendBillingEvent.mock.calls[1] as [BillingEventDTO];

      expect(secondDto.eventId).toBe(firstDto.eventId);
    });

    it("reconcileUndelivered's freshly-recomputed spentCredits/percent does not change the eventId — proves reconcile resends derive the SAME id", async () => {
      // reconcileUndelivered() re-derives spentCredits from a live
      // CreditGateService.creditVerdict() call and rebuilds a
      // DeliverCreditAlertJob from just {orgId, periodKey, thresholdKind} —
      // it does NOT replay the original job payload. This asserts the
      // eventId is insensitive to that recompute (it must be, since it's
      // derived only from the three identity fields), which is exactly what
      // lets a reconcile-triggered resend collapse with the original attempt
      // on svc's side instead of double-notifying.
      const orgId = await insertOrg();
      await insertCreditAlertState(orgId, '2026-07', 'PCT_80');

      await service.deliver(jobFor(orgId, { spentCredits: '800', percent: 80 }));
      const [firstDto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];

      await ds.query(`UPDATE credit_alert_state SET delivered_at = NULL WHERE org_id = $1 AND period_key = $2 AND threshold_kind = $3`, [orgId, '2026-07', 'PCT_80']);
      // Different spentCredits/percent — as a live reconcile recompute would produce.
      await service.deliver(jobFor(orgId, { spentCredits: '950', percent: 95 }), 2);
      const [secondDto] = svcNotify.sendBillingEvent.mock.calls[1] as [BillingEventDTO];

      expect(secondDto.eventId).toBe(firstDto.eventId);
      // Sanity: the two calls really did carry different volatile payloads —
      // otherwise a same-eventId assertion would be trivially true for the
      // wrong reason (e.g. jobFor's overrides silently no-op'd).
      expect((firstDto.data as { spentCredits: string }).spentCredits).not.toBe((secondDto.data as { spentCredits: string }).spentCredits);
    });

    it('negative control: two DIFFERENT logical alerts (different thresholdKind, same org+period) get DIFFERENT eventIds', async () => {
      const orgId = await insertOrg();
      await insertCreditAlertState(orgId, '2026-07', 'PCT_80');
      await insertCreditAlertState(orgId, '2026-07', 'CUTOFF');

      await service.deliver(jobFor(orgId, { thresholdKind: 'PCT_80', percent: 80 }));
      await service.deliver(jobFor(orgId, { thresholdKind: 'CUTOFF', percent: undefined }));

      const [pct80Dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
      const [cutoffDto] = svcNotify.sendBillingEvent.mock.calls[1] as [BillingEventDTO];
      expect(pct80Dto.eventId).not.toBe(cutoffDto.eventId);
      // And both still match the independent derivation — this is the bar a
      // vacuous "not.toBe" alone wouldn't clear (e.g. two different random
      // ids would also differ).
      expect(pct80Dto.eventId).toBe(deriveCreditAlertEventId(orgId, '2026-07', 'PCT_80'));
      expect(cutoffDto.eventId).toBe(deriveCreditAlertEventId(orgId, '2026-07', 'CUTOFF'));
    });
  });

  it('no webhook URL configured → no POST, svc bridge still called, delivered_at stamped', async () => {
    const orgId = await insertOrg({ alertWebhookUrl: null, alertWebhookSecret: null });
    await insertCreditAlertState(orgId, '2026-07', 'CUTOFF');

    await service.deliver(jobFor(orgId, { thresholdKind: 'CUTOFF', percent: undefined }));

    expect(captured).toHaveLength(0);
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);
    const [dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
    expect(dto.type).toBe(NotificationTypeENUM.CREDIT_THRESHOLD);

    const row = await stateRow(orgId, '2026-07', 'CUTOFF');
    expect(row?.delivered_at).toBeInstanceOf(Date);
  });

  it('webhook URL set but secret null → throws (configuration error, retryable); bridge (primary) still fires and delivered_at is stamped', async () => {
    const orgId = await insertOrg({ alertWebhookSecret: null });
    await insertCreditAlertState(orgId, '2026-07', 'PCT_80');

    await expect(service.deliver(jobFor(orgId))).rejects.toThrow(/alert_webhook_secret missing/);

    expect(captured).toHaveLength(0);
    // TOK-BUG-005: the primary channel is not gated on the webhook config being valid.
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);

    const row = await stateRow(orgId, '2026-07', 'PCT_80');
    expect(row?.delivered_at).toBeInstanceOf(Date);
  });

  it('unknown org → throws', async () => {
    await expect(service.deliver(jobFor('00000000-0000-0000-0000-000000000000'))).rejects.toThrow(/not found/);
  });

  it('CUTOFF/OVERAGE_CAP kinds (no percent) omit percent from the webhook payload and svc bridge data', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'OVERAGE_CAP');

    await service.deliver(jobFor(orgId, { thresholdKind: 'OVERAGE_CAP', type: NotificationTypeENUM.CREDIT_OVERAGE, percent: undefined }));

    const parsed = JSON.parse(captured[0].body) as CreditAlertWebhookPayload;
    expect(parsed.percent).toBeUndefined();

    const [dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
    expect(dto.type).toBe(NotificationTypeENUM.CREDIT_OVERAGE);
    expect((dto.data as unknown as CreditAlertWebhookPayload).percent).toBeUndefined();
  });

  it('OVERAGE_STARTED says that usage continues and is billed', async () => {
    const orgId = await insertOrg();
    await insertCreditAlertState(orgId, '2026-07', 'OVERAGE_STARTED');

    await service.deliver(jobFor(orgId, { thresholdKind: 'OVERAGE_STARTED', type: NotificationTypeENUM.CREDIT_OVERAGE, percent: undefined }));

    const [dto] = svcNotify.sendBillingEvent.mock.calls[0] as [BillingEventDTO];
    expect(dto.title).toMatch(/credits used up, usage continues as overage/i);
    expect(dto.body).toMatch(/further usage continues and is billed as overage/i);
    expect(dto.body).not.toMatch(/OVERAGE_STARTED|threshold/);
  });

  it('T22 review Minor finding #3: missing credit_alert_state row at stamp time → does not throw (both legs already ran), logs a warning instead of silently reporting success', async () => {
    const orgId = await insertOrg();
    // Deliberately skip insertCreditAlertState — simulates the row having been
    // removed (manual cleanup / migration edge case) between the evaluator's
    // claim-insert and this delivery attempt.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.deliver(jobFor(orgId))).resolves.toBeUndefined();

    // Both legs still ran — the missing row is only discovered at the final stamp step.
    expect(captured).toHaveLength(1);
    expect(svcNotify.sendBillingEvent).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/credit_alert_state row missing.*org=.*period=2026-07.*kind=PCT_80/));

    const row = await stateRow(orgId, '2026-07', 'PCT_80');
    expect(row).toBeUndefined();

    warnSpy.mockRestore();
  });
});
