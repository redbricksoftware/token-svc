import { ConflictException, HttpException } from '@nestjs/common';
import { CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { ENTITIES } from '../../data-source.js';
import { CreditRateCard } from '../entities/credit-rate-card.entity.js';
import { CreditRateCardService } from './credit-rate-card.service.js';

jest.setTimeout(180_000);

const RATES = { inPerCredit: 1000, outPerCredit: 200, cacheReadPerCredit: 10_000, cacheWritePerCredit: 1000 };

describe('CreditRateCardService (int)', () => {
  let ds: DataSource;
  let svc: CreditRateCardService;
  const price = { id: randomUUID(), inputMicroCentsPerToken: 1n, outputMicroCentsPerToken: 1n, cacheReadMicroCentsPerToken: 1n, cacheWriteMicroCentsPerToken: 1n };

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: databaseUrl, entities: ENTITIES, extra: { max: 10 } });
    await ds.initialize();
    svc = new CreditRateCardService(ds.getRepository(CreditRateCard), { resolvePriceAt: () => Promise.resolve({ price }) } as never, { currentOrNull: () => Promise.resolve(990_000n) } as never, ds);
  });
  afterAll(() => ds?.destroy());

  const input = (slug: string = randomUUID(), version = '1') => ({ slug, version, llmSlug: 'l', modelSlug: 'm', ...RATES });
  const statuses = (results: Array<PromiseSettledResult<unknown>>) => results.map((r) => (r.status === 'fulfilled' ? 'ok' : r.reason instanceof HttpException ? r.reason.getStatus() : String(r.reason))).sort();

  /** Runs `act` while somebody else holds the row, changes it, and only then lets go. */
  async function whileChanged<T>(id: string, change: string, act: () => Promise<T>): Promise<PromiseSettledResult<T>> {
    const other = ds.createQueryRunner();
    await other.startTransaction();
    try {
      await other.query(`SELECT 1 FROM credit_rate_cards WHERE id = $1 FOR UPDATE`, [id]);
      const acting = Promise.allSettled([act()]);
      await new Promise((r) => setTimeout(r, 300));
      await other.query(`UPDATE credit_rate_cards SET ${change}, revision = revision + 1 WHERE id = $1`, [id]);
      await other.commitTransaction();
      return (await acting)[0];
    } finally {
      if (other.isTransactionActive) await other.rollbackTransaction();
      await other.release();
    }
  }

  it('lets one of two edits of the same revision win', async () => {
    const { id, revision } = await svc.createDraft(input());
    const results = await Promise.allSettled([1, 2, 3, 4].map((n) => svc.updateDraft(id, { expectedRevision: revision, inPerCredit: 1000 + n })));
    expect(statuses(results)).toEqual([409, 409, 409, 'ok']);
    const saved = results.find((r): r is PromiseFulfilledResult<CreditRateCard> => r.status === 'fulfilled')!.value;
    expect(await svc.getById(id)).toMatchObject({ inPerCredit: saved.inPerCredit, revision: saved.revision });
  });

  it('does not change a card that was published meanwhile', async () => {
    const { id, revision } = await svc.createDraft(input());
    const result = await whileChanged(id, `status = 'PUBLISHED'`, () => svc.updateDraft(id, { expectedRevision: revision, inPerCredit: 1 }));
    expect(statuses([result])).toEqual([409]);
    expect(await svc.getById(id)).toMatchObject({ status: CreditRateCardStatusENUM.PUBLISHED, inPerCredit: RATES.inPerCredit });
  });

  it('does not delete a card that was published meanwhile', async () => {
    const { id } = await svc.createDraft(input());
    expect(statuses([await whileChanged(id, `status = 'PUBLISHED'`, () => svc.deleteDraft(id))])).toEqual([409]);
    expect((await svc.getById(id)).status).toBe(CreditRateCardStatusENUM.PUBLISHED);
  });

  it('retires a card once', async () => {
    const { id, revision } = await svc.createDraft(input());
    await svc.publish(id, { expectedRevision: revision });
    expect(statuses(await Promise.allSettled([svc.retire(id), svc.retire(id)]))).toEqual([409, 'ok']);
  });

  it('answers 409, not 500, when the same draft is created twice at once', async () => {
    const same = input();
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => svc.createDraft(same)));
    expect(statuses(results)).toEqual([409, 409, 409, 'ok']);
    await expect(svc.createDraft(same)).rejects.toBeInstanceOf(ConflictException);
  });

  it('answers 409, not 500, when two versions of a slug are published at once', async () => {
    const slug = randomUUID();
    const drafts = await Promise.all(['1', '2', '3'].map((v) => svc.createDraft(input(slug, v))));
    const results = statuses(await Promise.allSettled(drafts.map((d) => svc.publish(d.id, { expectedRevision: d.revision }))));
    expect(results.filter((r) => r !== 'ok' && r !== 409)).toEqual([]);
    expect(await ds.getRepository(CreditRateCard).countBy({ slug, status: CreditRateCardStatusENUM.PUBLISHED })).toBe(1);
  });
});
