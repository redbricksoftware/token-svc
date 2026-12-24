import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { DataSource, EntityManager, type Repository, type SelectQueryBuilder } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { PlanKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/planKey.enum';
import { SubscriptionStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/subscriptionStatus.enum';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { OrgSubscription } from '../../billing/entities/org-subscription.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { CreditPolicyService } from './credit-policy.service.js';
import { PeriodCloseService } from './period-close.service.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { CreditReservationService } from './credit-reservation.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

/**
 * TOK-BUG-002 — the load-bearing guard for the credit-side reservation. The
 * per-org pg_advisory_xact_lock serialisation is UNPROVABLE under a mocked
 * DataSource, so this drives genuinely-concurrent reserve() calls against a
 * near-cap PREPAID org on a real per-worker Postgres (mirrors
 * budget-reservation.service.int-spec.ts's concurrency proof).
 */
describe('CreditReservationService (int) — TOK-BUG-002 atomic credit reserve/release', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let ds: DataSource;
  let svc: CreditReservationService;
  let policy: CreditPolicyService;
  let orgRepo: Repository<Organization>;
  let grantRepo: Repository<CreditGrant>;
  let resRepo: Repository<CreditReservation>;
  let usageRepo: Repository<UsageEvent>;
  let orgSubRepo: Repository<OrgSubscription>;
  let modelId: string;
  let modelPriceId: string;
  let orgId: string;

  /**
   * CREDIT_RESERVATION_MAX_HOLD_MS is bound at CONSTRUCTION (one boot, one TTL),
   * so any test that wants a different TTL has to build a service under it
   * rather than mutating the env behind a live instance.
   */
  const newSvc = () => new CreditReservationService(ds, resRepo, policy, orgSubRepo, new PeriodCloseService(ds, policy, new CreditGrantService(grantRepo), { currentOrNull: () => Promise.resolve(null) } as never, orgSubRepo));

  beforeAll(async () => {
    infra = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
    await ds.initialize();
    await ds.runMigrations();

    orgRepo = ds.getRepository(Organization);
    grantRepo = ds.getRepository(CreditGrant);
    resRepo = ds.getRepository(CreditReservation);
    usageRepo = ds.getRepository(UsageEvent);
    orgSubRepo = ds.getRepository(OrgSubscription);

    policy = new CreditPolicyService(ds.getRepository(OrgCreditPolicy));
    svc = newSvc();

    // usage_events has the full FK chain (org + model + model_price) — reuse the
    // migration-seeded anthropic/claude-opus-5-6 model + price.
    const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
    const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
    modelId = model.id;
    modelPriceId = modelPrice.id;
  }, 120_000);

  afterAll(async () => {
    await ds?.destroy();
  });

  beforeEach(async () => {
    const org = await orgRepo.save(orgRepo.create({ name: `credit-res-test-${randomUUID()}` }));
    orgId = org.id;
  });

  // 1 credit = 1_000_000 micro-credits. Amounts are passed as micro-credit strings.
  const micro = (credits: number) => String(credits * 1_000_000);

  /** Seed a PREPAID policy (allotmentCredits) + a matching grant covering the current period. */
  const seedPrepaid = async (allotmentCredits: number) => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: BigInt(allotmentCredits) });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: BigInt(allotmentCredits), periodKey, expiresAt: periodEnd }));
  };

  const seedPostpaid = async (allotmentCredits: number, overageCapCredits: number) => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.POSTPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: BigInt(allotmentCredits), overageCapCredits: BigInt(overageCapCredits) });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: BigInt(allotmentCredits), periodKey, expiresAt: periodEnd }));
  };

  const heldMicro = async (): Promise<bigint> => {
    const { periodStart } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    const rows: Array<{ sum: string }> = await ds.query(`SELECT COALESCE(SUM(amount_credits_micro),0)::text AS sum FROM credit_reservations WHERE org_id = $1 AND status = 'held' AND period_start = $2`, [orgId, periodStart]);
    return BigInt(rows[0].sum);
  };

  const seedSpent = async (creditsMicro: string) => {
    await usageRepo.save(
      usageRepo.create({
        orgId,
        occurredAt: new Date(),
        name: 'agent',
        description: null,
        modelId,
        modelPriceId,
        inputTokens: 100n,
        outputTokens: 50n,
        cacheWriteTokens: 0n,
        cacheReadTokens: 0n,
        costCents: 10n,
        idempotencyKey: null,
        metadata: null,
        creditsChargedMicro: BigInt(creditsMicro),
        billable: true,
      }),
    );
  };

  /**
   * The charge that `UsageService.record` commits: the usage_event INSERT and the
   * hold's held→consumed flip in ONE transaction, on a SEPARATE connection, taking
   * NO per-org advisory lock — byte-for-byte the shape reserve() has to survive.
   */
  const commitChargeAndConsume = async (reservationId: string, creditsMicro: string) => {
    const qr = ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      await qr.manager.getRepository(CreditReservation).update({ id: reservationId }, { status: 'consumed' });
      await qr.manager.getRepository(UsageEvent).save(
        qr.manager.getRepository(UsageEvent).create({
          orgId,
          occurredAt: new Date(),
          name: 'agent',
          description: null,
          modelId,
          modelPriceId,
          inputTokens: 100n,
          outputTokens: 50n,
          cacheWriteTokens: 0n,
          cacheReadTokens: 0n,
          costCents: 10n,
          idempotencyKey: null,
          metadata: null,
          creditsChargedMicro: BigInt(creditsMicro),
          billable: true,
        }),
      );
      await qr.commitTransaction();
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  };

  /**
   * Run `onHit` immediately after the Nth ledger SELECT that touches
   * `usage_events` returns, i.e. AT the seam between reserve()'s reads.
   *
   * Deterministic by construction — no sleeps, no racing timers: the injected
   * commit is awaited to completion inside the seam, so the interleaving under
   * test happens on every run or not at all (`hits` asserts it did).
   *
   * The predicate is the same in both the pre- and post-fix shapes, which is
   * what makes this a real discriminator: with the ledger read split across
   * statements the hook lands BETWEEN the spend read and the held read; with it
   * collapsed into one statement there is no "between" left to land in.
   */
  const hookAfterNthLedgerRead = (n: number, onHit: () => Promise<void>): { restore: () => void; hits: () => number } => {
    type QueryFn = (this: EntityManager, sql: string, params?: unknown[]) => Promise<unknown>;
    // Read off the prototype as a plain value — the whole point is to call it
    // with an explicit `this` below, so the unbound-method rule does not apply.
    const proto = EntityManager.prototype as unknown as { query: QueryFn };
    const real = proto.query;
    let seen = 0;
    let hits = 0;
    const patched: QueryFn = async function (this: EntityManager, sql: string, params?: unknown[]): Promise<unknown> {
      const rows: unknown = await real.call(this, sql, params);
      if (/FROM usage_events/.test(sql) && /SUM\(credits_charged_micro\)/.test(sql)) {
        seen += 1;
        if (seen === n) {
          hits += 1;
          await onHit();
        }
      }
      return rows;
    };
    proto.query = patched;
    return {
      restore: () => {
        proto.query = real;
      },
      hits: () => hits,
    };
  };

  /**
   * READ COMMITTED snapshot skew — the residual the advisory lock does NOT cover.
   *
   * reserve() serialises same-org RESERVERS, but `UsageService.record` never takes
   * that lock, and under READ COMMITTED every statement gets its own snapshot. So a
   * record commit landing between two of reserve()'s ledger reads could leave the
   * charge in NEITHER sum — invisible to the spend read (which predates the commit)
   * and gone from the held read (the hold is `consumed` by then) — and the gate
   * would under-count by the whole charge and grant a hold over the cap.
   *
   * The fix is one statement per ledger read: a single SELECT is evaluated against a
   * single snapshot, so the charge is counted exactly once, as spend or as a hold,
   * whichever side of the commit the statement lands on.
   */
  describe('READ COMMITTED snapshot skew — each ledger read is ONE statement', () => {
    it('a charge committing mid-read is counted exactly once — the period gate still refuses', async () => {
      await seedPrepaid(10);
      const hold = await svc.reserve(orgId, micro(10)); // fills the 10-credit allotment exactly
      expect(hold.canProceed).toBe(true);
      expect(await heldMicro()).toBe(10_000_000n);

      const hook = hookAfterNthLedgerRead(1, () => commitChargeAndConsume(hold.reservationId!, micro(10)));
      let res;
      try {
        res = await svc.reserve(orgId, micro(1));
      } finally {
        hook.restore();
      }

      expect(hook.hits()).toBe(1); // the seam was genuinely exercised
      // Either consistent snapshot refuses: spend 10 + held 0 (post-commit) or
      // spend 0 + held 10 (pre-commit). Only the SKEWED read — spend 0, held 0 —
      // sees 1 credit of headroom that does not exist and grants.
      expect(res.canProceed).toBe(false);
      expect(res.blockedBy).toBe('CREDITS');
      expect(res.boundWindow).toBe('PERIOD');
      expect(res.reservationId).toBeNull();
      expect(await heldMicro()).toBe(0n); // the consumed hold is gone and NO new one was granted
    });

    it('a charge committing mid-read is counted exactly once by the velocity-window read too', async () => {
      // Period limit is far away (1000 granted) so only the 10/day cap can bind.
      await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 1000n, dailyCutoffCredits: 10n });
      const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
      await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 1000n, periodKey, expiresAt: periodEnd }));

      const hold = await svc.reserve(orgId, micro(10)); // fills today's cap exactly
      expect(hold.canProceed).toBe(true);

      // Match #2 is the day window's usage_events read in BOTH shapes: the period
      // ledger read is #1 either way (split: its usage_events query; collapsed: the
      // combined statement), and the day window is the next thing measured.
      const hook = hookAfterNthLedgerRead(2, () => commitChargeAndConsume(hold.reservationId!, micro(10)));
      let res;
      try {
        res = await svc.reserve(orgId, micro(1));
      } finally {
        hook.restore();
      }

      expect(hook.hits()).toBe(1);
      expect(res.canProceed).toBe(false);
      expect(res.blockedBy).toBe('CREDITS');
      expect(res.boundWindow).toBe('DAY');
      expect(await heldMicro()).toBe(0n);
    });
  });

  it('CONCURRENCY: N parallel reserves near the cap never collectively over-reserve', async () => {
    // Allotment = 100 credits. Each reserve asks for 10 credits. 20 callers race;
    // only 10 fit (10 × 10 = 100). The advisory-lock serialisation must let no more
    // than 10 succeed — the non-atomic check-then-act leak would let more through.
    await seedPrepaid(100);

    const CALLERS = 20;
    const results = await Promise.all(Array.from({ length: CALLERS }, () => svc.reserve(orgId, micro(10))));

    const granted = results.filter((r) => r.canProceed);
    const refused = results.filter((r) => !r.canProceed);

    expect(granted.length).toBe(10);
    expect(refused.length).toBe(10);

    // The ledger must never exceed the allotment — the core invariant.
    const held = await heldMicro();
    expect(held).toBe(100_000_000n);
    expect(held).toBeLessThanOrEqual(100_000_000n);

    // Every grant carries a distinct, non-null reservationId.
    const grantedIds = granted.map((r) => r.reservationId);
    expect(grantedIds.every((id) => typeof id === 'string')).toBe(true);
    expect(new Set(grantedIds).size).toBe(granted.length);
    for (const r of refused) {
      expect(r.reservationId).toBeNull();
      expect(r.blockedBy).toBe('CREDITS');
      expect(r.configured).toBe(true);
    }
  });

  it('CONCURRENCY: uneven amounts still never exceed the cap', async () => {
    await seedPrepaid(100);
    const amounts = [30, 30, 30, 30, 30, 25, 25, 25, 25, 25, 10, 10, 10, 10, 10];
    const results = await Promise.all(amounts.map((c) => svc.reserve(orgId, micro(c))));
    const grantedCredits = amounts.filter((_, i) => results[i].canProceed).reduce((a, b) => a + b, 0);
    expect(grantedCredits).toBeLessThanOrEqual(100);
    expect(await heldMicro()).toBe(BigInt(grantedCredits) * 1_000_000n);
    expect(grantedCredits).toBeGreaterThan(0);
    expect(grantedCredits).toBeLessThan(325); // 30*5+25*5+10*5 = 325 total requested
  });

  it('reserve under cap grants; remaining reflects the hold', async () => {
    await seedPrepaid(100);
    const res = await svc.reserve(orgId, micro(40));
    expect(res.configured).toBe(true);
    expect(res.canProceed).toBe(true);
    expect(typeof res.reservationId).toBe('string');
    expect(res.blockedBy).toBeNull();
    expect(res.grantedCredits).toBe(100n);
    expect(res.spentCredits).toBe(0n);
    expect(res.heldCredits).toBe(40n);
    expect(res.remainingCredits).toBe(60n); // 100 - 0 spent - 40 held
    expect(await heldMicro()).toBe(40_000_000n);
  });

  it('reserve refused when insufficient → canProceed:false, no hold left', async () => {
    await seedPrepaid(100);
    await svc.reserve(orgId, micro(90)); // 90 held
    const res = await svc.reserve(orgId, micro(20)); // 90 + 20 > 100 → refused
    expect(res.canProceed).toBe(false);
    expect(res.configured).toBe(true);
    expect(res.reservationId).toBeNull();
    expect(res.blockedBy).toBe('CREDITS');
    expect(await heldMicro()).toBe(90_000_000n); // no partial hold from the refusal
  });

  it('reserve gates against existing spend (usage_events), not just other holds', async () => {
    await seedPrepaid(100);
    await seedSpent(micro(80)); // 80 credits already spent this period
    const over = await svc.reserve(orgId, micro(30)); // 80 spent + 30 > 100 → refused
    expect(over.canProceed).toBe(false);
    expect(over.spentCredits).toBe(80n);
    const fits = await svc.reserve(orgId, micro(20)); // 80 spent + 20 == 100 → fits
    expect(fits.canProceed).toBe(true);
    expect(await heldMicro()).toBe(20_000_000n);
  });

  it('release flips held→released, is idempotent, and frees capacity', async () => {
    await seedPrepaid(100);
    const a = await svc.reserve(orgId, micro(100)); // fills the cap
    expect(a.canProceed).toBe(true);
    const b = await svc.reserve(orgId, micro(1)); // nothing left
    expect(b.canProceed).toBe(false);

    const rel1 = await svc.release(orgId, a.reservationId!);
    expect(rel1.released).toBe(true);
    expect(rel1.status).toBe('released');
    expect(await heldMicro()).toBe(0n);

    const rel2 = await svc.release(orgId, a.reservationId!); // idempotent no-op
    expect(rel2.released).toBe(false);
    expect(rel2.status).toBe('noop');

    const c = await svc.reserve(orgId, micro(100)); // capacity freed
    expect(c.canProceed).toBe(true);
    expect(await heldMicro()).toBe(100_000_000n);
  });

  it('a zero-amount reserve is refused at the boundary — no row, and the idempotency key stays free for the real hold', async () => {
    await seedPrepaid(100);
    await expect(svc.reserve(orgId, micro(0), new Date(), 'run-zero')).rejects.toBeInstanceOf(BadRequestException);

    const count: Array<{ n: string }> = await ds.query(`SELECT count(*)::text AS n FROM credit_reservations WHERE org_id = $1`, [orgId]);
    expect(count[0].n).toBe('0');

    // The point of refusing zero: had it inserted an empty hold, this retry
    // under the same key would come back IDEMPOTENCY_MISMATCH and svc would
    // proceed with NO hold at all.
    const real = await svc.reserve(orgId, micro(10), new Date(), 'run-zero');
    expect(real.canProceed).toBe(true);
    expect(real.blockedBy).toBeNull();
    expect(await heldMicro()).toBe(10_000_000n);
  });

  it('release of an unknown reservationId is a no-op', async () => {
    await seedPrepaid(100);
    const rel = await svc.release(orgId, '00000000-0000-0000-0000-000000000000');
    expect(rel.released).toBe(false);
    expect(rel.status).toBe('noop');
  });

  it('consume flips held→consumed and stops counting against the cap', async () => {
    await seedPrepaid(100);
    const a = await svc.reserve(orgId, micro(60));
    expect(await heldMicro()).toBe(60_000_000n);
    const con = await svc.consume(orgId, a.reservationId!);
    expect(con.consumed).toBe(true);
    expect(con.status).toBe('consumed');
    // Consumed holds no longer count — the real charge is recorded as spend elsewhere.
    expect(await heldMicro()).toBe(0n);
    // A second consume/release is an idempotent no-op.
    expect((await svc.consume(orgId, a.reservationId!)).consumed).toBe(false);
    expect((await svc.release(orgId, a.reservationId!)).released).toBe(false);
  });

  it('idempotencyKey: a retried reserve returns the original reservation, holds once', async () => {
    await seedPrepaid(100);
    const first = await svc.reserve(orgId, micro(40), new Date(), 'run-abc');
    const retry = await svc.reserve(orgId, micro(40), new Date(), 'run-abc');
    expect(first.canProceed).toBe(true);
    expect(retry.canProceed).toBe(true);
    expect(retry.reservationId).toBe(first.reservationId);
    expect(await heldMicro()).toBe(40_000_000n); // held once despite two calls
  });

  /**
   * TOK-BUG-041 — the replay branch used to return canProceed:true for ANY
   * still-`held` row matching (org, key), without checking that the hold it hands
   * back actually covers what is being asked for, in the period being asked about.
   */
  describe('TOK-BUG-041 — replay must validate amount + billing period', () => {
    it('a retry that re-estimates UPWARD is refused (the original hold does not cover the delta)', async () => {
      await seedPrepaid(1000);
      const first = await svc.reserve(orgId, micro(1), new Date(), 'run-reest');
      expect(first.canProceed).toBe(true);
      expect(await heldMicro()).toBe(1_000_000n);

      // svc timed out and retried with a bigger estimate under the SAME key.
      // Granting this would hand back a hold covering 1 credit while the caller
      // proceeds to spend 5 — 4 credits of UNHELD capacity.
      const retry = await svc.reserve(orgId, micro(5), new Date(), 'run-reest');
      expect(retry.canProceed).toBe(false);
      expect(retry.blockedBy).toBe('IDEMPOTENCY_MISMATCH');
      expect(retry.reservationId).toBeNull();
      expect(await heldMicro()).toBe(1_000_000n); // original hold untouched, nothing new held
    });

    it('a retry that re-estimates DOWNWARD is refused too — the discriminator is "different", not "bigger"', async () => {
      await seedPrepaid(1000);
      await svc.reserve(orgId, micro(5), new Date(), 'run-down');
      const retry = await svc.reserve(orgId, micro(1), new Date(), 'run-down');
      expect(retry.canProceed).toBe(false);
      expect(retry.blockedBy).toBe('IDEMPOTENCY_MISMATCH');
    });

    it('a hold that survived into the NEXT billing period is refused, not replayed as live', async () => {
      await seedPrepaid(1000);
      const first = await svc.reserve(orgId, micro(10), new Date(), 'run-stale');
      // Simulate the reaper being down through a period rollover: the hold is
      // still `held` but keys on the PREVIOUS period, so it contributes nothing
      // to this period's heldMicro and must not be handed back as valid here.
      await ds.query(`UPDATE credit_reservations SET period_start = period_start - interval '1 month', period_end = period_end - interval '1 month' WHERE id = $1`, [first.reservationId]);

      const replay = await svc.reserve(orgId, micro(10), new Date(), 'run-stale');
      expect(replay.canProceed).toBe(false);
      expect(replay.blockedBy).toBe('STALE_PERIOD');
      expect(replay.reservationId).toBeNull();
      expect(await heldMicro()).toBe(0n); // the stale hold gates nothing in THIS period
    });

    it('a replay after release/consume says IDEMPOTENCY_REPLAYED — "your key was spent", not "out of credits"', async () => {
      await seedPrepaid(1000);
      const rel = await svc.reserve(orgId, micro(10), new Date(), 'run-rel');
      await svc.release(orgId, rel.reservationId!);
      const afterRelease = await svc.reserve(orgId, micro(10), new Date(), 'run-rel');
      expect(afterRelease.canProceed).toBe(false);
      // Plenty of credit left — labelling this CREDITS made svc's admission gate
      // unable to tell a spent key from a genuine out-of-credits refusal.
      expect(afterRelease.blockedBy).toBe('IDEMPOTENCY_REPLAYED');
      expect(afterRelease.remainingCredits).toBe(1000n);

      const con = await svc.reserve(orgId, micro(10), new Date(), 'run-con');
      await svc.consume(orgId, con.reservationId!);
      expect((await svc.reserve(orgId, micro(10), new Date(), 'run-con')).blockedBy).toBe('IDEMPOTENCY_REPLAYED');
    });

    it('a replay of a REAPED hold also says IDEMPOTENCY_REPLAYED (the key no longer names a live hold)', async () => {
      await seedPrepaid(1000);
      const at = new Date();
      const first = await svc.reserve(orgId, micro(10), at, 'run-reaped');
      // reconcileExpired sweeps globally, so assert on THIS hold's row rather
      // than the (shared-DB, order-dependent) sweep count.
      await svc.reconcileExpired(new Date(at.getTime() + 366 * 86_400_000));
      expect((await resRepo.findOneByOrFail({ id: first.reservationId! })).status).toBe('expired');

      expect((await svc.reserve(orgId, micro(10), at, 'run-reaped')).blockedBy).toBe('IDEMPOTENCY_REPLAYED');
    });

    /**
     * The replay branch runs BEFORE reserve()'s billing cutoff, so an org
     * SUSPENDED between the original grant and the retry still gets its
     * original verdict. That is a decision (see replayVerdict's doc), and it
     * is the kind of decision someone "fixes" in either direction by accident
     * — so both arms are pinned here, each with the negative control that
     * proves the cutoff itself is still live.
     */
    describe('billing state is NOT re-gated on replay', () => {
      const suspend = async () => {
        await orgSubRepo.save(orgSubRepo.create({ organizationId: orgId, planKey: PlanKeyENUM.TEAM, status: SubscriptionStatusENUM.SUSPENDED, currentPeriodEnd: new Date(Date.now() + 86_400_000) }));
      };

      it('a LIVE hold replays with its original grant even after the org is suspended', async () => {
        await seedPrepaid(100);
        const first = await svc.reserve(orgId, micro(10), new Date(), 'run-suspend-live');
        expect(first.canProceed).toBe(true);

        await suspend();
        // Negative control: a FRESH key is refused, so the cutoff is live and
        // the exemption below is specific to replay, not a disabled gate.
        expect((await svc.reserve(orgId, micro(10), new Date(), 'run-suspend-fresh')).blockedBy).toBe('BILLING');

        const retry = await svc.reserve(orgId, micro(10), new Date(), 'run-suspend-live');
        expect(retry.canProceed).toBe(true);
        expect(retry.blockedBy).toBeNull();
        expect(retry.reservationId).toBe(first.reservationId);
        // Refusing the retry would hand back no id to release, orphaning this
        // hold until the reaper collects it. It is still held exactly once.
        expect(await heldMicro()).toBe(10_000_000n);
      });

      it('a SETTLED key still answers IDEMPOTENCY_REPLAYED, not BILLING, once the org is suspended', async () => {
        await seedPrepaid(100);
        const first = await svc.reserve(orgId, micro(10), new Date(), 'run-suspend-settled');
        await svc.release(orgId, first.reservationId!);
        await suspend();

        const retry = await svc.reserve(orgId, micro(10), new Date(), 'run-suspend-settled');
        expect(retry.canProceed).toBe(false);
        // svc reads this as "this work already had its reservation" and proceeds
        // unheld; relabelling it BILLING would report a settled key as the org
        // being out of money.
        expect(retry.blockedBy).toBe('IDEMPOTENCY_REPLAYED');
      });
    });

    it('an identical retry (same key, same amount, same period) still replays cleanly', async () => {
      await seedPrepaid(1000);
      const first = await svc.reserve(orgId, micro(7), new Date(), 'run-same');
      const retry = await svc.reserve(orgId, micro(7), new Date(), 'run-same');
      expect(retry.canProceed).toBe(true);
      expect(retry.blockedBy).toBeNull();
      expect(retry.reservationId).toBe(first.reservationId);
      expect(await heldMicro()).toBe(7_000_000n);
    });
  });

  it('idempotencyKey: TRULY concurrent reserves with the same key never 500 — the loser replays the winner', async () => {
    await seedPrepaid(1000);
    const [a, b] = await Promise.all([svc.reserve(orgId, micro(40), new Date(), 'run-concurrent'), svc.reserve(orgId, micro(40), new Date(), 'run-concurrent')]);
    expect(a.canProceed).toBe(true);
    expect(b.canProceed).toBe(true);
    expect(a.reservationId).toBe(b.reservationId);
    expect(await heldMicro()).toBe(40_000_000n);
    const count: Array<{ n: string }> = await ds.query(`SELECT count(*)::text AS n FROM credit_reservations WHERE org_id = $1 AND idempotency_key = $2`, [orgId, 'run-concurrent']);
    expect(count[0].n).toBe('1');
  });

  it('POSTPAID: reserve is permitted up to allotment + overage cap, then refused', async () => {
    await seedPostpaid(100, 20); // effective limit 120
    const a = await svc.reserve(orgId, micro(110));
    expect(a.canProceed).toBe(true);
    expect(a.effectiveLimitCredits).toBe(120n);
    const b = await svc.reserve(orgId, micro(15)); // 110 + 15 = 125 > 120 → refused
    expect(b.canProceed).toBe(false);
    expect(b.blockedBy).toBe('CREDITS');
    expect(await heldMicro()).toBe(110_000_000n);
  });

  it('billing-blocked (SUSPENDED) org → refused blockedBy:BILLING, no hold', async () => {
    await seedPrepaid(100);
    await orgSubRepo.save(orgSubRepo.create({ organizationId: orgId, planKey: PlanKeyENUM.TEAM, status: SubscriptionStatusENUM.SUSPENDED, currentPeriodEnd: new Date(Date.now() + 86_400_000) }));
    const res = await svc.reserve(orgId, micro(10));
    expect(res.canProceed).toBe(false);
    expect(res.blockedBy).toBe('BILLING');
    expect(res.configured).toBe(true);
    expect(await heldMicro()).toBe(0n);
  });

  it('unconfigured org (no policy row, no grants) → configured:false, canProceed:true, atomic no-op', async () => {
    const res = await svc.reserve(orgId, micro(10_000));
    expect(res.configured).toBe(false);
    expect(res.canProceed).toBe(true);
    expect(res.reservationId).toBeNull();
    expect(res.blockedBy).toBeNull();
    expect(await heldMicro()).toBe(0n);
    const count: Array<{ n: string }> = await ds.query(`SELECT count(*)::text AS n FROM credit_reservations WHERE org_id = $1`, [orgId]);
    expect(count[0].n).toBe('0');
  });

  it('reconcileExpired expires stale held reservations past expiry, oldest first', async () => {
    await seedPrepaid(1000);
    const older = await svc.reserve(orgId, micro(10), new Date(), 'older');
    const newer = await svc.reserve(orgId, micro(10), new Date(), 'newer');
    await ds.query(`UPDATE credit_reservations SET expires_at = now() - interval '2 hours' WHERE id = $1`, [older.reservationId]);
    await ds.query(`UPDATE credit_reservations SET expires_at = now() - interval '1 hour' WHERE id = $1`, [newer.reservationId]);

    const expired = await svc.reconcileExpired();
    expect(expired).toBe(2);
    expect(await heldMicro()).toBe(0n);

    // TOK-BUG-012: reaped holds land on the DISTINCT terminal status `expired`,
    // never `released` — that is what lets consume() tell the owning run its
    // capacity was reclaimed out from under it.
    const rows: Array<{ status: string }> = await ds.query(`SELECT status FROM credit_reservations WHERE id IN ($1, $2) ORDER BY expires_at ASC`, [older.reservationId, newer.reservationId]);
    expect(rows.map((r) => r.status)).toEqual(['expired', 'expired']);

    // Running again expires nothing (already expired).
    expect(await svc.reconcileExpired()).toBe(0);
  });

  it('absolute TTL: a short-TTL hold is reaped while its billing period is still live (expiry independent of period-scoping)', async () => {
    const { periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    // Skip in the rare last-5-minutes of the period (where TTL cap ≈ periodEnd anyway).
    if (periodEnd.getTime() - Date.now() < 5 * 60_000) return;

    await seedPrepaid(1000);
    const prev = process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
    process.env.CREDIT_RESERVATION_MAX_HOLD_MS = '1000'; // 1s absolute cap, far below periodEnd
    try {
      // Built UNDER the short TTL — the value is bound at construction.
      const ttlSvc = newSvc();
      const res = await ttlSvc.reserve(orgId, micro(10));
      expect(res.canProceed).toBe(true);
      expect(await heldMicro()).toBe(10_000_000n);

      // The hold's stored expiry was TTL-capped (now+1s), NOT periodEnd.
      const stored: Array<{ expires_at: Date; period_end: Date }> = await ds.query(`SELECT expires_at, period_end FROM credit_reservations WHERE id = $1`, [res.reservationId]);
      expect(new Date(stored[0].expires_at).getTime()).toBeLessThan(new Date(stored[0].period_end).getTime());

      // A sweep a minute later reaps it even though the period is weeks from ending.
      const sweepAt = new Date(Date.now() + 60_000);
      expect(periodEnd.getTime()).toBeGreaterThan(sweepAt.getTime()); // period still live at sweep time
      expect(await ttlSvc.reconcileExpired(sweepAt)).toBe(1);
      expect(await heldMicro()).toBe(0n);
    } finally {
      if (prev === undefined) delete process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
      else process.env.CREDIT_RESERVATION_MAX_HOLD_MS = prev;
    }
  });

  /**
   * TOK-BUG-012 — the reap-vs-ACTIVE-hold case. The absolute TTL exists to
   * reclaim a LEAKED hold, but on its own it also reclaims a hold whose owner is
   * still running (an LLM chain or large batch whose admission→charge window
   * exceeds the TTL). That reintroduces the exact PREPAID overshoot TOK-BUG-002
   * closed, on a timer: the reaper frees the capacity, a second run reserves it,
   * and BOTH charge. `extend()` is the owner's way to say "still running".
   */
  describe('TOK-BUG-012 — heartbeat + detectable reap', () => {
    /**
     * Run the whole block with a short absolute TTL so `at`-driven sweeps are
     * deterministic. The service is REBUILT under that env, not just handed a
     * mutated process.env: the TTL is read once at construction.
     */
    let prevMaxHold: string | undefined;
    beforeEach(() => {
      prevMaxHold = process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
      process.env.CREDIT_RESERVATION_MAX_HOLD_MS = '60000'; // 60s
      svc = newSvc();
    });
    afterEach(() => {
      if (prevMaxHold === undefined) delete process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
      else process.env.CREDIT_RESERVATION_MAX_HOLD_MS = prevMaxHold;
      svc = newSvc();
    });

    it('extend keeps a LIVE long-running hold alive past the absolute TTL — the reaper must NOT reclaim it', async () => {
      await seedPrepaid(1000);
      const at = new Date();
      const res = await svc.reserve(orgId, micro(10), at);
      expect(res.canProceed).toBe(true);
      expect(await heldMicro()).toBe(10_000_000n);

      // Without a heartbeat this hold is reapable 60s in.
      const sweep1 = new Date(at.getTime() + 90_000);

      // The owning run is still going: it heartbeats at T+50s, pushing expiry to T+110s.
      const ext = await svc.extend(orgId, res.reservationId!, new Date(at.getTime() + 50_000));
      expect(ext.extended).toBe(true);
      expect(ext.status).toBe('extended');
      expect(ext.expiresAt!.getTime()).toBe(at.getTime() + 50_000 + 60_000);

      // The sweep that WOULD have reclaimed it now finds nothing — the hold survives.
      expect(await svc.reconcileExpired(sweep1)).toBe(0);
      expect(await heldMicro()).toBe(10_000_000n);

      // A caller that stops heartbeating is still reclaimed (the leak backstop survives).
      expect(await svc.reconcileExpired(new Date(at.getTime() + 120_000))).toBe(1);
      expect(await heldMicro()).toBe(0n);
    });

    it('extend never outlives the billing period it gates (min(periodEnd, now+TTL) invariant holds)', async () => {
      await seedPrepaid(1000);
      const at = new Date();
      const res = await svc.reserve(orgId, micro(10), at);
      const { periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, at);
      // Heartbeat from a moment 30s before periodEnd: the 60s TTL would overshoot it.
      const ext = await svc.extend(orgId, res.reservationId!, new Date(periodEnd.getTime() - 30_000));
      expect(ext.extended).toBe(true);
      expect(ext.expiresAt!.getTime()).toBe(periodEnd.getTime());
    });

    it('a reaped hold reports `expired` on consume — distinguishable from a benign double-consume and from an unknown id', async () => {
      await seedPrepaid(1000);
      const at = new Date();
      const reaped = await svc.reserve(orgId, micro(10), at, 'reaped-run');
      expect(await svc.reconcileExpired(new Date(at.getTime() + 120_000))).toBe(1);

      // The owning run finishes and tries to charge. Before this fix it got
      // {consumed:false,status:'noop'} — byte-identical to "already consumed"
      // and to "unknown id", so svc had no signal to re-gate.
      expect(await svc.consume(orgId, reaped.reservationId!)).toEqual({ consumed: false, status: 'expired' });

      // Benign double-consume of a real charge stays 'noop'.
      const charged = await svc.reserve(orgId, micro(10), at, 'charged-run');
      expect(await svc.consume(orgId, charged.reservationId!)).toEqual({ consumed: true, status: 'consumed' });
      expect(await svc.consume(orgId, charged.reservationId!)).toEqual({ consumed: false, status: 'noop' });

      // Unknown id stays 'noop' too.
      expect(await svc.consume(orgId, '00000000-0000-0000-0000-000000000000')).toEqual({ consumed: false, status: 'noop' });
    });

    it('extend on an already-reaped hold reports `expired`, so a long run learns it lost its capacity BEFORE charging', async () => {
      await seedPrepaid(1000);
      const at = new Date();
      const res = await svc.reserve(orgId, micro(10), at);
      expect(await svc.reconcileExpired(new Date(at.getTime() + 120_000))).toBe(1);

      const ext = await svc.extend(orgId, res.reservationId!, new Date(at.getTime() + 130_000));
      expect(ext).toEqual({ extended: false, status: 'expired', expiresAt: null });
    });

    it('extend on a released / consumed / unknown reservation is an idempotent no-op', async () => {
      await seedPrepaid(1000);
      const released = await svc.reserve(orgId, micro(10), new Date(), 'rel');
      await svc.release(orgId, released.reservationId!);
      expect(await svc.extend(orgId, released.reservationId!)).toEqual({ extended: false, status: 'noop', expiresAt: null });

      const consumed = await svc.reserve(orgId, micro(10), new Date(), 'con');
      await svc.consume(orgId, consumed.reservationId!);
      expect(await svc.extend(orgId, consumed.reservationId!)).toEqual({ extended: false, status: 'noop', expiresAt: null });

      expect(await svc.extend(orgId, '00000000-0000-0000-0000-000000000000')).toEqual({ extended: false, status: 'noop', expiresAt: null });
    });

    it('a heartbeat that lands between the reaper scan and its write WINS — the reap re-checks expiry under the row lock', async () => {
      await seedPrepaid(1000);
      const at = new Date();
      const res = await svc.reserve(orgId, micro(10), at);

      // The reaper's batch scan is a plain SELECT, so a heartbeat can commit
      // AFTER the row is scanned but BEFORE the reaper writes it. Inject the
      // heartbeat at exactly that seam by wrapping the scan's getMany(). The
      // per-row write must re-read expiry under its own row lock rather than
      // trusting the scan snapshot — otherwise extend() is racy by construction.
      const sweepAt = new Date(at.getTime() + 90_000);
      // `.bind` widens to `any` under this tsconfig, so both handles are re-narrowed.
      const realCreateQb = resRepo.createQueryBuilder.bind(resRepo) as (alias?: string) => SelectQueryBuilder<CreditReservation>;
      const spy = jest.spyOn(resRepo, 'createQueryBuilder').mockImplementation((alias?: string): SelectQueryBuilder<CreditReservation> => {
        const qb = realCreateQb(alias);
        const realGetMany = qb.getMany.bind(qb) as () => Promise<CreditReservation[]>;
        qb.getMany = async (): Promise<CreditReservation[]> => {
          const rows = await realGetMany();
          expect(rows.map((r) => r.id)).toContain(res.reservationId); // genuinely reapable at scan time
          await svc.extend(orgId, res.reservationId!, sweepAt); // …then the owner heartbeats
          return rows;
        };
        return qb;
      });

      try {
        expect(await svc.reconcileExpired(sweepAt)).toBe(0);
      } finally {
        spy.mockRestore();
      }
      const after = await resRepo.findOneByOrFail({ id: res.reservationId! });
      expect(after.status).toBe('held');
    });
  });
});
