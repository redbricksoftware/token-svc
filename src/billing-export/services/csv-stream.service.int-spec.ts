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
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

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

    orgId = (await seedOrganization(ds, { name: 'CSV Stream Test Org', currency: 'USD' })).id;

    const claudeRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    modelClaudeId = claudeRows[0].model_id;
    priceClaudeId = claudeRows[0].price_id;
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
  }): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events
         (org_id, billing_org_id, occurred_at, name, description, model_id, model_price_id,
          input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_cents)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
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
      ],
    );
  }

  async function collect(orgIdArg: string, start: Date, end: Date): Promise<string[]> {
    const out: string[] = [];
    for await (const line of svc.lines(orgIdArg, start, end)) {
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
});
