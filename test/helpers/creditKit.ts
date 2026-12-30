import { randomUUID } from 'node:crypto';
import { DataSource, type EntityTarget, type ObjectLiteral, type Repository } from 'typeorm';
import { ENTITIES } from '../../src/data-source.js';
import { CreditGrant } from '../../src/credit/entities/credit-grant.entity.js';
import { CreditReservation } from '../../src/credit/entities/credit-reservation.entity.js';
import { CreditGrantService } from '../../src/credit/services/credit-grant.service.js';
import { CreditLedgerService } from '../../src/credit/services/credit-ledger.service.js';
import { CreditGateService } from '../../src/credit-policy/services/credit-gate.service.js';
import { CreditPolicyService } from '../../src/credit-policy/services/credit-policy.service.js';
import { CreditReservationService } from '../../src/credit-policy/services/credit-reservation.service.js';
import { PeriodCloseService } from '../../src/credit-policy/services/period-close.service.js';
import { OrgCreditPolicy } from '../../src/organizations/entities/org-credit-policy.entity.js';
import { Model } from '../../src/catalog/entities/model.entity.js';
import { ModelPrice } from '../../src/catalog/entities/model-price.entity.js';
import { Organization } from '../../src/organizations/entities/organization.entity.js';
import { UsageEvent } from '../../src/usage/entities/usage-event.entity.js';
import { UsageService } from '../../src/usage/services/usage.service.js';
import { acquireIntInfra } from './intInfra.js';
import { seedOrganization } from './seedOrganization.js';

export const DAY = 86_400_000;

/** The real credit services on a real database (standalone core). */
export async function creditKit() {
  const infra = await acquireIntInfra();
  const ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, extra: { max: 20 } });
  await ds.initialize();
  const repo = <T extends ObjectLiteral>(e: EntityTarget<T>): Repository<T> => ds.getRepository(e);

  const pricing = { currentOrNull: () => Promise.resolve(990_000n), current: () => Promise.resolve(990_000n) };

  const policy = new CreditPolicyService(repo(OrgCreditPolicy));
  const grants = new CreditGrantService(repo(CreditGrant));
  const close = new PeriodCloseService(ds, policy, grants, pricing as never);
  const gate = new CreditGateService(policy, new CreditLedgerService(ds), repo(UsageEvent), repo(CreditReservation), close);
  const reservations = new CreditReservationService(ds, repo(CreditReservation), policy, close);

  const org = async (): Promise<string> => (await seedOrganization(ds, { name: 'credit-kit' })).id;
  /** The database's clock. In a container it can be some 100 ms away from this process's. */
  const clock = async (): Promise<Date> => (await ds.query<Array<{ t: Date }>>(`SELECT clock_timestamp() AS t`))[0].t;
  // One cent per credit, so that a charge of n credits is a cost of n cents.
  const models = { resolvePriceAt: async () => ({ model: await repo(Model).findOneOrFail({ where: {} }), price: await repo(ModelPrice).findOneOrFail({ where: {} }) }) };
  const cost = { microCents: (_price: unknown, tokens: { inputTokens: bigint }) => tokens.inputTokens * 1_000_000n };
  const usage = new UsageService(
    repo(Organization),
    repo(UsageEvent),
    models as never,
    cost,
    ds,
    { incrBy: () => Promise.resolve() } as never,
    { get: () => undefined } as never,
    { add: () => Promise.resolve() } as never,
    reservations,
    { resolveAt: () => Promise.resolve(1_000_000n), resolveAtOrNull: () => Promise.resolve(1_000_000n) } as never,
    { resolvePublished: () => Promise.resolve(null) } as never,
  );
  /** Charges `credits` now through the real recording of usage; from a reservation when one is named. */
  const charge = async (orgId: string, credits: number, creditReservationId?: string): Promise<void> => {
    const dto = { llm: 'any', model: 'any', name: 'assist', occurredAt: (await clock()).toISOString(), inputTokens: String(credits), outputTokens: '0' };
    await usage.record(orgId, dto, { billable: true }, { creditReservationId });
  };
  const spend = async (orgId: string, at: Date, credits: number): Promise<void> => {
    const occurredAt = Math.abs(at.getTime() - Date.now()) < 1000 ? await clock() : at;
    const m = await repo(Model).findOneOrFail({ where: {} });
    const p = await repo(ModelPrice).findOneOrFail({ where: {} });
    await ds.query(
      `INSERT INTO usage_events (org_id, billing_org_id, name, occurred_at, model_id, model_price_id, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_cents, credits_charged_micro, billable, idempotency_key) VALUES ($1, $1, 'kit', $2, $3, $4, $5, 0, 0, 0, $5, $6, true, $7)`,
      [orgId, occurredAt, m.id, p.id, credits, credits * 1_000_000, randomUUID()],
    );
  };
  const allotments = async (orgId: string): Promise<number[]> =>
    (await ds.query<Array<{ a: number }>>(`SELECT amount_credits::int AS a FROM credit_grants WHERE org_id = $1 AND source = 'PLAN_ALLOTMENT' AND metadata ->> 'trial' IS NULL ORDER BY granted_at`, [orgId])).map((r) => r.a);

  return {
    ds,
    policy,
    grants,
    close,
    gate,
    reservations,
    org,
    clock,
    spend,
    charge,
    allotments,
  };
}

export type CreditKit = Awaited<ReturnType<typeof creditKit>>;
