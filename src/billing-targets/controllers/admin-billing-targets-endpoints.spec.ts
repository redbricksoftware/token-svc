import { BillingSubmissionStatusENUM, BillingTargetCadenceENUM, BillingTargetTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { BillingTargetsService } from '../services/billing-targets.service.js';
import { AdminBillingTargetsController } from './admin-billing-targets.controller.js';

describe('AdminBillingTargetsController (all endpoints)', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const target = {
    id: 't1',
    orgId: 'o1',
    name: 'CSV',
    type: BillingTargetTypeENUM.CSV_TEMPLATE,
    cadence: BillingTargetCadenceENUM.MONTHLY,
    isActive: true,
    config: { type: 'CSV_TEMPLATE', columns: [] },
    configEnc: null,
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
    externalRef: 'ext',
    totalCents: 100n,
    lineCount: 1,
    outputPreview: 'csv',
    lastError: null,
    submittedAt: now,
    createdAt: now,
  };

  it('delegates CRUD, preview, submit, listSubmissions, csv download, and replay', async () => {
    const svc = {
      listTargets: jest.fn().mockResolvedValue([target]),
      getTargetById: jest.fn().mockResolvedValue(target),
      createTarget: jest.fn().mockResolvedValue(target),
      updateTarget: jest.fn().mockResolvedValue(target),
      deleteTarget: jest.fn().mockResolvedValue(undefined),
      preview: jest.fn().mockResolvedValue({ output: 'csv' }),
      submit: jest.fn().mockResolvedValue(sub),
      listSubmissions: jest.fn().mockResolvedValue({ items: [sub], nextCursor: 'next' }),
      getSubmissionCsv: jest.fn().mockResolvedValue('a,b'),
      replaySubmission: jest.fn().mockResolvedValue(sub),
    } as unknown as BillingTargetsService;
    const ctrl = new AdminBillingTargetsController(svc);

    expect((await ctrl.listTargets('o1')).items).toHaveLength(1);
    expect((await ctrl.getTarget('t1')).id).toBe('t1');
    expect((await ctrl.createTarget({} as never)).id).toBe('t1');
    expect((await ctrl.updateTarget('t1', {})).id).toBe('t1');
    await ctrl.deleteTarget('t1');
    expect(await ctrl.preview('t1', {} as never)).toEqual({ output: 'csv' });
    expect((await ctrl.submit('t1', {} as never)).id).toBe('s1');
    expect((await ctrl.listSubmissions('t1', 'o1', BillingSubmissionStatusENUM.SUBMITTED, '10', 'c')).nextCursor).toBe('next');
    expect(await ctrl.getSubmissionCsv('s1')).toBe('a,b');
    expect((await ctrl.replaySubmission('s1')).id).toBe('s1');
  });
});
