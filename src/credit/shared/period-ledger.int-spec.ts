import type { EntityManager } from 'typeorm';
import { creditKit, type CreditKit } from '../../../test/helpers/creditKit.js';
import { readSpend, type SpendRange } from './period-ledger.js';

jest.setTimeout(180_000);

let k: CreditKit;
beforeAll(async () => {
  k = await creditKit();
}, 120_000);
afterAll(async () => {
  await k?.ds.destroy();
});

const T0 = Date.parse('2026-05-01T00:00:00Z');
const at = (hour: number): Date => new Date(T0 + hour * 3_600_000);

interface Event {
  occurred: number;
  admitted: number | null;
  credits: number;
}

async function orgWith(events: Event[]): Promise<string> {
  const orgId = await k.org();
  await k.ds.query(
    `INSERT INTO usage_events (org_id, billing_org_id, occurred_at, admitted_at, credits_charged_micro, name, model_id, model_price_id, cost_cents)
     SELECT $1, $1, e.o, e.a, e.c, 'x', p.model_id, p.id, 0
     FROM unnest($2::timestamptz[], $3::timestamptz[], $4::bigint[]) AS e(o, a, c), (SELECT id, model_id FROM model_prices LIMIT 1) p`,
    [orgId, events.map((e) => at(e.occurred)), events.map((e) => (e.admitted === null ? null : at(e.admitted))), events.map((e) => e.credits)],
  );
  return orgId;
}

/** Consecutive ranges with these edges (in hours); those of one `outer` interval belong together. */
function rangesOf(outer: number[], limitChanges: number[]): SpendRange[] {
  const edges = [...new Set([...outer, ...limitChanges])].sort((a, b) => a - b);
  return edges.slice(1).map((end, i) => {
    const o = outer.findLastIndex((e) => e <= edges[i]);
    return { start: at(edges[i]), end: at(end), counts: true, within: { start: at(outer[o]), end: at(outer[o + 1]) } };
  });
}

const spent = async (orgId: string, ranges: SpendRange[]) => (await readSpend(k.ds.manager, orgId, ranges, at(0))).spentMicro.map(Number);

describe('readSpend', () => {
  // The window goes from 0 to 100, metering starts at 50, and the limit changes at 20 and 70.
  const ranges = rangesOf([0, 50, 100], [20, 70]); // 0-20, 20-50, 50-70, 70-100

  it.each<[string, Omit<Event, 'credits'>, number[]]>([
    ['a charge without a reservation: when it was spent', { occurred: 30, admitted: null }, [0, 1, 0, 0]],
    ['one reserved before the change: under the limit of then', { occurred: 30, admitted: 10 }, [1, 0, 0, 0]],
    ['one reserved after it happened: when it was spent', { occurred: 10, admitted: 30 }, [1, 0, 0, 0]],
    ['one reserved while other rules held: at the start of the present ones', { occurred: 80, admitted: 10 }, [0, 0, 1, 0]],
    ['one reserved before the window: at its start', { occurred: 30, admitted: -5 }, [1, 0, 0, 0]],
    ['one on an edge: after it', { occurred: 20, admitted: null }, [0, 1, 0, 0]],
    ['one reserved on an edge: after it', { occurred: 90, admitted: 70 }, [0, 0, 0, 1]],
    ['one before the window: nowhere', { occurred: -1, admitted: null }, [0, 0, 0, 0]],
    ['one at the end of the window: nowhere', { occurred: 100, admitted: 60 }, [0, 0, 0, 0]],
  ])('counts %s', async (_name, event, expected) => {
    expect(await spent(await orgWith([{ ...event, credits: 1 }]), ranges)).toEqual(expected);
  });

  it('counts every charge exactly once, whatever the ranges', async () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 10; round++) {
      const events = Array.from({ length: 300 }, () => ({ occurred: random(120) - 10, admitted: random(3) === 0 ? null : random(120) - 10, credits: 1 + random(1000) }));
      const some = rangesOf(
        [0, ...new Set(Array.from({ length: random(4) }, () => 1 + random(98)))].sort((a, b) => a - b).concat(100),
        Array.from({ length: random(8) }, () => 1 + random(98)),
      );
      const expected = some.map((r) =>
        events
          .filter((e) => at(e.occurred) >= r.within.start && at(e.occurred) < r.within.end)
          .filter((e) => {
            const t = Math.max(Math.min(at(e.admitted ?? e.occurred).getTime(), at(e.occurred).getTime()), r.within.start.getTime());
            return t >= r.start.getTime() && t < r.end.getTime();
          })
          .reduce((sum, e) => sum + e.credits, 0),
      );
      const actual = await spent(await orgWith(events), some);
      expect(actual).toEqual(expected);
      expect(actual.reduce((a, b) => a + b, 0)).toBe(events.filter((e) => e.occurred >= 0 && e.occurred < 100).reduce((sum, e) => sum + e.credits, 0));
    }
  });

  it('reads each charge once, however often the limit changed (904-06)', async () => {
    await k.ds.query('TRUNCATE usage_events'); // a plan that reads the whole table would count the rows of the tests above
    const orgId = await orgWith(Array.from({ length: 20_000 }, (_, i) => ({ occurred: i / 400, admitted: null, credits: 1 })));
    await k.ds.query('ANALYZE usage_events'); // enough rows, and known to the planner, for the plan of a busy org
    interface Plan {
      'Relation Name'?: string;
      'Actual Rows': number;
      'Actual Loops': number;
      'Rows Removed by Filter'?: number;
      Plans?: Plan[];
    }
    const read = async (some: SpendRange[]): Promise<number> => {
      let plan: Plan | undefined;
      const query = async (sql: string, params: unknown[]) => {
        plan = (await k.ds.query<Array<{ 'QUERY PLAN': Array<{ Plan: Plan }> }>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params))[0]['QUERY PLAN'][0].Plan;
        return [];
      };
      await readSpend({ query } as unknown as EntityManager, orgId, some, at(0));
      const rows = (p: Plan): number => (p['Relation Name'] === 'usage_events' ? (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops'] : 0) + (p.Plans ?? []).reduce((sum, c) => sum + rows(c), 0);
      return rows(plan!);
    };
    expect(await read(rangesOf([0, 100], []))).toBe(20_000);
    const limitChanges = Array.from({ length: 20 }, (_, i) => 2 * i + 1);
    expect(await read(rangesOf([0, 100], limitChanges))).toBeLessThan(20_100); // Postgres rounds the rows per loop
  });
});
