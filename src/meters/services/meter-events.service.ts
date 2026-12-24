import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  MeterEventSourceENUM,
  PricingModelENUM,
  type ListMeterEventsParams,
  type MeterEventResponseDTO,
  type PostMeterEventDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { MeterEvent } from '../entities/meter-event.entity.js';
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
  constructor(
    @InjectRepository(MeterEvent) private readonly eventsRepo: Repository<MeterEvent>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly meters: MetersService,
    private readonly creditPricing: CreditPricingService,
  ) {}

  async record(
    orgId: string,
    dto: PostMeterEventDTO,
    opts: { billable?: boolean; waivedReason?: string; defaultSource?: MeterEventSourceENUM } = {},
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
    let ratedCostMicroCents: bigint | null = null;
    let ratedCreditsMicro: bigint | null = null;

    if (billable) {
      const card = await this.meters.resolveActiveRateCard(meter.id, orgId, occurredAt);
      if (card && card.pricingModel === PricingModelENUM.PER_UNIT) {
        const peg = await this.creditPricing.resolveAtOrNull(occurredAt);
        const rated = rateQuantityMicro(quantityMicro, card, peg);
        ratedCostMicroCents = rated.totalMicroCents;
        ratedCreditsMicro = rated.creditsMicro;
      }
    }

    const row = this.eventsRepo.create({
      orgId,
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

    let saved: MeterEvent;
    try {
      saved = await this.eventsRepo.save(row);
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

    return {
      id: saved.id,
      replayed: false,
      meterSlug: meter.slug,
      quantityMicro: saved.quantityMicro.toString(),
      quantityDecimal: formatMicroToDecimal(saved.quantityMicro),
      ratedCostMicroCents: saved.ratedCostMicroCents?.toString() ?? null,
      ratedCreditsMicro: saved.ratedCreditsMicro?.toString() ?? null,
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

  async voidEvent(orgId: string, eventId: string, reason: string): Promise<MeterEvent> {
    const row = await this.eventsRepo.findOne({
      where: { id: eventId, orgId },
      relations: { meter: true },
    });
    if (!row) throw new NotFoundException(`meter event ${eventId} not found`);
    row.billable = false;
    row.waivedReason = reason.trim().slice(0, 32) || 'VOIDED';
    return this.eventsRepo.save(row);
  }
}
