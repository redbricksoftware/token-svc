import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { CatalogService, UnpricedModelError } from '../../catalog/services/catalog.service.js';
import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../../credit/shared/credit.helpers.js';
import { creditsChargedMicro as rateCardCreditsChargedMicro } from '../../credit/services/credit-conversion.service.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { EvaluateCreditThresholdsJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { getAllPeriodStarts, PeriodType } from '../../shared/period.helpers.js';
import { FUTURE_SKEW_MS, PAST_SKEW_MS } from '../../shared/time.helpers.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { PostUsageDto } from '../dto/post-usage.dto.js';
import { CostService } from './cost.service.js';
import { MICROS_PER_CENT, microCentsToCentsCeil, type NonTokenUnits } from '../../shared/money.helpers.js';
import { CreditReservationService, type CreditConsumeResult } from '../../credit-policy/services/credit-reservation.service.js';
import { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import { decodeUsageCursor, encodeUsageCursor } from './usage-cursor.js';

/**
 * Billing-intent context for the Flux Credit Core freeze (Task 9b). Deliberately
 * separate from PostUsageDto: billing intent must come ONLY through this
 * explicit, service-level parameter, never through the DTO body. The org-scoped
 * POST /v1/usage path (usage.controller.ts) calls record(orgId, dto) with no
 * third argument, so it structurally cannot bill Flux Credits or waive a charge
 * — only the admin-authenticated path (admin-usage.controller.ts) can supply
 * creditCtx, and only after class-validator has validated PostAdminUsageDTO.
 *
 * Presence of creditCtx therefore also doubles as the path discriminator for
 * the occurredAt past-skew bound (PAST_SKEW_MS): the org path (creditCtx
 * undefined) is past-bounded; the admin path (creditCtx present, even `{}`)
 * keeps backfill freedom for late reconciliation and point-in-time pricing.
 */
export interface UsageCreditContext {
  billable?: boolean;
  waivedReason?: string;
}

/**
 * Defense-in-depth ceiling on token fields before BigInt conversion.
 * 1e12 is well below the Postgres numeric(20,0) / bigint column overflow
 * threshold (~9.2e18) and well above any realistic per-call token count
 * (largest context windows today are in the single-digit millions).
 * A matching DTO @Max decorator lands in Wave 5 for HTTP-layer enforcement;
 * this guard protects the service-layer path regardless of how record() is called.
 */
const MAX_TOKENS_PER_EVENT = 1_000_000_000_000n; // 1e12

/** ~11.5 days of audio — far beyond any real STT clip; defense-in-depth ceiling. */
const MAX_DURATION_SEC = 1_000_000;
/** 1e9 characters — far beyond any real TTS request; defense-in-depth ceiling. */
const MAX_CHARACTER_COUNT = 1_000_000_000n;

/**
 * TOKSVC-BUG-034: BigInt() throws (RangeError on '1.5', SyntaxError on 'abc')
 * on any non-integer value BEFORE the service's own MAX_* bounds guards run —
 * surfacing an opaque 500 instead of a field-named 400. This wrapper maps a bad
 * numeric field to a BadRequestException. Defense-in-depth: HTTP callers are
 * already DTO-validated (@IsNumberString), but record() explicitly positions
 * itself as safe "regardless of how it is called", so direct service callers
 * that pass a fractional/garbage value get a 400 rather than a 500.
 */
function toBigIntField(value: string | number | bigint, field: string): bigint {
  try {
    return BigInt(value);
  } catch {
    throw new BadRequestException(`${field} must be an integer`);
  }
}

/**
 * TOKSVC-BUG-025/026: coerce a caller-supplied list limit into a clamped
 * integer, throwing a 400 (not a 500 via `.take(NaN + 1)`) on a non-finite
 * value. `Number('abc')` yields NaN and `NaN ?? 100` stays NaN (?? only guards
 * null/undefined), so the finite check is required.
 */
function parseListLimit(raw: number | undefined): number {
  if (raw == null) return 100;
  if (!Number.isFinite(raw)) throw new BadRequestException('limit must be a finite number');
  return Math.min(Math.max(Math.trunc(raw), 1), 500);
}

/**
 * TOKSVC-BUG-025: parse a caller-supplied boundary date, throwing a 400 on an
 * unparseable value rather than handing an Invalid Date to the pg driver (which
 * serialization-errors into a 500).
 */
function parseBoundaryDate(raw: string | undefined, field: string): Date | undefined {
  if (raw == null) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${field} must be a valid ISO-8601 date`);
  return d;
}

/**
 * Roulette L1 (2026-07-10): classify a caught error as THE idempotency-key
 * unique violation (usage_events_idem_idx), not merely any SQLSTATE 23505 —
 * a future second unique constraint on usage_events must not have its
 * violations silently reinterpreted as idempotent replays. The pg driver
 * always names the violated constraint; TypeORM's QueryFailedError copies the
 * driver fields onto itself, but check driverError too in case that ever stops.
 */
export function isUsageIdemViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; constraint?: unknown; driverError?: { constraint?: unknown } };
  if (e.code !== '23505') return false;
  return (e.constraint ?? e.driverError?.constraint) === 'usage_events_idem_idx';
}

/** Stable body code so callers (runner) can branch on a hard-cap rejection. */
@Injectable()
export class UsageService {
  private readonly logger = new Logger(UsageService.name);

  constructor(
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(UsageEvent) private readonly events: Repository<UsageEvent>,
    private readonly catalog: CatalogService,
    private readonly cost: CostService,
    private readonly ds: DataSource,
    private readonly creditBalanceCache: CreditBalanceCacheService,
    private readonly config: ConfigService,
    @InjectQueue(QUEUE_NAME) private readonly jobs: Queue,
    private readonly creditReservations: CreditReservationService,
    private readonly creditPricing: CreditPricingService,
    private readonly rateCards: CreditRateCardService,
  ) {}

  /**
   * @param holds (opt-in) the caller's OWN reservation, consumed atomically in
   *   this record txn so its own in-flight hold is netted out instead of being
   *   counted alongside the charge it was reserving for. Reachable from the HTTP
   *   surfaces (TOK-BUG-039).
   *
   *   - creditReservationId (TOK-BUG-038): stops the hold counting against the
   *     credit allotment the moment the spend it covered is recorded. Without
   *     it, `spentMicro + heldMicro` counts the same spend TWICE from the instant
   *     the event lands until svc separately calls POST /credit/consume, and
   *     every concurrent reserve for that org is gated against the inflated sum
   *     — an org near its allotment could be refused admission by its own
   *     just-charged run.
   *
   *   Kept as a named bag rather than a positional string: its cents twin
   *   `budgetReservationId` went with the cents dimension (FLUX-UX-1 C3), and a
   *   bag leaves room for the next ledger without re-reading every call site.
   *
   * @returns `creditHoldStatus` — consumeIn's verdict on the named hold, ONLY
   *   when a hold was named AND this call actually committed a consume attempt.
   *   Undefined when no hold was named, on an idempotent replay (a replay
   *   consumes nothing), and on the concurrent-23505 recovery below (that
   *   transaction rolled back, taking its consume with it, so the status it
   *   observed is not a fact about the persisted state). Roulette 1-1: without
   *   this, TOK-BUG-012's `expired` — the caller's ONLY signal that the reaper
   *   reclaimed its hold mid-run, so the capacity may already be re-reserved and
   *   this charge may be over-cap — died here, which is why svc's client
   *   documents a separate double-counting /credit/consume round-trip as the
   *   only way to see it.
   */
  async record(
    orgId: string,
    dto: PostUsageDto,
    creditCtx?: UsageCreditContext,
    holds?: { creditReservationId?: string },
  ): Promise<{ event: UsageEvent | null; rollups: UsageRollup[]; replayed: boolean; skipped?: boolean; creditHoldStatus?: CreditConsumeResult['status'] }> {
    if (this.config.get<string>('METERING_ENABLED') === 'false') {
      return { event: null, rollups: [], replayed: false, skipped: true };
    }
    const org = await this.orgRepo.findOne({ where: { id: orgId } });
    if (!org) throw new NotFoundException();
    if (!org.isActive) throw new ForbiddenException('Organization is inactive');

    const occurredAt = new Date(dto.occurredAt);
    // TOKSVC-BUG-025 (roulette 1-5): an Invalid Date has getTime() === NaN, and
    // BOTH skew comparisons below are false against NaN — so an unparseable
    // occurredAt used to pass validation and reach the pg parameter serializer
    // as an opaque 500. HTTP callers are covered by @IsDateString; this is the
    // same belt-and-suspenders posture the numeric fields already take (see
    // toBigIntField) for record()'s direct service callers. Message shape
    // matches parseBoundaryDate's.
    if (Number.isNaN(occurredAt.getTime())) {
      throw new BadRequestException('occurredAt must be a valid ISO-8601 date');
    }
    if (occurredAt.getTime() > Date.now() + FUTURE_SKEW_MS) {
      throw new BadRequestException('occurredAt too far in the future');
    }
    // Roulette M1 (2026-07-10): the org-scoped self-reporting path must not
    // accept arbitrarily backdated events — getAllPeriodStarts(occurredAt)
    // decides which rollups get charged AND cutoff-gated, so a backdated event
    // lands in an old, under-cutoff period and routes around the current
    // period's budget hard-cutoff. Admin path (creditCtx present) is exempt —
    // see the UsageCreditContext doc comment and PAST_SKEW_MS in time.helpers.
    if (creditCtx === undefined && occurredAt.getTime() < Date.now() - PAST_SKEW_MS) {
      throw new BadRequestException('occurredAt too far in the past');
    }

    // Defense-in-depth ceiling on metadata JSON size. Each usage POST can attach
    // an arbitrary JSON blob; without a bound this can bloat usage_events and the
    // TOAST segment. 4 KB covers all known real uses (flowRunId UUID + a handful of
    // diagnostic fields).
    const MAX_METADATA_BYTES = 4096;
    if (dto.metadata != null) {
      const serialized = JSON.stringify(dto.metadata);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_METADATA_BYTES) {
        throw new BadRequestException(`metadata exceeds ${MAX_METADATA_BYTES} byte limit`);
      }
    }

    const tokens = {
      inputTokens: toBigIntField(dto.inputTokens, 'inputTokens'),
      outputTokens: toBigIntField(dto.outputTokens, 'outputTokens'),
      cacheWriteTokens: dto.cacheWriteTokens != null ? toBigIntField(dto.cacheWriteTokens, 'cacheWriteTokens') : 0n,
      cacheReadTokens: dto.cacheReadTokens != null ? toBigIntField(dto.cacheReadTokens, 'cacheReadTokens') : 0n,
    };
    // Service-side bounds: reject negative or absurdly large token counts before
    // they reach the DB. Belt-and-suspenders on top of the DTO decorators
    // (@IsNumberString({no_symbols:true}) already rejects a leading '-' at the
    // HTTP layer; @Max lands in Wave 5).
    for (const [field, value] of Object.entries(tokens)) {
      // Roulette 1-4: toBigIntField happily returns -5n, and a negative count
      // then either clamps cost silently to 0 or 500s inside the KF_TIER credit
      // math — so the four token fields get the same non-negative floor their
      // characterCount/durationSec siblings below already have.
      if (value < 0n) {
        throw new BadRequestException(`${field} must be non-negative`);
      }
      if (value > MAX_TOKENS_PER_EVENT) {
        throw new BadRequestException(`${field} exceeds maximum allowed value of ${MAX_TOKENS_PER_EVENT.toString()}`);
      }
    }
    // Non-token billable units (STT per audio-second, TTS per character). Both
    // optional; absent for ordinary token-billed models. Bounded defensively
    // before they reach the bigint cost math.
    let units: NonTokenUnits | undefined;
    if (dto.durationSec != null || dto.characterCount != null) {
      units = {};
      if (dto.durationSec != null) {
        const d = Number(dto.durationSec);
        if (!Number.isFinite(d) || d < 0) {
          throw new BadRequestException('durationSec must be a non-negative number');
        }
        if (d > MAX_DURATION_SEC) {
          throw new BadRequestException(`durationSec exceeds maximum allowed value of ${MAX_DURATION_SEC}`);
        }
        units.durationSec = d;
      }
      if (dto.characterCount != null) {
        const c = toBigIntField(dto.characterCount, 'characterCount');
        if (c < 0n) {
          throw new BadRequestException('characterCount must be non-negative');
        }
        if (c > MAX_CHARACTER_COUNT) {
          throw new BadRequestException(`characterCount exceeds maximum allowed value of ${MAX_CHARACTER_COUNT.toString()}`);
        }
        units.characterCount = c;
      }
    }

    const { model, price } = await this.catalog.resolvePriceAt(dto.llm, dto.model, occurredAt).catch((err: unknown) => {
      if (!(err instanceof UnpricedModelError)) throw err;
      return { model: err.model, price: null };
    });
    const costMicroCents = price && this.cost.microCents(price, tokens, units);
    const costCents = costMicroCents === null ? null : microCentsToCentsCeil(costMicroCents);
    const periods = getAllPeriodStarts(occurredAt);

    let creditsChargedMicro = 0n;
    let creditRateCardId: string | null = null;
    let billable = true;
    let waivedReason: string | null = null;

    if (creditCtx?.billable === false) {
      billable = false;
      waivedReason = creditCtx.waivedReason ?? 'WAIVED';
    } else {
      const rateCard = await this.rateCards.resolvePublished({
        slug: dto.rateCardSlug,
        llmSlug: dto.llm,
        modelSlug: dto.model,
      });
      if (dto.rateCardSlug && !rateCard) {
        throw new BadRequestException(`published credit rate card '${dto.rateCardSlug}' not found`);
      }
      if (rateCard) {
        creditsChargedMicro = rateCardCreditsChargedMicro(tokens, rateCard);
        creditRateCardId = rateCard.id;
      } else if (costCents !== null) {
        const peg = await this.creditPricing.resolveAtOrNull(occurredAt);
        if (peg !== null && peg > 0n) {
          creditsChargedMicro = roundDiv(costCents * MICROS_PER_CENT * MICRO_CREDITS_PER_CREDIT, peg);
        }
      }
    }

    // token-svc-08-F1: concurrent requests with the same idempotency key can both
    // pass the check-then-act findOne (neither row committed yet), then race on the
    // INSERT. The loser's transaction hits the PG unique-violation (code 23505) on
    // usage_events_idem_idx. Catch it outside the transaction, re-read the now-committed
    // row, and return it as a replay — which is exactly what sequential idempotency does.
    let result: { event: UsageEvent; rollups: UsageRollup[]; replayed: boolean; creditHoldStatus?: CreditConsumeResult['status'] };
    try {
      result = await this.ds.transaction(async (em) => {
        if (dto.idempotencyKey) {
          const existing = await em.getRepository(UsageEvent).findOne({
            where: { orgId, idempotencyKey: dto.idempotencyKey },
          });
          if (existing) {
            const replayPeriods = getAllPeriodStarts(existing.occurredAt);
            // Scope to source_type='llm' only — connector_api rows for the same
            // period exist but carry no cost and must not pollute the balance response.
            const replayWhere = (Object.keys(replayPeriods) as PeriodType[]).map((p) => ({
              orgId,
              periodType: p,
              periodStart: replayPeriods[p],
              sourceType: 'llm' as const,
            }));
            const rollups = await em.getRepository(UsageRollup).find({ where: replayWhere });
            // A replay is NOT a new charge — return the original event without re-gating.
            return { event: existing, rollups, replayed: true };
          }
        }

        // TOK-BUG-038: consuming the credit hold HERE is what makes "spend
        // recorded" and "hold released" one atomic fact — so no window exists in
        // which the org's own charge is counted as both spent and still held.
        //
        // Roulette 1-1: the verdict rides OUT on the transaction's return value
        // rather than a closure variable, so a rolled-back attempt (the 23505
        // race below) cannot report a consume that did not survive.
        let creditHoldStatus: CreditConsumeResult['status'] | undefined;
        let admittedAt: Date | null = null;
        if (holds?.creditReservationId && creditCtx !== undefined) {
          const consumed = await this.creditReservations.consumeIn(em, orgId, holds.creditReservationId);
          creditHoldStatus = consumed.status;
          admittedAt = consumed.admittedAt ?? null;
        }

        const periodEntries: Array<[PeriodType, Date]> = [
          ['day', periods.day],
          ['week', periods.week],
          ['month', periods.month],
          ['year', periods.year],
        ];

        let billingOrgId = orgId;
        if (typeof em.query === 'function') {
          try {
            const orgRows = (await em.query(`SELECT billing_org_id FROM organizations WHERE id = $1`, [orgId])) as
              | Array<{ billing_org_id?: string }>
              | undefined;
            if (Array.isArray(orgRows) && orgRows[0]?.billing_org_id) {
              billingOrgId = orgRows[0].billing_org_id;
            }
          } catch {
            billingOrgId = orgId;
          }
        }

        const event = await em.getRepository(UsageEvent).save(
          em.getRepository(UsageEvent).create({
            orgId,
            billingOrgId,
            occurredAt,
            admittedAt,
            name: dto.name,
            description: dto.description ?? null,
            modelId: model?.id ?? null,
            uncataloguedLlm: model ? null : dto.llm,
            uncataloguedModel: model ? null : dto.model,
            modelPriceId: price?.id ?? null,
            ...tokens,
            costCents,
            costMicroCents,
            idempotencyKey: dto.idempotencyKey ?? null,
            metadata: dto.metadata ?? null,
            creditsChargedMicro,
            creditRateCardId,
            billable,
            waivedReason,
          }),
        );

        // FLUX-UX-1 C3: unconditional accumulate. The per-period cents hard
        // cutoff that used to gate this INSERT (and its reserved_cents term) went
        // with the cents dimension; enforcement now lives entirely in the credit
        // ledger, ahead of the run rather than at record time.
        // Batch all 4 period-rollup upserts (day/week/month/year) into one SQL round-trip.
        const rollupParams: unknown[] = [orgId, (costCents ?? 0n).toString(), creditsChargedMicro.toString()];
        const rollupValuesSql = periodEntries
          .map(([periodType, periodStart], idx) => {
            const pType = idx * 2 + 4;
            const pStart = idx * 2 + 5;
            rollupParams.push(periodType, periodStart);
            return `($1, $${pType}, $${pStart}, 'llm', $2, 1, $3, now())`;
          })
          .join(', ');
        await em.query(
          `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count, credits_charged_micro, updated_at)
           VALUES ${rollupValuesSql}
           ON CONFLICT (org_id, period_type, period_start, source_type)
           DO UPDATE SET total_cost_cents = usage_rollups.total_cost_cents + EXCLUDED.total_cost_cents,
                         event_count = usage_rollups.event_count + 1,
                         credits_charged_micro = usage_rollups.credits_charged_micro + EXCLUDED.credits_charged_micro,
                         updated_at = now()`,
          rollupParams,
        );
        // USAGE-1 + USAGE-2: scope to the 4 current periods and source_type='llm' only.
        // This avoids both the unbounded all-time scan and the connector_api collision
        // that would otherwise return a zero-cost row for the same (org, period, periodStart).
        const rollupWhere = periodEntries.map(([periodType, periodStart]) => ({
          orgId,
          periodType,
          periodStart,
          sourceType: 'llm' as const,
        }));
        const rollups = await em.getRepository(UsageRollup).find({ where: rollupWhere });
        return { event, rollups, replayed: false, creditHoldStatus };
      }); // end ds.transaction
    } catch (err) {
      // Handle concurrent idempotency-key race: PG throws a unique-violation (23505)
      // on usage_events_idem_idx when two in-flight requests carry the same key.
      // The loser's transaction was rolled back — no double-charge. Re-read the
      // winner's committed row and return it as a replay (token-svc-08-F1).
      if (dto.idempotencyKey && isUsageIdemViolation(err)) {
        const committed = await this.events.findOne({ where: { orgId, idempotencyKey: dto.idempotencyKey } });
        if (committed) {
          const replayPeriods = getAllPeriodStarts(committed.occurredAt);
          const replayWhere = (Object.keys(replayPeriods) as PeriodType[]).map((p) => ({
            orgId,
            periodType: p,
            periodStart: replayPeriods[p],
            sourceType: 'llm' as const,
          }));
          const rollups = await this.events.manager.getRepository(UsageRollup).find({ where: replayWhere });
          result = { event: committed, rollups, replayed: true };
        } else {
          // Uniqueness violation but event is gone (extremely unlikely; re-throw original).
          throw err;
        }
      } else {
        throw err;
      }
    }
    // Roulette 1-1 / TOK-BUG-012: the reaper had already reclaimed this hold, so
    // the capacity it was guarding was handed back and may already have been
    // re-reserved — the charge that just committed can therefore be over-cap.
    // Logged AFTER the transaction so only a charge that actually landed raises
    // it, and warn (not error) because the ledger is still correct: the spend is
    // recorded, it is admission that was bypassed. Ids only, no secrets.
    if (result.creditHoldStatus === 'expired') {
      this.logger.warn(`credit hold ${holds?.creditReservationId ?? '<unknown>'} for org ${orgId} was already reaped before this charge landed (TOK-BUG-012) — capacity may have been re-reserved, so usage event ${result.event.id} may be over-cap`);
    }
    if (!result.replayed) {
      // USAGE-8: Redis cache drift is an alertable condition — the hourly
      // reconciler is the heal path, but a Redis failure means balances are stale
      // until it runs. Raised from warn to error so on-call picks it up.
      // (Its cents twin, `balanceCache.incrBy`, went with the cents dimension.)
      // Flux Credit Core Task 7: crspent — fire-and-forget, log-on-fail, keyed by
      // the same periods. Increments
      // unconditionally (including the zero-credit waived/BYO case) so the
      // cache and the DB-authoritative sum CreditReconcilerService compares it
      // against never structurally diverge in shape, only in value pending
      // the next hourly heal.
      this.creditBalanceCache.incrBy(orgId, periods, result.event.creditsChargedMicro).catch((err) => this.logger.error(`Redis crspent incrBy failed (credit cache drift until reconciler heals): ${err}`));
      // Flux D Task 15: percent-of-allotment credit threshold evaluation — the
      // only threshold pass left now that the cents EVALUATE_THRESHOLDS enqueue
      // has gone. Self-healing: CreditThresholdEvaluatorService recomputes spend
      // from period sums each run, so a dropped enqueue only delays the next
      // successful one from catching up; it must not fail the billing write,
      // nor hold it up: BullMQ's connection waits for Redis without a limit, so
      // awaiting this would hang every charge during a Redis outage.
      this.jobs.add(JOB_NAMES.EVALUATE_CREDIT_THRESHOLDS, { orgId } satisfies EvaluateCreditThresholdsJob, { removeOnComplete: 1000, removeOnFail: 1000 }).catch((err) => this.logger.warn(`evaluate-credit-thresholds enqueue failed: ${String(err)}`));
    }
    return result;
  }

  async listForOrg(orgId: string, opts: { from?: string; to?: string; cursor?: string; limit?: number } = {}): Promise<{ items: UsageEvent[]; nextCursor: string | null }> {
    // TOKSVC-BUG-025/026: validate caller-supplied paging/date params up front so
    // malformed input (?limit=abc, ?from=garbage) returns a 400 instead of a 500
    // from `.take(NaN + 1)` or an Invalid Date reaching the pg param serializer.
    const limit = parseListLimit(opts.limit);
    const from = parseBoundaryDate(opts.from, 'from');
    const to = parseBoundaryDate(opts.to, 'to');
    // Half-open interval [from, to) — `to` is EXCLUSIVE, matching the documented
    // semantics of the admin rollups/breakdown routes ("ISO-8601 upper bound
    // (exclusive)") so a client can reuse the same boundary value across
    // endpoints without double-counting the boundary row (roulette L4, 2026-07-10).
    // Serializer-drift fix: serializeUsageEvent (serialize.ts) resolves its
    // llm/model/currency display fields off e.model, e.model.llm, and
    // e.organization — eager-load all three here so it never sees them
    // unpopulated.
    const qb = this.events.createQueryBuilder('e').leftJoinAndSelect('e.model', 'model').leftJoinAndSelect('model.llm', 'llm').leftJoinAndSelect('e.organization', 'organization').where('e.orgId = :orgId', { orgId });
    if (from) qb.andWhere('e.occurredAt >= :from', { from });
    if (to) qb.andWhere('e.occurredAt < :to', { to });
    if (opts.cursor) {
      const decoded = decodeUsageCursor(opts.cursor, orgId);
      qb.andWhere('(e.occurredAt, e.id) < (:cAt, :cId)', {
        cAt: new Date(decoded.occurredAt),
        cId: decoded.id,
      });
    }
    qb.orderBy('e.occurredAt', 'DESC')
      .addOrderBy('e.id', 'DESC')
      .take(limit + 1);
    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? encodeUsageCursor({ orgId, occurredAt: last.occurredAt.toISOString(), id: last.id }) : null;
    return { items, nextCursor };
  }
}
