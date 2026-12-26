import { ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { CsvStreamService } from './csv-stream.service.js';

function build(): { svc: CsvStreamService; selected: () => string[] } {
  let captured: string[] = [];
  const stream = {
    async *[Symbol.asyncIterator]() {},
    destroy: () => undefined,
  };
  const qb: Record<string, unknown> = {};
  for (const m of ['from', 'addSelect', 'innerJoin', 'leftJoin', 'where', 'andWhere', 'orderBy']) {
    qb[m] = () => qb;
  }
  qb.select = (cols: string[]) => {
    captured = cols;
    return qb;
  };
  qb.stream = () => Promise.resolve(stream);
  const ds = { createQueryBuilder: () => qb } as unknown as DataSource;
  return { svc: new CsvStreamService(ds), selected: () => captured };
}

async function drain(gen: AsyncGenerator<string, void, void>): Promise<void> {
  for await (const _line of gen) {
    // header only
  }
}

describe('CsvStreamService', () => {
  const ORG = '11111111-1111-1111-1111-111111111111';
  const START = new Date('2026-06-01T00:00:00.000Z');
  const END = new Date('2026-07-01T00:00:00.000Z');

  it('selects real catalog/uncatalogued slugs for lines and runLines', async () => {
    const { svc, selected } = build();
    await drain(svc.lines(ORG, START, END));
    expect(selected()).toContain('COALESCE(llms.slug, ue.uncatalogued_llm) AS llm_slug');
    expect(selected()).toContain('COALESCE(models.slug, ue.uncatalogued_model) AS model_slug');

    await drain(svc.runLines('run-1'));
    expect(selected()).toContain('COALESCE(llms.slug, ue.uncatalogued_llm) AS llm_slug');
    expect(selected()).toContain('COALESCE(models.slug, ue.uncatalogued_model) AS model_slug');
  });

  const RUN = { id: 'run-1', orgId: 'org-1', notBilledJson: [], payloadHash: 'h', builtHash: 'h' };
  function buildWithQuery(totalText: string): { svc: CsvStreamService; query: jest.Mock } {
    const query = jest.fn().mockResolvedValue([{ total: totalText, cnt: '1' }]);
    const ds = { query } as unknown as DataSource;
    return { svc: new CsvStreamService(ds), query };
  }

  it('resolves when live sum matches frozen total and throws ConflictException on drift', async () => {
    await expect(buildWithQuery('12345').svc.assertConsistentWithFrozenTotal({ ...RUN, totalCostCents: 12345n })).resolves.toBeUndefined();
    await expect(buildWithQuery('99999').svc.assertConsistentWithFrozenTotal({ ...RUN, totalCostCents: 12345n })).rejects.toBeInstanceOf(ConflictException);
  });

  it('sums the events of the run and treats empty rows as zero', async () => {
    const { svc, query } = buildWithQuery('0');
    await svc.assertConsistentWithFrozenTotal({ ...RUN, totalCostCents: 0n });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE billing_export_run_id = $1'), ['run-1', false]);

    const empty = new CsvStreamService({ query: jest.fn().mockResolvedValue([]) } as unknown as DataSource);
    await expect(empty.assertConsistentWithFrozenTotal({ ...RUN, totalCostCents: 0n })).resolves.toBeUndefined();
  });

  it('streams lines using queryRunner transaction, formats rows, handles rollback on error, and adopts old runs', async () => {
    const now = new Date('2026-06-15T00:00:00.000Z');
    const row = {
      id: 'e1',
      occurred_at: now,
      name: 'chat',
      description: 'desc',
      llm_slug: 'openai',
      model_slug: 'gpt-4o',
      input_tokens: '10',
      output_tokens: '5',
      cache_write_tokens: '0',
      cache_read_tokens: '0',
      cost_cents: null,
      not_billed: null,
    };
    const qr = {
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      isTransactionActive: true,
    };
    const destroy = jest.fn();
    const okStream = {
      async *[Symbol.asyncIterator]() {
        yield row;
      },
      destroy,
    };
    const qb: Record<string, unknown> = {};
    for (const m of ['select', 'from', 'addSelect', 'innerJoin', 'leftJoin', 'where', 'andWhere', 'orderBy']) {
      qb[m] = () => qb;
    }
    qb.stream = jest.fn().mockResolvedValueOnce(okStream).mockRejectedValueOnce(new Error('stream boom'));
    const ds = {
      createQueryRunner: () => qr,
      createQueryBuilder: () => qb,
      transaction: jest.fn(async (fn: (em: unknown) => Promise<unknown>) => fn({ query: jest.fn().mockResolvedValue([]) })),
      query: jest.fn().mockResolvedValue([{ total: '100' }]),
    } as unknown as DataSource;

    const svc = new CsvStreamService(ds);
    const out: string[] = [];
    for await (const line of svc.runLines('run-1')) out.push(line);
    expect(out).toHaveLength(2);
    expect(out[1]).toContain('unknown');
    expect(out[1]).toContain('2026-06');
    expect(qr.commitTransaction).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(qr.release).toHaveBeenCalledTimes(1);

    await expect(drain(svc.lines(ORG, START, END))).rejects.toThrow('stream boom');
    expect(qr.rollbackTransaction).toHaveBeenCalledTimes(1);

    // Old run triggers adoptOldRuns inside transaction
    await svc.assertConsistentWithFrozenTotal({ ...RUN, builtHash: 'different', totalCostCents: 100n });
    expect(ds.transaction).toHaveBeenCalledTimes(1);
  });
});
