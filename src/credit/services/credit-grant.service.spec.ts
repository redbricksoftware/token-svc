import { BadRequestException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditGrant } from '../entities/credit-grant.entity.js';
import { CreditGrantService } from './credit-grant.service.js';

/**
 * TOK-QUAL-005 (bryced ruling 2026-08-02): negative ADJUSTMENT grants are
 * allowed so an operator can claw back credits granted in error, but a
 * clawback must never take the org below a zero balance.
 *
 * Two enforcement points, deliberately split: the DB CHECK
 * (1781035000000-credit-grant-adjustment-clawback) owns the SIGN rule and is
 * the hard invariant — its coverage is in credit-grant.service.int-spec.ts,
 * where a real Postgres can reject the write. This file owns the source rule and the
 * positive path; the balance floor reads the shared period ledger under the
 * org's credit lock, so it is tested against a real Postgres too.
 */
describe('CreditGrantService — negative ADJUSTMENT clawback (TOK-QUAL-005)', () => {
  const ORG = '00000000-0000-0000-0000-0000000000a1';

  function makeService() {
    const repo = {
      query: jest.fn(),
      findOneBy: jest.fn().mockResolvedValue(null),
      findOneByOrFail: jest.fn().mockResolvedValue({ id: 'grant-1' }),
      create: jest.fn((v: Partial<CreditGrant>) => v as CreditGrant),
      save: jest.fn().mockResolvedValue({ id: 'grant-saved' }),
      manager: { transaction: jest.fn() },
    };
    const em = { query: jest.fn().mockResolvedValue([]), getRepository: () => repo };
    repo.manager.transaction.mockImplementation((_isolation: unknown, run: (tx: unknown) => unknown) => run(em));
    return { svc: new CreditGrantService(repo as unknown as Repository<CreditGrant>), repo };
  }

  it('rejects a negative amount on any source other than ADJUSTMENT, before touching the DB', async () => {
    for (const source of [CreditGrantSourceENUM.PLAN_ALLOTMENT, CreditGrantSourceENUM.TOP_UP, CreditGrantSourceENUM.PROMO, CreditGrantSourceENUM.ROLLOVER]) {
      const { svc, repo } = makeService();
      await expect(svc.grant({ orgId: ORG, source, amountCredits: -5n })).rejects.toThrow(new BadRequestException(`A negative credit grant is only valid for source=ADJUSTMENT (clawback); got source=${source}.`));
      // No write attempted — the service refuses before the DB has to.
      expect(repo.query).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    }
  });

  it('leaves the positive issue path untouched — no balance check, zero included', async () => {
    const { svc, repo } = makeService();

    // Non-idempotent positive grant: still the plain repo.save path.
    await svc.grant({ orgId: ORG, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 100n });
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(repo.query).not.toHaveBeenCalled();

    // Zero is an issue, not a clawback — the rollover-forfeiture marker in
    // PeriodCloseService writes exactly this and must not hit the guard.
    await svc.grant({ orgId: ORG, source: CreditGrantSourceENUM.ROLLOVER, amountCredits: 0n });
    expect(repo.save).toHaveBeenCalledTimes(2);
    expect(repo.query).not.toHaveBeenCalled();

    // Idempotent positive grant: the original VALUES insert, no balance guard.
    repo.query.mockResolvedValueOnce([{ id: 'grant-2' }]);
    await svc.grant({ orgId: ORG, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, idempotencyKey: 'allotment:1' });
    expect((repo.query.mock.calls[0] as [string])[0]).toContain('INSERT INTO credit_grants');
  });
});

/**
 * billingrecon-1-2: grantDetailed() reports whether THIS call actually inserted
 * the row (vs. returned a pre-existing one on an idempotency-key conflict), so
 * the billing reconciler never counts a no-op collision as a self-heal. These
 * unit tests pin the branch logic against a mocked repo; the REAL ON CONFLICT
 * path (which a mock cannot prove actually inserted) is covered in
 * credit-grant.service.int-spec.ts.
 */
describe('CreditGrantService.grantDetailed — insert signal (billingrecon-1-2)', () => {
  const ORG = '00000000-0000-0000-0000-0000000000b2';

  function makeService() {
    const repo = {
      query: jest.fn(),
      findOneBy: jest.fn().mockResolvedValue(null),
      findOneByOrFail: jest.fn(),
      create: jest.fn((v: Partial<CreditGrant>) => v as CreditGrant),
      save: jest.fn(),
      manager: { transaction: jest.fn() },
    };
    const em = { query: jest.fn().mockResolvedValue([]), getRepository: () => repo };
    repo.manager.transaction.mockImplementation((_isolation: unknown, run: (tx: unknown) => unknown) => run(em));
    return { svc: new CreditGrantService(repo as unknown as Repository<CreditGrant>), repo };
  }

  it('inserted=true when the idempotent INSERT actually writes a row (RETURNING yields an id)', async () => {
    const { svc, repo } = makeService();
    repo.query.mockResolvedValueOnce([{ id: 'grant-new' }]); // INSERT ... RETURNING id fired
    repo.findOneByOrFail.mockResolvedValue({ id: 'grant-new' });

    const res = await svc.grantDetailed({ orgId: ORG, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 5n, idempotencyKey: 'allotment:1' });

    expect(res.inserted).toBe(true);
    expect(res.grant).toEqual({ id: 'grant-new' });
    expect(repo.findOneByOrFail).toHaveBeenCalledWith({ id: 'grant-new' });
  });

  it('inserted=false when ON CONFLICT DO NOTHING returns no row — the pre-existing grant is returned as a no-op', async () => {
    const { svc, repo } = makeService();
    repo.query.mockResolvedValueOnce([]); // conflict: DO NOTHING → no RETURNING row
    repo.findOneByOrFail.mockResolvedValue({ id: 'grant-existing' });

    const res = await svc.grantDetailed({ orgId: ORG, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 5n, idempotencyKey: 'allotment:1' });

    expect(res.inserted).toBe(false);
    expect(res.grant).toEqual({ id: 'grant-existing' });
    // Looked the row up by (orgId, idempotencyKey), the conflict target.
    expect(repo.findOneByOrFail).toHaveBeenCalledWith({ orgId: ORG, idempotencyKey: 'allotment:1' });
  });

  it('inserted=true for a non-idempotent grant (plain save always writes a fresh row)', async () => {
    const { svc, repo } = makeService();
    repo.save.mockResolvedValue({ id: 'grant-saved' });

    const res = await svc.grantDetailed({ orgId: ORG, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 5n });

    expect(res.inserted).toBe(true);
    expect(res.grant).toEqual({ id: 'grant-saved' });
    expect(repo.query).not.toHaveBeenCalled();
  });

  it('grant() stays the bare-CreditGrant surface (unwraps grantDetailed) so existing callers are unaffected', async () => {
    const { svc, repo } = makeService();
    repo.query.mockResolvedValueOnce([{ id: 'grant-new' }]);
    repo.findOneByOrFail.mockResolvedValue({ id: 'grant-new' });

    const grant = await svc.grant({ orgId: ORG, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 5n, idempotencyKey: 'allotment:2' });

    // Not the {grant, inserted} envelope — the raw row, exactly as before.
    expect(grant).toEqual({ id: 'grant-new' });
  });

  it('clawback replays idempotent retry, enforces available balance floor, and listForOrg paginates', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([
        { id: 'g1', createdAt: now },
        { id: 'g2', createdAt: now },
      ]),
    };
    const repo = {
      query: jest.fn(),
      findOneBy: jest.fn(),
      findOneByOrFail: jest.fn().mockResolvedValue({ id: 'g-claw' }),
      create: jest.fn((v: Partial<CreditGrant>) => v as CreditGrant),
      save: jest.fn(async (v: CreditGrant) => ({ ...v, id: 'g-claw' })),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      manager: { transaction: jest.fn() },
    };
    const em = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('settled_until')) {
          return [{
            billing_period: 'MONTHLY',
            prior_period: null,
            prior_until: null,
            terms_set_at: now,
            settled_until: null,
            metering: 'METERED',
            changes: null,
            limit_changes: null,
            grants: [{ id: 'g0', source: CreditGrantSourceENUM.TOP_UP, amount: '50', drawn: '0', granted: now.getTime() * 1000, expires: null, key: null, trial: false }],
          }];
        }
        if (sql.includes('WITH r AS')) return [{ spent: '0', held: '0' }];
        return [];
      }),
      getRepository: () => repo,
    };
    repo.manager.transaction.mockImplementation((_iso: unknown, fn: (tx: unknown) => unknown) => fn(em));
    const svc = new CreditGrantService(repo as unknown as Repository<CreditGrant>);

    // Idempotent replay of existing clawback
    repo.findOneBy.mockResolvedValueOnce({ id: 'existing-claw' });
    const replay = await svc.grantDetailed({ orgId: ORG, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -100n, idempotencyKey: 'claw-1' });
    expect(replay).toEqual({ grant: { id: 'existing-claw' }, inserted: false });

    // Overdraw rejected
    repo.findOneBy.mockResolvedValueOnce(null);
    await expect(
      svc.grantDetailed({ orgId: ORG, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -100n, idempotencyKey: 'claw-2' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Valid clawback within balance
    repo.findOneBy.mockResolvedValueOnce(null);
    const ok = await svc.grantDetailed({ orgId: ORG, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -20n });
    expect(ok.inserted).toBe(true);

    // listForOrg pagination & invalid cursors
    const page = await svc.listForOrg(ORG, { limit: 1, cursor: `${now.toISOString()}|g0` });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe(`${now.toISOString()}|g1`);
    await expect(svc.listForOrg(ORG, { cursor: 'bad' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listForOrg(ORG, { cursor: 'bad-date|id' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
