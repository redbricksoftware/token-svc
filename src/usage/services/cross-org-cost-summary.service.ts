import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { decodeCursor as decodeOpaqueCursor, encodeCursor as encodeOpaqueCursor } from '../../shared/opaque-cursor.helper.js';
import type { CrossOrgCostSummaryDto, CrossOrgCostSummaryRowDto } from '../dto/cross-org-cost-summary.dto.js';

/**
 * Default page size. 100 orgs covers virtually all current usage; callers can
 * reduce via `limit` query param.
 */
const DEFAULT_LIMIT = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 0 for an org whose costs are all unknown, so that it has a place in the order. */
const SPEND = 'COALESCE(SUM(cost_cents), 0)';

interface CrossOrgCursorPayload {
  o: string; // last org_id on the page
}

/**
 * Encode an opaque nextCursor from the last org_id on the page.
 * Callers pass it back as `cursor` on the next request.
 * TOKSVC-QUAL-008: encode/decode mechanics delegated to the shared helper.
 */
function encodeCursor(orgId: string): string {
  return encodeOpaqueCursor<CrossOrgCursorPayload>({ o: orgId });
}

/**
 * Decode a nextCursor and return the orgId, or null if the cursor is missing
 * or malformed (treat as start of list).
 */
function decodeCursor(cursor: string | undefined): string | null {
  if (!cursor) return null;
  const parsed = decodeOpaqueCursor<CrossOrgCursorPayload>(cursor);
  return parsed && typeof parsed.o === 'string' ? parsed.o : null;
}

interface RawRow {
  org_id: string;
  spend24h: string | null;
  spend7d: string | null;
  events24h: string | null;
  events7d: string | null;
  unknown24h: string;
  unknown7d: string;
  last_event_at: Date;
}

@Injectable()
export class CrossOrgCostSummaryService {
  constructor(private readonly ds: DataSource) {}

  /**
   * What every org spent on LLMs in the 24 hours and in the 7 days before `asOf`.
   *
   * Reads usage_events, over the index on (occurred_at, org_id). The day rollups are cheaper
   * but begin at midnight UTC, so "24h" was the spend since midnight. The query runs when an
   * admin opens the cost page. (token-svc-019-02, svc-082-01)
   *
   * Paginated with an opaque base64url cursor keyed on org_id DESC spend rank.
   */
  async build(asOf: Date, limitArg?: number, cursor?: string): Promise<CrossOrgCostSummaryDto> {
    const limit = limitArg != null && Number.isFinite(limitArg) && limitArg > 0 ? Math.min(limitArg, 500) : DEFAULT_LIMIT;
    const from24h = new Date(asOf.getTime() - DAY_MS);
    const from7d = new Date(asOf.getTime() - 7 * DAY_MS);

    // Cursor-based pagination: after the last org returned (by total 7d spend DESC).
    // We use OFFSET-free pagination via a subquery that recomputes the spend rank
    // and filters to orgs ranked after the cursor org. For simplicity in v1 we use
    // a keyset on (spend7d DESC, org_id) so the result is stable.
    const afterOrgId = decodeCursor(cursor);

    let raw: RawRow[];
    if (afterOrgId == null) {
      // First page. The outer WHERE bounds occurred_at to [from7d, asOf]
      // (inclusive both ends) so this is a true point-in-time snapshot — without
      // the `<= asOf` bound, a historical asOf only pushed the lower bound back
      // and still picked up everything recorded since, up to real now() (TOKSVC-
      // TEST-001). The 24h FILTER then further restricts to occurred_at >=
      // from24h, which combined with the outer upper bound gives an effective
      // [from24h, asOf] window — the two windows stay consistently asOf-relative.
      raw = await this.ds.query(
        `SELECT org_id,
                SUM(cost_cents) FILTER (WHERE occurred_at >= $1) AS spend24h,
                ${SPEND}                                         AS spend7d,
                COUNT(*)        FILTER (WHERE occurred_at >= $1) AS events24h,
                COUNT(*)                                         AS events7d,
                COUNT(*) FILTER (WHERE cost_cents IS NULL AND occurred_at >= $1) AS unknown24h,
                COUNT(*) FILTER (WHERE cost_cents IS NULL)       AS unknown7d,
                MAX(occurred_at)                                 AS last_event_at
         FROM usage_events
         WHERE occurred_at >= $2
           AND occurred_at <= $3
         GROUP BY org_id
         ORDER BY ${SPEND} DESC, org_id ASC
         LIMIT $4`,
        [from24h, from7d, asOf, limit + 1],
      );
    } else {
      // Subsequent page: get the spend7d of the cursor org, then fetch orgs with
      // lower (or equal + higher org_id) spend. Same [from7d, asOf] bound as the
      // first page so pagination ranks against the identical snapshot window.
      const cursorRows: Array<{ spend7d: string }> = await this.ds.query(
        `SELECT COALESCE(SUM(cost_cents), 0)::text AS spend7d
         FROM usage_events
         WHERE occurred_at >= $1
           AND occurred_at <= $2
           AND org_id = $3
         GROUP BY org_id`,
        [from7d, asOf, afterOrgId],
      );
      const cursorSpend = cursorRows[0]?.spend7d ?? '0';

      raw = await this.ds.query(
        `SELECT org_id,
                SUM(cost_cents) FILTER (WHERE occurred_at >= $1) AS spend24h,
                ${SPEND}                                         AS spend7d,
                COUNT(*)        FILTER (WHERE occurred_at >= $1) AS events24h,
                COUNT(*)                                         AS events7d,
                COUNT(*) FILTER (WHERE cost_cents IS NULL AND occurred_at >= $1) AS unknown24h,
                COUNT(*) FILTER (WHERE cost_cents IS NULL)       AS unknown7d,
                MAX(occurred_at)                                 AS last_event_at
         FROM usage_events
         WHERE occurred_at >= $2
           AND occurred_at <= $3
         GROUP BY org_id
         HAVING ${SPEND} < $4
            OR (${SPEND} = $4 AND org_id > $5)
         ORDER BY ${SPEND} DESC, org_id ASC
         LIMIT $6`,
        [from24h, from7d, asOf, cursorSpend, afterOrgId, limit + 1],
      );
    }

    // Determine if there is a next page
    const hasMore = raw.length > limit;
    const page = hasMore ? raw.slice(0, limit) : raw;
    const nextCursor = hasMore ? encodeCursor(page[page.length - 1].org_id) : null;

    const items: CrossOrgCostSummaryRowDto[] = page.map((r) => ({
      orgId: r.org_id,
      cost24hCents: r.spend24h ?? '0',
      cost7dCents: r.spend7d ?? '0',
      events24h: r.events24h ?? '0',
      events7d: r.events7d ?? '0',
      unknownCostEvents24h: r.unknown24h,
      unknownCostEvents7d: r.unknown7d,
      lastEventAt: r.last_event_at.toISOString(),
    }));

    return { items, nextCursor, asOf: asOf.toISOString() };
  }
}
