import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BillingModeENUM, CreditCapWindowENUM, type CreditCapWarningDTO } from '@redbricksoftware/token-svc-sdk/types';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { floorToWholeCredits, MICRO_CREDITS_PER_CREDIT } from '../../credit/shared/credit.helpers.js';
import { normalizeCap, pickBoundWindow, resolveVelocityWindows, type VelocityCaps } from '../shared/velocity-window.helpers.js';
import { translateCreditDbError } from '../shared/creditDbError.helper.js';
import { allotmentMissing, CreditPolicyService, overageAllowance, periodAllotment } from './credit-policy.service.js';
import { termsInForce } from '../shared/terms-change.js';
import { PeriodCloseService } from './period-close.service.js';

export interface CreditVerdict {
  configured: boolean;
  canProceed: boolean;
  blockedBy: 'CREDITS' | null;
  boundWindow: CreditCapWindowENUM | null;
  softCapExceeded: boolean;
  warnings: CreditCapWarningDTO[];
  billingMode: BillingModeENUM;
  allotmentCredits: bigint;
  grantedCredits: bigint;
  spentCredits: bigint;
  remainingCredits: bigint;
  overageCapCredits: bigint | null;
  effectiveLimitCredits: bigint;
  periodLimitReached: boolean;
}

@Injectable()
export class CreditGateService {
  private readonly logger = new Logger(CreditGateService.name);

  constructor(
    private readonly policy: CreditPolicyService,
    private readonly ledger: CreditLedgerService,
    @InjectRepository(UsageEvent) private readonly usage: Repository<UsageEvent>,
    @InjectRepository(CreditReservation) private readonly reservations: Repository<CreditReservation>,
    private readonly periodClose: PeriodCloseService,
  ) {}

  private async spentMicroBetween(orgId: string, start: Date, end: Date): Promise<bigint> {
    const u = await this.usage
      .createQueryBuilder('u')
      .select('COALESCE(SUM(u.credits_charged_micro), 0)', 'sum')
      .where('u.org_id = :orgId', { orgId })
      .andWhere('u.occurred_at >= :s AND u.occurred_at < :e', { s: start, e: end })
      .getRawOne<{ sum: string }>();
    return BigInt(u?.sum ?? '0');
  }

  private async windowHeldMicro(orgId: string, start: Date, end: Date): Promise<bigint> {
    const h = await this.reservations
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.amount_credits_micro), 0)', 'sum')
      .where('r.org_id = :orgId', { orgId })
      .andWhere("r.status = 'held'")
      .andWhere('r.created_at >= :s AND r.created_at < :e', { s: start, e: end })
      .getRawOne<{ sum: string }>();
    return BigInt(h?.sum ?? '0');
  }

  async windowUsedCredits(orgId: string, start: Date, end: Date): Promise<bigint> {
    const [spent, held] = await Promise.all([
      this.spentMicroBetween(orgId, start, end),
      this.windowHeldMicro(orgId, start, end),
    ]);
    return floorToWholeCredits(spent + held);
  }

  async evaluateVelocityWarnings(
    orgId: string,
    caps: VelocityCaps & { dailyWarningCredits?: bigint | null; weeklyWarningCredits?: bigint | null },
    at: Date,
  ): Promise<CreditCapWarningDTO[]> {
    const warnings: CreditCapWarningDTO[] = [];
    const { day, week } = resolveVelocityWindows(at);
    const dailyWarn = normalizeCap(caps.dailyWarningCredits);
    const weeklyWarn = normalizeCap(caps.weeklyWarningCredits);
    const [dayUsed, weekUsed] = await Promise.all([
      dailyWarn !== null ? this.windowUsedCredits(orgId, day.start, day.end) : Promise.resolve(null),
      weeklyWarn !== null ? this.windowUsedCredits(orgId, week.start, week.end) : Promise.resolve(null),
    ]);
    if (dailyWarn !== null && dayUsed !== null && dayUsed >= dailyWarn) {
      warnings.push({
        kind: 'DAILY_WARNING',
        window: 'DAY',
        used: dayUsed.toString(),
        limit: dailyWarn.toString(),
      });
    }
    if (weeklyWarn !== null && weekUsed !== null && weekUsed >= weeklyWarn) {
      warnings.push({
        kind: 'WEEKLY_WARNING',
        window: 'WEEK',
        used: weekUsed.toString(),
        limit: weeklyWarn.toString(),
      });
    }
    return warnings;
  }

  async creditVerdict(orgId: string, at: Date = new Date()): Promise<CreditVerdict> {
    try {
      return await this.creditVerdictInner(orgId, at);
    } catch (err) {
      translateCreditDbError(err, this.logger, 'gate.creditVerdict');
    }
  }

  private async resolveCreditPoolOrgId(orgId: string): Promise<string> {
    const manager = this.usage?.manager;
    if (!manager || typeof manager.query !== 'function') return orgId;
    try {
      const rows = (await manager.query(
        `SELECT credit_pool_org_id FROM organizations WHERE id = $1`,
        [orgId],
      )) as Array<{ credit_pool_org_id?: string }> | undefined;
      if (Array.isArray(rows) && rows[0]?.credit_pool_org_id) {
        return rows[0].credit_pool_org_id;
      }
    } catch {
      return orgId;
    }
    return orgId;
  }

  private async creditVerdictInner(orgId: string, at: Date): Promise<CreditVerdict> {
    const poolOrgId = await this.resolveCreditPoolOrgId(orgId);
    const policy = termsInForce(await this.policy.getForOrg(poolOrgId), at);
    let balance = await this.ledger.periodBalance(poolOrgId, at);
    if (allotmentMissing(policy, balance) && (await this.periodClose.ensureAllotment(poolOrgId, at))) {
      balance = await this.ledger.periodBalance(poolOrgId, at);
    }
    const { metering, grantedCredits, spentMicro, heldMicro } = balance;
    const spentCredits = floorToWholeCredits(spentMicro);
    const heldCredits = floorToWholeCredits(heldMicro);
    const remainingCredits = grantedCredits - spentCredits - heldCredits;

    const allowance = overageAllowance(policy, true);
    const effectiveLimitCredits = grantedCredits + (allowance ?? 0n);
    const configured = metering === CreditMeteringENUM.METERED;

    const dailyCutoff = configured ? normalizeCap(policy.dailyCutoffCredits) : null;
    const weeklyCutoff = configured ? normalizeCap(policy.weeklyCutoffCredits) : null;
    const dailyWarn = configured ? normalizeCap(policy.dailyWarningCredits) : null;
    const weeklyWarn = configured ? normalizeCap(policy.weeklyWarningCredits) : null;

    const needDay = dailyCutoff !== null || dailyWarn !== null;
    const needWeek = weeklyCutoff !== null || weeklyWarn !== null;
    const { day, week } = resolveVelocityWindows(at);
    const [dayUsed, weekUsed] = await Promise.all([
      needDay ? this.windowUsedCredits(orgId, day.start, day.end) : Promise.resolve(null),
      needWeek ? this.windowUsedCredits(orgId, week.start, week.end) : Promise.resolve(null),
    ]);

    const windows = {
      day: dailyCutoff !== null && dayUsed !== null && dayUsed >= dailyCutoff,
      week: weeklyCutoff !== null && weekUsed !== null && weekUsed >= weeklyCutoff,
    };
    const warnings: CreditCapWarningDTO[] = [];
    if (dailyWarn !== null && dayUsed !== null && dayUsed >= dailyWarn) {
      warnings.push({
        kind: 'DAILY_WARNING',
        window: 'DAY',
        used: dayUsed.toString(),
        limit: dailyWarn.toString(),
      });
    }
    if (weeklyWarn !== null && weekUsed !== null && weekUsed >= weeklyWarn) {
      warnings.push({
        kind: 'WEEKLY_WARNING',
        window: 'WEEK',
        used: weekUsed.toString(),
        limit: weeklyWarn.toString(),
      });
    }
    const effectiveLimitMicro = effectiveLimitCredits * MICRO_CREDITS_PER_CREDIT;
    const periodBreached = configured && allowance !== null && spentMicro + heldMicro >= effectiveLimitMicro;
    const canProceed = !periodBreached && !windows.day && !windows.week;
    const allotment = periodAllotment(policy, balance);
    if (configured && allotment > 0n) {
      for (const pct of policy.thresholdPercents) {
        if (spentCredits * 100n >= BigInt(pct) * allotment) {
          warnings.push({
            kind: 'PERIOD_THRESHOLD',
            window: 'PERIOD',
            used: spentCredits.toString(),
            limit: allotment.toString(),
          });
        }
      }
    }

    return {
      configured,
      canProceed,
      blockedBy: canProceed ? null : 'CREDITS',
      boundWindow: canProceed ? null : pickBoundWindow({ day: windows.day, week: windows.week, period: periodBreached }),
      softCapExceeded: warnings.length > 0,
      warnings,
      billingMode: policy.billingMode,
      allotmentCredits: allotment,
      grantedCredits,
      spentCredits,
      remainingCredits,
      overageCapCredits: policy.billingMode === BillingModeENUM.POSTPAID ? policy.overageCapCredits : null,
      effectiveLimitCredits,
      periodLimitReached: configured && allowance !== null && spentMicro >= effectiveLimitMicro,
    };
  }
}
