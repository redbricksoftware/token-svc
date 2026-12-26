import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { runAsAdmin, runWithOrg } from '../../db/rls/rls-context.js';
import { InjectRepository } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { PeriodCloseService } from '../services/period-close.service.js';

/**
 * Daily 00:45 UTC leader-elected cron that closes each org's ended credit
 * periods (Flux D Task 13) and provisions the current plan allotment.
 *
 * Covers every org with a credit policy OR any credit grant: a top-up bought
 * without a policy has to be drawn down too. `closeThrough` only touches periods
 * that have ended and are not closed, so running it every day is harmless.
 *
 * BILL-13 precedent: one bad org must not abort the entire run (try/catch per org).
 */
@Injectable()
export class PeriodCloseCron {
  private readonly logger = new Logger(PeriodCloseCron.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectRepository(OrgCreditPolicy) private readonly policyRepo: Repository<OrgCreditPolicy>,
    private readonly periodClose: PeriodCloseService,
  ) {}

  /**
   * @param todayOverride Inject a fixed "now" for deterministic testing of
   *   the period-boundary logic (TOKSVC-TEST-005 precedent). Never passed in
   *   production — @Cron always calls run() with no arguments.
   */
  @Cron('45 0 * * *') // daily 00:45 UTC
  async run(todayOverride?: Date): Promise<{ orgsClosed: number }> {
    // Leader election: only one pod should run the cron per day. TTL = 2 h
    // (mirrors billing-export-cron.ts) — well above the 24 h cron period, so
    // a restart storm won't cause a second replica to fire within the same day.
    if (!(await tryAcquireCronLease(this.redis, 'period-close-cron', 2 * 60 * 60 * 1000, this.logger))) {
      this.logger.log('token_svc.credit.period_close_cron leader=false skip');
      return { orgsClosed: 0 };
    }

    const now = todayOverride ?? new Date();
    const orgs: Array<{ org_id: string }> = await runAsAdmin(() =>
      this.policyRepo.query(`SELECT org_id FROM org_credit_policy UNION SELECT org_id FROM credit_grants`),
    );

    let closed = 0;
    let errors = 0;

    for (const { org_id: orgId } of orgs) {
      try {
        await runWithOrg(orgId, () => this.periodClose.closeThrough(orgId, now));
        closed++;
      } catch (err) {
        // BILL-13 precedent: one bad org does not abort the entire run.
        errors++;
        this.logger.error(`token_svc.credit.period_close_cron org=${orgId} error: ${String(err)}`);
      }
    }

    this.logger.log(`token_svc.credit.period_close_cron orgs=${orgs.length} closed=${closed} errors=${errors}`);
    return { orgsClosed: closed };
  }
}
