import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { parseTokenSvcWebhookEvent, verifyTokenSvcWebhook } from '@redbricksoftware/token-svc-sdk/webhooks';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

jest.setTimeout(240_000);

interface ReceivedWebhook {
  headers: IncomingMessage['headers'];
  rawBody: string;
}

describe('Cap webhooks, test ping, filtering, replay & 429 hard cap enforcement (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let hookServer: Server;
  let hookUrl: string;
  const received: ReceivedWebhook[] = [];

  beforeAll(async () => {
    hookServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({ headers: req.headers, rawBody: Buffer.concat(chunks).toString('utf8') });
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = hookServer.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
    hookUrl = `http://127.0.0.1:${addr.port}/hooks`;

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);
    adminKey = await seedAdminApiKey();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => hookServer?.close(() => resolve()));
  });

  it('delivers signed test webhook, logs & replays deliveries, emits meter threshold/cap events, and enforces 429 hard cap', async () => {
    const suffix = Date.now().toString(36);
    const secret = `whsec_e2e_cap_webhooks_${suffix}_secret_padding`;
    const meterSlug = `cap-wh-${suffix}`;

    // 1. Seed org + key + webhooks
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: `WebhookOrg-${suffix}`, emailRecipients: ['ops@wh.test'] });
    expect(res.status).toBe(201);
    const orgId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/organizations/${orgId}/api-keys`)
      .set('X-Admin-Key', adminKey)
      .send({ name: 'primary' });
    expect(res.status).toBe(201);
    const orgKey = jsonBody<{ plaintext: string }>(res).plaintext;

    res = await server
      .put(`/v1/admin/organizations/${orgId}/webhooks`)
      .set('X-Admin-Key', adminKey)
      .send({
        alertWebhookUrl: hookUrl,
        alertWebhookSecret: secret,
        alertEventFilter: ['meter.threshold_reached', 'meter.soft_cap_reached', 'meter.hard_cap_reached'],
      });
    expect(res.status).toBe(200);
    expect(jsonBody<{ alertEventFilter: string[] }>(res).alertEventFilter).toEqual([
      'meter.threshold_reached',
      'meter.soft_cap_reached',
      'meter.hard_cap_reached',
    ]);

    // 2. Test ping delivers signed webhook.test (ignores filter) and records delivery
    res = await server
      .post(`/v1/admin/organizations/${orgId}/webhooks/test`)
      .set('X-Admin-Key', adminKey)
      .send({ message: 'E2E ping' });
    expect(res.status).toBe(200);
    const ping = jsonBody<{ delivered: boolean; delivery: { id: string; status: string; attempts: number } }>(res);
    expect(ping.delivered).toBe(true);
    expect(ping.delivery.status).toBe('DELIVERED');
    expect(received.length).toBeGreaterThanOrEqual(1);
    const testHook = received[0]!;
    expect(verifyTokenSvcWebhook({ rawBody: testHook.rawBody, headers: testHook.headers, secret }).valid).toBe(true);
    expect(parseTokenSvcWebhookEvent(testHook.rawBody)).toMatchObject({
      eventType: 'webhook.test',
      orgId,
      message: 'E2E ping',
    });

    // Replay test delivery -> attempts increments to 2
    res = await server
      .post(`/v1/admin/organizations/${orgId}/webhooks/deliveries/${ping.delivery.id}/replay`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(jsonBody<{ attempts: number; status: string }>(res)).toMatchObject({
      attempts: 2,
      status: 'DELIVERED',
    });

    // 3. Meter cap with 75% threshold, soft=8, hard=10, enforceHardCap=true
    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: meterSlug, displayName: 'Cap Test Meter', unit: 'unit', aggregation: 'SUM' });
    expect(res.status).toBe(201);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-caps`)
      .set('X-Admin-Key', adminKey)
      .send({
        meterSlug,
        window: 'MONTH',
        softCap: '8',
        hardCap: '10',
        thresholdPercents: [75],
        enforceHardCap: true,
      });
    expect(res.status).toBe(201);
    const capId = jsonBody<{ id: string; thresholdPercents: number[]; enforceHardCap: boolean }>(res).id;
    expect(jsonBody<{ thresholdPercents: number[]; enforceHardCap: boolean }>(res)).toMatchObject({
      thresholdPercents: [75],
      enforceHardCap: true,
    });

    const nowIso = new Date().toISOString();

    // 7.5 crosses 75% threshold -> inline capWarnings + async webhook
    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({ meterSlug, occurredAt: nowIso, quantity: '7.5' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ capWarnings?: Array<{ kind: string }> }>(res).capWarnings?.some((w) => w.kind === 'PERIOD_THRESHOLD')).toBe(true);

    // +1 => 8.5 crosses soft cap -> inline METER_SOFT_CAP warning
    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({ meterSlug, occurredAt: nowIso, quantity: '1' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ capWarnings?: Array<{ kind: string }> }>(res).capWarnings?.some((w) => w.kind === 'METER_SOFT_CAP')).toBe(true);

    // +2 => 10.5 exceeds enforced hard cap -> 429 METER_HARD_CAP_EXCEEDED
    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({ meterSlug, occurredAt: nowIso, quantity: '2' });
    expect(res.status).toBe(429);
    expect(jsonBody<{ code: string }>(res).code).toBe('METER_HARD_CAP_EXCEEDED');

    // Disable enforcement, record +2 => 10.5 allowed with hardCapExceeded: true
    res = await server
      .patch(`/v1/admin/organizations/${orgId}/meter-caps/${capId}`)
      .set('X-Admin-Key', adminKey)
      .send({ enforceHardCap: false });
    expect(res.status).toBe(200);

    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({ meterSlug, occurredAt: nowIso, quantity: '2' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ hardCapExceeded?: boolean }>(res).hardCapExceeded).toBe(true);

    // Wait briefly for BullMQ worker to deliver meter threshold, soft cap, and hard cap webhooks
    const deadline = Date.now() + 10_000;
    const seenTypes = new Set<string>();
    while (Date.now() < deadline) {
      for (const r of received) {
        const parsed = parseTokenSvcWebhookEvent(r.rawBody);
        seenTypes.add(parsed.eventType);
      }
      if (
        seenTypes.has('meter.threshold_reached') &&
        seenTypes.has('meter.soft_cap_reached') &&
        seenTypes.has('meter.hard_cap_reached')
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    expect(seenTypes.has('meter.threshold_reached')).toBe(true);
    expect(seenTypes.has('meter.soft_cap_reached')).toBe(true);
    expect(seenTypes.has('meter.hard_cap_reached')).toBe(true);

    // Every received webhook verifies with SDK HMAC verifier
    for (const r of received) {
      expect(verifyTokenSvcWebhook({ rawBody: r.rawBody, headers: r.headers, secret }).valid).toBe(true);
    }

    // Delivery log contains the delivered webhook events and supports pagination
    res = await server
      .get(`/v1/admin/organizations/${orgId}/webhooks/deliveries`)
      .set('X-Admin-Key', adminKey)
      .query({ limit: 2 });
    expect(res.status).toBe(200);
    const page1 = jsonBody<{ items: Array<{ id: string }>; nextCursor: string | null }>(res);
    expect(page1.items.length).toBe(2);
    expect(page1.nextCursor).toBeTruthy();

    res = await server
      .get(`/v1/admin/organizations/${orgId}/webhooks/deliveries`)
      .set('X-Admin-Key', adminKey)
      .query({ limit: 2, cursor: page1.nextCursor! });
    expect(res.status).toBe(200);
    const page2 = jsonBody<{ items: Array<{ id: string }> }>(res);
    expect(page2.items.length).toBeGreaterThanOrEqual(1);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);
  });
});
