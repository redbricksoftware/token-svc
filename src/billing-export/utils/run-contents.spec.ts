import type { EntityManager } from 'typeorm';
import { adoptOldRuns, claimRunContents, hasLateUsage, isOldRun, payloadOf } from './run-contents.js';

describe('run-contents utils', () => {
  it('isOldRun compares builtHash and payloadHash', () => {
    expect(isOldRun({ payloadHash: 'a', builtHash: 'a' })).toBe(false);
    expect(isOldRun({ payloadHash: 'a', builtHash: null })).toBe(true);
    expect(isOldRun({ payloadHash: 'a', builtHash: 'b' })).toBe(true);
  });

  it('adoptOldRuns returns early when no old runs exist', async () => {
    const query = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce([]);
    await adoptOldRuns({ query } as unknown as EntityManager, 'org-1');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('adoptOldRuns reconciles legacy runs under advisory lock', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ id: 'run-old-1' }])
      .mockResolvedValue(undefined);
    await adoptOldRuns({ query } as unknown as EntityManager, 'org-1');
    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls[2][1]).toEqual([['run-old-1']]);
  });

  it('hasLateUsage adopts old runs then returns EXISTS boolean', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ present: true }]);
    await expect(hasLateUsage({ query } as unknown as EntityManager, 'org-1', new Date('2026-12-01T00:00:00Z'))).resolves.toBe(true);
  });

  it('claimRunContents separates current month, late months, and not-billed kinds', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([
        {
          month: '2026-11',
          not_billed: null,
          event_count: '2',
          llm_slug: 'openai',
          model_slug: 'gpt-4o-mini',
          tokens_in: '100',
          tokens_out: '50',
          cost_cents: '12',
          unknown_cost_events: '0',
        },
        {
          month: '2026-11',
          not_billed: 'credits',
          event_count: '1',
          llm_slug: 'openai',
          model_slug: 'gpt-4o-mini',
          tokens_in: '10',
          tokens_out: '5',
          cost_cents: '1',
          unknown_cost_events: '1',
        },
        {
          month: '2026-10',
          not_billed: null,
          event_count: '1',
          llm_slug: 'anthropic',
          model_slug: 'claude',
          tokens_in: '20',
          tokens_out: '10',
          cost_cents: '5',
          unknown_cost_events: '0',
        },
        {
          month: '2026-10',
          not_billed: 'own_key',
          event_count: '3',
          llm_slug: 'anthropic',
          model_slug: 'claude',
          tokens_in: '30',
          tokens_out: '15',
          cost_cents: '0',
          unknown_cost_events: '0',
        },
      ]);

    const contents = await claimRunContents(
      { query } as unknown as EntityManager,
      { id: 'run-1', orgId: 'org-1', periodStart: new Date('2026-11-01T00:00:00Z') },
    );

    expect(contents.totalCostCents).toBe(17n);
    expect(contents.eventCount).toBe(3n);
    expect(contents.notBilledJson).toEqual([
      { kind: 'credits', costCents: '1', eventCount: '1', unknownCostEventCount: '1' },
    ]);
    expect(contents.lateJson).toHaveLength(1);
    expect(contents.lateJson?.[0]).toMatchObject({
      month: '2026-10',
      totalCents: '5',
      eventCount: '1',
      notBilled: [{ kind: 'own_key', costCents: '0', eventCount: '3' }],
    });

    const payload = payloadOf(
      {
        ...contents,
        orgId: 'org-1',
        periodStart: new Date('2026-11-01T00:00:00Z'),
        periodEnd: new Date('2026-12-01T00:00:00Z'),
      },
      'USD',
      'https://example.com/lines',
    );
    expect(payload.totalCents).toBe('17');
    expect(payload.lateUsage).toHaveLength(1);
    expect(payload.notBilled).toHaveLength(1);
  });
});
