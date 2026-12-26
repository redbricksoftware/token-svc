import { jest as jestEsm } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { WebhookDeliveryStatusENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { parseTokenSvcWebhookEvent, verifyTokenSvcWebhook } from '@redbricksoftware/token-svc-sdk/webhooks';
import type { Repository } from 'typeorm';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { WebhookDelivery } from '../entities/webhook-delivery.entity.js';

const mockFetchPinned = jestEsm.fn<
  (
    url: string,
    init: { headers: Record<string, string>; body: string },
    consume: (res: { status: number; text: () => Promise<string> }) => Promise<{ status: number; errorBody: string }>,
    field?: string,
  ) => Promise<{ status: number; errorBody: string }>
>();

jestEsm.unstable_mockModule('../../shared/fetch-pinned.js', () => ({
  fetchPinned: mockFetchPinned,
  readResponseTextBounded: async (res: { text?: () => Promise<string> }, maxBytes: number) =>
    (await (res.text ? res.text() : Promise.resolve('')).catch(() => '')).slice(0, maxBytes),
}));

const { WebhookDeliveriesService, isWebhookEventAllowed } = await import('./webhook-deliveries.service.js');

describe('WebhookDeliveriesService', () => {
  const secret = 'whsec_delivery_test_secret_123456';

  beforeEach(() => {
    mockFetchPinned.mockReset();
  });

  it('evaluates alertEventFilter correctly', () => {
    expect(isWebhookEventAllowed({ alertEventFilter: null }, WebhookEventTypeENUM.METER_HARD_CAP_REACHED)).toBe(true);
    expect(isWebhookEventAllowed({ alertEventFilter: [] }, WebhookEventTypeENUM.METER_HARD_CAP_REACHED)).toBe(true);
    expect(
      isWebhookEventAllowed(
        { alertEventFilter: [WebhookEventTypeENUM.CREDIT_HARD_CAP_REACHED] },
        WebhookEventTypeENUM.METER_HARD_CAP_REACHED,
      ),
    ).toBe(false);
    expect(
      isWebhookEventAllowed(
        { alertEventFilter: [WebhookEventTypeENUM.METER_HARD_CAP_REACHED] },
        WebhookEventTypeENUM.METER_HARD_CAP_REACHED,
      ),
    ).toBe(true);
  });

  it('logs SKIPPED when filtered out, DELIVERED on 200, and FAILED on 502 with error body', async () => {
    const saved: WebhookDelivery[] = [];
    const deliveriesRepo = {
      create: jestEsm.fn((v: Partial<WebhookDelivery>) => ({
        id: `del-${saved.length + 1}`,
        createdAt: new Date('2026-12-25T00:00:00.000Z'),
        ...v,
      })),
      save: jestEsm.fn(async (v: WebhookDelivery) => {
        saved.push({ ...v });
        return v;
      }),
    };
    const orgRepo = { findOne: jestEsm.fn<() => Promise<unknown>>() };
    const svc = new WebhookDeliveriesService(
      deliveriesRepo as unknown as Repository<WebhookDelivery>,
      orgRepo as unknown as Repository<Organization>,
    );

    const org = {
      id: 'org-1',
      alertWebhookUrl: 'https://hooks.acme.test/alerts',
      alertWebhookSecret: secret,
      alertEventFilter: [WebhookEventTypeENUM.METER_HARD_CAP_REACHED],
    } as Organization;

    // Filtered out -> SKIPPED
    const skipped = await svc.deliverAndLog({
      org,
      eventId: 'evt-skip',
      eventType: WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED,
      payload: { eventType: WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED },
    });
    expect(skipped.status).toBe(WebhookDeliveryStatusENUM.SKIPPED);
    expect(mockFetchPinned).not.toHaveBeenCalled();

    // 200 -> DELIVERED + verifiable signature
    mockFetchPinned.mockImplementationOnce(async (_url, _init, consume) =>
      consume({ status: 200, text: async () => 'ok' }),
    );
    const ok = await svc.deliverAndLog({
      org,
      eventId: 'evt-ok',
      eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED,
      payload: { eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED, orgId: 'org-1' },
    });
    expect(ok.status).toBe(WebhookDeliveryStatusENUM.DELIVERED);
    expect(ok.httpStatus).toBe(200);
    expect(ok.latencyMs).not.toBeNull();
    const [, init] = mockFetchPinned.mock.calls[0]!;
    expect(verifyTokenSvcWebhook({ rawBody: init.body, headers: init.headers, secret }).valid).toBe(true);

    // 502 -> FAILED and throws by default
    mockFetchPinned.mockImplementationOnce(async (_url, _init, consume) =>
      consume({ status: 502, text: async () => 'bad gateway' }),
    );
    await expect(
      svc.deliverAndLog({
        org,
        eventId: 'evt-fail',
        eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED,
        payload: { eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED },
      }),
    ).rejects.toThrow(/502: bad gateway/);
    expect(saved[saved.length - 1]?.status).toBe(WebhookDeliveryStatusENUM.FAILED);
  });

  it('sends test ping verifiable by SDK and replays existing deliveries without throwing', async () => {
    const org = {
      id: 'org-1',
      alertWebhookUrl: 'https://hooks.acme.test/alerts',
      alertWebhookSecret: secret,
      alertEventFilter: [WebhookEventTypeENUM.METER_HARD_CAP_REACHED], // ignored for test & replay
    } as Organization;
    const deliveriesRepo = {
      create: jestEsm.fn((v: Partial<WebhookDelivery>) => ({
        id: 'del-test',
        createdAt: new Date('2026-12-25T00:00:00.000Z'),
        ...v,
      })),
      findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({
        id: 'del-old',
        orgId: 'org-1',
        eventId: 'evt-old',
        eventType: WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED,
        url: 'https://hooks.acme.test/alerts',
        payload: { eventType: WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED, orgId: 'org-1' },
        status: WebhookDeliveryStatusENUM.FAILED,
        attempts: 1,
        createdAt: new Date('2026-12-25T00:00:00.000Z'),
      }),
      save: jestEsm.fn(async (v: WebhookDelivery) => v),
    };
    const orgRepo = { findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue(org) };
    const svc = new WebhookDeliveriesService(
      deliveriesRepo as unknown as Repository<WebhookDelivery>,
      orgRepo as unknown as Repository<Organization>,
    );

    mockFetchPinned.mockImplementationOnce(async (_url, _init, consume) =>
      consume({ status: 200, text: async () => '' }),
    );
    const ping = await svc.sendTestWebhook('org-1', 'hello world');
    expect(ping.delivered).toBe(true);
    const [, testInit] = mockFetchPinned.mock.calls[0]!;
    const parsed = parseTokenSvcWebhookEvent(testInit.body);
    expect(parsed).toMatchObject({ eventType: WebhookEventTypeENUM.WEBHOOK_TEST, orgId: 'org-1', message: 'hello world' });

    mockFetchPinned.mockImplementationOnce(async (_url, _init, consume) =>
      consume({ status: 204, text: async () => '' }),
    );
    const replayed = await svc.replay('org-1', 'del-old');
    expect(replayed.status).toBe(WebhookDeliveryStatusENUM.DELIVERED);
    expect(replayed.attempts).toBe(2);

    orgRepo.findOne.mockResolvedValueOnce({ id: 'org-2', alertWebhookUrl: null, alertWebhookSecret: null });
    await expect(svc.sendTestWebhook('org-2')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('handles missing url, missing secret, tenantCrypto decryption, network error, replay 404s, and listForOrg pagination', async () => {
    const deliveriesRepo = {
      create: jestEsm.fn((v: Partial<WebhookDelivery>) => ({
        id: 'del-err',
        createdAt: new Date('2026-12-25T00:00:00.000Z'),
        ...v,
      })),
      save: jestEsm.fn(async (v: WebhookDelivery) => v),
      findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue(null),
      createQueryBuilder: jestEsm.fn(),
    };
    const orgRepo = { findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue(null) };
    const tenantCrypto = { decryptForOrg: jestEsm.fn(async () => 'decrypted-secret') };
    const svc = new WebhookDeliveriesService(
      deliveriesRepo as unknown as Repository<WebhookDelivery>,
      orgRepo as unknown as Repository<Organization>,
      tenantCrypto as never,
    );

    // Missing URL
    await expect(
      svc.deliverAndLog({
        org: { id: 'o1', alertWebhookUrl: null } as Organization,
        eventId: 'e1',
        eventType: 'T',
        payload: {},
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Missing secret with throwOnFailure=false returns FAILED row
    const noSecret = await svc.deliverAndLog({
      org: { id: 'o1', alertWebhookUrl: 'https://hooks.acme.test/a', alertWebhookSecret: null, alertWebhookSecretEnc: null } as Organization,
      eventId: 'e2',
      eventType: 'T',
      payload: {},
      throwOnFailure: false,
      ignoreFilter: true,
    });
    expect(noSecret.status).toBe(WebhookDeliveryStatusENUM.FAILED);
    expect(noSecret.errorMessage).toContain('missing');

    // Missing secret with throwOnFailure=true throws
    await expect(
      svc.deliverAndLog({
        org: { id: 'o1', alertWebhookUrl: 'https://hooks.acme.test/a', alertWebhookSecret: null } as Organization,
        eventId: 'e3',
        eventType: 'T',
        payload: {},
        ignoreFilter: true,
      }),
    ).rejects.toThrow('missing');

    // tenantCrypto decrypt + fetchPinned rejection
    mockFetchPinned.mockRejectedValueOnce(new Error('network down'));
    const netFail = await svc.deliverAndLog({
      org: {
        id: 'o1',
        alertWebhookUrl: 'https://hooks.acme.test/a',
        alertWebhookSecret: null,
        alertWebhookSecretEnc: Buffer.from('enc'),
      } as Organization,
      eventId: 'e4',
      eventType: 'T',
      payload: {},
      ignoreFilter: true,
      throwOnFailure: false,
      attempt: 3,
    });
    expect(tenantCrypto.decryptForOrg).toHaveBeenCalledTimes(1);
    expect(netFail.status).toBe(WebhookDeliveryStatusENUM.FAILED);
    expect(netFail.attempts).toBe(3);
    expect(netFail.errorMessage).toBe('network down');

    // replay / sendTestWebhook 404s
    await expect(svc.replay('o-missing', 'd1')).rejects.toThrow('Organization o-missing not found');
    orgRepo.findOne.mockResolvedValueOnce({ id: 'o1' });
    await expect(svc.replay('o1', 'd-missing')).rejects.toThrow('Webhook delivery d-missing not found');
    orgRepo.findOne.mockResolvedValueOnce(null);
    await expect(svc.sendTestWebhook('o-missing')).rejects.toThrow('Organization o-missing not found');

    // listForOrg filtering, pagination, and cursor validation
    const qb = {
      where: jestEsm.fn().mockReturnThis(),
      andWhere: jestEsm.fn().mockReturnThis(),
      orderBy: jestEsm.fn().mockReturnThis(),
      addOrderBy: jestEsm.fn().mockReturnThis(),
      take: jestEsm.fn().mockReturnThis(),
      getMany: jestEsm.fn<() => Promise<unknown[]>>().mockResolvedValue([
        { id: 'd1', createdAt: new Date('2026-12-25T00:00:00.000Z') },
        { id: 'd2', createdAt: new Date('2026-12-24T00:00:00.000Z') },
      ]),
    };
    deliveriesRepo.createQueryBuilder.mockReturnValue(qb);
    const page = await svc.listForOrg('o1', {
      eventType: WebhookEventTypeENUM.WEBHOOK_TEST,
      status: WebhookDeliveryStatusENUM.DELIVERED,
      limit: 1,
      cursor: '2026-12-26T00:00:00.000Z|prev',
    });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe('2026-12-25T00:00:00.000Z|d1');

    await expect(svc.listForOrg('o1', { cursor: 'no-pipe' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listForOrg('o1', { cursor: 'bad-date|id' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
