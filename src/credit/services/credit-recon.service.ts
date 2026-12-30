import { Injectable } from '@nestjs/common';
import type {
  CreditReconciliationParams,
  CreditReconciliationResponseDTO,
  CreditReconciliationRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { DataSource } from 'typeorm';
import { MICROS_PER_CENT } from '../../shared/money.helpers.js';
import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../shared/credit.helpers.js';
import { CreditPricingService } from './credit-pricing.service.js';

interface ReconDbRow {
  key: string;
  event_count: string;
  total_credits_micro: string;
  cost_micro_cents: string;
  unknown_cost_event_count: string;
}

/**
 * `unknownCostEventCount`: how many of the events have an unknown cost, because their model has no
 * price. `costMicroCents` is without them, so the margin is too good when this is not '0'.
 */
export type CreditReconciliationWithUnknownCostDTO = Omit<CreditReconciliationResponseDTO, 'items'> & {
  items: Array<CreditReconciliationRowDTO & { unknownCostEventCount: string }>;
};

const BPS = 10_000n;

@Injectable()
export class CreditReconService {
  constructor(
    private readonly ds: DataSource,
    private readonly creditPricing: CreditPricingService,
  ) {}

  async reconcile(params: CreditReconciliationParams): Promise<CreditReconciliationWithUnknownCostDTO> {
    const groupBy = params.groupBy ?? 'org';
    const peg = await this.creditPricing.currentOrNull();

    const groupExpr =
      groupBy === 'model'
        ? `COALESCE(l.slug || '/' || m.slug, u.uncatalogued_llm || '/' || u.uncatalogued_model, 'unknown')`
        : groupBy === 'period'
          ? `to_char(u.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`
          : `u.org_id::text`;

    const queryParams: unknown[] = [new Date(params.from), new Date(params.to)];
    let orgClause = '';
    if (params.orgId) {
      queryParams.push(params.orgId);
      orgClause = ` AND u.org_id = $${queryParams.length}`;
    }

    const rows: ReconDbRow[] = await this.ds.query(
      `SELECT
         ${groupExpr} AS key,
         COUNT(*)::text AS event_count,
         COALESCE(SUM(u.credits_charged_micro), 0)::text AS total_credits_micro,
         COALESCE(SUM(COALESCE(u.cost_micro_cents, u.cost_cents * ${MICROS_PER_CENT})), 0)::text AS cost_micro_cents,
         COUNT(*) FILTER (WHERE u.cost_cents IS NULL)::text AS unknown_cost_event_count
       FROM usage_events u
       LEFT JOIN models m ON m.id = u.model_id
       LEFT JOIN llms l ON l.id = m.llm_id
       WHERE u.billable = true
         AND u.occurred_at >= $1
         AND u.occurred_at < $2${orgClause}
       GROUP BY 1
       ORDER BY 1 ASC`,
      queryParams,
    );

    const items = rows.map((r) => {
      const creditsMicro = BigInt(r.total_credits_micro);
      const costMicroCents = BigInt(r.cost_micro_cents);
      const revenueMicroCents =
        peg !== null && peg > 0n ? roundDiv(creditsMicro * peg, MICRO_CREDITS_PER_CREDIT) : 0n;
      const realizedMarginBps =
        peg === null || peg <= 0n || costMicroCents <= 0n
          ? null
          : Number(roundDiv(revenueMicroCents * BPS, costMicroCents));
      return {
        key: r.key,
        eventCount: r.event_count,
        totalCreditsMicro: r.total_credits_micro,
        revenueMicroCents: revenueMicroCents.toString(),
        costMicroCents: r.cost_micro_cents,
        realizedMarginBps,
        unknownCostEventCount: r.unknown_cost_event_count,
      };
    });

    return {
      from: params.from,
      to: params.to,
      groupBy,
      creditValueMicroCents: peg === null ? null : peg.toString(),
      items,
    };
  }
}
