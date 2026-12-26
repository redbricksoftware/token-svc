import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  MeterEventSourceENUM,
  PricingModelENUM,
  type CreditCapWarningDTO,
  type ListMeterEventsParams,
  type MeterEventResponseDTO,
  type PostMeterEventDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import type { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { DiscountRatingService, isDiscountActiveInPeriod } from '../../discounts/services/discount-rating.service.js';
import { DiscountsService, orgDiscountToRule } from '../../discounts/services/discounts.service.js';
import type { EvaluateMeterThresholdsJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { FUTURE_SKEW_MS, PAST_SKEW_MS } from '../../shared/time.helpers.js';
import { MeterEvent } from '../entities/meter-event.entity.js';
import { MeterCapService } from './meter-cap.service.js';
import { formatMicroToDecimal, parseDecimalToMicro, rateQuantityMicro } from './meter-rating.service.js';
import { MetersService } from './meters.service.js';

function isMeterEventIdemViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; constraint?: unknown; driverError?: { constraint?: unknown } };
  if (e.code !== '23505') return false;
  return (e.constraint ?? e.driverError?.constraint) === 'meter_events_idem_idx';
}

@Injectable()
export class MeterEventsService {
  private readonly logger = new Logger(MeterEventsService.name);

  constructor(
    @InjectRepository(MeterEvent) private readonly eventsRepo: Repository<MeterEvent>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly meters: MetersService,
    private readonly creditPricing: CreditPricingService,
    @Optional() private readonly capService?: MeterCapService,
    @Optional() @InjectQueue(QUEUE_NAME) private readonly jobs?: Queue,
    @Optional() private readonly discountsService?: DiscountsService,
    @Optional() private readonly discountRating?: DiscountRatingService,
  ) {}

  async record(
    orgId: string,
    dto: PostMeterEventDTO,
    opts: { billable?: boolean; waivedReason?: string; defaultSource?: MeterEventSourceENUM; allowPastSkew?: boolean } = {},
  ): Promise<MeterEventResponseDTO> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);
    if (!org.isActive) throw new ForbiddenException('Organization is inactive');

    const meter = await this.meters.getMeterBySlug(dto.meterSlug);
    if (!meter.isActive) throw new BadRequestException(`meter '${dto.meterSlug}' is inactive`);

    const occurredAt = new Date(dto.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new BadRequestException('occurredAt must be a valid ISO-8601 date');
    }
    if (occurredAt.getTime() > Date.now() + FUTURE_SKEW_MS) {
      throw new BadRequestException('occurredAt too far in the future');
    }
    if (!opts.allowPastSkew && occurredAt.getTime() < Date.now() - PAST_SKEW_MS) {
      throw new BadRequestException('occurredAt too far in the past');
    }
    const quantityMicro = parseDecimalToMicro(dto.quantity, 'quantity');

    if (dto.idempotencyKey) {
      const existing = await this.eventsRepo.findOneBy({
        orgId,
        meterId: meter.id,
        idempotencyKey: dto.idempotencyKey,
      });
      if (existing) {
        return {
          id: existing.id,
          replayed: true,
          meterSlug: meter.slug,
          quantityMicro: existing.quantityMicro.toString(),
          quantityDecimal: formatMicroToDecimal(existing.quantityMicro),
          ratedCostMicroCents: existing.ratedCostMicroCents?.toString() ?? null,
          ratedCreditsMicro: existing.ratedCreditsMicro?.toString() ?? null,
        };
      }
    }

    const billable = opts.billable !== false;
    const effectiveDimensions = dto.subjectId
      ? { ...(dto.dimensions ?? {}), subjectId: dto.subjectId, subject_id: dto.subjectId }
      : dto.dimensions;

    let ratedCostMicroCents: bigint | null = null;
    let ratedCreditsMicro: bigint | null = null;

    if (billable) {
      const card = await this.meters.resolveActiveRateCard(meter.id, orgId, occurredAt);
      if (card && card.pricingModel === PricingModelENUM.PER_UNIT) {
        const peg = await this.creditPricing.resolveAtOrNull(occurredAt);
        const rated = rateQuantityMicro(quantityMicro, card, peg);
        ratedCostMicroCents = rated.totalMicroCents;
        ratedCreditsMicro = rated.creditsMicro;
        if (ratedCreditsMicro > 0n && this.discountsService && this.discountRating) {
          const billingOrgId = org.billingOrgId ?? orgId;
          const active = await this.discountsService.getActiveDiscountsForBillingOrg(billingOrgId);
          const rules = active
            .map(orgDiscountToRule)
            .filter((r) => isDiscountActiveInPeriod(r, occurredAt, new Date(occurredAt.getTime() + 1)));
          if (rules.length > 0) {
            ratedCreditsMicro = this.discountRating.applyCreditDiscountMicro(ratedCreditsMicro, rules, {
              scope: 'METER',
              meterSlug: meter.slug,
              featureKey: meter.featureKey ?? null,
            });
          }
        }
      }
    }

    const row = this.eventsRepo.create({
      orgId,
      billingOrgId: org.billingOrgId ?? orgId,
      meterId: meter.id,
      occurredAt,
      quantityMicro,
      subjectId: dto.subjectId ?? null,
      source: dto.source ?? opts.defaultSource ?? MeterEventSourceENUM.API,
      description: dto.description ?? null,
      actorId: dto.actorId ?? null,
      dimensions: dto.dimensions ?? null,
      ratedCostMicroCents,
      ratedCreditsMicro,
      billable,
      waivedReason: billable ? null : (opts.waivedReason ?? 'WAIVED'),
      idempotencyKey: dto.idempotencyKey ?? null,
    });

    const evaluateCaps = async (repoOverride?: Repository<MeterEvent>) => {
      const capWarnings: CreditCapWarningDTO[] = [];
      let hardCapExceeded = false;
      if (billable && this.capService) {
        const evaluations = await this.capService.evaluateCapsForEvent(
          orgId,
          meter.slug,
          { additionalQuantity: dto.quantity, dimensions: effectiveDimensions },
          occurredAt,
          repoOverride,
        );
        for (const ev of evaluations) {
          if (ev.hardCapExceeded) {
            hardCapExceeded = true;
            if (ev.cap.enforceHardCap && ev.cap.hardCapMicro !== null) {
              throw new HttpException(
                {
                  statusCode: HttpStatus.TOO_MANY_REQUESTS,
                  code: 'METER_HARD_CAP_EXCEEDED',
                  message: `Hard cap exceeded for meter '${meter.slug}' (${formatMicroToDecimal(ev.projected)} / ${formatMicroToDecimal(ev.cap.hardCapMicro)})`,
                  meterSlug: meter.slug,
                  window: ev.cap.window,
                  usedDecimal: formatMicroToDecimal(ev.projected),
                  limitDecimal: formatMicroToDecimal(ev.cap.hardCapMicro),
                },
                HttpStatus.TOO_MANY_REQUESTS,
              );
            }
          }
          if (ev.softCapExceeded && ev.cap.softCapMicro !== null) {
            capWarnings.push({
              kind: 'METER_SOFT_CAP',
              window: ev.cap.window,
              meterSlug: meter.slug,
              used: formatMicroToDecimal(ev.projected),
              limit: formatMicroToDecimal(ev.cap.softCapMicro),
            });
          }
          for (const _pct of ev.breachedThresholds) {
            if (ev.thresholdLimitMicro !== null) {
              capWarnings.push({
                kind: 'PERIOD_THRESHOLD',
                window: ev.cap.window,
                meterSlug: meter.slug,
                used: formatMicroToDecimal(ev.projected),
                limit: formatMicroToDecimal(ev.thresholdLimitMicro),
              });
            }
          }
        }
      }
      return { capWarnings, hardCapExceeded };
    };

    let saved: MeterEvent;
    let capWarnings: CreditCapWarningDTO[];
    let hardCapExceeded: boolean;
    try {
      const txManager = this.eventsRepo.manager;
      if (billable && this.capService && typeof txManager?.transaction === 'function') {
        const result = await txManager.transaction(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', ['meter-cap', `${orgId}:${meter.id}`]);
          const txEventsRepo = tx.getRepository(MeterEvent);
          const capRes = await evaluateCaps(txEventsRepo);
          const savedRow = await txEventsRepo.save(row);
          return { savedRow, ...capRes };
        });
        saved = result.savedRow;
        capWarnings = result.capWarnings;
        hardCapExceeded = result.hardCapExceeded;
      } else {
        const capRes = await evaluateCaps();
        capWarnings = capRes.capWarnings;
        hardCapExceeded = capRes.hardCapExceeded;
        saved = await this.eventsRepo.save(row);
      }
    } catch (err) {
      if (dto.idempotencyKey && isMeterEventIdemViolation(err)) {
        const existing = await this.eventsRepo.findOneBy({
          orgId,
          meterId: meter.id,
          idempotencyKey: dto.idempotencyKey,
        });
        if (existing) {
          return {
            id: existing.id,
            replayed: true,
            meterSlug: meter.slug,
            quantityMicro: existing.quantityMicro.toString(),
            quantityDecimal: formatMicroToDecimal(existing.quantityMicro),
            ratedCostMicroCents: existing.ratedCostMicroCents?.toString() ?? null,
            ratedCreditsMicro: existing.ratedCreditsMicro?.toString() ?? null,
          };
        }
      }
      throw err;
    }

    if (billable && this.jobs) {
      const job: EvaluateMeterThresholdsJob = {
        orgId,
        meterSlug: meter.slug,
        occurredAt: occurredAt.toISOString(),
        dimensions: effectiveDimensions,
      };
      void this.jobs
        .add(JOB_NAMES.EVALUATE_METER_THRESHOLDS, job, { removeOnComplete: 1000, removeOnFail: 1000 })
        .catch((err) => this.logger.warn(`evaluate-meter-thresholds enqueue failed: ${String(err)}`));
    }

    return {
      id: saved.id,
      replayed: false,
      meterSlug: meter.slug,
      quantityMicro: saved.quantityMicro.toString(),
      quantityDecimal: formatMicroToDecimal(saved.quantityMicro),
      ratedCostMicroCents: saved.ratedCostMicroCents?.toString() ?? null,
      ratedCreditsMicro: saved.ratedCreditsMicro?.toString() ?? null,
      ...(capWarnings.length > 0 ? { capWarnings } : {}),
      ...(hardCapExceeded ? { hardCapExceeded: true } : {}),
    };
  }

  async listForOrg(
    orgId: string,
    params: ListMeterEventsParams = {},
  ): Promise<{ items: MeterEvent[]; nextCursor: string | null }> {
    const limit = params.limit == null ? 50 : Math.min(Math.max(Math.trunc(params.limit), 1), 200);
    const qb = this.eventsRepo
      .createQueryBuilder('e')
      .leftJoinAndSelect('e.meter', 'meter')
      .where('e.orgId = :orgId', { orgId });

    if (params.meterSlug) qb.andWhere('meter.slug = :slug', { slug: params.meterSlug });
    if (params.from) {
      const from = new Date(params.from);
      if (Number.isNaN(from.getTime())) throw new BadRequestException('from must be a valid ISO-8601 date');
      qb.andWhere('e.occurredAt >= :from', { from });
    }
    if (params.to) {
      const to = new Date(params.to);
      if (Number.isNaN(to.getTime())) throw new BadRequestException('to must be a valid ISO-8601 date');
      qb.andWhere('e.occurredAt < :to', { to });
    }
    if (params.cursor) {
      const idx = params.cursor.lastIndexOf('|');
      if (idx === -1) throw new BadRequestException('invalid meter events cursor');
      const at = new Date(params.cursor.slice(0, idx));
      const id = params.cursor.slice(idx + 1);
      if (Number.isNaN(at.getTime()) || !id) throw new BadRequestException('invalid meter events cursor');
      qb.andWhere('(e.occurredAt, e.id) < (:cAt, :cId)', { cAt: at, cId: id });
    }

    qb.orderBy('e.occurredAt', 'DESC').addOrderBy('e.id', 'DESC').take(limit + 1);
    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? `${last.occurredAt.toISOString()}|${last.id}` : null;
    return { items, nextCursor };
  }

  async voidEvent(
    orgId: string,
    eventId: string,
    reason: string,
    actorId?: string | null,
  ): Promise<MeterEvent> {
    const row = await this.eventsRepo.findOne({
      where: { id: eventId, orgId },
      relations: { meter: true },
    });
    if (!row) throw new NotFoundException(`meter event ${eventId} not found`);
    row.billable = false;
    row.waivedReason = reason.trim().slice(0, 32) || 'VOIDED';
    row.voidedBy = actorId ?? null;
    row.voidedAt = new Date();
    return this.eventsRepo.save(row);
  }
}
