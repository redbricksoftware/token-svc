import { randomUUID } from 'node:crypto';
import { DataSource, type EntityTarget, type ObjectLiteral, type Repository } from 'typeorm';
import { ProviderSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/providerSource.enum';
import { ENTITIES } from '../../src/data-source.js';
import { OrgSubscription } from '../../src/billing/entities/org-subscription.entity.js';
import { Plan } from '../../src/billing/entities/plan.entity.js';
import { StripeEvent } from '../../src/billing/entities/stripe-event.entity.js';
import { OrgSubscriptionService } from '../../src/billing/services/org-subscription.service.js';
import { PlanCatalogService } from '../../src/billing/services/plan-catalog.service.js';
import { BillingService } from '../../src/billing/services/billing.service.js';
import { StripeEventService } from '../../src/billing/services/stripe-event.service.js';
import { StripeWebhookService } from '../../src/billing/services/stripe-webhook.service.js';
import { TrueUpService } from '../../src/billing/services/true-up.service.js';
import { CreditOverage } from '../../src/credit-policy/entities/credit-overage.entity.js';
import { SubscriptionLifecycleService } from '../../src/billing/services/subscription-lifecycle.service.js';
import { CreditGrant } from '../../src/credit/entities/credit-grant.entity.js';
import { CreditReservation } from '../../src/credit/entities/credit-reservation.entity.js';
import { FlowComputeEvent } from '../../src/credit/entities/flow-compute-event.entity.js';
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

export const DAY = 86_400_000;
const unix = (at: number): number => Math.floor(at / 1000);

export interface StripeSubscriptionFixture {
  id: string;
  created: number;
  status: string;
  customer: string;
  metadata: { organizationId: string };
  trial_end: number | null;
  default_payment_method?: string;
  collection_method?: string;
  days_until_due?: number;
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  items: { data: Array<{ price: { id: string }; current_period_start: number; current_period_end: number }> };
}

export interface StripeInvoiceFixture {
  id: string;
  customer: string;
  amount_paid: number;
  parent: { type: string; subscription_details: { subscription: string; metadata: { organizationId: string } } };
  lines: { data: Array<{ parent: { type: string }; period: { start: number; end: number } }> };
}

export interface StripeItemFixture {
  id: string;
  customer: string;
  amount: number;
  invoice: string | null;
  metadata: Record<string, string>;
  parent: { type: string; subscription_details: { subscription: string } } | null;
}

/** The real credit and billing services on a real database, with an in-memory Stripe. */
export async function creditKit() {
  const infra = await acquireIntInfra();
  const ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, extra: { max: 20 } });
  await ds.initialize();
  const repo = <T extends ObjectLiteral>(e: EntityTarget<T>): Repository<T> => ds.getRepository(e);

  const stripeSubs = new Map<string, StripeSubscriptionFixture>();
  /** The paid invoices Stripe holds, newest first: every {@link invoice} with an amount, and those of a trial once their event is sent. */
  const paidInvoices: StripeInvoiceFixture[] = [];
  const invoiceItems: StripeItemFixture[] = [];
  /** Invoices that were asked for, unlike those that a subscription makes by itself. */
  const madeInvoices: Array<Record<string, unknown> & { id: string }> = [];
  /** Pages to pay on. One that is open can be paid at any moment. */
  const checkouts: Array<{ id: string; customer: string; mode: string; status: string; url: string }> = [];
  const answers = new Map<string, unknown>();
  /** As Stripe does: the same idempotency key gets the first answer again. */
  const once = <T>(key: string, make: () => T): Promise<T> => {
    if (!answers.has(key)) answers.set(key, make());
    return Promise.resolve(structuredClone(answers.get(key)) as T);
  };
  const stripe = {
    constructEvent: (raw: Buffer): unknown => JSON.parse(raw.toString()),
    trialGrantCredits: 500n,
    graceDays: 7,
    client: {
      subscriptions: {
        retrieve: (id: string) => (stripeSubs.has(id) ? Promise.resolve(structuredClone(stripeSubs.get(id))) : Promise.reject(Object.assign(new Error(`No such subscription: '${id}'`), { code: 'resource_missing', statusCode: 404 }))),
        list: ({ customer }: { customer: string }) => Promise.resolve({ data: structuredClone([...stripeSubs.values()].filter((s) => s.customer === customer && s.status !== 'canceled')) }),
      },
      checkout: {
        sessions: {
          create: ({ customer, mode }: { customer: string; mode: string }, { idempotencyKey }: { idempotencyKey: string }) =>
            once(idempotencyKey, () => {
              const made = { id: `cs_${randomUUID()}`, customer, mode, status: 'open', url: 'https://checkout.invalid' };
              checkouts.push(made);
              return made;
            }),
          list: ({ customer }: { customer: string }) => Promise.resolve({ data: structuredClone(checkouts.filter((c) => c.customer === customer && c.status === 'open')) }),
          retrieve: (id: string) => Promise.resolve(structuredClone(checkouts.find((c) => c.id === id))),
          expire: (id: string) => {
            const page = checkouts.find((c) => c.id === id && c.status === 'open');
            if (!page) return Promise.reject(new Error('Only Checkout Sessions with a status in ["open"] can be expired.'));
            page.status = 'expired';
            return Promise.resolve(structuredClone(page));
          },
        },
      },
      invoices: {
        list: ({ subscription, limit }: { subscription: string; limit: number }) => Promise.resolve({ data: structuredClone(paidInvoices.filter((i) => i.parent?.subscription_details.subscription === subscription).slice(0, limit)) }),
        create: (params: Record<string, unknown> & { customer: string }, { idempotencyKey }: { idempotencyKey: string }) =>
          once(idempotencyKey, () => {
            const made = { id: `in_${randomUUID()}`, ...params };
            madeInvoices.push(made);
            for (const item of invoiceItems) if (item.customer === params.customer) item.invoice ??= made.id;
            return made;
          }),
      },
      invoiceItems: {
        list: ({ customer }: { customer: string }) => structuredClone(invoiceItems.filter((i) => i.customer === customer)),
        retrieve: (id: string) => {
          const item = invoiceItems.find((i) => i.id === id);
          return item ? Promise.resolve(structuredClone(item)) : Promise.reject(Object.assign(new Error(`No such invoiceitem: '${id}'`), { code: 'resource_missing', statusCode: 404 }));
        },
        create: ({ subscription, ...params }: Pick<StripeItemFixture, 'customer' | 'amount' | 'metadata'> & { subscription?: string }, { idempotencyKey }: { idempotencyKey: string }) =>
          once(idempotencyKey, () => {
            const made = { id: `ii_${randomUUID()}`, ...params, invoice: null, parent: subscription ? { type: 'subscription_details', subscription_details: { subscription } } : null };
            invoiceItems.push(made);
            return made;
          }),
      },
    },
  };
  const pricing = { currentOrNull: () => Promise.resolve(990_000n), current: () => Promise.resolve(990_000n) };

  const subsRepo = repo(OrgSubscription);
  const policy = new CreditPolicyService(repo(OrgCreditPolicy));
  const grants = new CreditGrantService(repo(CreditGrant));
  const close = new PeriodCloseService(ds, policy, grants, pricing as never, subsRepo);
  const gate = new CreditGateService(policy, new CreditLedgerService(ds), repo(UsageEvent), repo(FlowComputeEvent), subsRepo, repo(CreditReservation), close);
  const reservations = new CreditReservationService(ds, repo(CreditReservation), policy, subsRepo, close);
  const subs = new OrgSubscriptionService(subsRepo, repo(Plan), stripe as never, policy, close);
  const lifecycle = new SubscriptionLifecycleService(subsRepo, stripe as never);
  const billing = new BillingService(stripe as never, subs, repo(Plan), pricing, repo(CreditGrant));
  const catalog = new PlanCatalogService(repo(Plan), subs, policy, billing);
  const trueUp = new TrueUpService(stripe as never, close, repo(CreditOverage), pricing, subs);
  const webhook = new StripeWebhookService(stripe as never, new StripeEventService(repo(StripeEvent)), grants, subs, policy, lifecycle, trueUp, repo(CreditGrant));

  const org = async (): Promise<string> => (await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name) VALUES ('credit-kit') RETURNING id`))[0].id;
  /** The database's clock. In a container it can be some 100 ms away from this process's. */
  const clock = async (): Promise<Date> => (await ds.query<Array<{ t: Date }>>(`SELECT clock_timestamp() AS t`))[0].t;
  /** What is spent now is stamped by the database's clock, like the changes of terms, metering and payment it has to be told apart from. */
  const spend = async (orgId: string, at: Date, credits: number): Promise<void> => {
    const occurredAt = Math.abs(at.getTime() - Date.now()) < 1000 ? await clock() : at;
    await ds.query(`INSERT INTO flow_compute_events (org_id, flow_run_id, duration_ms, credits_charged_micro, occurred_at) VALUES ($1, $2, 1, $3, $4)`, [orgId, randomUUID(), credits * 1_000_000, occurredAt]);
  };
  // One cent per credit, so that a charge of n credits is a cost of n cents.
  const models = { resolvePriceAt: async () => ({ model: await repo(Model).findOneOrFail({ where: {} }), price: await repo(ModelPrice).findOneOrFail({ where: {} }) }) };
  const cost = { microCents: (_price: unknown, tokens: { inputTokens: bigint }) => tokens.inputTokens * 1_000_000n };
  const usage = new UsageService(repo(Organization), repo(UsageEvent), models as never, cost, ds, { incrBy: () => Promise.resolve() } as never, { get: () => undefined } as never, { add: () => Promise.resolve() } as never, {} as never, reservations, {
    resolveAt: () => Promise.resolve(1_000_000n),
  } as never);
  /** Charges `credits` now, like {@link spend}, through the real recording of usage; from a reservation when one is named. */
  const charge = async (orgId: string, credits: number, creditReservationId?: string): Promise<void> => {
    const dto = { llm: 'any', model: 'any', name: 'assist', occurredAt: (await clock()).toISOString(), inputTokens: String(credits), outputTokens: '0' };
    await usage.record(orgId, dto, { providerSource: ProviderSourceENUM.PLATFORM }, { creditReservationId });
  };
  const send = (type: string, object: unknown) => {
    if (type === 'invoice.paid' && !paidInvoices.includes(object as StripeInvoiceFixture)) paidInvoices.unshift(object as StripeInvoiceFixture);
    return webhook.handle(Buffer.from(JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object } })), 'sig');
  };
  /** An org whose Stripe customer is `cus_<org>`, as after a checkout was opened. */
  const customerOrg = async (): Promise<string> => {
    const orgId = await org();
    await subs.ensureRow(orgId);
    await subsRepo.update({ organizationId: orgId }, { stripeCustomerId: `cus_${orgId}` });
    return orgId;
  };
  const stripeSub = (orgId: string, id: string, status: string, start: number, end: number, trialEnd: number | null = null): StripeSubscriptionFixture => {
    const s: StripeSubscriptionFixture = {
      id: `sub_${orgId}_${id}`,
      created: unix(start),
      status,
      customer: `cus_${orgId}`,
      metadata: { organizationId: orgId },
      trial_end: trialEnd === null ? null : unix(trialEnd),
      cancel_at_period_end: false,
      cancel_at: null,
      items: { data: [{ price: { id: 'price_team' }, current_period_start: unix(start), current_period_end: unix(end) }] },
    };
    stripeSubs.set(s.id, s);
    return s;
  };
  const invoice = (s: StripeSubscriptionFixture, start: number, end: number, amountPaid: number): StripeInvoiceFixture => {
    const i: StripeInvoiceFixture = {
      id: `in_${randomUUID()}`,
      customer: s.customer,
      amount_paid: amountPaid,
      parent: { type: 'subscription_details', subscription_details: { subscription: s.id, metadata: s.metadata } },
      lines: { data: [{ parent: { type: 'subscription_item_details' }, period: { start: unix(start), end: unix(end) } }] },
    };
    if (amountPaid > 0) paidInvoices.unshift(i);
    return i;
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
    subs,
    subsRepo,
    lifecycle,
    billing,
    catalog,
    webhook,
    trueUp,
    stripe,
    stripeSubs,
    checkouts,
    invoiceItems,
    madeInvoices,
    org,
    clock,
    spend,
    charge,
    send,
    customerOrg,
    stripeSub,
    invoice,
    allotments,
  };
}

export type CreditKit = Awaited<ReturnType<typeof creditKit>>;
