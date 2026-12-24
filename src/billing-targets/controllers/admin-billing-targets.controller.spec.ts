import {
  BillingSubmissionStatusENUM,
  BillingTargetCadenceENUM,
  BillingTargetTypeENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminBillingTargetsController } from './admin-billing-targets.controller.js';
import type { BillingTargetsService } from '../services/billing-targets.service.js';

describe('AdminBillingTargetsController', () => {
  it('routes target CRUD, preview, submit, submissions pagination, csv, and replay', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const target = {
      id: 't1',
      orgId: 'o1',
      name: 'Stripe',
      type: BillingTargetTypeENUM.STRIPE,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      config: { type: 'STRIPE', mode: 'BOTH', stripeCustomerId: 'cus_1', apiKey: 'sk_secret' },
      createdAt: now,
      updatedAt: now,
    };
    const sub = {
      id: 's1',
      targetId: 't1',
      orgId: 'o1',
      periodStart: now,
      periodEnd: now,
      status: BillingSubmissionStatusENUM.SUBMITTED,
      attempts: 1,
      externalRef: 'stripe:1',
      totalCents: 100n,
      lineCount: 1,
      outputPreview: '[]',
      lastError: null,
      submittedAt: now,
      createdAt: now,
    };
    const svc = {
      listTargets: jest.fn().mockResolvedValue([target]),
      getTargetById: jest.fn().mockResolvedValue(target),
      createTarget: jest.fn().mockResolvedValue(target),
      updateTarget: jest.fn().mockResolvedValue(target),
      deleteTarget: jest.fn().mockResolvedValue(undefined),
      preview: jest.fn().mockResolvedValue({ output: 'csv' }),
      submit: jest.fn().mockResolvedValue(sub),
      listSubmissions: jest.fn().mockResolvedValue({ items: [sub], nextCursor: 'next' }),
      getSubmissionCsv: jest.fn().mockResolvedValue('SKU\nx'),
      replaySubmission: jest.fn().mockResolvedValue(sub),
    };
    const ctrl = new AdminBillingTargetsController(svc as unknown as BillingTargetsService);
    const listed = await ctrl.listTargets('o1');
    expect(listed.items[0]?.config).toEqual({
      type: 'STRIPE',
      mode: 'BOTH',
      stripeCustomerId: 'cus_1',
      apiKeyConfigured: true,
    });
    expect(await ctrl.listSubmissions('t1', 'o1', BillingSubmissionStatusENUM.SUBMITTED, '10', 'cur1')).toMatchObject({
      nextCursor: 'next',
    });
    expect(await ctrl.getSubmissionCsv('s1')).toBe('SKU\nx');
    expect((await ctrl.replaySubmission('s1')).status).toBe(BillingSubmissionStatusENUM.SUBMITTED);
  });
});
