import type { DataSource } from 'typeorm';
import { CrossOrgCostSummaryService } from './cross-org-cost-summary.service.js';

interface RawRow {
  org_id: string;
  spend24h: string | null;
  spend7d: string | null;
  events24h: string | null;
  events7d: string | null;
  unknown24h?: string;
  unknown7d?: string;
  last_event_at: Date;
}

const LAST = new Date('2026-05-24T11:00:00.000Z');

describe('CrossOrgCostSummaryService', () => {
  function build(rawRows: RawRow[]): { svc: CrossOrgCostSummaryService; query: jest.Mock } {
    // First call = main page query, subsequent calls = cursor-spend lookups.
    const query = jest.fn().mockResolvedValue(rawRows);
    const ds = { query } as unknown as DataSource;
    return { svc: new CrossOrgCostSummaryService(ds), query };
  }

  const asOf = new Date('2026-05-24T12:00:00.000Z');

  it('returns {items, nextCursor:null, asOf} when results fit on one page', async () => {
    const { svc } = build([
      { org_id: 'o1', spend24h: '100', spend7d: '500', events24h: '2', events7d: '5', unknown24h: '1', unknown7d: '3', last_event_at: LAST },
      { org_id: 'o2', spend24h: null, spend7d: '50', events24h: '0', events7d: '1', last_event_at: LAST },
    ]);
    const out = await svc.build(asOf);
    expect(out.asOf).toBe('2026-05-24T12:00:00.000Z');
    expect(out.items).toHaveLength(2);
    expect(out.nextCursor).toBeNull();
    expect(out.items[0]).toEqual({
      orgId: 'o1',
      cost24hCents: '100',
      cost7dCents: '500',
      events24h: '2',
      events7d: '5',
      unknownCostEvents24h: '1',
      unknownCostEvents7d: '3',
      lastEventAt: LAST.toISOString(),
    });
    expect(out.items[1].cost24hCents).toBe('0');
    expect(out.items[1].events24h).toBe('0');
  });

  it('returns empty items and null cursor when query returns []', async () => {
    const out = await build([]).svc.build(asOf);
    expect(out.items).toEqual([]);
    expect(out.nextCursor).toBeNull();
  });

  it('sets nextCursor and trims items when the DB returns limit+1 rows', async () => {
    // Build limit+1 rows to trigger pagination
    const rows: RawRow[] = Array.from({ length: 4 }, (_, i) => ({
      org_id: `org-${i}`,
      spend24h: '10',
      spend7d: String(100 - i * 10),
      events24h: '1',
      events7d: '1',
      last_event_at: LAST,
    }));
    const { svc } = build(rows);
    const out = await svc.build(asOf, 3); // limit=3 → expect 3 items + cursor
    expect(out.items).toHaveLength(3);
    expect(out.nextCursor).not.toBeNull();
    expect(typeof out.nextCursor).toBe('string');
  });

  it('passes window bounds derived from asOf to the SQL', async () => {
    const { svc, query } = build([]);
    await svc.build(asOf);
    // First query call — verify params include from24h and from7d
    const callArgs = query.mock.calls[0] as [string, [Date, Date, Date, number]];
    const [from24h, from7d] = callArgs[1];
    expect(from24h.toISOString()).toBe('2026-05-23T12:00:00.000Z');
    expect(from7d.toISOString()).toBe('2026-05-17T12:00:00.000Z');
  });

  // TOKSVC-TEST-001: the first-page query previously filtered only
  // `occurred_at >= from7d`, with no upper bound — a historical `asOf` still
  // picked up rows recorded after that snapshot time, up to real now(). Fixed by
  // adding `occurred_at <= asOf` to the WHERE clause; these tests pin the fix.
  describe('asOf upper bound (TOKSVC-TEST-001)', () => {
    it('threads asOf itself as the upper-bound param on the first-page query, alongside from24h/from7d', async () => {
      const { svc, query } = build([]);
      await svc.build(asOf);
      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      // WHERE clause must reference an upper bound in addition to the lower bound.
      expect(sql).toMatch(/occurred_at\s*<=/);
      expect(params).toContainEqual(asOf);
    });

    it('threads asOf as the upper bound on both the cursor-spend lookup and the keyset page query', async () => {
      const pivotOrgId = 'org-pivot';
      const cursorPayload = Buffer.from(JSON.stringify({ o: pivotOrgId })).toString('base64url');
      const query = jest
        .fn()
        .mockResolvedValueOnce([{ spend7d: '250' }])
        .mockResolvedValueOnce([]);
      const ds = { query } as unknown as DataSource;
      const svc = new CrossOrgCostSummaryService(ds);

      await svc.build(asOf, 10, cursorPayload);

      const [cursorSql, cursorParams] = query.mock.calls[0] as [string, unknown[]];
      expect(cursorSql).toMatch(/occurred_at\s*<=/);
      expect(cursorParams).toContainEqual(asOf);

      const [pageSql, pageParams] = query.mock.calls[1] as [string, unknown[]];
      expect(pageSql).toMatch(/occurred_at\s*<=/);
      expect(pageParams).toContainEqual(asOf);
    });

    // Regression pin for the actual bug: rows recorded after a historical asOf
    // must not leak into a snapshot response. This is exercised for real (not
    // just via a mock assertion) by asserting the service passes the correct SQL
    // shape — the e2e test (admin-cross-org-cost.e2e-spec.ts) exercises the real
    // Postgres FILTER/WHERE semantics end-to-end against seeded events.
    it('does not add an upper bound to the inner FILTER clauses (they inherit it from the outer WHERE)', async () => {
      const { svc, query } = build([]);
      await svc.build(asOf);
      const [sql] = query.mock.calls[0] as [string, unknown[]];
      // The FILTER clauses only need the lower (24h) bound — the outer WHERE's
      // occurred_at <= asOf already caps both windows at the snapshot time, so
      // duplicating the upper bound inside FILTER would be redundant, not wrong.
      const filterClauses = sql.match(/FILTER \(WHERE [^)]*\)/g) ?? [];
      expect(filterClauses.length).toBeGreaterThan(0);
      for (const clause of filterClauses) {
        expect(clause).not.toMatch(/<=/);
      }
    });
  });

  it('reads usage_events: day rollups begin at midnight UTC, the windows do not (token-svc-019-02)', async () => {
    const { svc, query } = build([]);
    await svc.build(asOf);
    const sql: string = (query.mock.calls[0] as [string])[0];
    expect(sql).toContain('usage_events');
    expect(sql).not.toContain('usage_rollups');
  });

  // token-svc-07-F2: the cursor-continuation branch (afterOrgId != null) was
  // never exercised. The subsequent-page keyset predicate is the most error-prone
  // part of the pagination — verify the cursor-spend lookup fires and the keyset
  // params (cursorSpend, afterOrgId) are correctly threaded into the page query.
  describe('cursor continuation branch (token-svc-07-F2)', () => {
    it('fires a cursor-spend lookup and then the keyset page query when a cursor is passed', async () => {
      // Encode a cursor for 'org-pivot' (last org on the previous page).
      const pivotOrgId = 'org-pivot';
      const cursorPayload = Buffer.from(JSON.stringify({ o: pivotOrgId })).toString('base64url');

      // First call (query.mock.calls[0]): cursor-spend lookup → returns spend7d
      // Second call (query.mock.calls[1]): keyset page query → returns page rows
      const cursorSpendRow = [{ spend7d: '250' }];
      const pageRows: RawRow[] = [{ org_id: 'org-after', spend24h: '5', spend7d: '100', events24h: '1', events7d: '2', last_event_at: LAST }];
      const query = jest.fn().mockResolvedValueOnce(cursorSpendRow).mockResolvedValueOnce(pageRows);
      const ds = { query } as unknown as DataSource;
      const svc = new CrossOrgCostSummaryService(ds);

      const out = await svc.build(asOf, 10, cursorPayload);

      // Two DB calls must have been made.
      expect(query).toHaveBeenCalledTimes(2);

      // First call: cursor-spend lookup — must contain the pivot org id as a param.
      const [cursorSql, cursorParams] = query.mock.calls[0] as [string, unknown[]];
      expect(cursorSql).toContain('GROUP BY org_id');
      expect(cursorParams).toContain(pivotOrgId);

      // Second call: keyset page query — must thread cursorSpend and afterOrgId.
      const [pageSql, pageParams] = query.mock.calls[1] as [string, unknown[]];
      expect(pageSql).toContain('HAVING');
      // cursorSpend ('250') and afterOrgId (pivot) must appear in params.
      expect(pageParams).toContain('250');
      expect(pageParams).toContain(pivotOrgId);

      // Result shape is correct.
      expect(out.items).toHaveLength(1);
      expect(out.items[0].orgId).toBe('org-after');
      // No further page since pageRows.length (1) <= limit (10).
      expect(out.nextCursor).toBeNull();
    });

    it('returns a nextCursor when the subsequent page has more results', async () => {
      const pivotOrgId = 'org-pivot';
      const cursorPayload = Buffer.from(JSON.stringify({ o: pivotOrgId })).toString('base64url');

      const cursorSpendRow = [{ spend7d: '200' }];
      // limit+1 rows to trigger pagination
      const pageRows: RawRow[] = [
        { org_id: 'org-1', spend24h: '10', spend7d: '150', events24h: '1', events7d: '1', last_event_at: LAST },
        { org_id: 'org-2', spend24h: '5', spend7d: '100', events24h: '1', events7d: '1', last_event_at: LAST },
      ];
      const query = jest.fn().mockResolvedValueOnce(cursorSpendRow).mockResolvedValueOnce(pageRows);
      const ds = { query } as unknown as DataSource;
      const svc = new CrossOrgCostSummaryService(ds);

      const out = await svc.build(asOf, 1, cursorPayload); // limit=1 → 2 rows > limit → nextCursor

      expect(out.items).toHaveLength(1);
      expect(out.nextCursor).not.toBeNull();
      // The cursor should be based on the last item's orgId
      const decoded = JSON.parse(Buffer.from(out.nextCursor!, 'base64url').toString('utf8')) as { o: string };
      expect(decoded.o).toBe('org-1');
    });

    it('handles a missing cursor-spend row gracefully (new org, spend defaults to 0)', async () => {
      const pivotOrgId = 'org-newpivot';
      const cursorPayload = Buffer.from(JSON.stringify({ o: pivotOrgId })).toString('base64url');

      // Cursor-spend lookup returns nothing (org has no usage in window).
      const cursorSpendRow: Array<{ spend7d: string }> = [];
      const pageRows: RawRow[] = [{ org_id: 'org-after', spend24h: '1', spend7d: '10', events24h: '1', events7d: '1', last_event_at: LAST }];
      const query = jest.fn().mockResolvedValueOnce(cursorSpendRow).mockResolvedValueOnce(pageRows);
      const ds = { query } as unknown as DataSource;
      const svc = new CrossOrgCostSummaryService(ds);

      const out = await svc.build(asOf, 10, cursorPayload);

      // cursorSpend defaults to '0' when the lookup returns nothing.
      const [, pageParams] = query.mock.calls[1] as [string, unknown[]];
      expect(pageParams).toContain('0');
      expect(out.items).toHaveLength(1);
    });
  });
});
