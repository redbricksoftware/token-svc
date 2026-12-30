/**
 * Integration test for AdminBillingExportController — exercises the
 * POST /v1/admin/organizations/:id/billing-export/run endpoint end-to-end:
 * supertest → controller → BillingExportService → Postgres + BullMQ queue.
 *
 * Auth guards (AdminApiKeyGuard + ApiKeyThrottlerGuard) are overridden with
 * pass-through stubs to keep the test focused on the controller behaviour.
 * Full guard coverage lives in the throttler int spec + the D2 e2e spec.
 */
process.env.EXPORT_URL_SIGNING_KEY = 'test-jwt';

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import type { Job } from 'bullmq';
import type { Server } from 'node:http';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { jsonBody } from '../../../test/helpers/jsonBody.js';
import type { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { BillingExportService } from '../services/billing-export.service.js';
import { SignedUrlService } from '../services/signed-url.service.js';
import { AdminBillingExportController } from './admin-billing-export.controller.js';
import { adminGuardStub } from '../../../test/helpers/adminGuardStub.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

interface ExportRunResponse {
  id: string;
  orgId: string;
  status: string;
  attempts: number;
  lastError: string | null;
  deliveredAt: string | null;
  periodStart: string;
  periodEnd: string;
  totalCostCents: string;
  eventCount: string;
  payloadHash: string;
  createdAt: string;
  updatedAt: string;
}

describe('AdminBillingExportController (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let app: INestApplication;
  let ds: DataSource;
  let queue: Queue;
  let orgId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, UsageEvent, BillingExportRun, Llm, Model, ModelPrice],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, BillingExportRun]),
        BullModule.forRoot({
          connection: { url: infra.redisUrl, maxRetriesPerRequest: null },
        }),
        BullModule.registerQueue({ name: QUEUE_NAME }),
      ],
      controllers: [AdminBillingExportController],
      providers: [BillingExportService, SignedUrlService, redisTestProvider()],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(adminGuardStub)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    // Push the seeded current price effective_from back so historical events resolve their price.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (queue) await queue.close();
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);

    ({ id: orgId } = await seedOrganization(ds, { name: 'Manual Rerun Test Org', currency: 'USD' }));

    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
  });

  it('POST .../billing-export/run?period=2024-01 returns serialized pending run + enqueues job', async () => {
    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: '2024-01' })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(201);
    const body = jsonBody<ExportRunResponse>(res);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.orgId).toBe(orgId);
    expect(body.status).toBe('pending');
    expect(body.attempts).toBe(0);
    expect(body.lastError).toBeNull();
    expect(body.deliveredAt).toBeNull();
    expect(body.periodStart).toBe(new Date(Date.UTC(2024, 0, 1)).toISOString());
    expect(body.periodEnd).toBe(new Date(Date.UTC(2024, 1, 1)).toISOString());
    expect(body.totalCostCents).toBe('0');
    expect(body.eventCount).toBe('0');
    expect(body.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof body.createdAt).toBe('string');
    expect(typeof body.updatedAt).toBe('string');

    // Database row exists.
    const rows = await ds.query<Array<{ cnt: string }>>(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(rows[0].cnt).toBe('1');

    // Job enqueued.
    const jobs = (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
    expect(jobs.length).toBe(1);
    expect(jobs[0].name).toBe(JOB_NAMES.DELIVER_BILLING);
    expect(jobs[0].data.exportRunId).toBe(body.id);
    expect(jobs[0].data.orgId).toBe(orgId);
  });

  it('rejects malformed period query string with 400', async () => {
    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: '2024-13' })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(400);
  });

  // BILL-9: reject future/current month.
  it('BILL-9: rejects a period that is the current month with 400', async () => {
    const now = new Date();
    const currentMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: currentMonth })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/incomplete month/);
  });

  it('BILL-9: rejects a future month with 400', async () => {
    const now = new Date();
    const futureYear = now.getUTCFullYear() + 1;
    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: `${futureYear}-01` })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/incomplete month/);
  });

  it('BILL-9: accepts a past month (at least one month ago)', async () => {
    const now = new Date();
    // Use two months ago to be safely in the past.
    const pastDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));
    const pastMonth = `${pastDate.getUTCFullYear()}-${String(pastDate.getUTCMonth() + 1).padStart(2, '0')}`;

    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: pastMonth })
      .set('X-Admin-Key', 'test-admin-key');

    // 201 = accepted (pending row created).
    expect(res.status).toBe(201);
    const body = res.body as { status: string };
    expect(body.status).toBe('pending');
  });

  // BILL-9 (revised): implausible year guard — 0000-01 and 0001-01 must return 400.
  it('BILL-9: rejects 0000-01 with 400 (implausible year, DTO regex)', async () => {
    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: '0000-01' })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(400);
  });

  it('BILL-9: rejects 0001-01 with 400 (implausible year, DTO regex)', async () => {
    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: '0001-01' })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(400);
  });

  it('BILL-9: rejects 1999-12 with 400 (year before 2000, controller guard)', async () => {
    // 1999 passes the DTO regex only if the old ^[0-9]{4} pattern was used —
    // with the tightened ^(2[0-9]{3}) regex it also fails at the DTO layer.
    // Either way the response must be 400.
    const res = await request(app.getHttpServer() as Server)
      .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
      .query({ period: '1999-12' })
      .set('X-Admin-Key', 'test-admin-key');

    expect(res.status).toBe(400);
  });
});
