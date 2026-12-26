import { BillingWebhookBreakdownItem } from '../dto/billing-webhook-payload.dto.js';

export interface BreakdownRow {
  llm_slug: string;
  model_slug: string;
  input_tokens: string;
  output_tokens: string;
  cache_write_tokens: string;
  cache_read_tokens: string;
  cost_cents: string;
  unknown_cost_events: string;
}

const LLM_SLUG_EXPR = 'COALESCE(llms.slug, ue.uncatalogued_llm)';
const MODEL_SLUG_EXPR = 'COALESCE(models.slug, ue.uncatalogued_model)';

export const BREAKDOWN_COLUMNS = `
         ${LLM_SLUG_EXPR} AS llm_slug,
         ${MODEL_SLUG_EXPR} AS model_slug,
         COALESCE(SUM(ue.input_tokens), 0)::text       AS input_tokens,
         COALESCE(SUM(ue.output_tokens), 0)::text      AS output_tokens,
         COALESCE(SUM(ue.cache_write_tokens), 0)::text AS cache_write_tokens,
         COALESCE(SUM(ue.cache_read_tokens), 0)::text  AS cache_read_tokens,
         COALESCE(SUM(ue.cost_cents), 0)::text         AS cost_cents,
         COUNT(*) FILTER (WHERE ue.cost_cents IS NULL)::text AS unknown_cost_events`;
export const BREAKDOWN_JOINS = `
    LEFT JOIN models ON models.id = ue.model_id
    LEFT JOIN llms   ON llms.id = models.llm_id`;
export const BREAKDOWN_GROUP = `${LLM_SLUG_EXPR}, ${MODEL_SLUG_EXPR}`;

export const BREAKDOWN_SQL = `
  SELECT ${BREAKDOWN_COLUMNS}
    FROM usage_events ue ${BREAKDOWN_JOINS}
   WHERE ue.billing_org_id = $1 AND ue.occurred_at >= $2 AND ue.occurred_at < $3
   GROUP BY ${BREAKDOWN_GROUP}
   ORDER BY 1, 2
`.trim();

export function mapBreakdownRows(rows: BreakdownRow[]): BillingWebhookBreakdownItem[] {
  return rows.map((r) => ({
    llm: r.llm_slug,
    model: r.model_slug,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    cacheReadTokens: r.cache_read_tokens,
    costCents: r.cost_cents,
    ...(r.unknown_cost_events === '0' ? {} : { unknownCostEventCount: r.unknown_cost_events }),
  }));
}
