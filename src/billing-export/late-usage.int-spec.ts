import { createHash, randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { ModelPrice } from '../catalog/entities/model-price.entity.js';
import { Llm } from '../catalog/entities/llm.entity.js';
import { Model } from '../catalog/entities/model.entity.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { UsageEvent } from '../usage/entities/usage-event.entity.js';
import { BillingExportRun } from './entities/billing-export-run.entity.js';
import { BillingExportCron } from './schedulers/billing-export-cron.js';
import { BillingExportService } from './services/billing-export.service.js';
import { serializeRun } from './controllers/admin-billing-export.controller.js';
import { canonicalJson } from './utils/canonical-json.js';
import { URL_PLACEHOLDER } from './utils/url-placeholder.js';
import { CsvStreamService } from './services/csv-stream.service.js';
import { adoptOldRuns, claimRunContents, hasLateUsage } from './utils/run-contents.js';

jest.setTimeout(180_000);

/** What is recorded after a month was exported goes into the next export, and the month stays as it was sent. (D97, token-svc-004-05, 923-01) */
describe('usage that arrives after the export of its month (int, D97)', () => {
  let ds: DataSource;
  let exports: BillingExportService;
  let cron: BillingExportCron;
  let csv: CsvStreamService;
  let orgId: string;
  let price: { model_id: string; id: string };
  const jobs = { getJobState: () => Promise.resolve('unknown'), getJob: () => Promise.resolve(undefined), add: jest.fn().mockResolvedValue(undefined) };

  const JAN = new Date('2025-01-01T00:00:00Z');
  const FEB = new Date('2025-02-01T00:00:00Z');
  const MAR = new Date('2025-03-01T00:00:00Z');

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = await new DataSource({ type: 'postgres', url: databaseUrl, entities: [Organization, Llm, Model, ModelPrice, UsageEvent, BillingExportRun], extra: { options: '-c timezone=America/New_York' } }).initialize();
    const runs = ds.getRepository(BillingExportRun);
    const orgs = ds.getRepository(Organization);
    exports = new BillingExportService(runs, orgs, ds, jobs as unknown as Queue);
    // The lease of the cron is always free here.
    cron = new BillingExportCron({ set: () => Promise.resolve('OK') } as unknown as Redis, orgs, runs, exports);
    csv = new CsvStreamService(ds);
    [price] = await ds.query<Array<typeof price>>(`SELECT p.model_id, p.id FROM model_prices p JOIN models m ON m.id = p.model_id WHERE m.slug = 'claude-sonnet-5-6' AND p.effective_to IS NULL`);
  });
  afterAll(() => ds?.destroy());

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    [{ id: orgId }] = await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name, billing_export_day_of_month) VALUES ('Org', 1) RETURNING id`);
  });

  const use = async (day: string, cents: number, em: Pick<DataSource, 'query'> = ds, waivedReason: string | null = null) => {
    const id = randomUUID();
    await em.query(`INSERT INTO usage_events (id, org_id, occurred_at, name, model_id, model_price_id, input_tokens, cost_cents, billable, waived_reason) VALUES ($1, $2, $3, 'step', $4, $5, 10, $6, $7, $8)`, [
      id,
      orgId,
      `${day}T12:00:00Z`,
      price.model_id,
      price.id,
      cents,
      waivedReason === null,
      waivedReason,
    ]);
    return id;
  };
  const run = (month: Date) => ds.getRepository(BillingExportRun).findOneByOrFail({ orgId, periodStart: month });
  const export_ = async (month: Date) => {
    await exports.enqueueIfMissing(orgId, month);
    return run(month);
  };
  const again = async (month: Date) => {
    await ds.query(`UPDATE billing_export_runs SET status = 'failed' WHERE org_id = $1 AND period_start = $2`, [orgId, month]);
    await exports.enqueueRerun(orgId, month);
    return run(month);
  };
  const file = async (of: BillingExportRun) => {
    await csv.assertConsistentWithFrozenTotal(of);
    const rows: string[][] = [];
    for await (const line of csv.runLines(of.id)) rows.push(line.trim().split(','));
    return rows;
  };

  it('is a line of its own in the next export, marked with its month', async () => {
    await use('2025-01-10', 100);
    await export_(JAN);
    await use('2025-01-31', 500);
    await use('2025-01-31', 20);
    await use('2025-02-03', 7);

    const feb = await export_(FEB);
    expect(feb).toMatchObject({ totalCostCents: 527n, eventCount: 3n });
    expect(feb.breakdownJson).toEqual([expect.objectContaining({ model: 'claude-sonnet-5-6', costCents: '7' })]);
    expect(feb.lateJson).toEqual([{ month: '2025-01', totalCents: '520', eventCount: '2', breakdownByModel: [expect.objectContaining({ model: 'claude-sonnet-5-6', costCents: '520' }) as object] }]);
    expect((await file(feb)).slice(1).map((r) => r.slice(-3))).toEqual([
      ['500', '2025-01', ''],
      ['20', '2025-01', ''],
      ['7', '2025-02', ''],
    ]);
  });

  it('is there once, not again in the month after', async () => {
    await use('2025-01-10', 100);
    await export_(JAN);
    await use('2025-01-31', 500);
    await use('2025-02-03', 7);
    await export_(FEB);
    await use('2025-03-03', 3);
    const mar = await export_(MAR);
    expect(mar).toMatchObject({ totalCostCents: 3n, lateJson: null });
  });

  it('does not change the month that was sent: not its file, and not when it is sent again', async () => {
    const id = await use('2025-01-10', 100);
    const jan = await export_(JAN);
    await use('2025-01-31', 500);

    expect((await file(jan)).slice(1).map((r) => r[0])).toEqual([id]);
    const second = await again(JAN);
    expect(second).toMatchObject({ id: jan.id, status: 'pending', totalCostCents: 100n, eventCount: 1n, payloadHash: jan.payloadHash });
    expect((await export_(FEB)).totalCostCents).toBe(500n);
  });

  it('is not missed when it was being recorded at the moment of the export', async () => {
    await use('2025-01-10', 100);
    const q = ds.createQueryRunner();
    await q.startTransaction();
    await use('2025-01-31', 500, q);
    const jan = await export_(JAN);
    await q.commitTransaction();
    await q.release();
    expect((await file(jan)).slice(1)).toHaveLength(1);
    expect((await export_(FEB)).totalCostCents).toBe(500n);
  });

  it('waits for the export of its own month when there was none', async () => {
    await use('2025-01-31', 500);
    expect(await export_(FEB)).toMatchObject({ totalCostCents: 0n, lateJson: null });
    expect((await export_(JAN)).totalCostCents).toBe(500n);
  });

  it('makes an export also for a month without any usage of its own', async () => {
    await use('2025-01-10', 100);
    await export_(JAN);
    await cron.run(new Date('2025-03-01T00:30:00Z'));
    expect(await ds.getRepository(BillingExportRun).countBy({ orgId })).toBe(1);
    await use('2025-01-31', 500);
    expect(await cron.run(new Date('2025-03-01T00:30:00Z'))).toEqual({ orgsTriggered: 1 });
    expect((await run(FEB)).lateJson).toEqual([expect.objectContaining({ month: '2025-01', totalCents: '500' })]);
  });

  it('belongs to one of two exports that are made at the same moment', async () => {
    await use('2025-01-10', 100);
    await export_(JAN);
    await use('2025-01-31', 500);
    const [feb, mar] = await Promise.all([export_(FEB), export_(MAR)]);
    expect(feb.totalCostCents + mar.totalCostCents).toBe(500n);
  });

  it('says in the list how many events to pay have no cost yet, late ones too', async () => {
    const unknown = async (day: string, waived: string | null = null): Promise<unknown> => ds.query(`UPDATE usage_events SET cost_cents = NULL, model_price_id = NULL WHERE id = $1`, [await use(day, 1, ds, waived)]);
    await use('2025-01-10', 100);
    expect(serializeRun(await export_(JAN))).toMatchObject({ unknownCostEventCount: '0' });
    await unknown('2025-01-31');
    await unknown('2025-02-03');
    await unknown('2025-02-04');
    // Costs the org nothing whatever the price is, and has its own count.
    await unknown('2025-02-05', 'BYO');
    expect(serializeRun(await export_(FEB))).toMatchObject({ unknownCostEventCount: '3', notBilled: [{ unknownCostEventCount: '1' }] });
  });

  describe('usage on the own key and waived usage (D101)', () => {
    it('is not in the total to pay, and is shown beside it', async () => {
      await use('2025-01-10', 100);
      await use('2025-01-11', 40, ds, 'BYO');
      await use('2025-01-12', 2, ds, 'BYO');
      await use('2025-01-13', 30, ds, 'ASSISTANT');
      await use('2025-01-14', 5, ds, 'PLATFORM_COST_CENTER');
      const jan = await export_(JAN);
      expect(jan).toMatchObject({
        totalCostCents: 100n,
        eventCount: 1n,
        breakdownJson: [expect.objectContaining({ costCents: '100', inputTokens: '10' })],
        notBilledJson: [
          { kind: 'own_key', costCents: '42', eventCount: '2' },
          { kind: 'waived', costCents: '35', eventCount: '2' },
        ],
      });
      expect((await file(jan)).slice(1).map((r) => r.slice(-3))).toEqual([
        ['100', '2025-01', ''],
        ['40', '2025-01', 'own_key'],
        ['2', '2025-01', 'own_key'],
        ['30', '2025-01', 'waived'],
        ['5', '2025-01', 'waived'],
      ]);
    });

    it('keeps its month when it is late, but makes no export of its own', async () => {
      await use('2025-01-10', 100);
      await export_(JAN);
      await use('2025-01-31', 40, ds, 'BYO');
      await ds.query(`UPDATE usage_events SET provider_source = 'KF_TIER', credits_charged_micro = 1 WHERE id = $1`, [await use('2025-01-31', 6)]);
      await cron.run(new Date('2025-03-01T00:30:00Z'));
      expect(await ds.getRepository(BillingExportRun).countBy({ orgId })).toBe(1);

      await use('2025-02-03', 7);
      const feb = await export_(FEB);
      expect(feb).toMatchObject({ totalCostCents: 7n, notBilledJson: [] });
      expect(feb.lateJson).toEqual([
        {
          month: '2025-01',
          totalCents: '0',
          eventCount: '0',
          breakdownByModel: [],
          notBilled: [
            { kind: 'credits', costCents: '6', eventCount: '1' },
            { kind: 'own_key', costCents: '40', eventCount: '1' },
          ],
        },
      ]);
    });

    it('is also what credits paid: it is not to be paid in money as well (D108)', async () => {
      await use('2025-01-10', 100);
      const credits = async (cents: number, source: string | null, micro: string): Promise<unknown> => ds.query(`UPDATE usage_events SET provider_source = $1, credits_charged_micro = $2 WHERE id = $3`, [source, micro, await use('2025-01-11', cents)]);
      await credits(1000, 'KF_TIER', '500000000');
      await credits(30, 'PLATFORM', '15000000');
      // Too little for a part of a credit, and one from before the source was kept.
      await credits(1, 'KF_TIER', '0');
      await credits(4, null, '2000000');
      const jan = await export_(JAN);
      expect(jan).toMatchObject({ totalCostCents: 100n, eventCount: 1n, breakdownJson: [expect.objectContaining({ costCents: '100' })], notBilledJson: [{ kind: 'credits', costCents: '1035', eventCount: '4' }] });
      expect((await file(jan)).slice(1).map((r) => r.slice(-3).join())).toEqual(['100,2025-01,', '1000,2025-01,credits', '30,2025-01,credits', '1,2025-01,credits', '4,2025-01,credits']);
    });

    it('says how much of it has an unknown cost', async () => {
      const id = await use('2025-01-11', 40, ds, 'BYO');
      await ds.query(`UPDATE usage_events SET cost_cents = NULL, model_price_id = NULL WHERE id = $1`, [id]);
      expect((await export_(JAN)).notBilledJson).toEqual([{ kind: 'own_key', costCents: '0', eventCount: '1', unknownCostEventCount: '1' }]);
    });

    it('is in the total of an export from before, and its file is still served', async () => {
      await use('2025-01-10', 100);
      await use('2025-01-11', 40, ds, 'BYO');
      const { id } = await export_(JAN);
      await ds.query(`UPDATE billing_export_runs SET total_cost_cents = 140, not_billed_json = NULL WHERE id = $1`, [id]);
      expect((await file(await run(JAN))).slice(1).map((r) => r.slice(-3).join())).toEqual(['100,2025-01,', '40,2025-01,']);
    });
  });

  it('begins and ends with the month in UTC, whatever the time zone of the session is', async () => {
    const at = async (when: string, cents: number): Promise<unknown> => ds.query(`UPDATE usage_events SET occurred_at = $1 WHERE id = $2`, [when, await use('2025-01-10', cents)]);
    await at('2024-12-31T23:59:59.999Z', 1);
    await at('2025-01-01T00:00:00Z', 10);
    await at('2025-01-31T23:59:59.999Z', 100);
    await at('2025-02-01T00:00:00Z', 1000);
    const jan = await export_(JAN);
    expect(jan).toMatchObject({ totalCostCents: 110n, lateJson: null, breakdownJson: [expect.objectContaining({ costCents: '110' })] });
    expect((await file(jan)).slice(1).map((r) => r.at(-2))).toEqual(['2025-01', '2025-01']);
    await at('2025-01-01T00:00:00Z', 5);
    expect((await export_(FEB)).lateJson).toEqual([expect.objectContaining({ month: '2025-01', totalCents: '5' })]);
  });

  describe('older than what the cron makes up for (token-svc-928-06)', () => {
    it('goes with the next export when its own month never had one', async () => {
      await use('2024-10-10', 500);
      await use('2024-11-10', 60);
      // November is the third month back: it still gets an export of its own.
      expect((await export_(JAN)).lateJson).toEqual([expect.objectContaining({ month: '2024-10', totalCents: '500' })]);
      expect((await export_(new Date('2024-11-01T00:00:00Z'))).totalCostCents).toBe(60n);
      expect((await export_(FEB)).totalCostCents).toBe(0n);
    });

    it('makes an export also when there is nothing else', async () => {
      await use('2023-05-10', 500);
      await cron.run(new Date('2025-02-01T00:30:00Z'));
      expect(await run(JAN)).toMatchObject({ totalCostCents: 500n, lateJson: [expect.objectContaining({ month: '2023-05' })] });
    });
  });

  it('waits for the day of the export, and does not go with that of a month long past', async () => {
    await ds.query(`UPDATE organizations SET billing_export_day_of_month = 20`);
    await use('2024-11-10', 100);
    await export_(new Date('2024-11-01T00:00:00Z'));
    await use('2024-11-30', 500);
    await cron.run(new Date('2025-02-02T00:30:00Z'));
    expect(await ds.getRepository(BillingExportRun).countBy({ orgId })).toBe(1);
  });

  it('is made up for by the catch-up of the cron, once, in the export of the last month', async () => {
    await use('2024-11-10', 100);
    await export_(new Date('2024-11-01T00:00:00Z'));
    await use('2024-11-30', 500);
    // The day of the export was missed.
    await cron.run(new Date('2025-02-02T00:30:00Z'));
    expect(await ds.getRepository(BillingExportRun).find({ where: { orgId }, order: { periodStart: 'ASC' }, select: { periodStart: true, totalCostCents: true } })).toEqual([
      expect.objectContaining({ totalCostCents: 100n }),
      expect.objectContaining({ periodStart: JAN, totalCostCents: 500n }),
    ]);
  });

  /** During the roll-out, or after the code alone was rolled back. It marks no events and has all usage in its total. (token-svc-928-03) */
  describe('after an export by the version before', () => {
    const exportByOldVersion = async (month: Date) => {
      const end = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
      const [t] = await ds.query<Array<{ total: string; cnt: string }>>(`SELECT COALESCE(SUM(cost_cents), 0)::text AS total, COUNT(*)::text AS cnt FROM usage_events WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3`, [orgId, month, end]);
      await ds.query(
        `INSERT INTO billing_export_runs (org_id, period_start, period_end, total_cost_cents, event_count, status, payload_hash, breakdown_json) VALUES ($1, $2, $3, $4, $5, 'delivered', $6, '[]')
         ON CONFLICT (org_id, period_start) DO UPDATE SET total_cost_cents = EXCLUDED.total_cost_cents, event_count = EXCLUDED.event_count, status = 'delivered', payload_hash = EXCLUDED.payload_hash, breakdown_json = EXCLUDED.breakdown_json, updated_at = clock_timestamp()`,
        [orgId, month, end, t.total, t.cnt, createHash('sha256').update(JSON.stringify(t)).digest('hex')],
      );
    };

    it('does not charge its month again, only what came after it', async () => {
      await use('2025-01-10', 1000);
      await use('2025-01-11', 9, ds, 'BYO');
      await exportByOldVersion(JAN);
      await use('2025-01-31', 50);
      await use('2025-02-03', 7);
      const feb = await export_(FEB);
      expect(feb).toMatchObject({ totalCostCents: 57n, lateJson: [expect.objectContaining({ month: '2025-01', totalCents: '50' })] });
      expect(await run(JAN)).toMatchObject({ totalCostCents: 1009n, eventCount: 2n });
      expect((await file(await run(JAN))).slice(1)).toHaveLength(2);
    });

    it('serves its file, and sends it again, before any other export', async () => {
      await use('2025-01-10', 1000);
      await exportByOldVersion(JAN);
      expect((await file(await run(JAN))).slice(1)).toHaveLength(1);
      await exportByOldVersion(FEB);
      expect(await again(FEB)).toMatchObject({ totalCostCents: 0n, eventCount: 0n });
      expect(await again(JAN)).toMatchObject({ totalCostCents: 1000n, eventCount: 1n });
      await use('2025-03-03', 3);
      expect((await export_(MAR)).totalCostCents).toBe(3n);
    });

    it('makes no export of a month without usage for it', async () => {
      await use('2025-01-10', 1000);
      await exportByOldVersion(JAN);
      await cron.run(new Date('2025-03-01T00:30:00Z'));
      expect(await ds.getRepository(BillingExportRun).countBy({ orgId })).toBe(1);
    });

    it('takes the month as it was sent when that version sent a newer export again', async () => {
      await use('2024-12-10', 1);
      await export_(new Date('2024-12-01T00:00:00Z'));
      await use('2024-12-31', 20);
      await use('2025-01-10', 100);
      await use('2025-01-11', 9, ds, 'BYO');
      await export_(JAN);
      await use('2025-01-31', 50);
      // It sends all of January, also what came later, and nothing of December.
      await exportByOldVersion(JAN);
      const feb = await export_(FEB);
      expect(feb).toMatchObject({ totalCostCents: 20n, lateJson: [expect.objectContaining({ month: '2024-12', totalCents: '20' })] });
      const jan = await run(JAN);
      expect(jan).toMatchObject({ totalCostCents: 159n, lateJson: null, notBilledJson: null });
      expect((await file(jan)).slice(1)).toHaveLength(3);
    });

    /** That version alone is back, on this schema, and has a month sent again whose late usage went out already. */
    it('is refused when usage of its month went out with a later one', async () => {
      await use('2025-01-10', 1000);
      const jan = await export_(JAN);
      await use('2025-01-31', 50);
      await export_(FEB);
      await expect(exportByOldVersion(JAN)).rejects.toThrow(/later billing export/);
      expect(await run(JAN)).toMatchObject({ totalCostCents: 1000n, payloadHash: jan.payloadHash });
      // The month that has the late usage, and those that this version makes, are not concerned.
      await exportByOldVersion(FEB);
      expect(await again(JAN)).toMatchObject({ totalCostCents: 1000n });
    });

    it('is refused also when that is going out at this moment', async () => {
      await use('2025-01-10', 1000);
      await export_(JAN);
      await use('2025-01-31', 50);
      const q = ds.createQueryRunner();
      await q.startTransaction();
      await adoptOldRuns(q.manager, orgId);
      const [{ id }] = (await q.query(`INSERT INTO billing_export_runs (org_id, period_start, period_end, total_cost_cents, event_count, status, payload_hash, built_hash) VALUES ($1, $2, $3, 50, 1, 'pending', 'h', 'h') RETURNING id`, [
        orgId,
        FEB,
        MAR,
      ])) as Array<{ id: string }>;
      expect((await claimRunContents(q.manager, { id, orgId, periodStart: FEB })).totalCostCents).toBe(50n);
      // At once: it holds its run by now, and the export here may have to wait for that run.
      await expect(exportByOldVersion(JAN)).rejects.toThrow(/being exported right now/);
      await q.commitTransaction();
      await q.release();
      await expect(exportByOldVersion(JAN)).rejects.toThrow(/later billing export/);
    });

    it('keeps its month for itself as long as nobody has looked what it is made of', async () => {
      await use('2025-01-10', 1000);
      await use('2025-02-03', 7);
      await exportByOldVersion(JAN);
      const [{ id }] = await ds.query<Array<{ id: string }>>(`INSERT INTO billing_export_runs (org_id, period_start, period_end, total_cost_cents, event_count, status, payload_hash, built_hash) VALUES ($1, $2, $3, 0, 0, 'pending', '', '') RETURNING id`, [
        orgId,
        FEB,
        MAR,
      ]);
      expect((await ds.transaction((em) => claimRunContents(em, { id, orgId, periodStart: FEB }))).totalCostCents).toBe(7n);
    });

    it('hides no late usage from the cron', async () => {
      await use('2025-01-10', 1000);
      await exportByOldVersion(JAN);
      const late = () => ds.transaction((em) => hasLateUsage(em, orgId, FEB));
      expect(await late()).toBe(false);
      await exportByOldVersion(JAN);
      await use('2025-01-31', 50);
      await ds.query(`UPDATE billing_export_runs SET built_hash = NULL`);
      expect(await late()).toBe(true);
    });

    it('is listed, and sent again, without the late usage and the usage not billed that this version had put there', async () => {
      await use('2024-12-10', 1);
      await export_(new Date('2024-12-01T00:00:00Z'));
      await use('2024-12-31', 20);
      await use('2025-01-10', 100);
      await use('2025-01-11', 9, ds, 'BYO');
      expect(serializeRun(await export_(JAN))).toMatchObject({ totalCostCents: '120', lateUsage: [{ month: '2024-12' }], notBilled: [{ kind: 'own_key' }] });
      await exportByOldVersion(JAN);
      expect(serializeRun(await run(JAN))).toMatchObject({ totalCostCents: '109', lateUsage: [], notBilled: null });
      const sent = await again(JAN);
      expect(sent).toMatchObject({ totalCostCents: 109n, lateJson: null });
      const payload = { orgId, currency: 'USD', period: { start: JAN.toISOString(), end: FEB.toISOString() }, totalCents: '109', eventCount: '2', breakdownByModel: [], lineItemsUrl: `${URL_PLACEHOLDER}${sent.id}` };
      expect(sent.payloadHash).toBe(createHash('sha256').update(canonicalJson(payload)).digest('hex'));
    });

    it('leaves the usage of its month alone when it is made at the same moment', async () => {
      await use('2025-01-10', 1000);
      await use('2025-02-03', 7);
      const [feb] = await Promise.all([export_(FEB), exportByOldVersion(JAN)]);
      const mar = await export_(MAR);
      expect(feb.totalCostCents + mar.totalCostCents).toBe(7n);
    });
  });
});
