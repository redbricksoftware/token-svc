import { ConfigService } from '@nestjs/config';
import { ProviderSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/providerSource.enum';
import { UsageBreakdownDimensionENUM } from '@redbricksoftware/token-svc-shared-dto/enums/usageBreakdownDimension.enum';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { CsvStreamService } from '../billing-export/services/csv-stream.service.js';
import { BREAKDOWN_SQL, mapBreakdownRows, type BreakdownRow } from '../billing-export/utils/breakdown-query.js';
import { Llm } from '../catalog/entities/llm.entity.js';
import { ModelPrice } from '../catalog/entities/model-price.entity.js';
import { Model } from '../catalog/entities/model.entity.js';
import { CatalogService } from '../catalog/services/catalog.service.js';
import { CreditPricing } from '../credit/entities/credit-pricing.entity.js';
import { CreditReconService } from '../credit/services/credit-recon.service.js';
import { UsageEventsUnknownCost1781350000000 } from '../migrations/1781350000000-usage-events-unknown-cost.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import type { PostUsageDto } from './dto/post-usage.dto.js';
import { UsageEvent } from './entities/usage-event.entity.js';
import { UsageRollup } from './entities/usage-rollup.entity.js';
import { serializeUsageEvent } from './serialize.js';
import { CostService } from './services/cost.service.js';
import { CrossOrgCostSummaryService } from './services/cross-org-cost-summary.service.js';
import { UsageAggregationService } from './services/usage-aggregation.service.js';
import { UsageService } from './services/usage.service.js';

jest.setTimeout(180_000);

/** Usage of a model that has no price is kept, and its cost is unknown, not nothing. (D100, token-svc-014-02, 921-01) */
describe('usage with an unknown cost (int, D100)', () => {
  let ds: DataSource;
  let usage: UsageService;
  let orgId: string;
  const BYO = { providerSource: ProviderSourceENUM.BYO };
  const from = () => new Date(Date.now() - 3_600_000).toISOString();
  const to = () => new Date(Date.now() + 3_600_000).toISOString();

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    process.env.CURSOR_SIGNING_SECRET ??= 'test-cursor-signing-secret-min-32-ch';
    ds = await new DataSource({ type: 'postgres', url: databaseUrl, entities: [Organization, Llm, Model, ModelPrice, UsageEvent, UsageRollup, CreditPricing] }).initialize();
    usage = new UsageService(
      ds.getRepository(Organization),
      ds.getRepository(UsageEvent),
      new CatalogService(ds.getRepository(Llm), ds.getRepository(Model), ds.getRepository(ModelPrice), ds),
      new CostService(),
      ds,
      { incrBy: () => Promise.resolve() } as never,
      new ConfigService({}),
      { add: () => Promise.resolve() } as never,
      {} as never,
      {} as never,
      { resolveAt: () => Promise.resolve(2_000_000n) } as never,
    );
  });
  afterAll(() => ds?.destroy());

  beforeEach(async () => {
    await ds.query(`TRUNCATE usage_rollups, usage_events CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    [{ id: orgId }] = await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name) VALUES ('Org') RETURNING id`);
  });

  const dto = (over: Partial<PostUsageDto> = {}): PostUsageDto => ({
    name: 'step',
    occurredAt: new Date().toISOString(),
    llm: 'cohere',
    model: 'embed-v4.0',
    inputTokens: '1200',
    outputTokens: '30',
    metadata: { flowRunId: 'run-1' },
    ...over,
  });
  const KNOWN = { llm: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: '1000000', outputTokens: '0' };

  it.each([
    ['a model we do not have', 'cohere', 'embed-v4.0'],
    ['a vendor we do not have', 'openrouter', 'some-lab/some-model:free'],
  ])('is recorded with vendor, model and tokens for %s', async (_name, llm, model) => {
    const { event } = await usage.record(orgId, dto({ llm, model }), BYO);
    expect(event).toMatchObject({ costCents: null, costMicroCents: null, modelId: null, modelPriceId: null, inputTokens: 1200n, outputTokens: 30n, billable: false });
    const { items } = await usage.listForOrg(orgId);
    expect(serializeUsageEvent(items[0])).toMatchObject({ llm, model, costCents: null, modelId: null, modelPriceId: null, inputTokens: '1200' });
  });

  it('is recorded for a model of the catalog that has no price', async () => {
    const [{ id }] = await ds.query<Array<{ id: string }>>(`INSERT INTO models (llm_id, slug, display_name) SELECT id, 'no-price-yet', 'No price yet' FROM llms WHERE slug = 'openai' RETURNING id`);
    try {
      const { event } = await usage.record(orgId, dto({ llm: 'openai', model: 'no-price-yet' }));
      expect(event).toMatchObject({ modelId: id, modelPriceId: null, costCents: null, uncataloguedLlm: null, uncataloguedModel: null });
      const { items } = await usage.listForOrg(orgId);
      expect(serializeUsageEvent(items[0])).toMatchObject({ llm: 'openai', model: 'no-price-yet', costCents: null });
    } finally {
      await ds.query(`DELETE FROM usage_events`);
      await ds.query(`DELETE FROM models WHERE id = $1`, [id]);
    }
  });

  it('is still refused where the credits are worked out from the cost', async () => {
    await expect(usage.record(orgId, dto(), { providerSource: ProviderSourceENUM.PLATFORM })).rejects.toThrow(/Unknown model/);
  });

  it('is kept for the assistant, which is free whatever key it ran on', async () => {
    const { event } = await usage.record(orgId, dto(), { providerSource: ProviderSourceENUM.PLATFORM, assistant: true });
    expect(event).toMatchObject({ costCents: null, billable: false, waivedReason: 'ASSISTANT', creditsChargedMicro: 0n });
  });

  it('is counted beside what is known, in each sum', async () => {
    const known = (await usage.record(orgId, dto(KNOWN), BYO)).event!.costCents!.toString();
    await usage.record(orgId, dto(), BYO);
    await usage.record(orgId, dto({ metadata: { flowRunId: 'run-2' } }), BYO);

    const sums = new UsageAggregationService(ds);
    const byVendor = await sums.getBreakdownByDimension(orgId, from(), to(), UsageBreakdownDimensionENUM.VENDOR);
    // What is known comes first, not the vendor without any cost.
    expect(byVendor.items).toEqual([expect.objectContaining({ key: 'anthropic', totalCostCents: known, unknownCostEventCount: '0' }), expect.objectContaining({ key: 'cohere', totalCostCents: '0', eventCount: '2', unknownCostEventCount: '2' })]);
    const byModel = await sums.getBreakdownByDimension(orgId, from(), to(), UsageBreakdownDimensionENUM.MODEL, true);
    expect(byModel.items.map((i) => i.key)).toEqual(['claude-sonnet-5-6', 'embed-v4.0']);
    const byRun = await sums.getBreakdownByDimension(orgId, from(), to(), UsageBreakdownDimensionENUM.FLOW_RUN_ID);
    expect(byRun.items).toEqual([expect.objectContaining({ key: 'run-1', totalCostCents: known, unknownCostEventCount: '1' }), expect.objectContaining({ key: 'run-2', totalCostCents: '0', unknownCostEventCount: '1' })]);
    expect((await sums.getTopFlowRunsByCost(orgId, from(), to(), 5)).items.map((i) => i.unknownCostEventCount)).toEqual(['1', '1']);
    expect((await sums.getDailyRollups(orgId, from(), to())).items.reduce((n, day) => n + Number(day.unknownCostEventCount), 0)).toBe(2);

    const { items } = await new CrossOrgCostSummaryService(ds).build(new Date());
    expect(items).toEqual([expect.objectContaining({ orgId, spend7dCents: known, eventCount7d: '3', unknownCostEventCount24h: '2', unknownCostEventCount7d: '2' })]);
    expect(await new CreditReconService(ds, { resolveAt: () => Promise.resolve(2_000_000n) } as never).waivedSpend(orgId)).toEqual([expect.objectContaining({ key: 'BYO', costCents: BigInt(known), eventCount: 3, unknownCostEventCount: 2 })]);
  });

  it('does not lose an organization that has nothing but such usage', async () => {
    const [{ id: other }] = await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name) VALUES ('Other') RETURNING id`);
    await usage.record(orgId, dto(), BYO);
    await usage.record(other, dto(), BYO);
    const summary = new CrossOrgCostSummaryService(ds);
    const first = await summary.build(new Date(), 1);
    const second = await summary.build(new Date(first.asOf), 1, first.nextCursor!);
    expect([...first.items, ...second.items].map((i) => i.orgId).sort()).toEqual([orgId, other].sort());
  });

  it('is said to be unknown in the files and in the billing export', async () => {
    await usage.record(orgId, dto(), BYO);
    const lines: string[] = [];
    for await (const line of new CsvStreamService(ds).lines(orgId, new Date(from()), new Date(to()), true)) lines.push(line);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/,cohere,embed-v4\.0,1200,30,0,0,unknown\n$/);

    const rows = await ds.query<BreakdownRow[]>(BREAKDOWN_SQL, [orgId, from(), to()]);
    expect(mapBreakdownRows(rows)).toEqual([expect.objectContaining({ llm: 'cohere', model: 'embed-v4.0', inputTokens: '1200', costCents: '0', unknownCostEventCount: '1' })]);
  });

  it('cannot be stored half: a cost has a price, and a row names its model', async () => {
    const { event } = await usage.record(orgId, dto(), BYO);
    await expect(ds.query(`UPDATE usage_events SET cost_cents = 0 WHERE id = $1`, [event!.id])).rejects.toThrow(/usage_events_cost_has_price/);
    await expect(ds.query(`UPDATE usage_events SET uncatalogued_model = NULL WHERE id = $1`, [event!.id])).rejects.toThrow(/usage_events_names_model/);
  });

  it('can be taken back while there is none, and is never thrown away for it', async () => {
    const migration = new UsageEventsUnknownCost1781350000000();
    await usage.record(orgId, dto(), BYO);
    await expect(ds.transaction((em) => migration.down(em.queryRunner!))).rejects.toThrow(/null values/);
    await ds.query(`DELETE FROM usage_events`);
    await ds.transaction((em) => migration.down(em.queryRunner!));
    await ds.transaction((em) => migration.up(em.queryRunner!));
    expect((await usage.record(orgId, dto(), BYO)).event!.costCents).toBeNull();
  });
});
