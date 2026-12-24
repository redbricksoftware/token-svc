/**
 * Integration test for CsvStreamService — exercises the TypeORM streaming
 * query against TestContainers Postgres and a seeded `usage_events` table.
 *
 * Verifies header + N rows, empty-period behaviour, CSV escaping for fields
 * containing commas, NULL description handling, and ASC ordering by
 * `occurred_at`.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { CsvStreamService } from './csv-stream.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

/**
 * Tiny CSV line splitter that respects RFC 4180 quoting. Sufficient for
 * round-tripping our service output back into typed values for assertions.
 */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else if (ch === '"' && cur === '') {
      inQuotes = true;
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

describe('CsvStreamService (int)', () => {
  let module: TestingModule;
  let svc: CsvStreamService;
  let ds: DataSource;

  let orgId: string;
  let modelClaudeId: string;
  let priceClaudeId: string;
  let modelGptId: string;
  let priceGptId: string;

  // Fixed period: Jan 2024.
  const periodStart = new Date(Date.UTC(2024, 0, 1));
  const periodEnd = new Date(Date.UTC(2024, 1, 1));

  beforeAll(async () => {
    const infra = await acquireIntInfra();

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, UsageEvent, BillingExportRun, Llm, Model, ModelPrice],
          synchronize: false,
        }),
      ],
      providers: [CsvStreamService],
    }).compile();

    svc = module.get(CsvStreamService);
    ds = module.get(DataSource);
    await module.init();
    // Push the seeded current price effective_from back so historical 2024 events work.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);
  });

  afterAll(async () => {
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);

    const orgRows: Array<{ id: string }> = await ds.query(`INSERT INTO organizations (name, currency) VALUES ($1, $2) RETURNING id`, ['CSV Stream Test Org', 'USD']);
    orgId = orgRows[0].id;

    const claudeRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    modelClaudeId = claudeRows[0].model_id;
    priceClaudeId = claudeRows[0].price_id;

    const gptRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'gpt-6.2-sol' LIMIT 1`,
    );
    modelGptId = gptRows[0].model_id;
    priceGptId = gptRows[0].price_id;
  });

  async function insertEvent(args: {
    occurredAt: string;
    name?: string;
    description?: string | null;
    inputTokens?: number;
    outputTokens?: number;
    cacheWriteTokens?: number;
    cacheReadTokens?: number;
    costCents?: number;
    modelId?: string;
    priceId?: string;
    tierKey?: string;
    tierVersion?: string;
    providerSource?: string;
  }): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events
         (org_id, occurred_at, name, description, model_id, model_price_id,
          input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_cents, tier_key, tier_version, provider_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        orgId,
        args.occurredAt,
        args.name ?? 'evt',
        args.description ?? null,
        args.modelId ?? modelClaudeId,
        args.priceId ?? priceClaudeId,
        args.inputTokens ?? 0,
        args.outputTokens ?? 0,
        args.cacheWriteTokens ?? 0,
        args.cacheReadTokens ?? 0,
        args.costCents ?? 0,
        args.tierKey ?? null,
        args.tierVersion ?? null,
        args.providerSource ?? null,
      ],
    );
  }

  async function collect(orgIdArg: string, start: Date, end: Date, maskTierServed = false): Promise<string[]> {
    const out: string[] = [];
    for await (const line of svc.lines(orgIdArg, start, end, maskTierServed)) {
      out.push(line);
    }
    return out;
  }

  it('emits header + one line per usage_event with 11 columns each', async () => {
    const costs = [10, 20, 30, 40, 50];
    const dates = ['2024-01-02T00:00:00Z', '2024-01-05T00:00:00Z', '2024-01-10T00:00:00Z', '2024-01-15T00:00:00Z', '2024-01-20T00:00:00Z'];
    for (let i = 0; i < costs.length; i++) {
      await insertEvent({
        occurredAt: dates[i],
        name: `evt-${i}`,
        description: `desc-${i}`,
        inputTokens: 100 + i,
        outputTokens: 200 + i,
        cacheWriteTokens: 5 + i,
        cacheReadTokens: 7 + i,
        costCents: costs[i],
      });
    }

    const lines = await collect(orgId, periodStart, periodEnd);
    expect(lines).toHaveLength(costs.length + 1);

    expect(lines[0]).toBe('id,occurred_at,name,description,llm_slug,model_slug,' + 'input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents\n');

    for (let i = 1; i < lines.length; i++) {
      expect(lines[i].endsWith('\n')).toBe(true);
      const fields = parseCsvLine(lines[i].replace(/\n$/, ''));
      expect(fields).toHaveLength(11);
    }

    // Spot check: first data row should match evt-0 and have cost 10.
    const firstFields = parseCsvLine(lines[1].replace(/\n$/, ''));
    expect(firstFields[2]).toBe('evt-0');
    expect(firstFields[3]).toBe('desc-0');
    expect(firstFields[10]).toBe('10');
  });

  it('empty period yields just the header line', async () => {
    const lines = await collect(orgId, periodStart, periodEnd);
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith('id,occurred_at,name,description,')).toBe(true);
  });

  it('field with comma is quoted and round-trips through CSV parser', async () => {
    await insertEvent({
      occurredAt: '2024-01-10T00:00:00Z',
      name: 'has,comma',
      description: 'plain',
      costCents: 7,
    });

    const lines = await collect(orgId, periodStart, periodEnd);
    expect(lines).toHaveLength(2);
    const dataLine = lines[1].replace(/\n$/, '');
    expect(dataLine).toContain('"has,comma"');
    const fields = parseCsvLine(dataLine);
    expect(fields[2]).toBe('has,comma');
    expect(fields[3]).toBe('plain');
  });

  it('NULL description renders as an empty field', async () => {
    await insertEvent({
      occurredAt: '2024-01-10T00:00:00Z',
      name: 'evt',
      description: null,
      costCents: 3,
    });

    const lines = await collect(orgId, periodStart, periodEnd);
    expect(lines).toHaveLength(2);
    const fields = parseCsvLine(lines[1].replace(/\n$/, ''));
    expect(fields[3]).toBe('');
  });

  it('rows are emitted in occurred_at ASC order', async () => {
    // Insert in a deliberately shuffled order.
    const dates = ['2024-01-15T00:00:00Z', '2024-01-02T00:00:00Z', '2024-01-25T00:00:00Z', '2024-01-10T00:00:00Z', '2024-01-05T00:00:00Z'];
    for (let i = 0; i < dates.length; i++) {
      await insertEvent({
        occurredAt: dates[i],
        name: `evt-${i}`,
        costCents: 1,
      });
    }

    const lines = await collect(orgId, periodStart, periodEnd);
    expect(lines).toHaveLength(dates.length + 1);
    const occurredAts = lines.slice(1).map((l) => parseCsvLine(l.replace(/\n$/, ''))[1]);
    const sorted = [...occurredAts].sort();
    expect(occurredAts).toEqual(sorted);
  });

  // SEC-B-01c (security review, Flux B Task 21): svc's org-facing usage.csv
  // proxy re-exposed the real served vendor/model for KF-tier rows — the
  // same class of leak as the run-event SSE surfaces (SEC-B-01 A/A2), just
  // via the CSV export. maskTierServed is the opt-in svc's org proxy always
  // sets; a platform-admin caller that omits it keeps full fidelity.
  describe('maskTierServed', () => {
    it('replaces llm_slug/model_slug with opaque tier labels for tier_key-tagged rows, leaves BYO rows untouched', async () => {
      await insertEvent({ occurredAt: '2024-01-10T00:00:00Z', name: 'kf-evt', costCents: 10, modelId: modelClaudeId, priceId: priceClaudeId, tierKey: 'FOCUS', tierVersion: '1.0.0' });
      await insertEvent({ occurredAt: '2024-01-11T00:00:00Z', name: 'byo-evt', costCents: 5, modelId: modelGptId, priceId: priceGptId });

      const lines = await collect(orgId, periodStart, periodEnd, true);
      expect(lines).toHaveLength(3);

      const kfFields = parseCsvLine(lines[1].replace(/\n$/, ''));
      expect(kfFields[2]).toBe('kf-evt');
      expect(kfFields[4]).toBe('kineticflux'); // llm_slug
      expect(kfFields[5]).toBe('kf-tier:FOCUS 1.0.0'); // model_slug

      const byoFields = parseCsvLine(lines[2].replace(/\n$/, ''));
      expect(byoFields[2]).toBe('byo-evt');
      expect(byoFields[4]).toBe('openai');
      expect(byoFields[5]).toBe('gpt-6.2-sol');

      // The real KF-tier identity never appears anywhere in the masked output.
      expect(lines.join('')).not.toContain('anthropic');
      expect(lines.join('')).not.toContain('claude-sonnet-5-6');
    });

    it('maskTierServed=false (default) preserves real identity even for tier_key-tagged rows — platform-admin fidelity unchanged', async () => {
      await insertEvent({ occurredAt: '2024-01-10T00:00:00Z', name: 'kf-evt', costCents: 10, modelId: modelClaudeId, priceId: priceClaudeId, tierKey: 'FOCUS', tierVersion: '1.0.0' });

      const lines = await collect(orgId, periodStart, periodEnd);
      const fields = parseCsvLine(lines[1].replace(/\n$/, ''));
      expect(fields[4]).toBe('anthropic');
      expect(fields[5]).toBe('claude-sonnet-5-6');
    });

    // REVIEW-RESIDUALS follow-up (2026-07-26): R1's PLATFORM rows are KF-funded
    // and credit-charging but carry no tier_key, so the tier-keyed mask let the
    // real vendor/model through into an org-facing CSV export.
    it('masks a PLATFORM row to kineticflux/kf-platform, leaves BYO and NULL-provider_source rows real', async () => {
      await insertEvent({ occurredAt: '2024-01-10T00:00:00Z', name: 'platform-evt', costCents: 10, modelId: modelClaudeId, priceId: priceClaudeId, providerSource: 'PLATFORM' });
      await insertEvent({ occurredAt: '2024-01-11T00:00:00Z', name: 'byo-evt', costCents: 5, modelId: modelGptId, priceId: priceGptId, providerSource: 'BYO' });
      await insertEvent({ occurredAt: '2024-01-12T00:00:00Z', name: 'legacy-evt', costCents: 3, modelId: modelGptId, priceId: priceGptId });

      const lines = await collect(orgId, periodStart, periodEnd, true);
      expect(lines).toHaveLength(4);

      const platformFields = parseCsvLine(lines[1].replace(/\n$/, ''));
      expect(platformFields[2]).toBe('platform-evt');
      expect(platformFields[4]).toBe('kineticflux');
      expect(platformFields[5]).toBe('kf-platform');

      // BYO: the org's own key — it already knows the vendor it paid.
      const byoFields = parseCsvLine(lines[2].replace(/\n$/, ''));
      expect(byoFields[4]).toBe('openai');
      expect(byoFields[5]).toBe('gpt-6.2-sol');

      // NULL provider_source means "unknown/legacy", NOT platform — unchanged.
      const legacyFields = parseCsvLine(lines[3].replace(/\n$/, ''));
      expect(legacyFields[4]).toBe('openai');
      expect(legacyFields[5]).toBe('gpt-6.2-sol');

      // The PLATFORM row's real identity never appears anywhere in the output.
      expect(lines.join('')).not.toContain('anthropic');
      expect(lines.join('')).not.toContain('claude-sonnet-5-6');
    });

    it('a tier row keeps its tier label even when provider_source is also set', async () => {
      await insertEvent({ occurredAt: '2024-01-10T00:00:00Z', name: 'kf-evt', costCents: 10, modelId: modelClaudeId, priceId: priceClaudeId, tierKey: 'FOCUS', tierVersion: '1.0.0', providerSource: 'KF_TIER' });

      const lines = await collect(orgId, periodStart, periodEnd, true);
      const fields = parseCsvLine(lines[1].replace(/\n$/, ''));
      expect(fields[4]).toBe('kineticflux');
      expect(fields[5]).toBe('kf-tier:FOCUS 1.0.0');
    });

    it('maskTierServed=false (default) preserves real identity for a PLATFORM row too', async () => {
      await insertEvent({ occurredAt: '2024-01-10T00:00:00Z', name: 'platform-evt', costCents: 10, modelId: modelClaudeId, priceId: priceClaudeId, providerSource: 'PLATFORM' });

      const lines = await collect(orgId, periodStart, periodEnd);
      const fields = parseCsvLine(lines[1].replace(/\n$/, ''));
      expect(fields[4]).toBe('anthropic');
      expect(fields[5]).toBe('claude-sonnet-5-6');
    });
  });
});
