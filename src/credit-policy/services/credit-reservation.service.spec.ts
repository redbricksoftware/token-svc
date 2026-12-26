import { BadRequestException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import type { DataSource, Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditReservationService, computeReservationExpiry, parseReserveAmountMicro, MAX_RESERVE_AMOUNT_MICRO, type CreditReserveResult } from './credit-reservation.service.js';
import type { PeriodCloseService } from './period-close.service.js';
import type { CreditPolicyService, ResolvedCreditPolicy } from './credit-policy.service.js';
import { CreditCheckUnavailableException } from '../exceptions/creditCheckUnavailable.exception.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';

/** The row loadLedgerState reads: one never-expiring grant of `credits`, held since `grantedAt`, nothing closed. */
function ledgerStateRow(credits: string, grantedAt: Date): Record<string, unknown> {
  const grant = { id: 'grant-1', source: 'TOP_UP', amount: credits, drawn: '0', granted: grantedAt.getTime() * 1000, expires: null, key: null, trial: false };
  return { billing_period: 'MONTHLY', terms_set_at: null, settled_until: null, metering: credits === '0' ? 'NONE' : 'METERED', changes: null, grants: credits === '0' ? null : [grant] };
}

/**
 * Unit coverage for the verdict-derivation math + the paths that do NOT exercise
 * the per-org advisory lock (guard, unconfigured no-op, release/consume no-op).
 * The atomic-serialisation invariant itself is UNPROVABLE with a mocked DataSource
 * — credit-reservation.service.int-spec.ts is the load-bearing guard for that.
 */
describe('CreditReservationService (unit)', () => {
  const defaultPolicy: ResolvedCreditPolicy = {
    orgId: 'org-1',
    billingMode: BillingModeENUM.PREPAID,
    billingPeriod: CreditBillingPeriodENUM.MONTHLY,
    allotmentCredits: 0n,
    overageCapCredits: null,
    rolloverPercent: 0,
    thresholdPercents: [80, 95],
    negotiatedOverageRateMicroCents: null,
    dailyCutoffCredits: null,
    weeklyCutoffCredits: null,
    dailyWarningCredits: null,
    weeklyWarningCredits: null,
    isDefault: true,
    prior: null,
  };

  function makeSvc(opts: {
    policy?: Partial<ResolvedCreditPolicy>;
    sub?: unknown;
    sums?: string; // value returned for every SUM aggregate on ds.manager
    subsFindOneBy?: jest.Mock;
    transaction?: DataSource['transaction'];
  }) {
    const policy = { ...defaultPolicy, ...opts.policy };
    // Spend and holds are ONE statement returning { spent, held }; grants and closes are another.
    const managerQuery = jest.fn().mockImplementation((sql: unknown) => (String(sql).includes('AS spent') ? Promise.resolve([{ spent: opts.sums ?? '0', held: opts.sums ?? '0' }]) : Promise.resolve([ledgerStateRow(opts.sums ?? '0', new Date())])));
    const transactionMock = opts.transaction ?? jest.fn();
    const ds = {
      manager: { query: managerQuery },
      transaction: transactionMock,
    } as unknown as DataSource;
    const resRepo = { findOne: jest.fn() } as unknown as Repository<CreditReservation>;
    const policySvc = { getForOrg: jest.fn().mockResolvedValue(policy) } as unknown as CreditPolicyService;
    const svc = new CreditReservationService(ds, resRepo, policySvc, { ensureAllotment: jest.fn() } as unknown as PeriodCloseService);
    return { svc, ds, managerQuery, transactionMock, findOneBy: jest.fn() };
  }

  it('rejects a negative amount with a 400 (defence-in-depth for direct callers)', async () => {
    const { svc } = makeSvc({});
    await expect(svc.reserve('org-1', '-5')).rejects.toBeInstanceOf(BadRequestException);
  });

  /**
   * The guard's stated job is to answer a direct caller's mistake with a 400.
   * It used to test only `< 0n` AFTER an unguarded `BigInt()`, so a malformed
   * string became a 500 (SyntaxError) or a silently coerced hold, and '0'
   * walked the whole gate and inserted a row that reserved nothing while
   * consuming the (org, idempotencyKey) slot.
   */
  describe('amount guard — positive plain-decimal integers only', () => {
    it.each([
      ['zero', '0'],
      ['padded zero', '000'],
      ['empty string (BigInt("") is 0n)', ''],
      ['whitespace-padded (BigInt(" 10 ") is 10n)', ' 10 '],
      ['hex (BigInt("0x10") is 16n)', '0x10'],
      ['fractional (BigInt("1.5") threw a raw SyntaxError → 500)', '1.5'],
      ['exponent notation', '1e6'],
      ['explicitly signed', '+5'],
      ['non-numeric', 'abc'],
    ])('rejects %s with a 400, before any DB work', async (_label, raw) => {
      const { svc, managerQuery, transactionMock } = makeSvc({});
      await expect(svc.reserve('org-1', raw)).rejects.toBeInstanceOf(BadRequestException);
      // Negative control: the refusal has to happen at the boundary, not after
      // a partial gate run — nothing was read and no transaction was opened.
      expect(managerQuery).not.toHaveBeenCalled();
      expect(transactionMock).not.toHaveBeenCalled();
    });

    it('still accepts the smallest legitimate hold (1 micro-credit)', () => {
      expect(parseReserveAmountMicro('1')).toBe(1n);
    });

    it('accepts a large amount above Number.MAX_SAFE_INTEGER without precision loss (still within int8)', () => {
      // MAX_SAFE_INTEGER + 2 = 9007199254740993, which a Number would round to
      // 9007199254740992 — the bigint parse keeps the exact value. Chosen well
      // below int8 max so this proves precision, not the ceiling (covered below).
      expect(parseReserveAmountMicro('9007199254740993')).toBe(9007199254740993n);
    });

    /**
     * F3 — an amount the amount_credits_micro int8 column cannot hold must be
     * refused HERE with a 400, not left to overflow at INSERT (Postgres 22003 →
     * a 500 from the very guard that promises a 400 for caller mistakes). The
     * previous "far beyond MAX_SAFE_INTEGER" case asserted a 9.0e21 value (> int8)
     * was ACCEPTED — it encoded exactly that bug and was updated to the ceiling
     * tests below.
     */
    it('accepts EXACTLY int8-max, the largest storable hold', () => {
      expect(parseReserveAmountMicro('9223372036854775807')).toBe(MAX_RESERVE_AMOUNT_MICRO);
      expect(MAX_RESERVE_AMOUNT_MICRO).toBe(9223372036854775807n);
    });

    it('rejects int8-max + 1 with a 400, before it can overflow the bigint column (22003 → 500)', () => {
      expect(() => parseReserveAmountMicro('9223372036854775808')).toThrow(BadRequestException);
    });

    it('rejects a wildly-over-int8 amount (the old bug value) with a 400', () => {
      expect(() => parseReserveAmountMicro('9007199254740993000000')).toThrow(BadRequestException);
    });
  });

  /**
   * The max-hold TTL is read ONCE, at construction. Re-reading process.env per
   * call re-warned on every reservation for a misconfigured value and let a
   * mid-process env mutation give two holds of the same run different expiries.
   */
  describe('CREDIT_RESERVATION_MAX_HOLD_MS is bound at construction', () => {
    const withEnv = <T>(value: string | undefined, fn: () => T): T => {
      const prev = process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
      if (value === undefined) delete process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
      else process.env.CREDIT_RESERVATION_MAX_HOLD_MS = value;
      try {
        return fn();
      } finally {
        if (prev === undefined) delete process.env.CREDIT_RESERVATION_MAX_HOLD_MS;
        else process.env.CREDIT_RESERVATION_MAX_HOLD_MS = prev;
      }
    };

    function extendSvc(): { svc: CreditReservationService; row: Partial<CreditReservation> } {
      const row: Partial<CreditReservation> = { id: 'res-1', status: 'held', periodEnd: new Date('2099-01-01T00:00:00.000Z'), expiresAt: new Date(0) };
      const chain = { setLock: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(row) };
      const em = { getRepository: () => ({ createQueryBuilder: () => chain, save: jest.fn().mockImplementation((r: unknown) => Promise.resolve(r)) }) };
      const transaction = jest.fn().mockImplementation((cb: (em: unknown) => unknown) => cb(em)) as unknown as DataSource['transaction'];
      return { svc: makeSvc({ transaction }).svc, row };
    }

    it('uses the value present at construction time', async () => {
      const at = new Date('2026-07-15T12:00:00.000Z');
      const { svc } = withEnv('60000', () => extendSvc());
      const res = await svc.extend('org-1', 'res-1', at);
      expect(res.expiresAt).toEqual(new Date('2026-07-15T12:01:00.000Z'));
    });

    it('IGNORES a mid-process env mutation — two holds of the same run cannot get different TTLs', async () => {
      const at = new Date('2026-07-15T12:00:00.000Z');
      const { svc } = withEnv('60000', () => extendSvc());
      // Somebody mutates the env after boot. The already-constructed service
      // must keep the TTL it was built with.
      const res = await withEnv('3600000', () => svc.extend('org-1', 'res-1', at));
      expect(res.expiresAt).toEqual(new Date('2026-07-15T12:01:00.000Z'));
    });

    it('falls back to the 15-minute default (with one boot-time warning) on a garbage value', async () => {
      const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      const at = new Date('2026-07-15T12:00:00.000Z');
      try {
        const { svc } = withEnv('fifteen-minutes', () => extendSvc());
        // Warned exactly once — at construction, not once per reservation.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('CREDIT_RESERVATION_MAX_HOLD_MS');
        const res = await svc.extend('org-1', 'res-1', at);
        expect(res.expiresAt).toEqual(new Date('2026-07-15T12:15:00.000Z'));
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  /**
   * Both of these are deliberate quiet-degradation paths on the enforcement
   * side, and quiet degradation regresses invisibly. Each test carries its
   * negative control: proof that the fail-open actually opens, and that the
   * per-row catch does not abort the rest of the sweep.
   */
  describe('degradation paths', () => {
    it('reconcileExpired keeps draining past a poisoned row instead of aborting the sweep', async () => {
      const rows = [
        { id: 'r1', orgId: 'org-1' },
        { id: 'poison', orgId: 'org-1' },
        { id: 'r3', orgId: 'org-1' },
      ];
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
      // expireOne opens a transaction per row; the poisoned one throws.
      const attempted: string[] = [];
      const transaction = jest.fn().mockImplementation((cb: (em: unknown) => unknown) => {
        const em = {
          getRepository: () => ({
            createQueryBuilder: () => ({
              setLock: jest.fn().mockReturnThis(),
              where: jest.fn().mockImplementation((_sql: unknown, params: { id: string }) => {
                attempted.push(params.id);
                if (params.id === 'poison') throw new Error('deadlock detected');
                return { getOne: () => Promise.resolve({ id: params.id, status: 'held', expiresAt: new Date(0) }) };
              }),
            }),
            save: jest.fn().mockImplementation((r: unknown) => Promise.resolve(r)),
          }),
        };
        return Promise.resolve(cb(em));
      }) as unknown as DataSource['transaction'];

      const { svc } = makeSvc({ transaction });
      (svc as unknown as { resRepo: { createQueryBuilder: () => unknown } }).resRepo = { createQueryBuilder: () => qb };
      const warn = jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);

      const expired = await svc.reconcileExpired(new Date('2026-07-15T12:00:00.000Z'));

      // Every row was attempted — the throw did not short-circuit the loop…
      expect(attempted).toEqual(['r1', 'poison', 'r3']);
      // …and the two healthy rows were still reclaimed and counted.
      expect(expired).toBe(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('poison');
    });
  });

  it('unconfigured org (default policy, no grants, not billing-blocked) → configured:false, canProceed:true, no hold, no transaction', async () => {
    const { svc, transactionMock } = makeSvc({ sums: '0' });
    const res = await svc.reserve('org-1', '10000000');
    expect(res.configured).toBe(false);
    expect(res.canProceed).toBe(true);
    expect(res.reservationId).toBeNull();
    expect(res.blockedBy).toBeNull();
    expect(res.grantedCredits).toBe(0n);
    expect(res.spentCredits).toBe(0n);
    expect(res.heldCredits).toBe(0n);
    expect(res.remainingCredits).toBe(0n);
    expect(res.effectiveLimitCredits).toBe(0n);
    expect(res.billingMode).toBe(BillingModeENUM.PREPAID);
    expect(res.overageCapCredits).toBeNull();
    // The atomic no-op path never opens a transaction.
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it('FLUX-UX-3 correction C5: a policy row alone (say, alert thresholds) does not make a never-metered org configured — reserve() fails open instead of refusing every hold', async () => {
    const { svc, transactionMock } = makeSvc({ policy: { isDefault: false, overageCapCredits: null }, sums: '0' });
    const res = await svc.reserve('org-1', '10000000');
    expect(res.configured).toBe(false);
    expect(res.canProceed).toBe(true);
    expect(res.reservationId).toBeNull();
    expect(res.blockedBy).toBeNull();
    expect(res.effectiveLimitCredits).toBe(0n);
    // Same atomic no-op path as the "fresh org, default policy" case — no transaction opened.
    expect(transactionMock).not.toHaveBeenCalled();
  });

  /**
   * Reservation hardening (2026-08-20): F1 pins the advisory-lock transaction's
   * isolation level, F2 pins the otherwise-untested 23505 loser-replay catch, and
   * F4 drops the wasted ledger read on the fail-open path. The atomic-serialisation
   * invariant itself still lives in credit-reservation.service.int-spec.ts.
   */
  describe('reservation hardening — F1 isolation · F2 23505 replay · F4 !configured ledger skip', () => {
    it('F1: pins reserve()’s advisory-lock transaction to READ COMMITTED — a REPEATABLE READ deployment would silently reintroduce the overshoot leak', async () => {
      // Configured org (a live grant, no billing block) so reserve() reaches the
      // transaction. The runner body is irrelevant to this assertion, so the mock
      // only records the args it was called with.
      const transaction = jest.fn().mockResolvedValue({ configured: true, canProceed: true });
      const { svc } = makeSvc({ policy: { isDefault: false, overageCapCredits: null }, sums: '100000000', transaction: transaction as unknown as DataSource['transaction'] });

      await svc.reserve('org-1', '10000000');

      expect(transaction).toHaveBeenCalledTimes(1);
      // The isolation level is the FIRST positional arg; the runner is the second.
      expect(transaction.mock.calls[0][0]).toBe('READ COMMITTED');
      expect(typeof transaction.mock.calls[0][1]).toBe('function');
    });

    it('F4: skips the spend SUMs on the !configured fail-open path and returns the unchanged no-op verdict shape', async () => {
      const { svc, transactionMock, managerQuery } = makeSvc({ sums: '0' });

      const res = await svc.reserve('org-1', '10000000');

      // The load-bearing assertion: the wasted ledger read is gone on this branch.
      expect(managerQuery.mock.calls.filter(([sql]) => String(sql).includes('AS spent'))).toEqual([]);
      // …and the verdict the sole caller reads is byte-identical to before.
      expect(res.configured).toBe(false);
      expect(res.canProceed).toBe(true);
      expect(res.reservationId).toBeNull();
      expect(res.blockedBy).toBeNull();
      expect(res.spentCredits).toBe(0n);
      expect(res.heldCredits).toBe(0n);
      expect(res.remainingCredits).toBe(0n);
      expect(transactionMock).not.toHaveBeenCalled();
    });

    /**
     * F2 — the per-org pg_advisory_xact_lock serialises same-org reservers, so the
     * partial-unique-index 23505 catch is unreachable via real concurrency and had
     * NO test. This forces the in-lock INSERT to lose the unique-index race and
     * asserts the re-read + replayVerdict validation, so the catch cannot regress
     * into a 500 (or a blind grant) unnoticed.
     */
    describe('F2: the 23505 loser-replay catch (unreachable via real concurrency, so unit-pinned here)', () => {
      const at = new Date('2026-08-15T12:00:00.000Z');
      const { periodStart } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, at);
      const amountMicro = 10_000_000n; // 10 credits

      /** A pg unique-violation the way TypeORM surfaces it: QueryFailedError carrying driverError.code. */
      const uniqueViolation = () => new QueryFailedError('INSERT INTO credit_reservations …', [], Object.assign(new Error('duplicate key value violates unique constraint "credit_reservations_idem_idx"'), { code: '23505' }));

      /** Build a service whose in-lock INSERT loses the race (throws 23505), with resRepo.findOne returning the committed winner. */
      function makeSvcThatLoses23505(committed: Partial<CreditReservation>) {
        const policy: ResolvedCreditPolicy = { ...defaultPolicy, isDefault: false, allotmentCredits: 1000n };
        const managerQuery = jest.fn().mockImplementation((sql: unknown) => {
          const s = String(sql);
          if (s.includes('AS spent')) return Promise.resolve([{ spent: '0', held: '0' }]);
          if (s.includes('AS settled_until')) return Promise.resolve([ledgerStateRow('1000', periodStart)]); // live grant → configured
          return Promise.resolve([]);
        });
        const em = {
          query: managerQuery,
          getRepository: () => ({
            findOne: jest.fn().mockResolvedValue(null), // nothing visible under the lock — the winner commits after this read…
            create: (r: unknown) => r,
            save: jest.fn().mockRejectedValue(uniqueViolation()), // …then our INSERT collides with it
          }),
        };
        // reserve() now calls transaction('READ COMMITTED', runner); the runner rejects, hitting the .catch.
        const transaction = jest.fn().mockImplementation((_iso: unknown, cb: (em: unknown) => unknown) => Promise.resolve().then(() => cb(em))) as unknown as DataSource['transaction'];
        const ds = { manager: { query: managerQuery }, transaction } as unknown as DataSource;
        const resFindOne = jest.fn().mockResolvedValue(committed);
        const resRepo = { findOne: resFindOne } as unknown as Repository<CreditReservation>;
        const policySvc = { getForOrg: jest.fn().mockResolvedValue(policy) } as unknown as CreditPolicyService;
        const svc = new CreditReservationService(ds, resRepo, policySvc, { ensureAllotment: jest.fn() } as unknown as PeriodCloseService);
        return { svc, resFindOne };
      }

      it('a 23505 on the held-row INSERT re-reads the committed winner and returns ITS replay verdict, NOT a 500', async () => {
        const committed = { id: 'res-winner', status: 'held', periodStart, amountCreditsMicro: amountMicro } as CreditReservation;
        const { svc, resFindOne } = makeSvcThatLoses23505(committed);

        const res: CreditReserveResult = await svc.reserve('org-1', '10000000', at, 'run-x');

        expect(res.canProceed).toBe(true);
        expect(res.blockedBy).toBeNull();
        expect(res.reservationId).toBe('res-winner');
        // The re-read is the committed winner for THIS (org, key).
        expect(resFindOne).toHaveBeenCalledWith({ where: { orgId: 'org-1', idempotencyKey: 'run-x' } });
      });

      it('the 23505 path VALIDATES the re-read winner — a committed row for a DIFFERENT amount replays IDEMPOTENCY_MISMATCH, not a blind grant', async () => {
        const committedDifferent = { id: 'res-winner', status: 'held', periodStart, amountCreditsMicro: 5_000_000n } as CreditReservation;
        const { svc } = makeSvcThatLoses23505(committedDifferent);

        const res = await svc.reserve('org-1', '10000000', at, 'run-x');

        expect(res.canProceed).toBe(false);
        expect(res.blockedBy).toBe('IDEMPOTENCY_MISMATCH');
        expect(res.reservationId).toBeNull();
      });
    });
  });

  it('release of an absent reservation is an idempotent no-op', async () => {
    const chain = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    };
    const em = { getRepository: () => ({ createQueryBuilder: () => chain, save: jest.fn() }) };
    const transaction = jest.fn().mockImplementation((cb: (em: unknown) => unknown) => cb(em)) as unknown as DataSource['transaction'];
    const { svc } = makeSvc({ transaction });
    const rel = await svc.release('org-1', '00000000-0000-0000-0000-000000000000');
    expect(rel).toEqual({ released: false, status: 'noop' });
  });

  it('consume of an absent reservation is an idempotent no-op', async () => {
    const chain = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    };
    const em = { getRepository: () => ({ createQueryBuilder: () => chain, save: jest.fn() }) };
    const transaction = jest.fn().mockImplementation((cb: (em: unknown) => unknown) => cb(em)) as unknown as DataSource['transaction'];
    const { svc } = makeSvc({ transaction });
    const con = await svc.consume('org-1', '00000000-0000-0000-0000-000000000000');
    expect(con).toEqual({ consumed: false, status: 'noop' });
  });

  /**
   * TOK-BUG-012 — the absolute hold TTL used to reclaim LIVE holds with no way
   * for the owner to keep its hold alive and no way to detect the loss. These
   * cover the row-state branches; the reap-vs-active-hold race itself needs a
   * real DB and lives in credit-reservation.service.int-spec.ts.
   */
  describe('TOK-BUG-012 heartbeat + detectable reap', () => {
    /** Mock one locked-row read; returns the row object so assertions can read back writes. */
    function withRow(row: Partial<CreditReservation> | null) {
      const save = jest.fn().mockImplementation((r: unknown) => Promise.resolve(r));
      const chain = { setLock: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(row) };
      const em = { getRepository: () => ({ createQueryBuilder: () => chain, save }) };
      const transaction = jest.fn().mockImplementation((cb: (em: unknown) => unknown) => cb(em)) as unknown as DataSource['transaction'];
      return { ...makeSvc({ transaction }), save };
    }

    it("consume of a REAPED hold reports 'expired', not 'noop' — svc must be able to re-gate", async () => {
      const { svc, save } = withRow({ id: 'res-1', status: 'expired' });
      expect(await svc.consume('org-1', 'res-1')).toEqual({ consumed: false, status: 'expired' });
      expect(save).not.toHaveBeenCalled();
    });

    it("consume of an already-consumed hold still reports the benign 'noop'", async () => {
      const { svc } = withRow({ id: 'res-1', status: 'consumed' });
      expect(await svc.consume('org-1', 'res-1')).toEqual({ consumed: false, status: 'noop' });
    });

    it('extend pushes a held hold to min(periodEnd, now + max-hold TTL)', async () => {
      const at = new Date('2026-07-15T12:00:00.000Z');
      const periodEnd = new Date('2026-08-01T00:00:00.000Z');
      const row = { id: 'res-1', status: 'held' as const, periodEnd, expiresAt: new Date('2026-07-15T11:05:00.000Z') };
      const { svc, save } = withRow(row);

      const res = await svc.extend('org-1', 'res-1', at);

      expect(res.extended).toBe(true);
      expect(res.status).toBe('extended');
      expect(res.expiresAt).toEqual(new Date('2026-07-15T12:15:00.000Z')); // +15min default TTL
      expect(save).toHaveBeenCalledTimes(1);
      expect(row.expiresAt).toEqual(new Date('2026-07-15T12:15:00.000Z'));
    });

    it('extend never pushes a hold past the period it gates', async () => {
      const periodEnd = new Date('2026-08-01T00:00:00.000Z');
      const at = new Date(periodEnd.getTime() - 60_000); // 1 min left, TTL is 15
      const { svc } = withRow({ id: 'res-1', status: 'held', periodEnd, expiresAt: at });
      expect((await svc.extend('org-1', 'res-1', at)).expiresAt).toEqual(periodEnd);
    });

    it("extend of a REAPED hold reports 'expired' so the owner learns it lost capacity before charging", async () => {
      const { svc, save } = withRow({ id: 'res-1', status: 'expired' });
      expect(await svc.extend('org-1', 'res-1')).toEqual({ extended: false, status: 'expired', expiresAt: null });
      expect(save).not.toHaveBeenCalled();
    });

    it('extend of a released / absent reservation is an idempotent no-op', async () => {
      expect(await withRow({ id: 'res-1', status: 'released' }).svc.extend('org-1', 'res-1')).toEqual({ extended: false, status: 'noop', expiresAt: null });
      expect(await withRow(null).svc.extend('org-1', 'nope')).toEqual({ extended: false, status: 'noop', expiresAt: null });
    });
  });

  /**
   * RES-TOK-3: a total DB outage on the reserve() read/transaction path
   * (previously an accidental generic 500 via GlobalExceptionFilter) now
   * surfaces as a distinct, retryable 503 CREDIT_CHECK_UNAVAILABLE — but ONLY
   * for a connection-class failure, and NEVER for the narrow
   * org_subscriptions fail-open or the amount-guard 400 (both unchanged).
   */
  describe('RES-TOK-3 infra-outage classification', () => {
    function pgErr(code: string, message = 'pg error'): Error {
      return Object.assign(new Error(message), { code });
    }

    it('an infra-class failure reading the grants (pre-transaction ds.manager read) surfaces as 503 CREDIT_CHECK_UNAVAILABLE', async () => {
      const { svc, ds } = makeSvc({ sums: '0' });
      (ds.manager.query as jest.Mock).mockRejectedValue(pgErr('08006', 'connection failure'));
      await expect(svc.reserve('org-1', '10000000')).rejects.toBeInstanceOf(CreditCheckUnavailableException);
    });

    it('an infra-class failure inside the advisory-lock transaction surfaces as 503 CREDIT_CHECK_UNAVAILABLE', async () => {
      const transaction = jest.fn().mockRejectedValue(pgErr('57P01', 'admin_shutdown')) as unknown as DataSource['transaction'];
      // Configured (real grants, no billing block) so reserve() actually opens the transaction.
      const { svc } = makeSvc({ policy: { isDefault: false, overageCapCredits: null }, sums: '100000000', transaction });
      await expect(svc.reserve('org-1', '10000000')).rejects.toBeInstanceOf(CreditCheckUnavailableException);
    });

    it('a query/constraint error (NOT connection-class) inside the transaction stays an unclassified error, unchanged — negative control proving this is not "always 503 on any failure"', async () => {
      const constraintErr = pgErr('23503', 'foreign_key_violation');
      const transaction = jest.fn().mockRejectedValue(constraintErr) as unknown as DataSource['transaction'];
      const { svc } = makeSvc({ policy: { isDefault: false, overageCapCredits: null }, sums: '100000000', transaction });
      await expect(svc.reserve('org-1', '10000000')).rejects.toBe(constraintErr);
    });

    it('a connection-class failure from policy.getForOrg (already classified at its own source) passes through as the SAME 503, not double-wrapped', async () => {
      const already = new CreditCheckUnavailableException(pgErr('08006'));
      const ds = { manager: { query: jest.fn() }, transaction: jest.fn() } as unknown as DataSource;
      const resRepo = { findOne: jest.fn() } as unknown as Repository<CreditReservation>;
      const policySvc = { getForOrg: jest.fn().mockRejectedValue(already) } as unknown as CreditPolicyService;
      const svc = new CreditReservationService(ds, resRepo, policySvc, { ensureAllotment: jest.fn() } as unknown as PeriodCloseService);
      let caught: unknown;
      try {
        await svc.reserve('org-1', '10000000');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(already);
    });

    it('the amount-guard 400 is unaffected — still a plain BadRequestException, never reclassified', async () => {
      const { svc } = makeSvc({});
      await expect(svc.reserve('org-1', '-5')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('the narrow org_subscriptions fail-open is UNCHANGED even for a connection-class error — reserve() still resolves configured:false/canProceed:true, no 503', async () => {
      const subsFindOneBy = jest.fn().mockRejectedValue(pgErr('08006', 'connection failure'));
      const { svc } = makeSvc({ subsFindOneBy, sums: '0' });
      const res = await svc.reserve('org-1', '10000000');
      expect(res.blockedBy).toBeNull();
      expect(res.canProceed).toBe(true);
    });
  });
});

describe('computeReservationExpiry (TOK-BUG-002 absolute hold TTL)', () => {
  const now = new Date('2026-07-15T12:00:00.000Z');
  const periodEnd = new Date('2026-08-01T00:00:00.000Z'); // ~17 days out

  it('caps at now + maxHoldMs when that is SOONER than periodEnd (the common case)', () => {
    const maxHoldMs = 15 * 60 * 1000; // 15 min
    expect(computeReservationExpiry(now, periodEnd, maxHoldMs)).toEqual(new Date('2026-07-15T12:15:00.000Z'));
  });

  it('falls back to periodEnd when now + maxHoldMs would exceed it (near the period boundary)', () => {
    const near = new Date('2026-07-31T23:50:00.000Z'); // 10 min before periodEnd
    const maxHoldMs = 15 * 60 * 1000; // 15 min > 10 min remaining → periodEnd wins
    expect(computeReservationExpiry(near, periodEnd, maxHoldMs)).toEqual(periodEnd);
  });

  it('is exactly periodEnd when now + maxHoldMs equals it (boundary is inclusive of periodEnd)', () => {
    const at = new Date(periodEnd.getTime() - 60_000);
    expect(computeReservationExpiry(at, periodEnd, 60_000)).toEqual(periodEnd);
  });
});

/**
 * FLUX-UX-1 C1 — velocity caps on the RESERVE path.
 *
 * This is the half that is easy to forget: creditVerdict gates run admission,
 * but reserve() is what gates Assist turns and diagnosis. A daily cap enforced
 * only on the verdict side would be silently bypassed by every Assist turn, so
 * these tests exist to keep the two paths honest about the same caps.
 *
 * The transaction is mocked, so the advisory-lock serialisation itself is still
 * the int-spec's job; what is proved here is the window arithmetic, the
 * boundWindow attribution, and that an uncapped org issues no window queries.
 */
describe('CreditReservationService.reserve — velocity caps', () => {
  const at = new Date('2026-08-05T13:00:00.000Z'); // a Wednesday
  const dayStart = new Date('2026-08-05T00:00:00.000Z');
  const weekStart = new Date('2026-08-03T00:00:00.000Z'); // ISO week began Mon the 3rd

  interface WindowSums {
    period?: string;
    day?: string;
    week?: string;
  }

  /**
   * Dispatches each SUM by TABLE and by the window its start-date parameter
   * identifies, rather than by call order — call order is exactly the thing
   * these tests must not be coupled to.
   */
  function makeReserveSvc(opts: { policy?: Partial<ResolvedCreditPolicy>; grants?: string; usage?: WindowSums; flowCompute?: WindowSums; held?: WindowSums }) {
    const policy: ResolvedCreditPolicy = {
      orgId: 'org-1',
      billingMode: BillingModeENUM.PREPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      prior: null,
      allotmentCredits: 1000n,
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [80, 95],
      negotiatedOverageRateMicroCents: null,
      dailyCutoffCredits: null,
      weeklyCutoffCredits: null,
      dailyWarningCredits: null,
      weeklyWarningCredits: null,
      isDefault: false,
      ...opts.policy,
    };

    const windowOf = (start: unknown): keyof WindowSums => {
      const t = (start as Date).getTime();
      if (t === dayStart.getTime()) return 'day';
      if (t === weekStart.getTime()) return 'week';
      return 'period';
    };
    const pick = (sums: WindowSums | undefined, start: unknown): string => sums?.[windowOf(start)] ?? '0';

    const windowUsedCalls: string[] = [];
    // The period ledger and each velocity window are ONE statement each — that
    // single-snapshot read is the fix for the READ COMMITTED skew, so the mock
    // dispatches on the SHAPE each statement returns ({spent,held} vs {used}),
    // still keyed by the window its start-date parameter names rather than by
    // call order. Call order is exactly what these tests must not couple to.
    const query = jest.fn().mockImplementation((sql: unknown, params: unknown[] = []) => {
      const text = String(sql);
      if (text.includes('pg_advisory_xact_lock')) return Promise.resolve([]);
      if (text.includes('AS settled_until')) return Promise.resolve([ledgerStateRow(opts.grants ?? '1000', new Date('2026-08-01T00:00:00.000Z'))]);
      if (text.includes('AS spent')) {
        const spent = BigInt(opts.usage?.period ?? '0') + BigInt(opts.flowCompute?.period ?? '0');
        return Promise.resolve([{ spent: spent.toString(), held: opts.held?.period ?? '0' }]);
      }
      if (text.includes('AS used')) {
        windowUsedCalls.push(windowOf(params[1]));
        const used = BigInt(pick(opts.usage, params[1])) + BigInt(pick(opts.flowCompute, params[1])) + BigInt(pick(opts.held, params[1]));
        return Promise.resolve([{ used: used.toString() }]);
      }
      throw new Error(`unmocked query: ${text}`);
    });

    const saved = { id: 'res-1' };
    const save = jest.fn().mockImplementation((r: Record<string, unknown>) => Promise.resolve({ ...r, ...saved }));
    const em = {
      query,
      getRepository: () => ({ findOne: jest.fn().mockResolvedValue(null), create: (r: unknown) => r, save }),
    };
    // reserve() pins isolation (F1): transaction('READ COMMITTED', runner) — the runner is the SECOND arg.
    const transaction = jest.fn().mockImplementation((_iso: unknown, cb: (em: unknown) => unknown) => cb(em)) as unknown as DataSource['transaction'];
    const ds = { manager: { query }, transaction } as unknown as DataSource;
    const resRepo = { findOne: jest.fn() } as unknown as Repository<CreditReservation>;
    const policySvc = { getForOrg: jest.fn().mockResolvedValue(policy) } as unknown as CreditPolicyService;
    const svc = new CreditReservationService(ds, resRepo, policySvc, { ensureAllotment: jest.fn() } as unknown as PeriodCloseService);
    return { svc, save, query, windowUsedCalls };
  }

  it('refuses the hold when it would push the day window past its cutoff, and names DAY', async () => {
    // 9 credits already spent today against a 10/day cutoff; a 2-credit hold would make 11.
    const { svc, save } = makeReserveSvc({ policy: { dailyCutoffCredits: 10n }, usage: { period: '9000000', day: '9000000' } });
    const res = await svc.reserve('org-1', '2000000', at);
    expect(res.canProceed).toBe(false);
    expect(res.blockedBy).toBe('CREDITS');
    expect(res.boundWindow).toBe('DAY');
    expect(res.reservationId).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('grants a hold that lands EXACTLY on the daily cutoff (boundary: refusal is >, not >=)', async () => {
    // 9 spent + 1 reserved = exactly 10 against a 10/day cutoff — allowed.
    const { svc, save } = makeReserveSvc({ policy: { dailyCutoffCredits: 10n }, usage: { period: '9000000', day: '9000000' } });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(true);
    expect(res.blockedBy).toBeNull();
    expect(res.boundWindow).toBeNull();
    expect(res.reservationId).toBe('res-1');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('names WEEK when the weekly cutoff binds and the daily one still has headroom', async () => {
    const { svc } = makeReserveSvc({
      policy: { dailyCutoffCredits: 100n, weeklyCutoffCredits: 20n },
      usage: { period: '20000000', day: '1000000', week: '20000000' },
    });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(false);
    expect(res.boundWindow).toBe('WEEK');
  });

  it('names PERIOD when only the billing-period limit binds', async () => {
    const { svc } = makeReserveSvc({
      policy: { dailyCutoffCredits: 1000n },
      grants: '100',
      usage: { period: '100000000', day: '1000000' },
    });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(false);
    expect(res.boundWindow).toBe('PERIOD');
  });

  it('names the NARROWEST window when the day cap and the billing period both bind', async () => {
    const { svc } = makeReserveSvc({
      policy: { dailyCutoffCredits: 5n },
      grants: '100',
      usage: { period: '100000000', day: '100000000' },
    });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(false);
    expect(res.boundWindow).toBe('DAY');
  });

  it('counts outstanding holds taken TODAY against the day window', async () => {
    // Nothing spent, but 10 credits are already held today against a 10/day cutoff.
    const { svc, save } = makeReserveSvc({ policy: { dailyCutoffCredits: 10n }, held: { period: '10000000', day: '10000000' } });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(false);
    expect(res.boundWindow).toBe('DAY');
    expect(save).not.toHaveBeenCalled();
  });

  it('an org with NO caps issues NO window queries and still gets its hold', async () => {
    const { svc, save, windowUsedCalls } = makeReserveSvc({ usage: { period: '10000000' } });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(true);
    expect(res.reservationId).toBe('res-1');
    expect(save).toHaveBeenCalledTimes(1);
    // Negative control for "uncapped orgs pay nothing": the `AS used` statement
    // is unique to a velocity window, so zero calls means zero window measurement.
    expect(windowUsedCalls).toEqual([]);
  });

  it('measures only the configured window (daily-only org never queries the week window)', async () => {
    const { svc, windowUsedCalls } = makeReserveSvc({ policy: { dailyCutoffCredits: 1000n }, usage: { period: '1000000' } });
    await svc.reserve('org-1', '1000000', at);
    expect(windowUsedCalls).toEqual(['day']);
  });

  it('LANDMINE (C5): velocity caps leave a never-metered org unconfigured — fails open, no transaction, no window queries', async () => {
    const { svc, windowUsedCalls } = makeReserveSvc({
      policy: { dailyCutoffCredits: 1n, weeklyCutoffCredits: 1n },
      grants: '0',
      usage: { period: '999000000', day: '999000000' },
    });
    const res = await svc.reserve('org-1', '10000000', at);
    expect(res.configured).toBe(false);
    expect(res.canProceed).toBe(true);
    expect(res.blockedBy).toBeNull();
    expect(res.boundWindow).toBeNull();
    expect(windowUsedCalls).toEqual([]);
  });

  it('period-scoped fields are unaffected by a velocity refusal — the org really does still have monthly headroom', async () => {
    const { svc } = makeReserveSvc({ policy: { dailyCutoffCredits: 5n }, grants: '1000', usage: { period: '10000000', day: '10000000' } });
    const res = await svc.reserve('org-1', '1000000', at);
    expect(res.canProceed).toBe(false);
    expect(res.boundWindow).toBe('DAY');
    expect(res.grantedCredits).toBe(1000n);
    expect(res.spentCredits).toBe(10n);
    expect(res.remainingCredits).toBe(990n);
  });

  it('velocity window SQL queries usage_events and credit_reservations without referencing flow_compute_events', async () => {
    const { svc, query } = makeReserveSvc({ policy: { dailyCutoffCredits: 1000n }, usage: { period: '1000000' } });
    await svc.reserve('org-1', '1000000', at);
    const usedSql = query.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => sql.includes('AS used'));
    expect(usedSql).toBeDefined();
    expect(usedSql).toContain('usage_events');
    expect(usedSql).toContain('credit_reservations');
    expect(usedSql).not.toContain('flow_compute_events');
  });
});
