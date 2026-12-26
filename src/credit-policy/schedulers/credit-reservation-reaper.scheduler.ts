import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { withCronLease } from '../../shared/cron-leader.helper.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { CreditReservationService } from '../services/credit-reservation.service.js';

const JOB_NAME = 'credit-reservation-reaper';
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
// TOK-BUG-040: the lease is renewed while the sweep runs and RELEASED when it
// finishes (withCronLease), so it no longer has to be sized against the interval
// — the old "fraction of the interval" rule meant any sweep exceeding that
// fraction lost mutual exclusion mid-run. This value only bounds how long a
// CRASHED pod's lease blocks its successor.
const LEASE_TTL_MS = 60_000;

/**
 * TOK-BUG-002: wires CreditReservationService.reconcileExpired() to a
 * leader-elected interval — the credit-side analogue of
 * BudgetReservationReaperScheduler. Without it, a hold left 'held' by a caller
 * (svc) crash between reserve() and release/consume is never released,
 * permanently shrinking the org's usable credit for the rest of the billing period.
 *
 * Uses SchedulerRegistry.addInterval from onModuleInit (not a static @Cron/@Interval
 * decorator) so CREDIT_RESERVATION_REAPER_INTERVAL_MS is read AFTER ConfigModule
 * has loaded env — a decorator argument is evaluated at import time, before
 * ConfigModule.forRoot() runs, so a dotenv override would be silently ignored.
 * Registering through SchedulerRegistry also lets ScheduleModule clear the interval
 * on app.close().
 */
@Injectable()
export class CreditReservationReaperScheduler implements OnModuleInit {
  private readonly logger = new Logger(CreditReservationReaperScheduler.name);
  private intervalMs = DEFAULT_INTERVAL_MS;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly reservations: CreditReservationService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  onModuleInit(): void {
    this.intervalMs = parsePositiveIntEnv('CREDIT_RESERVATION_REAPER_INTERVAL_MS', DEFAULT_INTERVAL_MS);
    const timer = setInterval(() => {
      this.run().catch((err: unknown) => {
        this.logger.error(`token_svc.credit.reservation_reaper.run failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.intervalMs);
    // unref() so this timer never keeps the process alive on its own; ScheduleModule's
    // SchedulerOrchestrator clears it on shutdown once shutdown hooks are enabled.
    timer.unref();
    this.schedulerRegistry.addInterval(JOB_NAME, timer);
    this.logger.log(`token_svc.credit.reservation_reaper scheduled intervalMs=${this.intervalMs}`);
  }

  /**
   * Runs one leader-gated sweep. Exposed (not private) so tests can invoke it directly.
   *
   * Counts rows reclaimed to `expired` (TOK-BUG-012) — deliberately NOT "released",
   * which now means only a deliberate caller-side abort.
   */
  async run(): Promise<{ expired: number }> {
    const lease = await withCronLease(
      this.redis,
      JOB_NAME,
      () => runAsAdmin(() => this.reservations.reconcileExpired()),
      { ttlMs: LEASE_TTL_MS, logger: this.logger },
    );
    if (!lease.acquired) {
      this.logger.log('token_svc.credit.reservation_reaper leader=false skip');
      return { expired: 0 };
    }
    if (lease.result > 0) {
      this.logger.log(`token_svc.credit.reservation_reaper expired=${lease.result}`);
    }
    return { expired: lease.result };
  }
}
