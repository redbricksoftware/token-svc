import { CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { AdminUsageController } from './admin-usage.controller.js';
import { UsageAggregationService } from '../services/usage-aggregation.service.js';
import { UsageService } from '../services/usage.service.js';
import type { UsageEvent } from '../entities/usage-event.entity.js';

const noopGuard: CanActivate = { canActivate: () => true };

describe('AdminUsageController', () => {
  let controller: AdminUsageController;
  let record: jest.Mock<ReturnType<UsageService['record']>, Parameters<UsageService['record']>>;

  beforeEach(async () => {
    record = jest.fn<ReturnType<UsageService['record']>, Parameters<UsageService['record']>>();
    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminUsageController],
      providers: [
        { provide: UsageService, useValue: { record } },
        { provide: UsageAggregationService, useValue: { getDailyRollups: jest.fn(), getBreakdownByDimension: jest.fn() } },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = m.get(AdminUsageController);
  });

  it('threads body.orgId, billing intent, and reservation handle into UsageService.record', async () => {
    record.mockResolvedValue({
      event: { id: 'evt-1', costCents: 250n, creditsChargedMicro: 250_000n, occurredAt: new Date() } as UsageEvent,
      rollups: [],
      replayed: false,
    });
    const result = await controller.post({
      orgId: '11111111-1111-1111-1111-111111111111',
      name: 'chat-turn',
      occurredAt: '2026-05-21T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-sonnet-4',
      inputTokens: '100',
      outputTokens: '200',
      billable: false,
      waivedReason: 'BYO',
      creditReservationId: '33333333-3333-3333-3333-333333333333',
    });
    expect(record).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ name: 'chat-turn' }),
      { billable: false, waivedReason: 'BYO' },
      { creditReservationId: '33333333-3333-3333-3333-333333333333' },
    );
    expect(result).toEqual(expect.objectContaining({ id: 'evt-1', replayed: false, costCents: '250', creditsChargedMicro: '250000', creditHoldStatus: null }));
  });

  it('surfaces record() creditHoldStatus and handles metering disabled', async () => {
    record.mockResolvedValueOnce({ event: { id: 'evt-2', costCents: 10n, creditsChargedMicro: 10_000n, occurredAt: new Date() } as UsageEvent, rollups: [], replayed: false, creditHoldStatus: 'expired' });
    const expired = await controller.post({
      orgId: '11111111-1111-1111-1111-111111111111',
      name: 'chat-turn',
      occurredAt: '2026-05-21T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-sonnet-4',
      inputTokens: '100',
      outputTokens: '200',
    });
    expect(expired).toEqual(expect.objectContaining({ id: 'evt-2', creditHoldStatus: 'expired' }));

    record.mockResolvedValueOnce({ event: null, rollups: [], replayed: false, skipped: true });
    const skipped = await controller.post({
      orgId: '11111111-1111-1111-1111-111111111111',
      name: 'chat-turn',
      occurredAt: '2026-05-21T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-sonnet-4',
      inputTokens: '100',
      outputTokens: '200',
    });
    expect(skipped).toEqual(expect.objectContaining({ id: null, skipped: true, creditHoldStatus: null }));
  });
});

describe('AdminUsageController — rollups and breakdown', () => {
  let controller: AdminUsageController;
  const aggregation = {
    getDailyRollups: jest.fn(),
    getBreakdownByDimension: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      controllers: [AdminUsageController],
      providers: [
        { provide: UsageService, useValue: { record: jest.fn() } },
        { provide: UsageAggregationService, useValue: aggregation },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = module.get(AdminUsageController);
  });

  it('GET /:orgId/rollups delegates and validates params', async () => {
    aggregation.getDailyRollups.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', granularity: 'day' });
    const r = await controller.getRollups('orgA', '2026-05-01', '2026-06-01');
    expect(aggregation.getDailyRollups).toHaveBeenCalledWith('orgA', '2026-05-01', '2026-06-01');
    expect(r.items).toEqual([]);
    await expect(controller.getRollups('orgA', '2026-05-01', '2026-06-01', 'hour')).rejects.toThrow(/granularity/);
    await expect(controller.getRollups('orgA', 'bad', '2026-06-01')).rejects.toThrow(/from must be ISO-8601/);
    await expect(controller.getRollups('orgA', '2026-06-01', '2026-05-01')).rejects.toThrow(/from must be before to/);
  });

  it('GET /:orgId/breakdown delegates for VENDOR/MODEL and rejects unknown dimensions', async () => {
    aggregation.getBreakdownByDimension.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', by: 'MODEL' });
    await controller.getBreakdown('orgA', '2026-05-01', '2026-06-01', 'MODEL');
    expect(aggregation.getBreakdownByDimension).toHaveBeenCalledWith('orgA', '2026-05-01', '2026-06-01', 'MODEL');
    aggregation.getBreakdownByDimension.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', by: 'MODEL' });
    await controller.getBreakdown('orgA', '2026-05-01', '2026-06-01', 'MODEL', 'true', 'org');
    expect(aggregation.getBreakdownByDimension).toHaveBeenCalledWith('orgA', '2026-05-01', '2026-06-01', 'MODEL', { includeDescendants: true, groupBy: 'org' });
    await expect(controller.getBreakdown('orgA', '2026-05-01', '2026-06-01', 'FLOW' as 'MODEL')).rejects.toThrow(/by must be one of/);
  });

  it('POST /batch handles mixed success and error items including HttpException shapes', async () => {
    const { BadRequestException, HttpException } = await import('@nestjs/common');
    const postSpy = jest.spyOn(controller, 'post')
      .mockResolvedValueOnce({ id: 'e1', replayed: false, costCents: '10', costUsd: '$0.10', creditsChargedMicro: '100', creditHoldStatus: null })
      .mockRejectedValueOnce(new BadRequestException({ message: ['bad1', 'bad2'], code: 'INVALID_EVENT' }))
      .mockRejectedValueOnce(new HttpException('plain string error', 422))
      .mockRejectedValueOnce(new Error('unexpected failure'));

    const res = await controller.postBatch({
      events: [{} as never, {} as never, {} as never, {} as never],
    });
    expect(postSpy).toHaveBeenCalledTimes(4);
    expect(res.succeededCount).toBe(1);
    expect(res.failedCount).toBe(3);
    expect(res.results[1]).toMatchObject({ ok: false, status: 400, code: 'INVALID_EVENT', message: 'bad1; bad2' });
    expect(res.results[2]).toMatchObject({ ok: false, status: 422, code: 'HTTP_422', message: 'plain string error' });
    expect(res.results[3]).toMatchObject({ ok: false, status: 500, code: 'HTTP_500', message: 'unexpected failure' });
  });
});
