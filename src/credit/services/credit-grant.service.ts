import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditGrant } from '../entities/credit-grant.entity.js';
import { MICRO_CREDITS_PER_CREDIT } from '../shared/credit.helpers.js';
import { lockOrgCredits, readPeriodBalance, startMetering } from '../shared/period-ledger.js';

export interface GrantCreditInput {
  orgId: string;
  source: CreditGrantSourceENUM;
  amountCredits: bigint;
  expiresAt?: Date;
  periodKey?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Result of `grantDetailed()` — the grant row plus whether THIS call actually
 * inserted it.
 *
 * `inserted` is false when the row already existed and was returned on an
 * idempotency-key conflict (the `ON CONFLICT ... DO NOTHING` path: a concurrent
 * writer — the Stripe webhook, D's PeriodCloseCron, or a retry — won the race
 * first). It lets an idempotent BACKSTOP caller distinguish a real write from a
 * no-op collision so it never over-reports how much it healed
 * (billingrecon-1-2). Ordinary callers keep using `grant()`, which returns the
 * bare `CreditGrant` and never needs the signal.
 */
export interface GrantCreditResult {
  grant: CreditGrant;
  inserted: boolean;
}

/**
 * Idempotent credit-grant write surface. This is the seed path Workstream C's
 * API will drive; A ships it so grants can be manually seeded (plan
 * allotments, top-ups, promos, adjustments) until C exists.
 */
@Injectable()
export class CreditGrantService {
  constructor(@InjectRepository(CreditGrant) private readonly repo: Repository<CreditGrant>) {}

  /**
   * The bare-`CreditGrant` grant surface every ordinary caller uses (Stripe
   * webhook, ops admin controller, D's PeriodCloseService). Behaviour is
   * unchanged — a thin unwrap over `grantDetailed()` (billingrecon-1-2 kept the
   * insert signal ADDITIVE so none of those callers had to change). Pass `em` to
   * write inside the caller's transaction.
   */
  async grant(input: GrantCreditInput, em?: EntityManager): Promise<CreditGrant> {
    return (await this.grantDetailed(input, em)).grant;
  }

  /**
   * Same idempotent write as `grant()`, but also reports whether THIS call
   * actually inserted the row (vs. returned a pre-existing one on an
   * idempotency-key conflict). Only a backstop caller that must not count
   * idempotent no-ops as work done — the billing reconciler — needs the
   * `inserted` flag; see `GrantCreditResult`.
   *
   * Takes the org's credit lock, so that a grant is written either before or after
   * a clawback or a close, never in the middle of one. A caller that passes `em`
   * must hold that lock already.
   */
  async grantDetailed(input: GrantCreditInput, em?: EntityManager): Promise<GrantCreditResult> {
    // TOK-QUAL-005 (bryced ruling 2026-08-02): a negative amount is a
    // CLAWBACK, allowed only on ADJUSTMENT and only down to a zero balance.
    // Routed to its own path so the ordinary issue-credits path below is
    // untouched — it never pays for the extra balance arithmetic.
    if (input.amountCredits < 0n) return this.clawback(input);
    if (em) return this.issue(input, em);
    return this.repo.manager.transaction('READ COMMITTED', async (tx) => {
      await lockOrgCredits(tx, input.orgId);
      return this.issue(input, tx);
    });
  }

  /**
   * Negative ADJUSTMENT: reverses credits granted in error while leaving the
   * original grant on the ledger, never below a zero balance.
   *
   * The balance is the shared ledger definition (what the spend check sees, less
   * outstanding holds), read under the org's credit lock. So two clawbacks, or a
   * clawback and a reserve, cannot both spend the same credits. Usage charged
   * without a hold can still land right after it; the close then forgives the
   * part of the clawback that no credits are left for.
   */
  private async clawback(input: GrantCreditInput): Promise<GrantCreditResult> {
    if (input.source !== CreditGrantSourceENUM.ADJUSTMENT) {
      // Mirrors the DB CHECK so a caller gets a 400 naming the rule rather
      // than a raw 23514 constraint violation surfacing as a 500.
      throw new BadRequestException(`A negative credit grant is only valid for source=${CreditGrantSourceENUM.ADJUSTMENT} (clawback); got source=${input.source}.`);
    }
    return this.repo.manager.transaction('READ COMMITTED', async (em) => {
      await lockOrgCredits(em, input.orgId);
      if (input.idempotencyKey) {
        const existing = await em.getRepository(CreditGrant).findOneBy({ orgId: input.orgId, idempotencyKey: input.idempotencyKey });
        if (existing) return { grant: existing, inserted: false }; // a retry of a clawback that already landed, not an overdraw
      }
      const b = await readPeriodBalance(em, input.orgId, new Date());
      const unspentMicro = b.grantedCredits * MICRO_CREDITS_PER_CREDIT - b.spentMicro - b.heldMicro;
      const available = unspentMicro > 0n ? unspentMicro / MICRO_CREDITS_PER_CREDIT : 0n;
      if (available + input.amountCredits < 0n) {
        throw new BadRequestException(`Clawback of ${-input.amountCredits} credits would take org ${input.orgId} below a zero balance (available: ${available}). Reduce the amount to at most ${available} credits.`);
      }
      return this.issue(input, em);
    });
  }

  private async issue(input: GrantCreditInput, em: EntityManager): Promise<GrantCreditResult> {
    await startMetering(em, input.orgId);
    const repo = em.getRepository(CreditGrant);
    const expiresAt = input.expiresAt ?? null;
    const periodKey = input.periodKey ?? null;
    const metadata = input.metadata ?? {};
    // Normalize '' and undefined to null: both mean "no idempotency". The
    // partial-unique index covers idempotency_key = '' (only NULL is excluded),
    // so storing '' would let a second '' insert throw an unhandled 23505.
    const idempotencyKey = input.idempotencyKey ? input.idempotencyKey : null;

    if (idempotencyKey) {
      // Single-statement idempotent insert. credit_grant_idem_idx is a partial
      // unique index on (org_id, idempotency_key) WHERE idempotency_key IS NOT
      // NULL (Task 5), so a second grant() with the same (orgId, idempotencyKey)
      // conflicts here and is a no-op rather than a duplicate row.
      const inserted: Array<{ id: string }> = await repo.query(
        `INSERT INTO credit_grants (org_id, source, amount_credits, expires_at, period_key, metadata, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [input.orgId, input.source, input.amountCredits.toString(), expiresAt, periodKey, JSON.stringify(metadata), idempotencyKey],
      );
      const insertedId = inserted[0]?.id;
      // A RETURNING row came back only when the INSERT actually fired; ON
      // CONFLICT DO NOTHING yields no row, so its presence IS the insert signal
      // for the raw-SQL path (billingrecon-1-2).
      if (insertedId) return { grant: await repo.findOneByOrFail({ id: insertedId }), inserted: true };
      // Conflict: a prior grant() with this (orgId, idempotencyKey) already landed — return it, no-op.
      return { grant: await repo.findOneByOrFail({ orgId: input.orgId, idempotencyKey }), inserted: false };
    }

    // No idempotency key → a plain INSERT that always writes a fresh row.
    const grant = await repo.save(
      repo.create({
        orgId: input.orgId,
        source: input.source,
        amountCredits: input.amountCredits,
        expiresAt,
        periodKey,
        metadata,
        idempotencyKey,
      }),
    );
    return { grant, inserted: true };
  }

  async listForOrg(
    orgId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{ items: CreditGrant[]; nextCursor: string | null }> {
    const limit = opts.limit == null ? 50 : Math.min(Math.max(Math.trunc(opts.limit), 1), 200);
    const qb = this.repo.createQueryBuilder('g').where('g.orgId = :orgId', { orgId });
    if (opts.cursor) {
      const idx = opts.cursor.lastIndexOf('|');
      if (idx === -1) throw new BadRequestException('invalid grants cursor');
      const createdAtStr = opts.cursor.slice(0, idx);
      const id = opts.cursor.slice(idx + 1);
      const createdAt = new Date(createdAtStr);
      if (Number.isNaN(createdAt.getTime()) || !id) throw new BadRequestException('invalid grants cursor');
      qb.andWhere('(g.createdAt, g.id) < (:cAt, :cId)', { cAt: createdAt, cId: id });
    }
    qb.orderBy('g.createdAt', 'DESC').addOrderBy('g.id', 'DESC').take(limit + 1);
    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null;
    return { items, nextCursor };
  }
}
