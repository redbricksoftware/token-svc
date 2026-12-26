import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type {
  CrossOrgRatingRowDTO,
  CrossOrgRatingSummaryDTO,
  MeterUsageBreakdownParams,
  MeterUsageBreakdownResponseDTO,
  MeterUsageBucketDTO,
  MeterUsageDimensionGroupDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { DataSource, Repository } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { centsToUsdString } from '../../shared/money.helpers.js';
import { MeterAggregationService } from './meter-aggregation.service.js';
import { formatMicroToDecimal } from './meter-rating.service.js';
import { MetersService } from './meters.service.js';

interface RawBucketRow {
  bucket_start: string | Date;
  qty_micro: string;
  event_count: string;
}

interface RawGroupRow {
  grp_key: string;
  qty_micro: string;
  event_count: string;
}

const VALID_DIM_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

@Injectable()
export class MeterAnalyticsService {
  constructor(
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly meters: MetersService,
    private readonly agg: MeterAggregationService,
    private readonly ds: DataSource,
  ) {}

  async getMeterBreakdown(orgId: string, params: MeterUsageBreakdownParams): Promise<MeterUsageBreakdownResponseDTO> {
    const fromDate = new Date(params.from);
    const toDate = new Date(params.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }

    const granularity: 'day' | 'hour' = params.granularity === 'hour' ? 'hour' : params.granularity === undefined || params.granularity === 'day' ? 'day' : (() => {
      throw new BadRequestException('granularity must be "day" or "hour"');
    })();

    const groupBy = params.groupBy?.trim() || null;
    if (groupBy && groupBy !== 'subjectId' && groupBy !== 'subject_id' && !VALID_DIM_KEY.test(groupBy)) {
      throw new BadRequestException('groupBy must be "subjectId" or a valid dimension key (alphanumeric, _, ., -)');
    }

    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);

    const meter = await this.meters.getMeterBySlug(params.meterSlug);

    const bucketRows: RawBucketRow[] = await this.ds.query(
      `SELECT
         date_trunc($5, occurred_at AT TIME ZONE 'UTC') AS bucket_start,
         COALESCE(SUM(quantity_micro), 0)::text AS qty_micro,
         COUNT(*)::text AS event_count
       FROM meter_events
       WHERE org_id = $1 AND meter_id = $2 AND billable = true AND occurred_at >= $3 AND occurred_at < $4
       GROUP BY 1
       ORDER BY 1 ASC`,
      [orgId, meter.id, fromDate, toDate, granularity],
    );

    let totalQuantityMicro = 0n;
    let totalEvents = 0;
    const buckets: MeterUsageBucketDTO[] = bucketRows.map((row) => {
      const qtyMicro = BigInt(row.qty_micro);
      const count = Number(row.event_count);
      totalQuantityMicro += qtyMicro;
      totalEvents += count;
      const dt = row.bucket_start instanceof Date ? row.bucket_start : new Date(`${row.bucket_start}Z`);
      return {
        bucketStart: dt.toISOString(),
        quantityMicro: qtyMicro.toString(),
        quantityDecimal: formatMicroToDecimal(qtyMicro),
        eventCount: count,
      };
    });

    let groups: MeterUsageDimensionGroupDTO[] = [];
    if (groupBy) {
      let groupRows: RawGroupRow[];
      if (groupBy === 'subjectId' || groupBy === 'subject_id') {
        groupRows = await this.ds.query(
          `SELECT
             COALESCE(subject_id, '(none)') AS grp_key,
             COALESCE(SUM(quantity_micro), 0)::text AS qty_micro,
             COUNT(*)::text AS event_count
           FROM meter_events
           WHERE org_id = $1 AND meter_id = $2 AND billable = true AND occurred_at >= $3 AND occurred_at < $4
           GROUP BY 1
           ORDER BY SUM(quantity_micro) DESC, 1 ASC`,
          [orgId, meter.id, fromDate, toDate],
        );
      } else {
        groupRows = await this.ds.query(
          `SELECT
             COALESCE(dimensions ->> $5, '(none)') AS grp_key,
             COALESCE(SUM(quantity_micro), 0)::text AS qty_micro,
             COUNT(*)::text AS event_count
           FROM meter_events
           WHERE org_id = $1 AND meter_id = $2 AND billable = true AND occurred_at >= $3 AND occurred_at < $4
           GROUP BY 1
           ORDER BY SUM(quantity_micro) DESC, 1 ASC`,
          [orgId, meter.id, fromDate, toDate, groupBy],
        );
      }
      groups = groupRows.map((r) => {
        const qtyMicro = BigInt(r.qty_micro);
        return {
          key: r.grp_key,
          quantityMicro: qtyMicro.toString(),
          quantityDecimal: formatMicroToDecimal(qtyMicro),
          eventCount: Number(r.event_count),
        };
      });
    }

    return {
      orgId,
      meterSlug: meter.slug,
      unit: meter.unit,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      granularity,
      totalQuantityMicro: totalQuantityMicro.toString(),
      totalQuantityDecimal: formatMicroToDecimal(totalQuantityMicro),
      totalEvents,
      buckets,
      groupBy,
      groups,
    };
  }

  async getCrossOrgRatingSummary(
    from: Date,
    to: Date,
    opts: { onlyActive?: boolean } = {},
  ): Promise<CrossOrgRatingSummaryDTO> {
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }

    const onlyActive = opts.onlyActive !== false;
    const orgs = await this.orgRepo.find({
      where: onlyActive ? { isActive: true } : {},
      order: { name: 'ASC' },
    });

    let llmTotalCents = 0n;
    let meterTotalCents = 0n;
    let feeTotalCents = 0n;
    let grossTotalCents = 0n;
    let discountTotalCents = 0n;
    let totalCents = 0n;
    let totalCreditsMicro = 0n;
    const rows: CrossOrgRatingRowDTO[] = [];

    for (const org of orgs) {
      const summary = await this.agg.buildOrgPeriodSummary(org.id, from, to);
      let orgLlm = 0n;
      let orgMeter = 0n;
      let orgFee = 0n;
      for (const line of summary.lines) {
        if (line.kind === 'DISCOUNT') continue;
        const lineCents = BigInt(line.totalCents);
        if (line.kind === 'LLM') orgLlm += lineCents;
        else if (line.kind === 'METER') orgMeter += lineCents;
        else orgFee += lineCents;
      }
      const orgTotal = BigInt(summary.totalCents);
      const orgGross = BigInt(summary.subtotalGrossCents ?? summary.totalCents);
      const orgDiscount = BigInt(summary.totalDiscountCents ?? '0');
      const orgCredits = BigInt(summary.totalCreditsMicro);

      llmTotalCents += orgLlm;
      meterTotalCents += orgMeter;
      feeTotalCents += orgFee;
      grossTotalCents += orgGross;
      discountTotalCents += orgDiscount;
      totalCents += orgTotal;
      totalCreditsMicro += orgCredits;

      rows.push({
        orgId: org.id,
        orgName: org.name,
        currency: org.currency,
        isActive: org.isActive,
        llmTotalCents: orgLlm.toString(),
        meterTotalCents: orgMeter.toString(),
        feeTotalCents: orgFee.toString(),
        grossTotalCents: orgGross.toString(),
        discountTotalCents: orgDiscount.toString(),
        totalCents: orgTotal.toString(),
        totalUsd: centsToUsdString(orgTotal),
        totalCreditsMicro: orgCredits.toString(),
        lineCount: summary.lines.length,
      });
    }

    rows.sort((a, b) => {
      const diff = BigInt(b.totalCents) - BigInt(a.totalCents);
      if (diff > 0n) return 1;
      if (diff < 0n) return -1;
      return a.orgName.localeCompare(b.orgName);
    });

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      orgCount: rows.length,
      llmTotalCents: llmTotalCents.toString(),
      meterTotalCents: meterTotalCents.toString(),
      feeTotalCents: feeTotalCents.toString(),
      grossTotalCents: grossTotalCents.toString(),
      discountTotalCents: discountTotalCents.toString(),
      totalCents: totalCents.toString(),
      totalUsd: centsToUsdString(totalCents),
      totalCreditsMicro: totalCreditsMicro.toString(),
      orgs: rows,
    };
  }
}
