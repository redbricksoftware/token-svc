import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';
import { UsageAggregationService } from './usage-aggregation.service.js';

jest.setTimeout(180_000);

const FROM = '2026-05-01T00:00:00Z';
const TO = '2026-06-01T00:00:00Z';

describe('UsageAggregationService (int)', () => {
  let ds: DataSource;
  let svc: UsageAggregationService;
  let orgA: string;
  let orgB: string;

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: databaseUrl });
    await ds.initialize();
    svc = new UsageAggregationService(ds);
  });
  afterAll(() => ds?.destroy());
  beforeEach(async () => {
    orgA = (await seedOrganization(ds, { name: 'A' })).id;
    orgB = (await seedOrganization(ds, { name: 'B' })).id;
  });

  const event = (orgId: string, model: string, cents: number, at: string, credits = 0) =>
    ds.query(
      `INSERT INTO usage_events (org_id, billing_org_id, model_id, model_price_id, name, cost_cents, input_tokens, output_tokens, occurred_at, credits_charged_micro)
       SELECT $1, $1, m.id, p.id, 'x', $3, 0, 0, $4, $5 FROM models m JOIN model_prices p ON p.model_id = m.id WHERE m.slug = $2 LIMIT 1`,
      [orgId, model, cents, at, credits],
    );
  const [CLAUDE, GPT] = ['claude-sonnet-5-6', 'gpt-6.2-sol'];

  it('sums each day, from inclusive, to exclusive, and only this organization', async () => {
    await event(orgA, CLAUDE, 1, '2026-04-30T23:59:59Z');
    await event(orgA, CLAUDE, 100, '2026-05-01T00:00:00Z', 5);
    await event(orgA, CLAUDE, 200, '2026-05-01T22:00:00Z', 6);
    await event(orgA, CLAUDE, 50, '2026-05-31T23:59:59Z');
    await event(orgA, CLAUDE, 1, '2026-06-01T00:00:00Z');
    await event(orgB, CLAUDE, 999, '2026-05-02T00:00:00Z');
    const { items } = await svc.getDailyRollups(orgA, FROM, TO);
    expect(items).toEqual([
      { day: '2026-05-01', totalCostCents: '300', totalCreditsMicro: '11', eventCount: '2', unknownCostEventCount: '0' },
      { day: '2026-05-31', totalCostCents: '50', totalCreditsMicro: '0', eventCount: '1', unknownCostEventCount: '0' },
    ]);
  });

  it('has no days without events', async () => {
    expect((await svc.getDailyRollups(orgA, FROM, TO)).items).toEqual([]);
  });

  it.each([
    ['VENDOR', ['anthropic', 'openai']],
    ['MODEL', [CLAUDE, GPT]],
  ] as const)('breaks down by %s, the largest first, and only this organization', async (by, keys) => {
    await event(orgA, GPT, 50, '2026-05-20T03:00:00Z');
    await event(orgA, CLAUDE, 100, '2026-05-20T01:00:00Z');
    await event(orgA, CLAUDE, 200, '2026-05-20T02:00:00Z');
    await event(orgB, CLAUDE, 999, '2026-05-20T02:00:00Z');
    const { items } = await svc.getBreakdownByDimension(orgA, FROM, TO, by);
    expect(items.map((i) => [i.key, i.totalCostCents, i.eventCount])).toEqual([
      [keys[0], '300', '2'],
      [keys[1], '50', '1'],
    ]);
  });

  describe('by a metadata key', () => {
    const withMetadata = async (orgId: string, metadata: unknown, o: { cents?: number | null; credits?: number; at?: string; model?: string } = {}) => {
      const { cents = 10, credits = 0, at = '2026-05-10T00:00:00Z', model = CLAUDE } = o;
      await ds.query(
        `INSERT INTO usage_events (org_id, billing_org_id, model_id, model_price_id, name, cost_cents, input_tokens, output_tokens, occurred_at, credits_charged_micro, metadata)
         SELECT $1, $1, m.id, CASE WHEN $3::bigint IS NOT NULL THEN p.id END, 'x', $3::bigint, 0, 0, $4, $5, $6 FROM models m JOIN model_prices p ON p.model_id = m.id WHERE m.slug = $2 LIMIT 1`,
        [orgId, model, cents, at, credits, metadata === undefined ? null : JSON.stringify(metadata)],
      );
    };
    const by = (query: Partial<Parameters<UsageAggregationService['getByMetadata']>[1]> = {}, orgId = orgA) => svc.getByMetadata(orgId, { key: 'project', from: FROM, to: TO, ...query });
    const sums = (cost: number, credits: number, events: number, unknown = 0) => ({
      totalCostCents: String(cost),
      totalCreditsMicro: String(credits),
      eventCount: String(events),
      unknownCostEventCount: String(unknown),
    });
    const NONE = { vendor: null, model: null, distinctCount: null };

    it('sums each value in the window, and only of this organization', async () => {
      await withMetadata(orgA, { project: 'p1' }, { cents: 5 });
      await withMetadata(orgA, { project: 'p1' }, { cents: null, credits: 3 });
      await withMetadata(orgA, { project: 'p2' }, { cents: 7, at: FROM });
      await withMetadata(orgA, { project: 'p2' }, { cents: 1000, at: TO });
      await withMetadata(orgB, { project: 'p1' }, { cents: 999 });
      await withMetadata(orgB, { project: 'p9' }, { cents: 999 });
      expect(await by()).toEqual({
        key: 'project', from: FROM, to: TO, limit: 20,
        items: [{ value: 'p1', ...NONE, ...sums(5, 3, 2, 1) }, { value: 'p2', ...NONE, ...sums(7, 0, 1) }],
        totals: { groupCount: '2', ...sums(12, 3, 3, 1) },
        withoutKey: sums(0, 0, 0),
      });
    });

    it('keeps the totals of all groups when it returns only the largest: credits, then cost, then value', async () => {
      await withMetadata(orgA, { project: 'cheap' }, { cents: 1, credits: 9 });
      for (const project of ['b', 'a', 'B']) await withMetadata(orgA, { project }, { cents: 50 });
      await withMetadata(orgA, { project: 'last' }, { cents: 49 });
      const result = await by({ limit: 3 });
      expect(result.items.map((i) => i.value)).toEqual(['cheap', 'B', 'a']);
      expect(result.totals).toEqual({ groupCount: '5', ...sums(200, 9, 5) });
    });

    it('takes text, numbers and booleans as values; everything else is without the key', async () => {
      for (const project of ['', 7, true, false, null, {}, ['p'], undefined]) await withMetadata(orgA, { project, other: 1 });
      await withMetadata(orgA, undefined);
      await withMetadata(orgA, ['project']);
      const result = await by();
      expect(result.items.map((i) => i.value)).toEqual(['', '7', 'false', 'true']);
      expect(result.withoutKey).toEqual(sums(60, 0, 6));
    });

    it('filters items, totals and withoutKey by exactly one value', async () => {
      await withMetadata(orgA, { project: 'p', session: 's1' });
      await withMetadata(orgA, { session: 's1' });
      await withMetadata(orgA, { project: 'p', session: 's10' });
      await withMetadata(orgA, { project: 'q', session: ['s1'] });
      await withMetadata(orgB, { project: 'p', session: 's1' });
      expect(await by({ filterKey: 'session', filterValue: 's1' })).toMatchObject({
        items: [{ value: 'p', ...sums(10, 0, 1) }],
        totals: { groupCount: '1', ...sums(10, 0, 1) },
        withoutKey: sums(10, 0, 1),
      });
    });

    it('counts the different values under a second key', async () => {
      for (const session of ['s1', 's1', 's2', null]) await withMetadata(orgA, { project: 'p', session });
      await withMetadata(orgA, { project: 'q' });
      expect((await by({ distinctKey: 'session' })).items.map((i) => [i.value, i.distinctCount])).toEqual([['p', '2'], ['q', '0']]);
    });

    it('splits by model, uncatalogued ones too', async () => {
      await withMetadata(orgA, { project: 'p' }, { cents: 30 });
      await withMetadata(orgA, { project: 'p' }, { cents: 20, model: GPT });
      await ds.query(
        `INSERT INTO usage_events (org_id, billing_org_id, uncatalogued_llm, uncatalogued_model, name, input_tokens, output_tokens, occurred_at, metadata)
         VALUES ($1, $1, 'acme', 'm1', 'x', 0, 0, $2, '{"project":"p"}')`,
        [orgA, FROM],
      );
      const result = await by({ splitBy: 'MODEL' });
      expect(result.items.map((i) => [i.value, i.vendor, i.model, i.totalCostCents, i.unknownCostEventCount])).toEqual([
        ['p', 'anthropic', CLAUDE, '30', '0'],
        ['p', 'openai', GPT, '20', '0'],
        ['p', 'acme', 'm1', '0', '1'],
      ]);
      expect(result.totals.groupCount).toBe('3');
    });

    it('takes a key and a value as data, never as SQL', async () => {
      const nasty = `x' OR '1'='1`;
      await withMetadata(orgA, { [nasty]: nasty, project: 'p' });
      await withMetadata(orgA, { project: 'q' });
      expect((await by({ key: nasty, distinctKey: nasty, filterKey: nasty, filterValue: nasty })).items).toEqual([{ value: nasty, ...NONE, distinctCount: '1', ...sums(10, 0, 1) }]);
    });
  });
});
