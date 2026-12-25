import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Redis } from 'ioredis';
import type { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import type { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { AiProposalService } from './ai-proposal.service.js';

describe('AiProposalService', () => {
  function makeRedis() {
    const store = new Map<string, string>();
    return {
      set: jest.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      getdel: jest.fn(async (k: string) => {
        const val = store.get(k) ?? null;
        store.delete(k);
        return val;
      }),
      del: jest.fn(async (k: string) => {
        const existed = store.delete(k);
        return existed ? 1 : 0;
      }),
      store,
    };
  }

  it('creates a dry-run proposal and executes it at most once on explicit confirm', async () => {
    const redis = makeRedis();
    const creditGrants = {
      grantDetailed: jest.fn().mockResolvedValue({
        grant: { id: 'g-1', orgId: 'org-1', source: CreditGrantSourceENUM.PROMO, amountCredits: 100n },
        inserted: true,
      }),
    } as unknown as CreditGrantService;
    const creditRateCards = {} as unknown as CreditRateCardService;

    const svc = new AiProposalService(redis as unknown as Redis, creditGrants, creditRateCards);
    const proposal = await svc.createProposal({
      action: 'credit_grant',
      targetOrgId: 'org-1',
      createdByApiKeyId: 'admin-key-1',
      summary: 'Promo credit grant',
      dryRunDiff: { deltaCredits: '100' },
      payload: { orgId: 'org-1', source: CreditGrantSourceENUM.PROMO, amountCredits: '100' },
    });

    expect(proposal.status).toBe('pending_confirmation');
    expect(creditGrants.grantDetailed).not.toHaveBeenCalled();

    // Wrong API key cannot inspect, confirm, or cancel
    await expect(svc.getProposal(proposal.id, 'other-key')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.confirmProposal(proposal.id, 'other-key')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.cancelProposal(proposal.id, 'other-key')).rejects.toBeInstanceOf(ForbiddenException);

    // Explicit confirm executes once
    const result = await svc.confirmProposal(proposal.id, 'admin-key-1');
    expect(result.status).toBe('executed');
    expect(creditGrants.grantDetailed).toHaveBeenCalledTimes(1);

    // Second confirm fails (single-use atomic getdel)
    await expect(svc.confirmProposal(proposal.id, 'admin-key-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws ConflictException when atomic getdel loses a race', async () => {
    const redis = makeRedis();
    const svc = new AiProposalService(redis as unknown as Redis, {} as CreditGrantService, {} as CreditRateCardService);
    const proposal = await svc.createProposal({
      action: 'credit_rate_card_retire',
      targetOrgId: null,
      createdByApiKeyId: 'k1',
      summary: 'retire',
      dryRunDiff: {},
      payload: { rateCardId: 'rc-1' },
    });

    // Simulate concurrent winner deleting between get() and getdel()
    redis.getdel.mockResolvedValueOnce(null);
    await expect(svc.confirmProposal(proposal.id, 'k1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('cancels a pending proposal cleanly', async () => {
    const redis = makeRedis();
    const svc = new AiProposalService(redis as unknown as Redis, {} as CreditGrantService, {} as CreditRateCardService);
    const proposal = await svc.createProposal({
      action: 'billing_submission_replay',
      targetOrgId: null,
      createdByApiKeyId: 'k1',
      summary: 'replay',
      dryRunDiff: {},
      payload: { submissionId: 'sub-1' },
    });

    expect(await svc.cancelProposal(proposal.id, 'k1')).toEqual({ proposalId: proposal.id, status: 'cancelled' });
    await expect(svc.getProposal(proposal.id, 'k1')).rejects.toBeInstanceOf(NotFoundException);
  });
});
