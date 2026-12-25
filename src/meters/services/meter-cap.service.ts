import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  MeterAggregationENUM,
  MeterCapWindowENUM,
  type CreateOrgMeterCapDTO,
  type MeterCapCheckRequestDTO,
  type MeterCapCheckResponseDTO,
  type UpdateOrgMeterCapDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import { endOfPeriodUTC, startOfDayUTC, startOfIsoWeekUTC, startOfMonthUTC } from '../../shared/period.helpers.js';
import { MeterEvent } from '../entities/meter-event.entity.js';
import { OrgMeterCap } from '../entities/org-meter-cap.entity.js';
import { MICRO_UNITS_PER_UNIT, parseDecimalToMicro } from './meter-rating.service.js';
import { MetersService } from './meters.service.js';

function resolveCapWindowBounds(window: MeterCapWindowENUM, at: Date): { start: Date; end: Date } {
  if (window === MeterCapWindowENUM.DAY) {
    const start = startOfDayUTC(at);
    return { start, end: endOfPeriodUTC('day', start) };
  }
  if (window === MeterCapWindowENUM.WEEK) {
    const start = startOfIsoWeekUTC(at);
    return { start, end: endOfPeriodUTC('week', start) };
  }
  const start = startOfMonthUTC(at);
  return { start, end: endOfPeriodUTC('month', start) };
}

export function resolveCapWindowKey(window: MeterCapWindowENUM, at: Date): string {
  const { start } = resolveCapWindowBounds(window, at);
  if (window === MeterCapWindowENUM.DAY) {
    return start.toISOString().slice(0, 10);
  }
  if (window === MeterCapWindowENUM.WEEK) {
    const target = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    const dayNum = target.getUTCDay() || 7;
    target.setUTCDate(target.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
    return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  }
  return start.toISOString().slice(0, 7);
}

function normalizeThresholdPercents(raw?: number[]): number[] {
  if (!raw || raw.length === 0) return [];
  return Array.from(new Set(raw.map((p) => Math.trunc(p)).filter((p) => p >= 1 && p <= 100))).sort((a, b) => a - b);
}

export interface EvaluatedMeterCap {
  cap: OrgMeterCap;
  windowKey: string;
  currentUsed: bigint;
  projected: bigint;
  breachedThresholds: number[];
  thresholdLimitMicro: bigint | null;
  softCapExceeded: boolean;
  hardCapExceeded: boolean;
}

@Injectable()
export class MeterCapService {
  constructor(
    @InjectRepository(OrgMeterCap) private readonly capsRepo: Repository<OrgMeterCap>,
    @InjectRepository(MeterEvent) private readonly eventsRepo: Repository<MeterEvent>,
    private readonly meters: MetersService,
  ) {}

  listForOrg(orgId: string): Promise<OrgMeterCap[]> {
    return this.capsRepo.find({ where: { orgId }, order: { meterSlug: 'ASC', createdAt: 'ASC' } });
  }

  async create(orgId: string, dto: CreateOrgMeterCapDTO): Promise<OrgMeterCap> {
    if ((dto.dimensionKey && !dto.dimensionValue) || (!dto.dimensionKey && dto.dimensionValue)) {
      throw new BadRequestException('dimensionKey and dimensionValue must both be provided or both omitted');
    }
    const softCapMicro = dto.softCap != null && dto.softCap !== '' ? parseDecimalToMicro(dto.softCap, 'softCap') : null;
    const hardCapMicro = dto.hardCap != null && dto.hardCap !== '' ? parseDecimalToMicro(dto.hardCap, 'hardCap') : null;
    if (softCapMicro === null && hardCapMicro === null) {
      throw new BadRequestException('at least one of softCap or hardCap must be provided');
    }
    return this.capsRepo.save(
      this.capsRepo.create({
        orgId,
        meterSlug: dto.meterSlug,
        window: dto.window,
        dimensionKey: dto.dimensionKey ?? null,
        dimensionValue: dto.dimensionValue ?? null,
        softCapMicro,
        hardCapMicro,
        thresholdPercents: normalizeThresholdPercents(dto.thresholdPercents),
        enforceHardCap: Boolean(dto.enforceHardCap),
        isActive: true,
      }),
    );
  }

  async update(orgId: string, capId: string, dto: UpdateOrgMeterCapDTO): Promise<OrgMeterCap> {
    const row = await this.capsRepo.findOneBy({ id: capId, orgId });
    if (!row) throw new NotFoundException(`meter cap ${capId} not found`);
    if (dto.softCap !== undefined) {
      row.softCapMicro = dto.softCap === null || dto.softCap === '' ? null : parseDecimalToMicro(dto.softCap, 'softCap');
    }
    if (dto.hardCap !== undefined) {
      row.hardCapMicro = dto.hardCap === null || dto.hardCap === '' ? null : parseDecimalToMicro(dto.hardCap, 'hardCap');
    }
    if (dto.thresholdPercents !== undefined) {
      row.thresholdPercents = normalizeThresholdPercents(dto.thresholdPercents);
    }
    if (dto.enforceHardCap !== undefined) {
      row.enforceHardCap = dto.enforceHardCap;
    }
    if (dto.isActive !== undefined) row.isActive = dto.isActive;
    return this.capsRepo.save(row);
  }

  async remove(orgId: string, capId: string): Promise<void> {
    const res = await this.capsRepo.delete({ id: capId, orgId });
    if (!res.affected) throw new NotFoundException(`meter cap ${capId} not found`);
  }

  async evaluateCapsForEvent(
    orgId: string,
    meterSlug: string,
    req: MeterCapCheckRequestDTO = {},
    at: Date = new Date(),
    eventsRepoOverride?: Repository<MeterEvent>,
  ): Promise<EvaluatedMeterCap[]> {
    const caps = await this.capsRepo.find({ where: { orgId, meterSlug, isActive: true } });
    const matching = caps.filter((cap) => {
      if (!cap.dimensionKey) return true;
      const val = req.dimensions?.[cap.dimensionKey];
      return val !== undefined && String(val) === cap.dimensionValue;
    });
    if (matching.length === 0) return [];

    const meter = await this.meters.getMeterBySlug(meterSlug);
    const additionalMicro = req.additionalQuantity ? parseDecimalToMicro(req.additionalQuantity, 'additionalQuantity') : 0n;
    const repo = eventsRepoOverride ?? this.eventsRepo;

    const queryByKey = new Map<string, { window: MeterCapWindowENUM; dimensionKey: string | null; dimensionValue: string | null }>();
    for (const cap of matching) {
      const cacheKey = `${cap.window}|${cap.dimensionKey ?? ''}|${cap.dimensionValue ?? ''}`;
      if (!queryByKey.has(cacheKey)) {
        queryByKey.set(cacheKey, {
          window: cap.window,
          dimensionKey: cap.dimensionKey,
          dimensionValue: cap.dimensionValue,
        });
      }
    }

    const usedByKey = new Map<string, bigint>();
    await Promise.all(
      Array.from(queryByKey.entries()).map(async ([cacheKey, q]) => {
        const { start, end } = resolveCapWindowBounds(q.window, at);
        const qb = repo
          .createQueryBuilder('e')
          .where('e.org_id = :orgId AND e.meter_id = :meterId', { orgId, meterId: meter.id })
          .andWhere('e.billable = true')
          .andWhere('e.occurred_at >= :start AND e.occurred_at < :end', { start, end });
        if (q.dimensionKey && q.dimensionValue !== null) {
          if (q.dimensionKey === 'subjectId' || q.dimensionKey === 'subject_id') {
            qb.andWhere('e.subject_id = :dimVal', { dimVal: q.dimensionValue });
          } else {
            qb.andWhere('e.dimensions ->> :dimKey = :dimVal', { dimKey: q.dimensionKey, dimVal: q.dimensionValue });
          }
        }

        let currentUsed: bigint;
        if (meter.aggregation === MeterAggregationENUM.COUNT) {
          currentUsed = BigInt(await qb.getCount()) * MICRO_UNITS_PER_UNIT;
        } else if (meter.aggregation === MeterAggregationENUM.UNIQUE_COUNT) {
          const raw = await qb.select('COUNT(DISTINCT e.subject_id)', 'val').getRawOne<{ val: string }>();
          currentUsed = BigInt(raw?.val ?? '0') * MICRO_UNITS_PER_UNIT;
        } else if (meter.aggregation === MeterAggregationENUM.MAX) {
          const raw = await qb.select('COALESCE(MAX(e.quantity_micro), 0)', 'val').getRawOne<{ val: string }>();
          currentUsed = BigInt(raw?.val ?? '0');
        } else if (meter.aggregation === MeterAggregationENUM.LAST) {
          const raw = await qb
            .select('e.quantity_micro', 'val')
            .orderBy('e.occurred_at', 'DESC')
            .addOrderBy('e.id', 'DESC')
            .limit(1)
            .getRawOne<{ val?: string }>();
          currentUsed = BigInt(raw?.val ?? '0');
        } else {
          const raw = await qb.select('COALESCE(SUM(e.quantity_micro), 0)', 'val').getRawOne<{ val: string }>();
          currentUsed = BigInt(raw?.val ?? '0');
        }
        usedByKey.set(cacheKey, currentUsed);
      }),
    );

    const evaluations: EvaluatedMeterCap[] = [];
    for (const cap of matching) {
      const cacheKey = `${cap.window}|${cap.dimensionKey ?? ''}|${cap.dimensionValue ?? ''}`;
      const currentUsed = usedByKey.get(cacheKey) ?? 0n;
      let projected: bigint;
      if (meter.aggregation === MeterAggregationENUM.COUNT) {
        projected = additionalMicro > 0n ? currentUsed + MICRO_UNITS_PER_UNIT : currentUsed;
      } else if (meter.aggregation === MeterAggregationENUM.MAX) {
        projected = additionalMicro > currentUsed ? additionalMicro : currentUsed;
      } else if (meter.aggregation === MeterAggregationENUM.LAST) {
        projected = additionalMicro > 0n ? additionalMicro : currentUsed;
      } else {
        projected = currentUsed + additionalMicro;
      }
      const thresholdLimitMicro = cap.hardCapMicro ?? cap.softCapMicro;
      const breachedThresholds: number[] = [];
      if (thresholdLimitMicro !== null && thresholdLimitMicro > 0n) {
        for (const pct of cap.thresholdPercents ?? []) {
          if (projected * 100n >= BigInt(pct) * thresholdLimitMicro) {
            breachedThresholds.push(pct);
          }
        }
      }

      evaluations.push({
        cap,
        windowKey: resolveCapWindowKey(cap.window, at),
        currentUsed,
        projected,
        breachedThresholds,
        thresholdLimitMicro,
        softCapExceeded: cap.softCapMicro !== null && projected >= cap.softCapMicro,
        hardCapExceeded: cap.hardCapMicro !== null && projected >= cap.hardCapMicro,
      });
    }

    return evaluations;
  }

  async check(
    orgId: string,
    meterSlug: string,
    req: MeterCapCheckRequestDTO = {},
    at: Date = new Date(),
  ): Promise<MeterCapCheckResponseDTO> {
    const evaluations = await this.evaluateCapsForEvent(orgId, meterSlug, req, at);
    if (evaluations.length === 0) {
      return {
        canProceed: true,
        softCapExceeded: false,
        hardCapExceeded: false,
        usedMicro: '0',
        softCapMicro: null,
        hardCapMicro: null,
        window: null,
      };
    }

    let softCapExceeded = false;
    let hardCapExceeded = false;
    let worstUsed = 0n;
    let worstSoft: bigint | null = null;
    let worstHard: bigint | null = null;
    let boundWindow: MeterCapWindowENUM | null = null;

    for (const ev of evaluations) {
      if (ev.projected > worstUsed) worstUsed = ev.projected;
      if (ev.softCapExceeded) {
        softCapExceeded = true;
        if (worstSoft === null || (ev.cap.softCapMicro !== null && ev.cap.softCapMicro < worstSoft)) {
          worstSoft = ev.cap.softCapMicro;
        }
        if (boundWindow === null) boundWindow = ev.cap.window;
      }
      if (ev.hardCapExceeded) {
        hardCapExceeded = true;
        if (worstHard === null || (ev.cap.hardCapMicro !== null && ev.cap.hardCapMicro < worstHard)) {
          worstHard = ev.cap.hardCapMicro;
        }
        boundWindow = ev.cap.window;
      }
      if (worstSoft === null && ev.cap.softCapMicro !== null) worstSoft = ev.cap.softCapMicro;
      if (worstHard === null && ev.cap.hardCapMicro !== null) worstHard = ev.cap.hardCapMicro;
    }

    return {
      canProceed: !hardCapExceeded,
      softCapExceeded,
      hardCapExceeded,
      usedMicro: worstUsed.toString(),
      softCapMicro: worstSoft === null ? null : worstSoft.toString(),
      hardCapMicro: worstHard === null ? null : worstHard.toString(),
      window: boundWindow,
    };
  }
}
