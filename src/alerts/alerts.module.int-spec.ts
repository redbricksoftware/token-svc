import { Test, TestingModule } from '@nestjs/testing';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import { AlertDeliveryLog } from './entities/alert-delivery-log.entity.js';
import { AlertState } from './entities/alert-state.entity.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { QUEUE_NAME } from '../jobs/queue.constants.js';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('AlertsModule (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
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
          // Organization must be registered alongside AlertState/AlertDeliveryLog
          // so TypeORM can resolve their #organization relation target (ARCH-008).
          entities: [AlertState, AlertDeliveryLog, Organization],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([AlertState, AlertDeliveryLog]),
        BullModule.forRoot({
          connection: { url: process.env.REDIS_URL, maxRetriesPerRequest: null },
        }),
        BullModule.registerQueue({ name: QUEUE_NAME }),
      ],
    }).compile();

    ds = module.get(DataSource);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    await module.init();

    // Seed an org for FK references in alert_delivery_log.
    const result: Array<{ id: string }> = await ds.query(`INSERT INTO organizations (name) VALUES ($1) RETURNING id`, ['Alerts Test Org']);
    orgId = result[0].id;
  });

  afterAll(async () => {
    if (queue) await queue.close();
    if (module) await module.close();
  });

  it('creates the alert_delivery_log table with the expected columns', async () => {
    const cols: Array<{ column_name: string; data_type: string; is_nullable: string }> = await ds.query(
      `SELECT column_name, data_type, is_nullable
           FROM information_schema.columns
          WHERE table_name = 'alert_delivery_log'
          ORDER BY ordinal_position`,
    );
    const names = cols.map((c) => c.column_name);
    expect(names).toEqual(['id', 'org_id', 'period_type', 'period_start', 'threshold_kind', 'status', 'webhook_status_code', 'email_sent', 'attempts', 'last_error', 'finished_at']);

    // Per-column data_type and is_nullable assertions for load-bearing columns.
    const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));

    // FK / identity columns
    expect(byName['id'].data_type).toBe('uuid');
    expect(byName['id'].is_nullable).toBe('NO');
    expect(byName['org_id'].data_type).toBe('uuid');
    expect(byName['org_id'].is_nullable).toBe('NO');

    // status enum column (stored as USER-DEFINED in information_schema)
    expect(byName['status'].data_type).toBe('USER-DEFINED');
    expect(byName['status'].is_nullable).toBe('NO');

    // email_sent: boolean, not nullable (defaults false)
    expect(byName['email_sent'].data_type).toBe('boolean');
    expect(byName['email_sent'].is_nullable).toBe('NO');

    // attempts: integer, not nullable (defaults 0)
    expect(byName['attempts'].data_type).toBe('integer');
    expect(byName['attempts'].is_nullable).toBe('NO');

    // finished_at: timestamptz, not nullable (defaults now())
    expect(byName['finished_at'].data_type).toBe('timestamp with time zone');
    expect(byName['finished_at'].is_nullable).toBe('NO');
  });

  it('creates the expected indexes on alert_delivery_log', async () => {
    const indexes: Array<{ indexname: string }> = await ds.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'alert_delivery_log' ORDER BY indexname`);
    const indexNames = indexes.map((i) => i.indexname);
    expect(indexNames).toContain('alert_delivery_log_org_time_idx');
    expect(indexNames).toContain('alert_delivery_log_pkey');
  });

  it('AlertState entity can be queried (empty result)', async () => {
    const repo = ds.getRepository(AlertState);
    const rows = await repo.find();
    expect(rows).toEqual([]);
  });

  it('AlertDeliveryLog entity can save and read back a row', async () => {
    const repo = ds.getRepository(AlertDeliveryLog);
    const periodStart = new Date('2025-01-01T00:00:00Z');
    const saved = await repo.save(
      repo.create({
        orgId,
        periodType: 'day',
        periodStart,
        thresholdKind: 'warning',
        status: 'delivered',
        webhookStatusCode: 200,
        emailSent: true,
        attempts: 1,
        lastError: null,
      }),
    );
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    const found = await repo.findOne({ where: { id: saved.id } });
    expect(found).not.toBeNull();
    expect(found!.orgId).toBe(orgId);
    expect(found!.periodType).toBe('day');
    expect(found!.thresholdKind).toBe('warning');
    expect(found!.status).toBe('delivered');
    expect(found!.webhookStatusCode).toBe(200);
    expect(found!.emailSent).toBe(true);
    expect(found!.attempts).toBe(1);
    expect(found!.lastError).toBeNull();
    expect(found!.finishedAt).toBeInstanceOf(Date);
  });

  it('registers the BullMQ queue under QUEUE_NAME', () => {
    expect(queue).toBeDefined();
    expect(queue.name).toBe(QUEUE_NAME);
  });
});
