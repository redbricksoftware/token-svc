import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type {
  DailyUsageRollupResponseDTO,
  OrgBillingModeENUM,
  UsageBreakdownBySourceOrgDTO,
  UsageBreakdownResponseDTO,
} from '@redbricksoftware/token-svc-sdk/types';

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

  async getBreakdownByDimension(
    orgId: string,
    from: string,
    to: string,
    by: 'VENDOR' | 'MODEL',
    opts?: { includeDescendants?: boolean; groupBy?: 'model' | 'org' | 'cost_center' | 'erp_entity' },
  ): Promise<UsageBreakdownResponseDTO> {
    const includeDescendants = opts?.includeDescendants === true;
    const groupBy = opts?.groupBy;

    let keyExpr = by === 'VENDOR' ? LLM_SLUG : MODEL_SLUG;
    let joins =
      by === 'VENDOR'
        ? 'LEFT JOIN models m ON m.id = e.model_id LEFT JOIN llms l ON l.id = m.llm_id'
        : 'LEFT JOIN models m ON m.id = e.model_id';

    if (includeDescendants) {
      joins = `JOIN org_hierarchy_closures c ON c.descendant_org_id = e.org_id AND c.ancestor_org_id = $1 JOIN organizations src_org ON src_org.id = e.org_id ${joins}`;
    } else if (groupBy === 'org' || groupBy === 'cost_center' || groupBy === 'erp_entity') {
      joins = `JOIN organizations src_org ON src_org.id = e.org_id ${joins}`;
    }

    if (groupBy === 'org') {
      keyExpr = 'src_org.id::text';
    } else if (groupBy === 'cost_center') {
      keyExpr = `COALESCE(src_org.cost_center_code, 'UNASSIGNED')`;
    } else if (groupBy === 'erp_entity') {
      keyExpr = `COALESCE(src_org.erp_entity_code, 'UNASSIGNED')`;
    }

    const whereOrg = includeDescendants ? 'TRUE' : 'e.org_id = $1';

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
       WHERE ${whereOrg} AND e.occurred_at >= $2 AND e.occurred_at < $3
       GROUP BY ${keyExpr}
       ORDER BY SUM(e.credits_charged_micro) DESC, ${COST_SQL} DESC, 1 ASC`,
      [orgId, from, to],
    );

    const response: UsageBreakdownResponseDTO = {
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

    if (includeDescendants) {
      const sourceRows = await this.ds.query<
        Array<{
          org_id: string;
          org_name: string;
          erp_entity_code: string | null;
          cost_center_code: string | null;
          billing_org_id: string;
          billing_mode: OrgBillingModeENUM;
          total_cost_cents: string;
        }>
      >(
        `SELECT src_org.id AS org_id,
                src_org.name AS org_name,
                src_org.erp_entity_code,
                src_org.cost_center_code,
                e.billing_org_id,
                src_org.billing_mode,
                ${COST_SQL}::text AS total_cost_cents
         FROM usage_events e
         JOIN org_hierarchy_closures c ON c.descendant_org_id = e.org_id AND c.ancestor_org_id = $1
         JOIN organizations src_org ON src_org.id = e.org_id
         WHERE e.occurred_at >= $2 AND e.occurred_at < $3
         GROUP BY src_org.id, src_org.name, src_org.erp_entity_code, src_org.cost_center_code, e.billing_org_id, src_org.billing_mode
         ORDER BY src_org.name ASC`,
        [orgId, from, to],
      );

      let billedHere = 0n;
      let billedIndependently = 0n;
      const bySourceOrg: UsageBreakdownBySourceOrgDTO[] = sourceRows.map((sr) => {
        const amt = BigInt(sr.total_cost_cents ?? '0');
        if (sr.billing_org_id === orgId) {
          billedHere += amt;
        } else {
          billedIndependently += amt;
        }
        return {
          orgId: sr.org_id,
          orgName: sr.org_name,
          erpEntityCode: sr.erp_entity_code,
          costCenterCode: sr.cost_center_code,
          billingOrgId: sr.billing_org_id,
          billingMode: sr.billing_mode,
          totalCostCents: sr.total_cost_cents,
        };
      });

      response.billedHereCostCents = billedHere.toString();
      response.billedIndependentlyCostCents = billedIndependently.toString();
      response.bySourceOrg = bySourceOrg;
    }

    return response;
  }
}
