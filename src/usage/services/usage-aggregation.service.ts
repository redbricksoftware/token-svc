import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { DailyUsageRollupResponseDTO, UsageBreakdownResponseDTO } from '@redbricksoftware/token-svc-shared-dto/token-svc/costSummary.dto';

const LLM_SLUG = 'COALESCE(l.slug, e.uncatalogued_llm)';
const MODEL_SLUG = 'COALESCE(m.slug, e.uncatalogued_model)';
const COST_SQL = 'COALESCE(SUM(e.cost_cents), 0)';
const UNKNOWN_COST_SQL = 'COUNT(*) FILTER (WHERE e.cost_cents IS NULL)';

@Injectable()
export class UsageAggregationService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async getDailyRollups(orgId: string, from: string, to: string): Promise<DailyUsageRollupResponseDTO> {
    const rows: Array<{
      day: string;
      total_cost_cents: string;
      total_credits_micro: string;
      event_count: string;
      unknown_cost_event_count: string;
    }> = await this.ds.query(
      `SELECT to_char(date_trunc('day', e.occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
              ${COST_SQL}::text AS total_cost_cents,
              COALESCE(SUM(e.credits_charged_micro), 0)::text AS total_credits_micro,
              COUNT(*)::text AS event_count,
              ${UNKNOWN_COST_SQL}::text AS unknown_cost_event_count
       FROM usage_events e
       WHERE e.org_id = $1
         AND e.occurred_at >= $2
         AND e.occurred_at <  $3
       GROUP BY 1
       ORDER BY 1 ASC`,
      [orgId, from, to],
    );

    return {
      items: rows.map((r) => ({
        day: r.day,
        totalCostCents: r.total_cost_cents,
        totalCreditsMicro: r.total_credits_micro,
        eventCount: r.event_count,
        unknownCostEventCount: r.unknown_cost_event_count,
      })),
      from,
      to,
      granularity: 'day',
    };
  }

  async getBreakdownByDimension(orgId: string, from: string, to: string, by: 'VENDOR' | 'MODEL'): Promise<UsageBreakdownResponseDTO> {
    const keyExpr = by === 'VENDOR' ? LLM_SLUG : MODEL_SLUG;
    const joins = by === 'VENDOR' ? 'LEFT JOIN models m ON m.id = e.model_id LEFT JOIN llms l ON l.id = m.llm_id' : 'LEFT JOIN models m ON m.id = e.model_id';

    const rows: Array<{
      key: string;
      total_cost_cents: string;
      total_credits_micro: string;
      event_count: string;
      unknown_cost_event_count: string;
    }> = await this.ds.query(
      `SELECT ${keyExpr} AS key,
              ${COST_SQL}::text AS total_cost_cents,
              COALESCE(SUM(e.credits_charged_micro), 0)::text AS total_credits_micro,
              COUNT(*)::text AS event_count,
              ${UNKNOWN_COST_SQL}::text AS unknown_cost_event_count
       FROM usage_events e
       ${joins}
       WHERE e.org_id = $1 AND e.occurred_at >= $2 AND e.occurred_at < $3
       GROUP BY ${keyExpr}
       ORDER BY SUM(e.credits_charged_micro) DESC, ${COST_SQL} DESC, 1 ASC`,
      [orgId, from, to],
    );

    return {
      items: rows.map((r) => ({
        key: r.key,
        totalCostCents: r.total_cost_cents,
        totalCreditsMicro: r.total_credits_micro,
        eventCount: r.event_count,
        unknownCostEventCount: r.unknown_cost_event_count,
      })),
      from,
      to,
      by,
    };
  }
}
