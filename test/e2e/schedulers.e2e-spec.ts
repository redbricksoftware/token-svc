import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Redis } from 'ioredis';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import supertestFn from 'supertest';
import { DataSource } from 'typeorm';
import { CreditThresholdEvaluatorService } from '../../src/alerts/services/credit-threshold-evaluator.service.js';
import { MeterThresholdEvaluatorService } from '../../src/alerts/services/meter-threshold-evaluator.service.js';
import { AppModule } from '../../src/app.module.js';
import { BillingExportCron } from '../../src/billing-export/schedulers/billing-export-cron.js';
import { StartupReconcilerService } from '../../src/billing-export/services/startup-reconciler.service.js';
import { BillingTargetsCron } from '../../src/billing-targets/schedulers/billing-targets-cron.js';
import { CreditReservationReaperScheduler } from '../../src/credit-policy/schedulers/credit-reservation-reaper.scheduler.js';
import { PeriodCloseCron } from '../../src/credit-policy/schedulers/period-close-cron.js';
import { runAsAdmin } from '../../src/db/rls/rls-context.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { CreditReconcilerService } from '../../src/recon/services/credit-reconciler.service.js';
import { IntegrityCheckService } from '../../src/recon/services/integrity-check.service.js';
import { REDIS_CLIENT } from '../../src/shared/redis.client.js';
import { ensureCleanDb } from '../helpers/ensureCleanDb.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

jest.setTimeout(240_000);

/**
 * What runs without a request, across all organizations, as the roles of an installation: the
 * service as the runtime role, on tables of an owner that is no superuser. Each job must take its
 * own scope; here nothing gives it one.
 */
describe('scheduled jobs across organizations (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let hooks: http.Server;
  let received: string[];
  let orgId: string;
  let childId: string;
  let key: string;
  let server: ReturnType<typeof supertestFn>;

  const sql = <T>(text: string, params: unknown[] = []): Promise<T[]> => runAsAdmin(() => ds.query<T[]>(text, params));
  const until = async <T>(fn: () => Promise<T | undefined | null | false>): Promise<T> => {
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const value = await fn();
      if (value) return value;
    }
    throw new Error('it did not happen within 15 s');
  };
  const now = new Date();
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));

  beforeAll(async () => {
    received = [];
    hooks = http.createServer((req, res) => {
      received.push(req.url ?? '');
      req.resume().on('end', () => res.end('{}'));
    });
    await new Promise<void>((r) => hooks.listen(0, '127.0.0.1', r));

    await ensureCleanDb();
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = app.get(DataSource);
    server = supertestFn(app.getHttpServer() as http.Server);
    // The leases of the suites before this one.
    const redis = app.get<Redis>(REDIS_CLIENT);
    const leases = await redis.keys('cron-leader:*');
    if (leases.length > 0) await redis.del(leases);

    const adminKey = await seedAdminApiKey();
    const create = async (path: string, body: object) => {
      const res = await server.post(path).set('X-Admin-Key', adminKey).send(body);
      expect(res.status).toBe(201);
      return jsonBody<{ id: string; plaintext: string }>(res);
    };
    ({ id: orgId } = await create('/v1/admin/organizations', { name: 'Jobs', emailRecipients: ['ops@example.com'], billingExportDayOfMonth: 1 }));
    ({ id: childId } = await create('/v1/admin/organizations', { name: 'Jobs below' }));
    await sql(`UPDATE organizations SET billing_webhook_url = $2, billing_webhook_secret = 'jobs-e2e-webhook-secret' WHERE id = $1`, [orgId, `http://127.0.0.1:${(hooks.address() as AddressInfo).port}/billing`]);
    await sql(`UPDATE organizations SET parent_org_id = $1, root_org_id = $1, depth = 1 WHERE id = $2`, [orgId, childId]);
    await sql(`INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth) VALUES ($1, $2, 1)`, [orgId, childId]);
    ({ plaintext: key } = await create(`/v1/admin/organizations/${orgId}/api-keys`, { name: 'subtree' }));
    await sql(`UPDATE api_keys SET scope_mode = 'org_subtree' WHERE org_id = $1`, [orgId]);
    await sql(`INSERT INTO org_credit_policy (org_id, allotment_credits, metering, created_at) VALUES ($1, 100, 'METERED', $2)`, [orgId, lastMonth.toISOString()]);
    await sql(`INSERT INTO credit_grants (org_id, source, amount_credits, granted_at) VALUES ($1, 'ADJUSTMENT', 5, $2)`, [orgId, lastMonth.toISOString()]);
    for (const at of [new Date(lastMonth.getTime() + 86_400_000), now]) {
      await sql(
        `INSERT INTO usage_events (org_id, billing_org_id, occurred_at, name, model_id, model_price_id, input_tokens, output_tokens, cost_cents)
         SELECT $1, $1, $2, 'job', model_id, id, 100, 200, 10 FROM model_prices LIMIT 1`,
        [orgId, at.toISOString()],
      );
    }
  });
  afterAll(async () => {
    await app?.close();
    await new Promise((r) => hooks.close(r));
  });

  it('a key for an organization and those below it is let in', async () => {
    const res = await server.get(`/v1/organizations/${orgId}/credit/balance`).set('Authorization', `Bearer ${key}`);
    expect(res.status).toBe(200);
    const [{ last_used_at }] = await until(async () => {
      const rows = await sql<{ last_used_at: Date | null }>(`SELECT last_used_at FROM api_keys WHERE org_id = $1`, [orgId]);
      return rows[0].last_used_at && rows;
    });
    expect(last_used_at).toBeInstanceOf(Date);
  });

  it('the alerts sweep sends what was not delivered', async () => {
    await sql(`INSERT INTO credit_alert_state (org_id, period_key, threshold_kind, spent_credits, allotment_credits) VALUES ($1, '2026-07', 'PCT_80', 80, 100)`, [orgId]);
    await app.get(CreditThresholdEvaluatorService).reconcileUndeliveredCron();
    const emailedTo = await until(async () => (await sql<{ emailed_to: string[]; delivered_at: Date | null }>(`SELECT emailed_to, delivered_at FROM credit_alert_state WHERE org_id = $1`, [orgId])).find((r) => r.delivered_at)?.emailed_to);
    expect(emailedTo).toEqual(['ops@example.com']);
  });

  it('the sweep of meter alerts does so too', async () => {
    const [{ id }] = await sql<{ id: string }>(`INSERT INTO org_meter_caps (org_id, meter_slug, "window", hard_cap_micro) VALUES ($1, 'calls', 'MONTH', 10) RETURNING id`, [orgId]);
    await sql(`INSERT INTO meter_alert_state (org_id, cap_id, window_key, threshold_kind, meter_slug, used_micro, limit_micro) VALUES ($1, $2, '2026-07', 'HARD_CAP', 'calls', 10, 10)`, [orgId, id]);
    await app.get(MeterThresholdEvaluatorService).reconcileUndeliveredCron();
    const emailedTo = await until(async () => (await sql<{ emailed_to: string[]; delivered_at: Date | null }>(`SELECT emailed_to, delivered_at FROM meter_alert_state WHERE org_id = $1`, [orgId])).find((r) => r.delivered_at)?.emailed_to);
    expect(emailedTo).toEqual(['ops@example.com']);
  });

  it('the billing export of last month is made and delivered, and one left behind is sent again', async () => {
    const firstOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    expect(await app.get(BillingExportCron).run(firstOfMonth)).toEqual({ orgsTriggered: 1 });
    const delivered = () => until(async () => (await sql<{ status: string }>(`SELECT status FROM billing_export_runs WHERE org_id = $1`, [orgId])).some((r) => r.status === 'delivered'));
    await delivered();
    expect(received).toEqual(['/billing']);

    await sql(`UPDATE billing_export_runs SET status = 'pending', delivered_at = NULL, created_at = now() - interval '2 days' WHERE org_id = $1`, [orgId]);
    await app.get<Redis>(REDIS_CLIENT).del('cron-leader:startup-reconciler');
    await app.get(StartupReconcilerService).onApplicationBootstrap();
    await delivered();
    expect(received).toEqual(['/billing', '/billing']);
  });

  it('a billing target is submitted', async () => {
    const [{ id }] = await sql<{ id: string }>(`INSERT INTO billing_targets (org_id, name, type, cadence, config) VALUES (NULL, 'daily', 'CSV_TEMPLATE', 'DAILY', $1) RETURNING id`, [
      { type: 'CSV_TEMPLATE', columns: [{ header: 'org', source: 'orgId' }] },
    ]);
    await app.get(BillingTargetsCron).runScheduled(new Date(now.getTime() + 86_400_000));
    const orgs = (await sql<{ org_id: string }>(`SELECT org_id FROM billing_submissions WHERE target_id = $1`, [id])).map((r) => r.org_id);
    expect(orgs.sort()).toEqual([orgId, childId].sort());
  });

  it('a period that ended is closed', async () => {
    await app.get(PeriodCloseCron).run(new Date(now.getTime() + 32 * 86_400_000));
    expect(await sql(`SELECT 1 FROM credit_period_closes WHERE org_id = $1`, [orgId])).not.toHaveLength(0);
  });

  it('a reservation that ran out is given back', async () => {
    await sql(
      `INSERT INTO credit_reservations (org_id, amount_credits_micro, period_start, period_end, expires_at) VALUES ($1, 5, now() - interval '2 days', now() + interval '2 days', now() - interval '1 day')`,
      [orgId],
    );
    expect(await app.get(CreditReservationReaperScheduler).run()).toEqual({ expired: 1 });
  });

  it('the balance cache and the rollups are checked against the usage', async () => {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const redis = app.get<Redis>(REDIS_CLIENT);
    const cached = `crspent:${orgId}:day:${day.toISOString()}`;
    await sql(`UPDATE usage_events SET credits_charged_micro = 7 WHERE org_id = $1`, [orgId]);
    await redis.set(cached, '123');
    await app.get(CreditReconcilerService).run();
    expect(await redis.get(cached)).toBe('7');

    await sql(`INSERT INTO usage_rollups (org_id, period_type, period_start, total_cost_cents) VALUES ($1, 'day', $2, 999)`, [orgId, day.toISOString()]);
    expect(await app.get(IntegrityCheckService).run()).toEqual({ sampled: 1, drifts: 1 });
  });
});
