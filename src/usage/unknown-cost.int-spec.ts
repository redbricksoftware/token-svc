import { creditKit, type CreditKit } from '../../test/helpers/creditKit.js';
import { CsvStreamService } from '../billing-export/services/csv-stream.service.js';
import { BREAKDOWN_SQL, mapBreakdownRows, type BreakdownRow } from '../billing-export/utils/breakdown-query.js';
import { Llm } from '../catalog/entities/llm.entity.js';
import { ModelPrice } from '../catalog/entities/model-price.entity.js';
import { Model } from '../catalog/entities/model.entity.js';
import { CatalogService } from '../catalog/services/catalog.service.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import type { PostUsageDto } from './dto/post-usage.dto.js';
import { UsageEvent } from './entities/usage-event.entity.js';
import { serializeUsageEvent } from './serialize.js';
import { CostService } from './services/cost.service.js';
import { CrossOrgCostSummaryService } from './services/cross-org-cost-summary.service.js';
import { UsageAggregationService } from './services/usage-aggregation.service.js';
import { UsageService } from './services/usage.service.js';

jest.setTimeout(180_000);

/** Usage of a model that has no price is kept, and its cost is unknown, not nothing. */
describe('usage with an unknown cost (int)', () => {
  let k: CreditKit;
  let usage: UsageService;
  let orgId: string;
  const from = () => new Date(Date.now() - 3_600_000).toISOString();
  const to = () => new Date(Date.now() + 3_600_000).toISOString();

  beforeAll(async () => {
    process.env.CURSOR_SIGNING_SECRET ??= 'test-cursor-signing-secret-min-32-ch';
    k = await creditKit();
    const repo = k.ds.getRepository.bind(k.ds);
    usage = new UsageService(
      repo(Organization),
      repo(UsageEvent),
      new CatalogService(repo(Llm), repo(Model), repo(ModelPrice), k.ds),
      new CostService(),
      k.ds,
      { incrBy: () => Promise.resolve() } as never,
      { get: () => undefined } as never,
      { add: () => Promise.resolve() } as never,
      k.reservations,
      { resolveAtOrNull: () => Promise.resolve(2_000_000n) } as never,
      { resolvePublished: () => Promise.resolve(null) } as never,
    );
  });
  afterAll(() => k?.ds.destroy());
  beforeEach(async () => {
    orgId = await k.org();
  });

  const dto = (over: Partial<PostUsageDto> = {}): PostUsageDto => ({ name: 'step', occurredAt: new Date().toISOString(), llm: 'somebody', model: 'embed-v9', inputTokens: '1200', outputTokens: '30', ...over });
  const KNOWN = { llm: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: '1000000', outputTokens: '0' };

  it.each([
    ['a model we do not have', 'cohere', 'embed-v9'],
    ['a vendor we do not have', 'somebody', 'some-lab/some-model:free'],
  ])('is recorded with vendor, model and tokens for %s', async (_name, llm, model) => {
    const { event } = await usage.record(orgId, dto({ llm, model }));
    expect(event).toMatchObject({ costCents: null, costMicroCents: null, modelId: null, modelPriceId: null, inputTokens: 1200n, outputTokens: 30n, creditsChargedMicro: 0n });
    const { items } = await usage.listForOrg(orgId);
    expect(serializeUsageEvent(items[0])).toMatchObject({ llm, model, costCents: null });
  });

  it('is recorded for a model of the catalog that has no price', async () => {
    const [{ id }] = await k.ds.query<Array<{ id: string }>>(`INSERT INTO models (llm_id, slug, display_name) SELECT id, 'no-price-yet', 'No price yet' FROM llms WHERE slug = 'openai' RETURNING id`);
    const { event } = await usage.record(orgId, dto({ llm: 'openai', model: 'no-price-yet' }));
    expect(event).toMatchObject({ modelId: id, modelPriceId: null, costCents: null, uncataloguedLlm: null, uncataloguedModel: null });
  });

  it('is counted beside what is known, in each sum', async () => {
    const known = (await usage.record(orgId, dto(KNOWN))).event!.costCents!.toString();
    await usage.record(orgId, dto());
    await usage.record(orgId, dto());
    const sums = new UsageAggregationService(k.ds);
    for (const [by, a, b] of [
      ['VENDOR', 'anthropic', 'somebody'],
      ['MODEL', 'claude-sonnet-5-6', 'embed-v9'],
    ] as const) {
      const { items } = await sums.getBreakdownByDimension(orgId, from(), to(), by);
      expect(items).toEqual([expect.objectContaining({ key: a, totalCostCents: known, unknownCostEventCount: '0' }), expect.objectContaining({ key: b, totalCostCents: '0', eventCount: '2', unknownCostEventCount: '2' })]);
    }
    expect((await sums.getDailyRollups(orgId, from(), to())).items.reduce((n, day) => n + Number(day.unknownCostEventCount), 0)).toBe(2);
  });

  it('does not lose an organization that has nothing but such usage', async () => {
    const other = await k.org();
    await usage.record(orgId, dto());
    await usage.record(other, dto());
    const summary = new CrossOrgCostSummaryService(k.ds);
    const asOf = new Date();
    const seen: string[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = await summary.build(asOf, 1, cursor);
      seen.push(...page.items.map((i) => i.orgId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expect.arrayContaining([orgId, other]));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('is said to be unknown in the files and in the billing export', async () => {
    await usage.record(orgId, dto());
    const lines: string[] = [];
    for await (const line of new CsvStreamService(k.ds).lines(orgId, new Date(from()), new Date(to()))) lines.push(line);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/,somebody,embed-v9,1200,30,0,0,unknown/);
    const rows = await k.ds.query<BreakdownRow[]>(BREAKDOWN_SQL, [orgId, from(), to()]);
    expect(mapBreakdownRows(rows)).toEqual([expect.objectContaining({ llm: 'somebody', model: 'embed-v9', inputTokens: '1200', costCents: '0', unknownCostEventCount: '1' })]);
  });

  it('cannot be stored half: a cost has a price, and a row names its model', async () => {
    const { event } = await usage.record(orgId, dto());
    await expect(k.ds.query(`UPDATE usage_events SET cost_cents = 0 WHERE id = $1`, [event!.id])).rejects.toMatchObject({ code: '23514' });
    await expect(k.ds.query(`UPDATE usage_events SET uncatalogued_model = NULL WHERE id = $1`, [event!.id])).rejects.toMatchObject({ code: '23514' });
  });
});
