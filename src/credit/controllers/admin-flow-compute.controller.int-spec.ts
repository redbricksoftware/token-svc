/**
 * Integration test for AdminFlowComputeController — supertest → REAL
 * AdminApiKeyGuard → FlowComputeService → Postgres.
 *
 * The auth guard is deliberately NOT stubbed here: this endpoint writes to the
 * credit ledger on behalf of an arbitrary body-supplied org, so "an
 * unauthenticated caller gets 401" is part of the contract under test, not
 * scaffolding. The throttler is real too but given a high RPS so a burst of
 * asserts in one suite never 429s.
 */
// Must precede the imports: ThrottlerModule.forRootAsync reads these during module init.
process.env.THROTTLE_ORG_RPS = '500';
process.env.THROTTLE_ADMIN_RPS = '500';

import { Global, INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Server } from 'node:http';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { jsonBody } from '../../../test/helpers/jsonBody.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { ApiKey } from '../../auth/entities/api-key.entity.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { ApiKeyThrottlerModule } from '../../auth/throttler/api-key-throttler.module.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { FlowComputeEvent } from '../entities/flow-compute-event.entity.js';
import { getQueueToken } from '@nestjs/bullmq';
import { QUEUE_NAME } from '../../jobs/queue.constants.js';
import { CreditBalanceCacheService } from '../services/credit-balance-cache.service.js';
import { FlowComputeService } from '../services/flow-compute.service.js';
import { AdminFlowComputeController } from './admin-flow-compute.controller.js';

jest.setTimeout(180_000);

const REDIS_PROVIDER = redisTestProvider();
@Global()
@Module({ providers: [REDIS_PROVIDER], exports: [REDIS_PROVIDER.provide] })
class TestRedisModule {}

interface PostResponse {
  id: string;
  creditsChargedMicro: string;
  replayed: boolean;
}

describe('AdminFlowComputeController (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let app: INestApplication;
  let ds: DataSource;
  let orgId: string;
  let adminKey: string;

  const RUN_ID = '33333333-3333-4333-8333-333333333333';

  function post(body: Record<string, unknown>, key: string | null = adminKey) {
    const req = request(app.getHttpServer() as Server).post('/v1/admin/flow-compute');
    if (key !== null) req.set('X-Admin-Key', key);
    return req.send(body);
  }

  function validBody(overrides: Record<string, unknown> = {}) {
    return { orgId, flowRunId: RUN_ID, durationMs: '900000', occurredAt: '2026-08-01T00:00:00.000Z', idempotencyKey: RUN_ID, ...overrides };
  }

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({ type: 'postgres', url: infra.databaseUrl, entities: [Organization, ApiKey, FlowComputeEvent], synchronize: false }),
        TypeOrmModule.forFeature([Organization, ApiKey, FlowComputeEvent]),
        TestRedisModule,
        ApiKeyThrottlerModule,
      ],
      controllers: [AdminFlowComputeController],
      providers: [FlowComputeService, CreditBalanceCacheService, ApiKeyService, AdminApiKeyGuard, { provide: getQueueToken(QUEUE_NAME), useValue: { add: () => Promise.resolve() } }],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    const issued = await module.get(ApiKeyService).issue({ scope: 'admin', orgId: null, name: 'flow-compute-int' });
    adminKey = issued.plaintext;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (module) await module.close();
    delete process.env.THROTTLE_ORG_RPS;
    delete process.env.THROTTLE_ADMIN_RPS;
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE flow_compute_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    const rows: Array<{ id: string }> = await ds.query(`INSERT INTO organizations (name, currency) VALUES ($1, $2) RETURNING id`, ['Flow Compute Int Org', 'USD']);
    orgId = rows[0].id;
  });

  it('rejects a request with no admin key (401) and writes nothing', async () => {
    const res = await post(validBody(), null);
    expect(res.status).toBe(401);
    const rows = await ds.query<Array<{ cnt: string }>>(`SELECT COUNT(*)::text AS cnt FROM flow_compute_events`);
    expect(rows[0].cnt).toBe('0');
  });

  it('rejects a bogus admin key (401)', async () => {
    expect((await post(validBody(), 'not-a-real-key')).status).toBe(401);
  });

  it('charges a fresh run: 201, whole-credit micro amount, and one persisted row', async () => {
    const res = await post(validBody());

    expect(res.status).toBe(201);
    const body = jsonBody<PostResponse>(res);
    expect(body.replayed).toBe(false);
    expect(body.creditsChargedMicro).toBe('3000000'); // 15 min = 3 five-minute blocks
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);

    const rows = await ds.query<Array<{ id: string; org_id: string; flow_run_id: string; duration_ms: string; credits_charged_micro: string; idempotency_key: string }>>(
      `SELECT id, org_id, flow_run_id, duration_ms, credits_charged_micro, idempotency_key FROM flow_compute_events`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ id: body.id, org_id: orgId, flow_run_id: RUN_ID, duration_ms: '900000', credits_charged_micro: '3000000', idempotency_key: RUN_ID }));
  });

  it('is idempotent on (orgId, idempotencyKey): a replay returns the SAME id with replayed=true and no second row', async () => {
    const first = jsonBody<PostResponse>(await post(validBody()));
    const second = await post(validBody({ durationMs: '99999999' })); // different duration, same key

    expect(second.status).toBe(201);
    const body = jsonBody<PostResponse>(second);
    expect(body.id).toBe(first.id);
    expect(body.replayed).toBe(true);
    // The replay must not re-price the run: the stored charge is the ORIGINAL one.
    expect(body.creditsChargedMicro).toBe('3000000');

    const rows = await ds.query<Array<{ cnt: string }>>(`SELECT COUNT(*)::text AS cnt FROM flow_compute_events`);
    expect(rows[0].cnt).toBe('1');
  });

  it.each([{}, { idempotencyKey: undefined }])('answers 422 with a code for an org that is not provisioned %j (011-03)', async (more) => {
    const res = await post(validBody({ orgId: '99999999-9999-4999-8999-999999999999', ...more }));
    expect(res.status).toBe(422);
    expect(jsonBody(res)).toMatchObject({ code: 'ORG_NOT_PROVISIONED' });
  });

  it('charges the 1-credit floor for a sub-block run', async () => {
    const body = jsonBody<PostResponse>(await post(validBody({ durationMs: '1200' })));
    expect(body.creditsChargedMicro).toBe('1000000');
  });

  it.each([
    ['a non-uuid orgId', { orgId: 'nope' }],
    ['a non-uuid flowRunId', { flowRunId: 'nope' }],
    ['a negative duration', { durationMs: '-5' }],
    ['a non-numeric duration', { durationMs: 'twelve' }],
    ['a non-ISO occurredAt', { occurredAt: 'yesterday' }],
    ['an unknown field (forbidNonWhitelisted)', { somethingElse: 1 }],
  ])('rejects %s with 400 and writes nothing', async (_label, override) => {
    expect((await post(validBody(override))).status).toBe(400);
    const rows = await ds.query<Array<{ cnt: string }>>(`SELECT COUNT(*)::text AS cnt FROM flow_compute_events`);
    expect(rows[0].cnt).toBe('0');
  });
});
