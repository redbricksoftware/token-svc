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
});
