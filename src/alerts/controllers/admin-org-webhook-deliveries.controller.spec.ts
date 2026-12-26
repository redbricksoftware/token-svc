import { WebhookDeliveryStatusENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { WebhookDelivery } from '../entities/webhook-delivery.entity.js';
import type { WebhookDeliveriesService } from '../services/webhook-deliveries.service.js';
import { AdminOrgWebhookDeliveriesController } from './admin-org-webhook-deliveries.controller.js';

describe('AdminOrgWebhookDeliveriesController', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const row = {
    id: 'd1',
    orgId: 'o1',
    eventId: 'e1',
    eventType: WebhookEventTypeENUM.WEBHOOK_TEST,
    url: 'https://hooks.example.com',
    status: WebhookDeliveryStatusENUM.DELIVERED,
    httpStatus: 200,
    latencyMs: 12,
    attempts: 1,
    errorMessage: null,
    payload: {},
    deliveredAt: now,
    createdAt: now,
  } as WebhookDelivery;

  it('lists, replays, and sends test webhooks', async () => {
    const deliveries = {
      listForOrg: jest.fn().mockResolvedValue({ items: [row], nextCursor: 'next' }),
      replay: jest.fn().mockResolvedValue(row),
      sendTestWebhook: jest.fn().mockResolvedValue({ delivered: true, delivery: {} }),
    } as unknown as WebhookDeliveriesService;
    const ctrl = new AdminOrgWebhookDeliveriesController(deliveries);

    const list = await ctrl.listDeliveries('o1', '25', 'cur', WebhookEventTypeENUM.WEBHOOK_TEST, WebhookDeliveryStatusENUM.DELIVERED);
    expect(list.items).toHaveLength(1);
    expect(list.nextCursor).toBe('next');
    expect(deliveries.listForOrg).toHaveBeenCalledWith('o1', {
      limit: 25,
      cursor: 'cur',
      eventType: WebhookEventTypeENUM.WEBHOOK_TEST,
      status: WebhookDeliveryStatusENUM.DELIVERED,
    });

    await ctrl.listDeliveries('o1');
    expect(deliveries.listForOrg).toHaveBeenLastCalledWith('o1', {
      limit: undefined,
      cursor: undefined,
      eventType: undefined,
      status: undefined,
    });

    expect((await ctrl.replayDelivery('o1', 'd1')).id).toBe('d1');
    expect((await ctrl.sendTest('o1', { message: 'ping' })).delivered).toBe(true);
  });
});
