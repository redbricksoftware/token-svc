import { BillingTargetCadenceENUM, BillingTargetTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { BillingTargetsService } from '../services/billing-targets.service.js';
import { BillingTargetsCron } from './billing-targets-cron.js';

describe('BillingTargetsCron', () => {
  it('skips when lease is held by another pod', async () => {
    const redis = { set: jest.fn().mockResolvedValue(null) };
    const orgRepo = { find: jest.fn() };
    const targets = { listActiveTargets: jest.fn(), submit: jest.fn() };
    const cron = new BillingTargetsCron(
      redis as unknown as Redis,
      orgRepo as unknown as Repository<Organization>,
      targets as unknown as BillingTargetsService,
    );
    await cron.runScheduled(new Date('2026-07-01T01:15:00Z'));
    expect(targets.listActiveTargets).not.toHaveBeenCalled();
  });

  it('fans out global monthly target across active orgs with per-org error isolation', async () => {
    const redis = { set: jest.fn().mockResolvedValue('OK') };
    const orgRepo = { find: jest.fn().mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }]) };
    const targets = {
      listActiveTargets: jest.fn().mockResolvedValue([
        { id: 't-global', orgId: null, type: BillingTargetTypeENUM.CSV_TEMPLATE, cadence: BillingTargetCadenceENUM.MONTHLY, isActive: true },
        { id: 't-manual', orgId: 'org-1', type: BillingTargetTypeENUM.CSV_TEMPLATE, cadence: BillingTargetCadenceENUM.MANUAL, isActive: true },
      ]),
      submit: jest.fn().mockRejectedValueOnce(new Error('org-1 failed')).mockResolvedValueOnce({}),
    };
    const cron = new BillingTargetsCron(
      redis as unknown as Redis,
      orgRepo as unknown as Repository<Organization>,
      targets as unknown as BillingTargetsService,
    );

    await cron.runScheduled(new Date('2026-07-01T01:15:00Z'));
    expect(targets.submit).toHaveBeenCalledTimes(2);
    expect(targets.submit).toHaveBeenCalledWith('t-global', {
      orgId: 'org-1',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
    });
    expect(targets.submit).toHaveBeenCalledWith('t-global', {
      orgId: 'org-2',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
    });
  });
});
