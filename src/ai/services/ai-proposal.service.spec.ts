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
    await expect(svc.cancelProposal(proposal.id, 'k1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('executes credit_rate_card and external handler actions and throws 404 when handler disabled', async () => {
    const redis = makeRedis();
    const creditRateCards = {
      publish: jest.fn().mockResolvedValue({ published: true }),
      retire: jest.fn().mockResolvedValue({ retired: true }),
    } as unknown as CreditRateCardService;
    const svc = new AiProposalService(redis as unknown as Redis, {} as CreditGrantService, creditRateCards);

    // Unregistered external handlers throw 404
    for (const [action, payload] of [
      ['meter_cap_update', { orgId: 'o1', capId: 'c1', dto: {} }],
      ['meter_event_void', { orgId: 'o1', eventId: 'e1', reason: 'dup' }],
      ['billing_submission_replay', { submissionId: 's1' }],
      ['meter_rate_card_publish', { rateCardId: 'mrc1' }],
      ['meter_rate_card_retire', { rateCardId: 'mrc1' }],
    ] as const) {
      const p = await svc.createProposal({ action, targetOrgId: null, createdByApiKeyId: 'k1', summary: action, dryRunDiff: {}, payload });
      await expect(svc.confirmProposal(p.id, 'k1')).rejects.toBeInstanceOf(NotFoundException);
    }

    // Credit rate card actions
    const pub = await svc.createProposal({ action: 'credit_rate_card_publish', targetOrgId: null, createdByApiKeyId: 'k1', summary: 'pub', dryRunDiff: {}, payload: { rateCardId: 'rc1', expectedRevision: 2 } });
    expect((await svc.confirmProposal(pub.id, 'k1')).result).toEqual({ published: true });
    const ret = await svc.createProposal({ action: 'credit_rate_card_retire', targetOrgId: null, createdByApiKeyId: 'k1', summary: 'ret', dryRunDiff: {}, payload: { rateCardId: 'rc1' } });
    expect((await svc.confirmProposal(ret.id, 'k1')).result).toEqual({ retired: true });

    // Registered external handlers succeed
    svc.registerExternalHandlers({
      updateMeterCap: jest.fn().mockResolvedValue({ ok: 'cap' }),
      voidMeterEvent: jest.fn().mockResolvedValue({ ok: 'void' }),
      replayBillingSubmission: jest.fn().mockResolvedValue({ ok: 'replay' }),
      publishMeterRateCard: jest.fn().mockResolvedValue({ ok: 'mpub' }),
      retireMeterRateCard: jest.fn().mockResolvedValue({ ok: 'mret' }),
    });
    for (const [action, payload, expected] of [
      ['meter_cap_update', { orgId: 'o1', capId: 'c1', dto: {} }, { ok: 'cap' }],
      ['meter_event_void', { orgId: 'o1', eventId: 'e1', reason: 'dup' }, { ok: 'void' }],
      ['billing_submission_replay', { submissionId: 's1' }, { ok: 'replay' }],
      ['meter_rate_card_publish', { rateCardId: 'mrc1' }, { ok: 'mpub' }],
      ['meter_rate_card_retire', { rateCardId: 'mrc1' }, { ok: 'mret' }],
    ] as const) {
      const p = await svc.createProposal({ action, targetOrgId: null, createdByApiKeyId: 'k1', summary: action, dryRunDiff: {}, payload });
      expect((await svc.confirmProposal(p.id, 'k1')).result).toEqual(expected);
    }
  });
});
