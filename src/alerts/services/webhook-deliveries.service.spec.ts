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
});
