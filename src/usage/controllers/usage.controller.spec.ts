/**
 * The org-scoped self-report surface (POST /v1/usage). Its admin twin has had a
 * spec since TOK-BUG-039; this one exists because roulette 1-1 made both
 * surfaces carry the credit-hold verdict, and a signal that only survives one of
 * the two wires is still dropped for whoever uses the other.
 */
import { CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { UsageController } from './usage.controller.js';
import { UsageService } from '../services/usage.service.js';
import type { UsageEvent } from '../entities/usage-event.entity.js';

const noopGuard: CanActivate = { canActivate: () => true };
const ORG_ID = '11111111-1111-1111-1111-111111111111';

function body(overrides: Record<string, unknown> = {}) {
  return {
    name: 'flow-run:v',
    occurredAt: '2026-05-21T00:00:00.000Z',
    llm: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: '100',
    outputTokens: '200',
    ...overrides,
  };
}

describe('UsageController', () => {
  let controller: UsageController;
  let record: jest.Mock<ReturnType<UsageService['record']>, Parameters<UsageService['record']>>;

  beforeEach(async () => {
    record = jest.fn<ReturnType<UsageService['record']>, Parameters<UsageService['record']>>();
    const m: TestingModule = await Test.createTestingModule({
      controllers: [UsageController],
      providers: [{ provide: UsageService, useValue: { record } }],
    })
      .overrideGuard(OrgApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = m.get(UsageController);
  });

  it("surfaces record()'s creditHoldStatus on the response (roulette 1-1 / TOK-BUG-012)", async () => {
    record.mockResolvedValue({ event: { id: 'evt-1', costCents: 250n, occurredAt: new Date() } as UsageEvent, rollups: [], replayed: false, creditHoldStatus: 'expired' });

    const result = await controller.post(ORG_ID, body({ creditReservationId: '33333333-3333-3333-3333-333333333333' }));

    expect(result).toEqual(expect.objectContaining({ id: 'evt-1', costCents: '250', creditHoldStatus: 'expired' }));
    // The org path never supplies billing intent — creditCtx stays undefined.
    expect(record).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ name: 'flow-run:v' }), undefined, { creditReservationId: '33333333-3333-3333-3333-333333333333' });
  });

  it('reports creditHoldStatus as null (never a dropped key) when no hold was named', async () => {
    record.mockResolvedValue({ event: { id: 'evt-2', costCents: 0n, occurredAt: new Date() } as UsageEvent, rollups: [], replayed: false });

    const result = await controller.post(ORG_ID, body());

    expect(result).toHaveProperty('creditHoldStatus', null);
  });

  it('reports creditHoldStatus as null on the metering-disabled short-circuit', async () => {
    record.mockResolvedValue({ event: null, rollups: [], replayed: false, skipped: true });

    const result = await controller.post(ORG_ID, body());

    expect(result).toEqual(expect.objectContaining({ id: null, skipped: true, costCents: '0', creditHoldStatus: null }));
  });

  it('postBatch returns per-item success and failure counts', async () => {
    record
      .mockResolvedValueOnce({ event: { id: 'evt-ok', costCents: 12n, occurredAt: new Date() } as UsageEvent, rollups: [], replayed: false })
      .mockRejectedValueOnce(new Error('boom'));

    const res = await controller.postBatch(ORG_ID, { events: [body(), body({ name: 'bad' })] });
    expect(res.succeededCount).toBe(1);
    expect(res.failedCount).toBe(1);
    expect(res.results[0]).toMatchObject({ index: 0, ok: true });
    expect(res.results[1]).toMatchObject({ index: 1, ok: false, status: 500, message: 'boom' });
  });
});
