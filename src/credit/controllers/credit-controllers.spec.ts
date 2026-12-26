import { BadRequestException } from '@nestjs/common';
import { CreditGrantSourceENUM, CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditEstimateService } from '../services/credit-estimate.service.js';
import type { CreditGrantService } from '../services/credit-grant.service.js';
import type { CreditPricingService } from '../services/credit-pricing.service.js';
import type { CreditRateCardService } from '../services/credit-rate-card.service.js';
import type { CreditReconService } from '../services/credit-recon.service.js';
import { AdminCreditGrantController } from './admin-credit-grant.controller.js';
import { AdminCreditPricingController } from './admin-credit-pricing.controller.js';
import { OrgCreditEstimateController } from './org-credit-estimate.controller.js';
import { PublicCreditRateCardController } from './public-credit-rate-card.controller.js';

describe('Credit controllers', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const rateCard = {
    id: 'rc-1',
    slug: 'std',
    version: '1.0',
    status: CreditRateCardStatusENUM.PUBLISHED,
    llmSlug: 'openai',
    modelSlug: 'gpt-4o',
    inPerCredit: 1000,
    outPerCredit: 200,
    cacheReadPerCredit: 5000,
    cacheWritePerCredit: 800,
    marginTargetBps: 15000,
    marginFloorBps: 12000,
    computedBlendedMarginBps: 15000,
    modelPriceIdAtPublish: 'mp-1',
    rateChangeNote: null,
    publishedAt: now,
    publishedBy: 'admin',
    createdAt: now,
    revision: 1,
  };

  it('AdminCreditPricingController covers rate card CRUD, publish, retire, margin readout, and reconciliation', async () => {
    const pricing = {} as CreditPricingService;
    const rateCards = {
      list: jest.fn().mockResolvedValue([rateCard]),
      getById: jest.fn().mockResolvedValue(rateCard),
      createDraft: jest.fn().mockResolvedValue(rateCard),
      updateDraft: jest.fn().mockResolvedValue(rateCard),
      deleteDraft: jest.fn().mockResolvedValue(undefined),
      publish: jest.fn().mockResolvedValue(rateCard),
      retire: jest.fn().mockResolvedValue(rateCard),
      marginReadout: jest.fn().mockResolvedValue({ admissible: true }),
    } as unknown as CreditRateCardService;
    const recon = { reconcile: jest.fn().mockResolvedValue({ rows: [] }) } as unknown as CreditReconService;
    const ctrl = new AdminCreditPricingController(pricing, rateCards, recon);

    expect((await ctrl.listRateCards(CreditRateCardStatusENUM.PUBLISHED, 'openai', 'gpt-4o')).items).toHaveLength(1);
    expect((await ctrl.getRateCard('rc-1')).id).toBe('rc-1');
    expect((await ctrl.createRateCard({} as never)).id).toBe('rc-1');
    expect((await ctrl.updateRateCard('rc-1', {} as never)).id).toBe('rc-1');
    await ctrl.deleteRateCard('rc-1');
    expect((await ctrl.publishRateCard('rc-1', { expectedRevision: 1 })).id).toBe('rc-1');
    expect((await ctrl.retireRateCard('rc-1')).id).toBe('rc-1');
    expect(await ctrl.getRateCardMarginReadout('rc-1')).toEqual({ admissible: true });

    await expect(ctrl.getReconciliation('bad', '2026-02-01')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.getReconciliation('2026-01-01', 'bad')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.getReconciliation('2026-02-01', '2026-01-01')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.getReconciliation('2026-01-01', '2026-02-01', 'o1', 'bad' as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(await ctrl.getReconciliation('2026-01-01', '2026-02-01', 'o1', 'org')).toEqual({ rows: [] });
  });

  it('AdminCreditGrantController validates limit and lists/grants adjustments', async () => {
    const grantRow = {
      id: 'g1',
      orgId: 'o1',
      source: CreditGrantSourceENUM.ADJUSTMENT,
      amountCredits: 100n,
      periodKey: null,
      grantedAt: now,
      expiresAt: null,
      idempotencyKey: 'k1',
      metadata: { kind: 'OPS_ADJUSTMENT' },
      createdAt: now,
    };
    const grants = {
      listForOrg: jest.fn().mockResolvedValue({ items: [grantRow], nextCursor: null }),
      grant: jest.fn().mockResolvedValue(grantRow),
    } as unknown as CreditGrantService;
    const ctrl = new AdminCreditGrantController(grants);

    await expect(ctrl.list('o1', '0')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.list('o1', 'abc')).rejects.toBeInstanceOf(BadRequestException);
    expect((await ctrl.list('o1', '10', 'cur')).items).toHaveLength(1);
    expect(grants.listForOrg).toHaveBeenCalledWith('o1', { limit: 10, cursor: 'cur' });
    expect((await ctrl.list('o1')).items).toHaveLength(1);
  });

  it('OrgCreditEstimateController and PublicCreditRateCardController delegate properly', async () => {
    const estimator = { estimate: jest.fn().mockResolvedValue({ credits: '10' }) } as unknown as CreditEstimateService;
    const estCtrl = new OrgCreditEstimateController(estimator);
    expect(await estCtrl.estimate('o1', {} as never)).toEqual({ credits: '10' });

    const rateCards = { list: jest.fn().mockResolvedValue([rateCard]) } as unknown as CreditRateCardService;
    const pubCtrl = new PublicCreditRateCardController(rateCards);
    expect((await pubCtrl.listPublished()).items).toHaveLength(1);
    expect(rateCards.list).toHaveBeenCalledWith({ status: CreditRateCardStatusENUM.PUBLISHED });
  });
});
