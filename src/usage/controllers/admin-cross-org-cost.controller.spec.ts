import { BadRequestException } from '@nestjs/common';
import { AdminCrossOrgCostController } from './admin-cross-org-cost.controller.js';
import type { CrossOrgCostSummaryService } from '../services/cross-org-cost-summary.service.js';

function makeSvc(): { svc: CrossOrgCostSummaryService; build: jest.Mock } {
  const build = jest.fn().mockResolvedValue({ items: [], nextCursor: null, asOf: '...' });
  return { svc: { build } as unknown as CrossOrgCostSummaryService, build };
}

function firstCallArg(build: jest.Mock): Date {
  const calls = build.mock.calls as unknown[][];
  return calls[0][0] as Date;
}

describe('AdminCrossOrgCostController', () => {
  it('defaults asOf to "now" when omitted', async () => {
    const { svc, build } = makeSvc();
    const ctrl = new AdminCrossOrgCostController(svc);
    await ctrl.getSummary(undefined);
    const callArg = firstCallArg(build);
    expect(callArg).toBeInstanceOf(Date);
    expect(Math.abs(callArg.getTime() - Date.now())).toBeLessThan(2_000);
  });

  it('passes through a valid ISO asOf', async () => {
    const { svc, build } = makeSvc();
    const ctrl = new AdminCrossOrgCostController(svc);
    await ctrl.getSummary('2026-05-24T12:00:00.000Z');
    const callArg = firstCallArg(build);
    expect(callArg.toISOString()).toBe('2026-05-24T12:00:00.000Z');
  });

  it('rejects invalid asOf with 400', async () => {
    const { svc, build } = makeSvc();
    const ctrl = new AdminCrossOrgCostController(svc);
    await expect(ctrl.getSummary('not-a-date')).rejects.toBeInstanceOf(BadRequestException);
    expect(build).not.toHaveBeenCalled();
  });

  it('validates positive integer limit and passes cursor through', async () => {
    const { svc, build } = makeSvc();
    const ctrl = new AdminCrossOrgCostController(svc);
    await expect(ctrl.getSummary(undefined, '0')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.getSummary(undefined, '1.5')).rejects.toBeInstanceOf(BadRequestException);
    await ctrl.getSummary('2026-05-24T12:00:00.000Z', '50', 'cur-1');
    expect(build).toHaveBeenCalledWith(new Date('2026-05-24T12:00:00.000Z'), 50, 'cur-1');
  });
});
