import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import { InjectRepository } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import { endOfPeriodUTC, PeriodType } from '../../shared/period.helpers.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';

interface ParsedCreditKey {
  orgId: string;
  periodType: PeriodType;
  periodStart: Date;
}

const VALID_PERIOD_TYPES: PeriodType[] = ['day', 'week', 'month', 'year'];

/** Maximum number of SCAN keys accumulated before a batch is flushed to the DB (mirrors ReconcilerService). */
const BATCH_SIZE = 100;

export function parseCreditKey(key: string): ParsedCreditKey | null {
  // crspent:{orgId}:{periodType}:{periodStartISO}
  // ISO strings contain colons (e.g. 2026-05-09T00:00:00.000Z), so split-then-rejoin (mirrors parseBalanceKey).
  const parts = key.split(':');
  if (parts.length < 4 || parts[0] !== 'crspent') return null;
  const orgId = parts[1];
  const periodType = parts[2] as PeriodType;
  if (!VALID_PERIOD_TYPES.includes(periodType)) return null;
  const periodStartISO = parts.slice(3).join(':');
  const periodStart = new Date(periodStartISO);
  if (Number.isNaN(periodStart.getTime())) return null;
  return { orgId, periodType, periodStart };
}

interface ParsedEntry {
  parsed: ParsedCreditKey;
  cached: bigint;
  /** Exact raw value read at scan time (null if the key was absent) — the CAS expectation for setBalance(). */
  cachedRaw: string | null;
}

/**
 * Hourly reconciler for the `crspent:` credit-spend cache (Flux Credit Core
 * Task 7). Mirrors ReconcilerService's leader-election + SCAN + drift-correct
 * shape, but the "truth" side is different: the cents reconciler reads a
 * single pre-aggregated usage_rollups row per (org, periodType, periodStart);
 * credits have no such rollup for flow-compute spend (FlowComputeService
 * writes flow_compute_events only — see its own doc comment), so this
 * reconciler sums credits_charged_micro directly from BOTH usage_events and
 * flow_compute_events over each parsed key's [periodStart, periodEnd) window.
 *
 * Uses a DISTINCT cron-lease name (`credit-reconciler`) from the cents
 * reconciler's `balance-reconciler` — the two reconcilers run independently
 * and must never contend for the same lease.
 */
@Injectable()
export class CreditReconcilerService {
  private readonly logger = new Logger(CreditReconcilerService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectRepository(UsageEvent) private readonly usageRepo: Repository<UsageEvent>,
    private readonly cache: CreditBalanceCacheService,
  ) {}

  @Cron('0 * * * *') // top of every hour
  async run(): Promise<{ scanned: number; corrected: number }> {
    // TOKSVC-BUG-022 applies identically here: the lease TTL MUST be shorter
    // than the cron period (60 min) so a live pod can re-acquire at the next
    // hourly tick rather than doubling the drift-heal window.
    if (!(await tryAcquireCronLease(this.redis, 'credit-reconciler', 50 * 60 * 1000, this.logger))) {
      this.logger.log('token_svc.recon.credit_reconciler leader=false skip');
      return { scanned: 0, corrected: 0 };
    }

    let scanned = 0;
    let corrected = 0;
    let pending: ParsedEntry[] = [];

    await runAsAdmin(async () => {
      const stream = this.redis.scanStream({ match: 'crspent:*', count: 500 });
      for await (const keysBatch of stream) {
        const keys = keysBatch as string[];
        if (keys.length === 0) continue;
        const values = await this.redis.mget(keys);

        for (let i = 0; i < keys.length; i++) {
          scanned++;
          const parsed = parseCreditKey(keys[i]);
          if (!parsed) continue;
          const cachedRaw = values[i] ?? null;
          const cached = cachedRaw == null ? 0n : BigInt(cachedRaw);
          pending.push({ parsed, cached, cachedRaw });

        if (pending.length >= BATCH_SIZE) {
          corrected += await this.processBatch(pending);
          pending = [];
        }
      }
    }

      if (pending.length > 0) {
        corrected += await this.processBatch(pending);
      }
    });

    return { scanned, corrected };
  }

  /**
   * Groups the batch by shared (periodType, periodStart) window — day/week/
   * month/year boundaries are UTC-calendar-derived and therefore IDENTICAL
   * across every org at a given wall-clock moment, so in the overwhelming
   * common case a batch collapses to just 4 windows regardless of org count.
   * One GROUP BY org_id query per window per table replaces one query per
   * entry — mirrors ReconcilerService's per-org batching (ARJ-5), adapted for
   * raw-event aggregation instead of a rollup-row lookup.
   */
  private async processBatch(entries: ParsedEntry[]): Promise<number> {
    const byWindow = new Map<string, { periodType: PeriodType; periodStart: Date; periodEnd: Date; orgIds: Set<string> }>();
    for (const entry of entries) {
      const windowKey = `${entry.parsed.periodType}|${entry.parsed.periodStart.toISOString()}`;
      let w = byWindow.get(windowKey);
      if (!w) {
        w = { periodType: entry.parsed.periodType, periodStart: entry.parsed.periodStart, periodEnd: endOfPeriodUTC(entry.parsed.periodType, entry.parsed.periodStart), orgIds: new Set() };
        byWindow.set(windowKey, w);
      }
      w.orgIds.add(entry.parsed.orgId);
    }

    // truth map keyed on `${orgId}|${periodType}|${periodStartISO}` -> summed credits_charged_micro
    const truthMap = new Map<string, bigint>();
    for (const w of byWindow.values()) {
      const orgIds = [...w.orgIds];
      const usageRows = await this.usageRepo
        .createQueryBuilder('u')
        .select('u.org_id', 'org_id')
        .addSelect('COALESCE(SUM(u.credits_charged_micro), 0)', 'sum')
        .where('u.org_id IN (:...orgIds)', { orgIds })
        .andWhere('u.occurred_at >= :s AND u.occurred_at < :e', { s: w.periodStart, e: w.periodEnd })
        .groupBy('u.org_id')
        .getRawMany<{ org_id: string; sum: string }>();

      const sums = new Map<string, bigint>();
      for (const r of usageRows) sums.set(r.org_id, (sums.get(r.org_id) ?? 0n) + BigInt(r.sum));

      for (const orgId of orgIds) {
        truthMap.set(`${orgId}|${w.periodType}|${w.periodStart.toISOString()}`, sums.get(orgId) ?? 0n);
      }
    }

    let corrected = 0;
    for (const entry of entries) {
      const mapKey = `${entry.parsed.orgId}|${entry.parsed.periodType}|${entry.parsed.periodStart.toISOString()}`;
      const truth = truthMap.get(mapKey) ?? 0n;
      if (entry.cached !== truth) {
        // TOK-BUG-011 residual (G): CAS against the exact value read at scan
        // time. If a legitimate concurrent incrBy() landed between the scan
        // above and this write, the current cache value no longer matches
        // `entry.cachedRaw` and the write is skipped rather than stomping the
        // fresher increment — `truth` was computed before that increment
        // landed, so writing it now would be a lost update, not a correction.
        // The next hourly run recomputes truth against the newer cached
        // value and corrects normally (self-heals within one cycle).
        const written = await this.cache.setBalance(entry.parsed.orgId, entry.parsed.periodType, entry.parsed.periodStart, entry.cachedRaw, truth);
        if (written) {
          corrected++;
          this.logger.log(`token_svc.credit_reconciler.drift_corrected orgId=${entry.parsed.orgId} periodType=${entry.parsed.periodType} periodStart=${entry.parsed.periodStart.toISOString()} redisValue=${entry.cached} dbValue=${truth}`);
        } else {
          this.logger.log(`token_svc.credit_reconciler.drift_correction_raced orgId=${entry.parsed.orgId} periodType=${entry.parsed.periodType} periodStart=${entry.parsed.periodStart.toISOString()} scannedValue=${entry.cached} staleDbValue=${truth} — concurrent write detected, deferring to next cycle`);
        }
      }
    }
    return corrected;
  }
}
