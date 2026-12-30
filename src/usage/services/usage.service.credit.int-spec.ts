import { creditKit, type CreditKit } from '../../../test/helpers/creditKit.js';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { CatalogService } from '../../catalog/services/catalog.service.js';
import { CreditPricing } from '../../credit/entities/credit-pricing.entity.js';
import { CreditRateCard } from '../../credit/entities/credit-rate-card.entity.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../../credit/shared/credit.helpers.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import type { PostUsageDto } from '../dto/post-usage.dto.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { CostService } from './cost.service.js';
import { UsageService } from './usage.service.js';

jest.setTimeout(180_000);

const PEG = 990_000n;

/** What an event is charged is worked out once, when it is recorded, and stored with it. */
describe('credits of recorded usage (int)', () => {
  let k: CreditKit;
  let svc: UsageService;
  let orgId: string;
  let cardId: string;

  beforeAll(async () => {
    k = await creditKit();
    const repo = k.ds.getRepository.bind(k.ds);
    const catalog = new CatalogService(repo(Llm), repo(Model), repo(ModelPrice), k.ds);
    const pricing = new CreditPricingService(repo(CreditPricing));
    await pricing.setPeg(PEG, new Date('2020-01-01'), 'seed');
    const cards = new CreditRateCardService(repo(CreditRateCard), catalog, pricing, k.ds);
    svc = new UsageService(
      repo(Organization),
      repo(UsageEvent),
      catalog,
      new CostService(),
      k.ds,
      { incrBy: () => Promise.resolve() } as never,
      { get: () => undefined } as never,
      { add: () => Promise.resolve() } as never,
      k.reservations,
      pricing,
      cards,
    );
    const draft = await cards.createDraft({ slug: 'opus', version: '1.0', llmSlug: 'anthropic', modelSlug: 'claude-opus-5-6', inPerCredit: 440, outPerCredit: 88, cacheReadPerCredit: 4400, cacheWritePerCredit: 352 });
    ({ id: cardId } = await cards.publish(draft.id, { expectedRevision: draft.revision }));
  }, 120_000);
  afterAll(() => k?.ds.destroy());
  beforeEach(async () => {
    orgId = await k.org();
  });

  // 2000/440 + 400/88 + 1000/4400 = 9.318181... credits by the card.
  const CARD_CREDITS = 9_318_182n;
  const dto = (over: Partial<PostUsageDto> = {}): PostUsageDto => ({
    name: 'agent',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-opus-5-6',
    inputTokens: '2000',
    outputTokens: '400',
    cacheReadTokens: '1000',
    cacheWriteTokens: '0',
    ...over,
  });
  const NO_CARD = { model: 'claude-sonnet-5-6' };
  const stored = (id: string) => k.ds.getRepository(UsageEvent).findOneByOrFail({ id });

  it('go by the published rate card of the model', async () => {
    const { event } = await svc.record(orgId, dto(), { billable: true });
    expect(await stored(event!.id)).toMatchObject({ creditsChargedMicro: CARD_CREDITS, creditRateCardId: cardId, billable: true, waivedReason: null });
    expect(event!.costCents).toBeGreaterThan(0n);
  });

  it('go by the cost where the model has no card', async () => {
    const { event } = await svc.record(orgId, dto(NO_CARD), { billable: true });
    const row = await stored(event!.id);
    expect(row.costCents).toBeGreaterThan(0n);
    expect(row).toMatchObject({ creditsChargedMicro: roundDiv(row.costCents! * 1_000_000n * MICRO_CREDITS_PER_CREDIT, PEG), creditRateCardId: null });
  });

  it('are none for a waived event, whose cost is still kept', async () => {
    const { event, rollups } = await svc.record(orgId, dto(), { billable: false, waivedReason: 'OWN_KEY' });
    expect(await stored(event!.id)).toMatchObject({ creditsChargedMicro: 0n, creditRateCardId: null, billable: false, waivedReason: 'OWN_KEY' });
    expect(event!.costCents).toBeGreaterThan(0n);
    expect(rollups.map((r) => r.creditsChargedMicro)).toEqual([0n, 0n, 0n, 0n]);
  });

  it('add up in the rollups', async () => {
    await svc.record(orgId, dto(), { billable: true });
    const { rollups } = await svc.record(orgId, dto(), { billable: true });
    expect(rollups.map((r) => r.creditsChargedMicro)).toEqual([1, 2, 3, 4].map(() => CARD_CREDITS * 2n));
  });

  it('are not charged by a card that does not exist, and nothing is recorded', async () => {
    await expect(svc.record(orgId, dto({ rateCardSlug: 'nobody' }), { billable: true })).rejects.toThrow("published credit rate card 'nobody' not found");
    expect(await k.ds.getRepository(UsageEvent).countBy({ orgId })).toBe(0);
  });

  it('come with what the call cost, next to the cents that are rounded up', async () => {
    const { event } = await svc.record(orgId, dto({ inputTokens: '10', outputTokens: '0', cacheReadTokens: '0' }), {});
    const row = await stored(event!.id);
    const price = await k.ds.getRepository(ModelPrice).findOneByOrFail({ id: row.modelPriceId! });
    expect(row.costMicroCents).toBe(10n * price.inputMicroCentsPerToken);
    expect(row.costCents).toBe(1n);
  });
});
