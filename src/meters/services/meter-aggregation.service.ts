import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  MeterAggregationENUM,
  type OrgPeriodRatingSummaryDTO,
  type RatedLineItemDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { DataSource, Repository } from 'typeorm';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { centsToUsdString, microCentsToCentsCeil } from '../../shared/money.helpers.js';
import { Meter } from '../entities/meter.entity.js';
import { MeterEvent } from '../entities/meter-event.entity.js';
import { formatMicroToDecimal, MICRO_UNITS_PER_UNIT, rateQuantityMicro } from './meter-rating.service.js';
import { MetersService } from './meters.service.js';
import { OrgFeeSchedulesService } from './org-fee-schedules.service.js';

interface LlmAggRow {
  llm: string;
  model: string;
  event_count: string;
  total_cost_cents: string;
  total_cost_micro_cents: string;
  total_credits_micro: string;
}

@Injectable()
export class MeterAggregationService {
  constructor(
    @InjectRepository(MeterEvent) private readonly eventsRepo: Repository<MeterEvent>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly meters: MetersService,
    private readonly fees: OrgFeeSchedulesService,
    private readonly creditPricing: CreditPricingService,
    private readonly ds: DataSource,
  ) {}

  async aggregateMeter(orgId: string, meter: Meter, from: Date, to: Date): Promise<bigint> {
    switch (meter.aggregation) {
      case MeterAggregationENUM.SUM: {
        const raw = await this.eventsRepo
          .createQueryBuilder('e')
          .select('COALESCE(SUM(e.quantity_micro), 0)', 'val')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.occurred_at >= :from AND e.occurred_at < :to', { from, to })
          .getRawOne<{ val: string }>();
        return BigInt(raw?.val ?? '0');
      }
      case MeterAggregationENUM.COUNT: {
        const count = await this.eventsRepo
          .createQueryBuilder('e')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.occurred_at >= :from AND e.occurred_at < :to', { from, to })
          .getCount();
        return BigInt(count) * MICRO_UNITS_PER_UNIT;
      }
      case MeterAggregationENUM.UNIQUE_COUNT: {
        const raw = await this.eventsRepo
          .createQueryBuilder('e')
          .select('COUNT(DISTINCT e.subject_id)', 'val')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.subject_id IS NOT NULL AND e.occurred_at >= :from AND e.occurred_at < :to', { from, to })
          .getRawOne<{ val: string }>();
        return BigInt(raw?.val ?? '0') * MICRO_UNITS_PER_UNIT;
      }
      case MeterAggregationENUM.MAX: {
        const raw = await this.eventsRepo
          .createQueryBuilder('e')
          .select('COALESCE(MAX(e.quantity_micro), 0)', 'val')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.occurred_at >= :from AND e.occurred_at < :to', { from, to })
          .getRawOne<{ val: string }>();
        return BigInt(raw?.val ?? '0');
      }
      case MeterAggregationENUM.LAST: {
        const latest = await this.eventsRepo
          .createQueryBuilder('e')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.occurred_at >= :from AND e.occurred_at < :to', { from, to })
          .orderBy('e.occurred_at', 'DESC')
          .addOrderBy('e.created_at', 'DESC')
          .getOne();
        return latest ? latest.quantityMicro : 0n;
      }
      case MeterAggregationENUM.TIME_WEIGHTED: {
        const totalWindowMs = BigInt(to.getTime() - from.getTime());
        if (totalWindowMs <= 0n) return 0n;
        const prior = await this.eventsRepo
          .createQueryBuilder('e')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.occurred_at < :from', { from })
          .orderBy('e.occurred_at', 'DESC')
          .addOrderBy('e.created_at', 'DESC')
          .getOne();
        const events = await this.eventsRepo
          .createQueryBuilder('e')
          .where('e.billing_org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true AND e.occurred_at >= :from AND e.occurred_at < :to', { from, to })
          .orderBy('e.occurred_at', 'ASC')
          .addOrderBy('e.created_at', 'ASC')
          .getMany();
        if (!prior && events.length === 0) return 0n;
        let weightedSum = 0n;
        if (prior) {
          const firstEnd = events[0]?.occurredAt.getTime() ?? to.getTime();
          const dt = BigInt(Math.max(0, firstEnd - from.getTime()));
          weightedSum += prior.quantityMicro * dt;
        }
        for (let i = 0; i < events.length; i++) {
          const cur = events[i]!;
          const nextTime = i + 1 < events.length ? events[i + 1]!.occurredAt.getTime() : to.getTime();
          const dt = BigInt(Math.max(0, nextTime - cur.occurredAt.getTime()));
          weightedSum += cur.quantityMicro * dt;
        }
        return weightedSum / totalWindowMs;
      }
    }
  }

  async buildOrgPeriodSummary(orgId: string, from: Date, to: Date): Promise<OrgPeriodRatingSummaryDTO> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);

    const peg = await this.creditPricing.currentOrNull();
    const lines: RatedLineItemDTO[] = [];
    let totalCents = 0n;
    let totalCreditsMicro = 0n;

    // 1. LLM usage lines grouped by vendor/model
    const llmRows: LlmAggRow[] = await this.ds.query(
      `SELECT
         COALESCE(l.slug, u.uncatalogued_llm, 'unknown') AS llm,
         COALESCE(m.slug, u.uncatalogued_model, 'unknown') AS model,
         COUNT(*)::text AS event_count,
         COALESCE(SUM(COALESCE(u.cost_cents, 0)), 0)::text AS total_cost_cents,
         COALESCE(SUM(COALESCE(u.cost_micro_cents, 0)), 0)::text AS total_cost_micro_cents,
         COALESCE(SUM(u.credits_charged_micro), 0)::text AS total_credits_micro
       FROM usage_events u
       LEFT JOIN models m ON m.id = u.model_id
       LEFT JOIN llms l ON l.id = m.llm_id
       WHERE u.billing_org_id = $1 AND u.billable = true AND u.occurred_at >= $2 AND u.occurred_at < $3
       GROUP BY 1, 2
       ORDER BY 1 ASC, 2 ASC`,
      [orgId, from, to],
    );

    for (const r of llmRows) {
      const microCents = BigInt(r.total_cost_micro_cents);
      const cents = microCents > 0n ? microCentsToCentsCeil(microCents) : BigInt(r.total_cost_cents);
      const credits = BigInt(r.total_credits_micro);
      const countMicro = BigInt(r.event_count) * MICRO_UNITS_PER_UNIT;
      lines.push({
        kind: 'LLM',
        sku: `llm:${r.llm}/${r.model}`,
        name: `${r.llm} / ${r.model}`,
        unit: 'request',
        quantityMicro: countMicro.toString(),
        quantityDecimal: r.event_count,
        unitPriceMicroCents: '0',
        totalCents: cents.toString(),
        totalUsd: centsToUsdString(cents),
        creditsMicro: credits.toString(),
      });
      totalCents += cents;
      totalCreditsMicro += credits;
    }

    // 2. Active meters aggregated & rated for the period
    // Period bounds are [from, to), so resolve rate card at the last ms inside the period.
    const periodEffectiveAt = to.getTime() > from.getTime() ? new Date(to.getTime() - 1) : from;
    const activeMeters = (await this.meters.listMeters()).filter((m) => m.isActive);
    for (const meter of activeMeters) {
      const qtyMicro = await this.aggregateMeter(orgId, meter, from, to);
      const card = await this.meters.resolveActiveRateCard(meter.id, orgId, periodEffectiveAt);
      const hasMinCharge = card?.minimumChargeCents !== null && card?.minimumChargeCents !== undefined && card.minimumChargeCents > 0n;
      if (qtyMicro === 0n && !hasMinCharge) continue;
      const rated = card ? rateQuantityMicro(qtyMicro, card, peg) : { totalMicroCents: 0n, totalCents: 0n, effectiveUnitPriceMicroCents: 0n, creditsMicro: 0n };
      lines.push({
        kind: 'METER',
        sku: `meter:${meter.slug}`,
        name: meter.displayName,
        unit: meter.unit,
        quantityMicro: qtyMicro.toString(),
        quantityDecimal: formatMicroToDecimal(qtyMicro),
        unitPriceMicroCents: rated.effectiveUnitPriceMicroCents.toString(),
        totalCents: rated.totalCents.toString(),
        totalUsd: centsToUsdString(rated.totalCents),
        creditsMicro: rated.creditsMicro.toString(),
        metadata: { aggregation: meter.aggregation, rateCardId: card?.id ?? null },
      });
      totalCents += rated.totalCents;
      totalCreditsMicro += rated.creditsMicro;
    }

    // 3. Base fees & flat fees applicable in the period
    const applicableFees = await this.fees.applicableFeesForPeriod(orgId, from, to);
    for (const fee of applicableFees) {
      lines.push({
        kind: fee.kind,
        sku: fee.sku,
        name: fee.name,
        unit: 'fee',
        quantityMicro: MICRO_UNITS_PER_UNIT.toString(),
        quantityDecimal: '1',
        unitPriceMicroCents: (fee.amountCents * 1_000_000n).toString(),
        totalCents: fee.amountCents.toString(),
        totalUsd: centsToUsdString(fee.amountCents),
        creditsMicro: '0',
        metadata: { cadence: fee.cadence, feeScheduleId: fee.id },
      });
      totalCents += fee.amountCents;
    }

    return {
      orgId,
      orgName: org.name,
      currency: org.currency,
      from: from.toISOString(),
      to: to.toISOString(),
      totalCents: totalCents.toString(),
      totalUsd: centsToUsdString(totalCents),
      totalCreditsMicro: totalCreditsMicro.toString(),
      lines,
    };
  }
}
