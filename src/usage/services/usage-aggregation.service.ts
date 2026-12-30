import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { USAGE_BY_METADATA_DEFAULT_LIMIT, type UsageByMetadataQueryDto, type UsageByMetadataResponseDto, type UsageSumsDto } from '../dto/usage-by-metadata.dto.js';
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

/** The value under a key, given as a parameter, if it is text, a number or a boolean. */
const scalar = (param: string) =>
  `CASE WHEN jsonb_typeof(e.metadata -> ${param}::text) IN ('string', 'number', 'boolean') THEN e.metadata ->> ${param}::text END`;

interface MetadataGroupRow {
  kind: 'item' | 'keyed' | 'unkeyed';
  value: string | null;
  vendor: string | null;
  model: string | null;
  distinct_count: string | null;
  group_count: string;
  total_cost_cents: string;
  total_credits_micro: string;
  event_count: string;
  unknown_cost_event_count: string;
}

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

  /**
   * Usage by the value under a metadata key. One statement, so that the items and the totals are of the
   * same moment. Everything from the request is a parameter.
   *
   * There is no index for the keys: which ones there are is up to whoever records the usage. The events
   * of the organization in the window are found by usage_events_org_time_credits_idx and then read.
   */
  async getByMetadata(orgId: string, query: UsageByMetadataQueryDto): Promise<UsageByMetadataResponseDto> {
    const { key, from, to, distinctKey, filterKey, filterValue, splitBy } = query;
    const limit = query.limit ?? USAGE_BY_METADATA_DEFAULT_LIMIT;
    const params: unknown[] = [orgId, new Date(from), new Date(to), key, limit];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const distinct = distinctKey === undefined ? 'NULL::text' : scalar(bind(distinctKey));
    const filter = filterKey === undefined ? '' : `AND ${scalar(bind(filterKey))} = ${bind(filterValue)}::text`;
    const byModel = splitBy === 'MODEL';

    const rows: MetadataGroupRow[] = await this.ds.query(
      `WITH grouped AS MATERIALIZED (
         SELECT ev.value, ev.vendor, ev.model,
                COUNT(DISTINCT ev.counted) AS distinct_count,
                COALESCE(SUM(ev.cost_cents), 0) AS cost,
                SUM(ev.credits_charged_micro) AS credits,
                COUNT(*) AS events,
                COUNT(*) FILTER (WHERE ev.cost_cents IS NULL) AS unknown
         FROM (
           SELECT ${scalar('$4')} AS value,
                  ${byModel ? LLM_SLUG : 'NULL::text'} AS vendor,
                  ${byModel ? MODEL_SLUG : 'NULL::text'} AS model,
                  ${distinct} AS counted,
                  e.cost_cents, e.credits_charged_micro
           FROM usage_events e
           ${byModel ? 'LEFT JOIN models m ON m.id = e.model_id LEFT JOIN llms l ON l.id = m.llm_id' : ''}
           WHERE e.org_id = $1 AND e.occurred_at >= $2 AND e.occurred_at < $3 ${filter}
         ) ev
         GROUP BY ev.value, ev.vendor, ev.model
       ), top AS (
         SELECT *, ROW_NUMBER() OVER (ORDER BY credits DESC, cost DESC, value COLLATE "C", vendor COLLATE "C", model COLLATE "C") AS place
         FROM grouped WHERE value IS NOT NULL
         ORDER BY place LIMIT $5
       )
       SELECT 'item' AS kind, value, vendor, model, distinct_count::text, '1' AS group_count, cost::text AS total_cost_cents,
              credits::text AS total_credits_micro, events::text AS event_count, unknown::text AS unknown_cost_event_count, place
       FROM top
       UNION ALL
       SELECT CASE WHEN value IS NULL THEN 'unkeyed' ELSE 'keyed' END, NULL, NULL, NULL, NULL, COUNT(*)::text, SUM(cost)::text,
              SUM(credits)::text, SUM(events)::text, SUM(unknown)::text, NULL
       FROM grouped GROUP BY value IS NULL
       ORDER BY place`,
      params,
    );

    const sums = (r: MetadataGroupRow | undefined): UsageSumsDto => ({
      totalCostCents: r?.total_cost_cents ?? '0',
      totalCreditsMicro: r?.total_credits_micro ?? '0',
      eventCount: r?.event_count ?? '0',
      unknownCostEventCount: r?.unknown_cost_event_count ?? '0',
    });
    const keyed = rows.find((r) => r.kind === 'keyed');
    return {
      key,
      from,
      to,
      limit,
      items: rows
        .filter((r) => r.kind === 'item')
        .map((r) => ({
          value: r.value!,
          vendor: r.vendor,
          model: r.model,
          ...sums(r),
          distinctCount: distinctKey === undefined ? null : r.distinct_count,
        })),
      totals: { groupCount: keyed?.group_count ?? '0', ...sums(keyed) },
      withoutKey: sums(rows.find((r) => r.kind === 'unkeyed')),
    };
  }
}
