import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';
import { ENTITIES } from '../../data-source.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditReconService } from './credit-recon.service.js';

jest.setTimeout(180_000);

const PEG = 990_000n; // 0.99 cent for a credit
const TOKENS = { inputTokens: 1n, outputTokens: 1n, cacheWriteTokens: 0n, cacheReadTokens: 0n };
const FROM = '2026-07-01T00:00:00.000Z';
const TO = '2026-08-01T00:00:00.000Z';

describe('CreditReconService (int)', () => {
  let ds: DataSource;
  let svc: CreditReconService;
  let model: Model;
  let price: ModelPrice;

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: databaseUrl, entities: ENTITIES });
    await ds.initialize();
    model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
    price = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
    svc = new CreditReconService(ds, { currentOrNull: () => Promise.resolve(PEG) } as never);
  });
  afterAll(() => ds?.destroy());

  const org = async () => (await seedOrganization(ds, { name: randomUUID() })).id;
  const save = (orgId: string, over: Partial<UsageEvent>, n = 1) => {
    const repo = ds.getRepository(UsageEvent);
    const row = { orgId, billingOrgId: orgId, occurredAt: new Date('2026-07-05T00:00:00Z'), name: 'x', modelId: model.id, modelPriceId: price.id, ...TOKENS, costCents: 33n, creditsChargedMicro: 50_000_000n, billable: true, ...over };
    return repo.save(Array.from({ length: n }, () => repo.create(row)));
  };
  const NO_PRICE = { modelPriceId: null, costCents: null, costMicroCents: null, creditsChargedMicro: 0n };

  it('sets what was charged against what it cost, without what was waived', async () => {
    const orgId = await org();
    await save(orgId, { costMicroCents: 33_000_000n }, 2);
    await save(orgId, { billable: false, waivedReason: 'BYO', creditsChargedMicro: 0n, costCents: 100_000n, costMicroCents: 100_000_000_000n });
    const { items } = await svc.reconcile({ from: FROM, to: TO, orgId });
    expect(items).toEqual([{ key: orgId, eventCount: '2', totalCreditsMicro: '100000000', revenueMicroCents: '99000000', costMicroCents: '66000000', realizedMarginBps: 15_000, unknownCostEventCount: '0' }]);
  });

  it('counts small calls with what they cost, not with a whole cent each', async () => {
    const orgId = await org();
    await save(orgId, { costCents: 1n, costMicroCents: 200_000n, creditsChargedMicro: 400_000n }, 10);
    const { items } = await svc.reconcile({ from: FROM, to: TO, orgId });
    expect(items).toEqual([expect.objectContaining({ costMicroCents: '2000000', revenueMicroCents: '3960000', realizedMarginBps: 19_800 })]);
  });

  it('takes the cents of an event that has no exact cost', async () => {
    const orgId = await org();
    await save(orgId, { costCents: 3n, costMicroCents: null });
    const { items } = await svc.reconcile({ from: FROM, to: TO, orgId });
    expect(items).toEqual([expect.objectContaining({ costMicroCents: '3000000', unknownCostEventCount: '0' })]);
  });

  it.each(['org', 'model', 'period'] as const)('says by %s how many events have an unknown cost', async (groupBy) => {
    const orgId = await org();
    await save(orgId, { costMicroCents: 33_000_000n });
    await save(orgId, NO_PRICE, 2);
    const { items } = await svc.reconcile({ from: FROM, to: TO, orgId, groupBy });
    expect(items).toEqual([expect.objectContaining({ eventCount: '3', costMicroCents: '33000000', unknownCostEventCount: '2' })]);
  });
});
