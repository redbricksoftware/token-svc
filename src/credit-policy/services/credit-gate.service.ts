import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditCapWindow.enum';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { floorToWholeCredits, MICRO_CREDITS_PER_CREDIT } from '../../credit/shared/credit.helpers.js';
import { hasVelocityCaps, normalizeCap, pickBoundWindow, resolveVelocityWindows, type VelocityCaps } from '../shared/velocity-window.helpers.js';
import { translateCreditDbError } from '../shared/creditDbError.helper.js';
import { allotmentMissing, CreditPolicyService, overageAllowance, periodAllotment } from './credit-policy.service.js';
import { termsInForce } from '../shared/terms-change.js';
import { PeriodCloseService } from './period-close.service.js';

export interface CreditVerdict {
  configured: boolean;
  canProceed: boolean;
  blockedBy: 'CREDITS' | null;
  boundWindow: CreditCapWindowENUM | null;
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

  private async windowUsedCredits(orgId: string, start: Date, end: Date): Promise<bigint> {
    const spent = await this.spentMicroBetween(orgId, start, end);
    const held = await this.windowHeldMicro(orgId, start, end);
    return floorToWholeCredits(spent + held);
  }

  private async evaluateVelocityWindows(orgId: string, caps: VelocityCaps, at: Date): Promise<{ day: boolean; week: boolean }> {
    const { day, week } = resolveVelocityWindows(at);
    const dailyCutoff = normalizeCap(caps.dailyCutoffCredits);
    const weeklyCutoff = normalizeCap(caps.weeklyCutoffCredits);
    const dayBreached = dailyCutoff !== null && (await this.windowUsedCredits(orgId, day.start, day.end)) >= dailyCutoff;
    const weekBreached = weeklyCutoff !== null && (await this.windowUsedCredits(orgId, week.start, week.end)) >= weeklyCutoff;
    return { day: dayBreached, week: weekBreached };
  }

  async creditVerdict(orgId: string, at: Date = new Date()): Promise<CreditVerdict> {
    try {
      return await this.creditVerdictInner(orgId, at);
    } catch (err) {
      translateCreditDbError(err, this.logger, 'gate.creditVerdict');
    }
  }

  private async creditVerdictInner(orgId: string, at: Date): Promise<CreditVerdict> {
    const policy = termsInForce(await this.policy.getForOrg(orgId), at);
    let balance = await this.ledger.periodBalance(orgId, at);
    if (allotmentMissing(policy, balance) && (await this.periodClose.ensureAllotment(orgId, at))) {
      balance = await this.ledger.periodBalance(orgId, at);
    }
    const { metering, grantedCredits, spentMicro, heldMicro } = balance;
    const spentCredits = floorToWholeCredits(spentMicro);
    const heldCredits = floorToWholeCredits(heldMicro);
    const remainingCredits = grantedCredits - spentCredits - heldCredits;

    const allowance = overageAllowance(policy, true);
    const effectiveLimitCredits = grantedCredits + (allowance ?? 0n);
    const configured = metering === CreditMeteringENUM.METERED;

    const windows = configured && hasVelocityCaps(policy) ? await this.evaluateVelocityWindows(orgId, policy, at) : { day: false, week: false };
    const effectiveLimitMicro = effectiveLimitCredits * MICRO_CREDITS_PER_CREDIT;
    const periodBreached = configured && allowance !== null && spentMicro + heldMicro >= effectiveLimitMicro;
    const canProceed = !periodBreached && !windows.day && !windows.week;

    return {
      configured,
      canProceed,
      blockedBy: canProceed ? null : 'CREDITS',
      boundWindow: canProceed ? null : pickBoundWindow({ day: windows.day, week: windows.week, period: periodBreached }),
      billingMode: policy.billingMode,
      allotmentCredits: periodAllotment(policy, balance),
      grantedCredits,
      spentCredits,
      remainingCredits,
      overageCapCredits: policy.billingMode === BillingModeENUM.POSTPAID ? policy.overageCapCredits : null,
      effectiveLimitCredits,
      periodLimitReached: configured && allowance !== null && spentMicro >= effectiveLimitMicro,
    };
  }
}
