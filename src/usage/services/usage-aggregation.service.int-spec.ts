import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { UsageAggregationService } from './usage-aggregation.service.js';
import { ProviderSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/providerSource.enum';
import { UsageBreakdownDimensionENUM } from '@redbricksoftware/token-svc-shared-dto/enums/usageBreakdownDimension.enum';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('UsageAggregationService (integration)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: UsageAggregationService;
  let ds: DataSource;

  const orgA = '11111111-1111-1111-1111-111111111111';
  const orgB = '22222222-2222-2222-2222-222222222222';
  const llmAnthropic = 'cccc1111-cccc-cccc-cccc-000000000001';
  const llmOpenai = 'cccc1111-cccc-cccc-cccc-000000000002';
  const modelClaude = 'aaaa1111-bbbb-cccc-dddd-000000000001';
  const modelGpt = 'aaaa1111-bbbb-cccc-dddd-000000000002';
  const priceClaude = 'eeee1111-eeee-eeee-eeee-000000000001';
  const priceGpt = 'eeee1111-eeee-eeee-eeee-000000000002';
  const flowRun1 = '33333333-aaaa-bbbb-cccc-000000000001';
  const flowRun2 = '33333333-aaaa-bbbb-cccc-000000000002';

  beforeAll(async () => {
    infra = await acquireIntInfra();

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, Llm, Model, ModelPrice, UsageEvent, UsageRollup],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, Llm, Model, ModelPrice, UsageEvent, UsageRollup]),
      ],
      providers: [UsageAggregationService],
    }).compile();

    await module.init();

    svc = module.get(UsageAggregationService);
    ds = module.get(DataSource);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    // Delete in FK-safe order: dependents first. flow_compute_events is
    // ON DELETE CASCADE from organizations, but clear it explicitly so a suite
    // failure never leaves credits bleeding into the next case.
    await ds.query(`DELETE FROM flow_compute_events`);
    await ds.query(`DELETE FROM usage_events`);
    await ds.query(`DELETE FROM model_prices`);
    await ds.query(`DELETE FROM models`);
    await ds.query(`DELETE FROM llms`);
    await ds.query(`DELETE FROM organizations`);
    await ds.query(`INSERT INTO organizations (id, name) VALUES ($1, 'orgA'), ($2, 'orgB')`, [orgA, orgB]);
    await ds.query(`INSERT INTO llms (id, slug, display_name) VALUES ($1, 'anthropic', 'Anthropic'), ($2, 'openai', 'OpenAI')`, [llmAnthropic, llmOpenai]);
    await ds.query(`INSERT INTO models (id, llm_id, slug, display_name) VALUES ($1, $3, 'claude-sonnet-5-6', 'Claude Sonnet'), ($2, $4, 'gpt-6.2-sol', 'GPT-6.2 Sol')`, [modelClaude, modelGpt, llmAnthropic, llmOpenai]);
    await ds.query(`INSERT INTO model_prices (id, model_id, input_micro_cents_per_token, output_micro_cents_per_token, effective_from) VALUES ($1, $3, 0, 0, now()), ($2, $4, 0, 0, now())`, [priceClaude, priceGpt, modelClaude, modelGpt]);
  });

  function insertEvent(orgId: string, modelId: string, costCents: number, occurredAt: string, metadata: Record<string, unknown> = {}, creditsChargedMicro = 0) {
    // Resolve the seeded model_price_id for this model.
    const modelPriceId = modelId === modelClaude ? priceClaude : priceGpt;
    return ds.query(
      `INSERT INTO usage_events (id, org_id, model_id, model_price_id, name, cost_cents, input_tokens, output_tokens, occurred_at, metadata, credits_charged_micro) VALUES (gen_random_uuid(), $1, $2, $3, 'flow-run:v', $4, 0, 0, $5, $6, $7)`,
      [orgId, modelId, modelPriceId, costCents, occurredAt, metadata, creditsChargedMicro],
    );
  }

  /** FLUX-UX-2: the second meter — wall-clock flow time, credits only, no cents and no model. */
  function insertFlowComputeEvent(orgId: string, flowRunId: string, creditsChargedMicro: number, occurredAt: string, durationMs = 60_000, metadata: Record<string, unknown> = {}) {
    return ds.query(`INSERT INTO flow_compute_events (id, org_id, flow_run_id, duration_ms, credits_charged_micro, occurred_at, metadata) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`, [
      orgId,
      flowRunId,
      durationMs,
      creditsChargedMicro,
      occurredAt,
      metadata,
    ]);
  }

  /** Same as insertEvent, but tagged with tier_key/tier_version — the marker
   *  ServedModelsService and UsageAggregationService's maskTierServed use to
   *  identify a KF-tier-billed row (SEC-B-01c). */
  function insertTierEvent(orgId: string, modelId: string, costCents: number, occurredAt: string, tierKey: string, tierVersion: string) {
    const modelPriceId = modelId === modelClaude ? priceClaude : priceGpt;
    return ds.query(
      `INSERT INTO usage_events (id, org_id, model_id, model_price_id, name, cost_cents, input_tokens, output_tokens, occurred_at, metadata, tier_key, tier_version)
       VALUES (gen_random_uuid(), $1, $2, $3, 'flow-run:v', $4, 0, 0, $5, '{}', $6, $7)`,
      [orgId, modelId, modelPriceId, costCents, occurredAt, tierKey, tierVersion],
    );
  }

  /** Same as insertEvent, but tagged with provider_source — R1's third billing
   *  arm. PLATFORM rows are KF-funded and credit-charging with NO tier_key, so
   *  they need their own mask arm (REVIEW-RESIDUALS follow-up, D3 parity). */
  function insertSourcedEvent(orgId: string, modelId: string, costCents: number, occurredAt: string, providerSource: string) {
    const modelPriceId = modelId === modelClaude ? priceClaude : priceGpt;
    return ds.query(
      `INSERT INTO usage_events (id, org_id, model_id, model_price_id, name, cost_cents, input_tokens, output_tokens, occurred_at, metadata, provider_source)
       VALUES (gen_random_uuid(), $1, $2, $3, 'flow-run:v', $4, 0, 0, $5, '{}', $6)`,
      [orgId, modelId, modelPriceId, costCents, occurredAt, providerSource],
    );
  }

  // Case 1
  it('getDailyRollups returns one row per day with summed costs', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z');
    await insertEvent(orgA, modelClaude, 200, '2026-05-20T22:00:00Z');
    await insertEvent(orgA, modelClaude, 50, '2026-05-21T01:00:00Z');
    const r = await svc.getDailyRollups(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z');
    expect(r.items).toHaveLength(2);
    expect(r.items[0].date).toBe('2026-05-20');
    expect(r.items[0].totalCostCents).toBe('300');
    expect(r.items[1].date).toBe('2026-05-21');
    expect(r.items[1].totalCostCents).toBe('50');
  });

  // Case 2
  it('getDailyRollups returns empty array when no events in range', async () => {
    const r = await svc.getDailyRollups(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z');
    expect(r.items).toEqual([]);
  });

  // Case 3
  it('getDailyRollups excludes events outside [from, to) half-open range', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-04-30T23:59:59Z'); // before
    await insertEvent(orgA, modelClaude, 100, '2026-05-01T00:00:00Z'); // inclusive
    await insertEvent(orgA, modelClaude, 100, '2026-06-01T00:00:00Z'); // exclusive
    const r = await svc.getDailyRollups(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z');
    expect(r.items).toHaveLength(1);
    expect(r.items[0].totalCostCents).toBe('100');
  });

  // Case 4
  it('getBreakdownByDimension(VENDOR) joins to llms and sums by vendor slug', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z');
    await insertEvent(orgA, modelClaude, 200, '2026-05-20T02:00:00Z');
    await insertEvent(orgA, modelGpt, 50, '2026-05-20T03:00:00Z');
    const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.VENDOR);
    expect(r.items).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'anthropic', totalCostCents: '300' }), expect.objectContaining({ key: 'openai', totalCostCents: '50' })]));
    // Sorted desc by total
    expect(r.items[0].key).toBe('anthropic');
  });

  // Case 5
  it('getBreakdownByDimension(MODEL) returns per-model totals', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z');
    await insertEvent(orgA, modelGpt, 250, '2026-05-20T02:00:00Z');
    const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL);
    expect(r.items.find((i) => i.key === 'claude-sonnet-5-6')!.totalCostCents).toBe('100');
    expect(r.items.find((i) => i.key === 'gpt-6.2-sol')!.totalCostCents).toBe('250');
  });

  // Case 6
  it('getBreakdownByDimension(FLOW_RUN_ID) skips events without metadata.flowRunId', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 });
    await insertEvent(orgA, modelClaude, 200, '2026-05-20T02:00:00Z', {}); // skipped
    await insertEvent(orgA, modelClaude, 50, '2026-05-20T03:00:00Z', { flowRunId: flowRun2 });
    const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
    expect(r.items).toHaveLength(2);
    expect(r.items.find((i) => i.key === flowRun1)!.totalCostCents).toBe('100');
  });

  // TOKSVC-PERF-015/016: the FLOW_RUN_ID dimension has no natural cardinality
  // bound (unlike VENDOR/MODEL) — assert the cap actually caps the result set.
  // A single set-based INSERT (generate_series) keeps this fast at 1050 rows.
  it('getBreakdownByDimension(FLOW_RUN_ID) caps the result set at FLOW_RUN_ID_BREAKDOWN_MAX_ROWS', async () => {
    const rowCount = 1050;
    await ds.query(
      `INSERT INTO usage_events (id, org_id, model_id, model_price_id, name, cost_cents, input_tokens, output_tokens, occurred_at, metadata)
       SELECT gen_random_uuid(), $1, $2, $3, 'flow-run:v', 1, 0, 0, '2026-05-20T01:00:00Z',
              jsonb_build_object('flowRunId', 'run-' || gs::text)
       FROM generate_series(1, $4) AS gs`,
      [orgA, modelClaude, priceClaude, rowCount],
    );
    const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
    expect(r.items.length).toBe(1000);
  });

  // Case 7
  it('getTopFlowRunsByCost orders descending by total cost, respects limit', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 });
    await insertEvent(orgA, modelClaude, 1000, '2026-05-20T02:00:00Z', { flowRunId: flowRun2 });
    const r = await svc.getTopFlowRunsByCost(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 1);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].key).toBe(flowRun2);
  });

  // Case 8
  it('getTopFlowRunsByCost skips events without metadata.flowRunId', async () => {
    await insertEvent(orgA, modelClaude, 5000, '2026-05-20T01:00:00Z', {}); // skipped
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T02:00:00Z', { flowRunId: flowRun1 });
    const r = await svc.getTopFlowRunsByCost(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 20);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].key).toBe(flowRun1);
  });

  // Case 9
  it('all three honor org_id scoping (events from another org are not returned)', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 });
    await insertEvent(orgB, modelClaude, 999, '2026-05-20T02:00:00Z', { flowRunId: flowRun2 });
    const roll = await svc.getDailyRollups(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z');
    const brk = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.VENDOR);
    const top = await svc.getTopFlowRunsByCost(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 20);
    expect(roll.items[0].totalCostCents).toBe('100');
    expect(brk.items[0].totalCostCents).toBe('100');
    expect(top.items[0].key).toBe(flowRun1);
  });

  // Case 10
  it('the new partial index is used for FLOW_RUN_ID breakdown (EXPLAIN sanity check)', async () => {
    await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 });
    const plan: { 'QUERY PLAN': string }[] = await ds.query(
      `
      EXPLAIN SELECT e.metadata->>'flowRunId' AS k, SUM(e.cost_cents)::text
      FROM usage_events e
      WHERE e.org_id = $1 AND e.occurred_at >= $2 AND e.occurred_at < $3 AND e.metadata ? 'flowRunId'
      GROUP BY e.metadata->>'flowRunId'
    `,
      [orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z'],
    );
    const planText = plan.map((row) => row['QUERY PLAN']).join('\n');
    expect(planText).toMatch(/usage_events_org_time_metadata_idx/);
  });

  // SEC-B-01c (security review, Flux B Task 21)
  describe('maskTierServed', () => {
    it('VENDOR: collapses KF-tier rows (regardless of the real underlying vendor) into one "kineticflux" row, leaves BYO vendor rows untouched', async () => {
      await insertTierEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'FOCUS', '1.0.0'); // KF-tier, anthropic under the hood
      await insertTierEvent(orgA, modelGpt, 50, '2026-05-20T02:00:00Z', 'FOCUS', '1.0.0'); // KF-tier, openai under the hood
      await insertEvent(orgA, modelClaude, 20, '2026-05-20T03:00:00Z'); // BYO, anthropic

      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.VENDOR, true);

      expect(r.items.find((i) => i.key === 'kineticflux')!.totalCostCents).toBe('150');
      expect(r.items.find((i) => i.key === 'anthropic')!.totalCostCents).toBe('20');
      expect(r.items.some((i) => i.key === 'openai')).toBe(false); // the real vendor for the KF-tier row never surfaces
    });

    it('MODEL: labels KF-tier rows "kf-tier:<tierKey> <tierVersion>", leaves BYO model rows untouched', async () => {
      await insertTierEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'FOCUS', '1.0.0');
      await insertEvent(orgA, modelGpt, 50, '2026-05-20T02:00:00Z'); // BYO

      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL, true);

      expect(r.items.find((i) => i.key === 'kf-tier:FOCUS 1.0.0')!.totalCostCents).toBe('100');
      expect(r.items.find((i) => i.key === 'gpt-6.2-sol')!.totalCostCents).toBe('50');
      expect(r.items.some((i) => i.key === 'claude-sonnet-5-6')).toBe(false); // the real model for the KF-tier row never surfaces
    });

    it('separate tiers/versions stay distinguishable under masking (MODEL granularity, unlike VENDOR)', async () => {
      await insertTierEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'FOCUS', '1.0.0');
      await insertTierEvent(orgA, modelGpt, 40, '2026-05-20T02:00:00Z', 'DEEP', '2.0.0');

      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL, true);

      expect(r.items.find((i) => i.key === 'kf-tier:FOCUS 1.0.0')!.totalCostCents).toBe('100');
      expect(r.items.find((i) => i.key === 'kf-tier:DEEP 2.0.0')!.totalCostCents).toBe('40');
    });

    it('maskTierServed=false (default) preserves real identity even for tier_key-tagged rows — platform-admin fidelity unchanged', async () => {
      await insertTierEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'FOCUS', '1.0.0');

      const vendorR = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.VENDOR);
      const modelR = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL);

      expect(vendorR.items.find((i) => i.key === 'anthropic')!.totalCostCents).toBe('100');
      expect(modelR.items.find((i) => i.key === 'claude-sonnet-5-6')!.totalCostCents).toBe('100');
    });
  });

  // REVIEW-RESIDUALS follow-up (2026-07-26), D3 parity: R1's PLATFORM rows are
  // KF-funded and credit-charging but tier-less, so the tier-keyed mask let
  // their real vendor/model through to an org-facing breakdown.
  describe('maskTierServed — PLATFORM provider source', () => {
    it('VENDOR: folds PLATFORM rows into the same "kineticflux" bucket as tier rows; BYO and NULL-source rows stay real', async () => {
      await insertTierEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'FOCUS', '1.0.0'); // KF-tier, anthropic underneath
      await insertSourcedEvent(orgA, modelGpt, 30, '2026-05-20T02:00:00Z', 'PLATFORM'); // platform-funded, openai underneath
      await insertSourcedEvent(orgA, modelClaude, 20, '2026-05-20T03:00:00Z', 'BYO'); // org's own key
      await insertEvent(orgA, modelClaude, 7, '2026-05-20T04:00:00Z'); // NULL provider_source

      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.VENDOR, true);

      expect(r.items.find((i) => i.key === 'kineticflux')!.totalCostCents).toBe('130');
      expect(r.items.find((i) => i.key === 'anthropic')!.totalCostCents).toBe('27');
      // openai only ever backed the masked PLATFORM row, so it must not surface.
      expect(r.items.some((i) => i.key === 'openai')).toBe(false);
    });

    it('MODEL: labels PLATFORM rows "kf-platform" and keeps tier rows on their tier label', async () => {
      await insertTierEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'FOCUS', '1.0.0');
      await insertSourcedEvent(orgA, modelClaude, 30, '2026-05-20T02:00:00Z', 'PLATFORM');
      await insertSourcedEvent(orgA, modelGpt, 40, '2026-05-20T03:00:00Z', 'PLATFORM');
      await insertSourcedEvent(orgA, modelGpt, 5, '2026-05-20T04:00:00Z', 'BYO');

      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL, true);

      expect(r.items.find((i) => i.key === 'kf-tier:FOCUS 1.0.0')!.totalCostCents).toBe('100');
      // Both PLATFORM rows collapse into one label regardless of real model.
      expect(r.items.find((i) => i.key === 'kf-platform')!.totalCostCents).toBe('70');
      expect(r.items.find((i) => i.key === 'gpt-6.2-sol')!.totalCostCents).toBe('5'); // the BYO row only
      expect(r.items.some((i) => i.key === 'claude-sonnet-5-6')).toBe(false);
    });

    // token-svc-019-01: PLATFORM_COST_CENTER rows showed the real vendor and model.
    it.each([
      [UsageBreakdownDimensionENUM.VENDOR, 'anthropic', 'kineticflux'],
      [UsageBreakdownDimensionENUM.MODEL, 'claude-sonnet-5-6', 'kf-platform'],
    ])('%s: hides what served every source but the own key of the org', async (dimension, real, masked) => {
      const sources = Object.values(ProviderSourceENUM);
      for (const source of sources) await insertSourcedEvent(orgA, modelClaude, 1, '2026-05-20T01:00:00Z', source);
      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', dimension, true);
      expect(Object.fromEntries(r.items.map((i) => [i.key, Number(i.eventCount)]))).toEqual({ [real]: 1, [masked]: sources.length - 1 });
    });

    it('a NULL provider_source row is never treated as PLATFORM — it means unknown/legacy', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z');

      const r = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL, true);

      expect(r.items.find((i) => i.key === 'claude-sonnet-5-6')!.totalCostCents).toBe('100');
      expect(r.items.some((i) => i.key === 'kf-platform')).toBe(false);
    });

    it('maskTierServed=false (default) preserves real identity for a PLATFORM row', async () => {
      await insertSourcedEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', 'PLATFORM');

      const vendorR = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.VENDOR);
      const modelR = await svc.getBreakdownByDimension(orgA, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', UsageBreakdownDimensionENUM.MODEL);

      expect(vendorR.items.find((i) => i.key === 'anthropic')!.totalCostCents).toBe('100');
      expect(modelR.items.find((i) => i.key === 'claude-sonnet-5-6')!.totalCostCents).toBe('100');
    });
  });

  /**
   * FLUX-UX-2: the union arithmetic, against a real database.
   *
   * The tracker row these exist for: an org whose flows do no LLM work was
   * charged credits by `flow_compute_events` every run, yet every usage surface
   * — built from `usage_events` alone — told it "$0.00 spent". The
   * flow-compute-only cases below are the negative controls for that; without
   * them a suite that only checks a mixed org would pass with the second leg
   * silently returning nothing.
   */
  describe('credit denomination + LLM/flow-compute source split (FLUX-UX-2)', () => {
    const FROM = '2026-05-01T00:00:00Z';
    const TO = '2026-06-01T00:00:00Z';

    it('getDailyRollups: an LLM-only org attributes every credit to the LLM leg', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', {}, 4_000_000);
      await insertEvent(orgA, modelClaude, 200, '2026-05-20T02:00:00Z', {}, 1_000_000);

      const r = await svc.getDailyRollups(orgA, FROM, TO);

      expect(r.items).toHaveLength(1);
      expect(r.items[0]).toMatchObject({
        date: '2026-05-20',
        totalCostCents: '300',
        eventCount: '2',
        llmCreditsMicro: '5000000',
        flowComputeCreditsMicro: '0',
        totalCreditsMicro: '5000000',
        flowComputeEventCount: '0',
      });
    });

    it('getDailyRollups: a flow-compute-only org yields a row instead of vanishing — the "$0.00 spent" case', async () => {
      await insertFlowComputeEvent(orgA, flowRun1, 2_000_000, '2026-05-20T01:00:00Z');

      const r = await svc.getDailyRollups(orgA, FROM, TO);

      expect(r.items).toHaveLength(1);
      expect(r.items[0]).toMatchObject({
        date: '2026-05-20',
        // No LLM activity at all: cents and LLM credits are genuinely zero...
        totalCostCents: '0',
        eventCount: '0',
        llmCreditsMicro: '0',
        // ...but the org WAS charged, and now says so.
        flowComputeCreditsMicro: '2000000',
        totalCreditsMicro: '2000000',
        flowComputeEventCount: '1',
      });
    });

    it('getDailyRollups: a mixed org merges both meters into ONE row per day', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', {}, 4_000_000);
      await insertFlowComputeEvent(orgA, flowRun1, 2_000_000, '2026-05-20T23:00:00Z');
      await insertFlowComputeEvent(orgA, flowRun2, 1_000_000, '2026-05-21T01:00:00Z');

      const r = await svc.getDailyRollups(orgA, FROM, TO);

      expect(r.items).toHaveLength(2);
      expect(r.items[0]).toMatchObject({
        date: '2026-05-20',
        totalCostCents: '100',
        llmCreditsMicro: '4000000',
        flowComputeCreditsMicro: '2000000',
        totalCreditsMicro: '6000000',
        eventCount: '1',
        flowComputeEventCount: '1',
      });
      expect(r.items[1]).toMatchObject({ date: '2026-05-21', llmCreditsMicro: '0', flowComputeCreditsMicro: '1000000' });
      expect(r.sources).toEqual(['LLM', 'FLOW_COMPUTE']);
    });

    it('getDailyRollups: the flow-compute leg honours the half-open [from, to) window', async () => {
      await insertFlowComputeEvent(orgA, flowRun1, 1_000_000, '2026-04-30T23:59:59Z'); // before
      await insertFlowComputeEvent(orgA, flowRun1, 2_000_000, '2026-05-01T00:00:00Z'); // inclusive
      await insertFlowComputeEvent(orgA, flowRun2, 4_000_000, '2026-06-01T00:00:00Z'); // exclusive

      const r = await svc.getDailyRollups(orgA, FROM, TO);

      expect(r.items).toHaveLength(1);
      expect(r.items[0].totalCreditsMicro).toBe('2000000');
    });

    it('getBreakdownByDimension(FLOW_RUN_ID): merges both meters for the same run into one row', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 }, 1_000_000);
      await insertFlowComputeEvent(orgA, flowRun1, 3_000_000, '2026-05-20T01:05:00Z');

      const r = await svc.getBreakdownByDimension(orgA, FROM, TO, UsageBreakdownDimensionENUM.FLOW_RUN_ID);

      // One row, not two — the metadata text key and the uuid column meet.
      expect(r.items).toHaveLength(1);
      expect(r.items[0]).toMatchObject({
        key: flowRun1,
        totalCostCents: '100',
        llmCreditsMicro: '1000000',
        flowComputeCreditsMicro: '3000000',
        totalCreditsMicro: '4000000',
      });
      expect(r.sources).toEqual(['LLM', 'FLOW_COMPUTE']);
    });

    it('getBreakdownByDimension(FLOW_RUN_ID): surfaces a run that only ever charged flow compute', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 }, 1_000_000);
      await insertFlowComputeEvent(orgA, flowRun2, 9_000_000, '2026-05-20T02:00:00Z');

      const r = await svc.getBreakdownByDimension(orgA, FROM, TO, UsageBreakdownDimensionENUM.FLOW_RUN_ID);

      expect(r.items).toHaveLength(2);
      // Ranked by credits, so the compute-only run leads despite zero cents.
      expect(r.items[0]).toMatchObject({ key: flowRun2, totalCostCents: '0', totalCreditsMicro: '9000000' });
      expect(r.items[1].key).toBe(flowRun1);
    });

    it('getBreakdownByDimension(VENDOR): stays LLM-only and declares it', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', {}, 5_000_000);
      await insertFlowComputeEvent(orgA, flowRun1, 8_000_000, '2026-05-20T02:00:00Z');

      const r = await svc.getBreakdownByDimension(orgA, FROM, TO, UsageBreakdownDimensionENUM.VENDOR);

      // A flow-compute event has no model, so it cannot be attributed to a
      // vendor — it must NOT leak into any vendor bucket.
      expect(r.items).toHaveLength(1);
      expect(r.items[0]).toMatchObject({ key: 'anthropic', llmCreditsMicro: '5000000', flowComputeCreditsMicro: '0', totalCreditsMicro: '5000000' });
      expect(r.sources).toEqual(['LLM']);
    });

    it('getTopFlowRunsByCost: ranks a flow-compute-only run above a cheaper-in-credits LLM run', async () => {
      await insertEvent(orgA, modelClaude, 100_000, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 }, 1_000_000);
      await insertFlowComputeEvent(orgA, flowRun2, 5_000_000, '2026-05-20T02:00:00Z');

      const r = await svc.getTopFlowRunsByCost(orgA, FROM, TO, 20);

      // flowRun1 dominates on cents by three orders of magnitude; credits are
      // the denomination that decides.
      expect(r.items[0].key).toBe(flowRun2);
      expect(r.items[0].totalCreditsMicro).toBe('5000000');
      expect(r.items[1].key).toBe(flowRun1);
      expect(r.sources).toEqual(['LLM', 'FLOW_COMPUTE']);
    });

    it('getTopFlowRunsByCost: falls back to cents when no row carries credits (pre-credit-core data)', async () => {
      await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 });
      await insertEvent(orgA, modelClaude, 1000, '2026-05-20T02:00:00Z', { flowRunId: flowRun2 });

      const r = await svc.getTopFlowRunsByCost(orgA, FROM, TO, 20);

      expect(r.items.map((i) => i.key)).toEqual([flowRun2, flowRun1]);
    });

    describe('getTopFlows (svc-111-06, svc-113-04)', () => {
      const flowMany = '44444444-aaaa-4bbb-8ccc-000000000001';
      const flowFew = '44444444-aaaa-4bbb-8ccc-000000000002';

      it('ranks flows by all their runs, not by their most expensive ones', async () => {
        await ds.query(
          `INSERT INTO flow_compute_events (org_id, flow_run_id, duration_ms, credits_charged_micro, occurred_at, metadata)
           SELECT $1, gen_random_uuid(), 1, 5000000, '2026-05-20T01:00:00Z', jsonb_build_object('flowId', $2::text) FROM generate_series(1, 300)`,
          [orgA, flowMany],
        );
        await ds.query(
          `INSERT INTO flow_compute_events (org_id, flow_run_id, duration_ms, credits_charged_micro, occurred_at, metadata)
           SELECT $1, gen_random_uuid(), 1, 10000000, '2026-05-20T01:00:00Z', jsonb_build_object('flowId', $2::text) FROM generate_series(1, 20)`,
          [orgA, flowFew],
        );
        const r = await svc.getTopFlows(orgA, FROM, TO, 5);
        expect(r.items).toMatchObject([
          { flowId: flowMany, runCount: '300', totalCreditsMicro: '1500000000' },
          { flowId: flowFew, runCount: '20', totalCreditsMicro: '200000000' },
        ]);
        expect((await svc.getTopFlows(orgA, FROM, TO, 1)).items.map((i) => i.flowId)).toEqual([flowMany]);
      });

      it('adds both meters of a run and counts the run once, also when only one event names the flow', async () => {
        await insertEvent(orgA, modelClaude, 100, '2026-05-20T01:00:00Z', { flowRunId: flowRun1 }, 1_000_000);
        await insertEvent(orgA, modelClaude, 50, '2026-05-20T01:00:00Z', { flowRunId: flowRun1, flowId: flowMany }, 1_000_000);
        await insertFlowComputeEvent(orgA, flowRun1, 3_000_000, '2026-05-20T02:00:00Z');
        const r = await svc.getTopFlows(orgA, FROM, TO, 5);
        expect(r.items).toEqual([{ flowId: flowMany, runCount: '1', totalCostCents: '150', totalCreditsMicro: '5000000', llmCreditsMicro: '2000000', flowComputeCreditsMicro: '3000000', unknownCostEventCount: '0' }]);
        expect(r.sources).toEqual(['LLM', 'FLOW_COMPUTE']);
      });

      it('leaves out other organizations, runs without a flow, and what is no flow id', async () => {
        await insertFlowComputeEvent(orgB, flowRun1, 1, '2026-05-20T02:00:00Z', 1, { flowId: flowMany });
        await insertFlowComputeEvent(orgA, flowRun1, 1, '2026-05-20T02:00:00Z');
        await insertEvent(orgA, modelClaude, 1, '2026-05-20T01:00:00Z', { flowRunId: flowRun2, flowId: 'nonsense' });
        expect((await svc.getTopFlows(orgA, FROM, TO, 5)).items).toEqual([]);
      });
    });

    it('the flow-compute leg is org-scoped in all three aggregates', async () => {
      await insertFlowComputeEvent(orgA, flowRun1, 1_000_000, '2026-05-20T01:00:00Z');
      await insertFlowComputeEvent(orgB, flowRun2, 9_000_000, '2026-05-20T02:00:00Z');

      const roll = await svc.getDailyRollups(orgA, FROM, TO);
      const brk = await svc.getBreakdownByDimension(orgA, FROM, TO, UsageBreakdownDimensionENUM.FLOW_RUN_ID);
      const top = await svc.getTopFlowRunsByCost(orgA, FROM, TO, 20);

      expect(roll.items[0].totalCreditsMicro).toBe('1000000');
      expect(brk.items).toHaveLength(1);
      expect(brk.items[0].key).toBe(flowRun1);
      expect(top.items).toHaveLength(1);
      expect(top.items[0].key).toBe(flowRun1);
    });
  });
});
