import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type {
  BillingSubmissionDTO,
  CreditGateTransport,
  MeterCapCheckRequestDTO,
  OrgDescendantRowDTO,
  OrgEncryptionKeyStatusDTO,
  OrgRowDTO,
  OrgTreeNodeDTO,
  PostMeterEventDTO,
  PostUsageDTO,
  PreviewBillingTargetDTO,
  TriggerBillingSubmissionDTO,
  UsageBreakdownResponseDTO,
} from '@redbricksoftware/token-svc-sdk';
import { BillingExportService } from '../billing-export/services/billing-export.service.js';
import { BillingTargetsService, toBillingSubmissionDTO } from '../billing-targets/services/billing-targets.service.js';
import { CreditGateService } from '../credit-policy/services/credit-gate.service.js';
import { CreditReservationService } from '../credit-policy/services/credit-reservation.service.js';
import { toCreditReserveResponseDTO, toCreditVerdictDTO } from '../credit-policy/shared/serializers.js';
import { TenantCryptoService } from '../crypto/tenant-crypto.service.js';
import { runAsAdmin, runWithOrg, runWithOrgSubtree } from '../db/rls/rls-context.js';
import { MeterCapService } from '../meters/services/meter-cap.service.js';
import { MeterEventsService } from '../meters/services/meter-events.service.js';
import { CreateOrgDto } from '../organizations/dto/create-org.dto.js';
import { OrgHierarchyService } from '../organizations/services/org-hierarchy.service.js';
import { OrganizationsService } from '../organizations/services/organizations.service.js';
import { UsageAggregationService } from '../usage/services/usage-aggregation.service.js';
import { UsageService } from '../usage/services/usage.service.js';
import { TokenSvcCoreModule, type EmbeddedTokenSvcOptions } from './token-svc-core.module.js';

export interface EmbeddedTokenSvc {
  readonly app: INestApplicationContext;
  readonly credit: {
    verdict: (orgId: string, at?: Date) => ReturnType<typeof toCreditVerdictDTO> extends infer R ? Promise<R> : never;
    reserve: CreditGateTransport['reserve'];
    consume: CreditGateTransport['consume'];
    release: CreditGateTransport['release'];
    extend: CreditGateTransport['extend'];
    acquireLease: CreditGateTransport['acquireLease'];
    renewLease: CreditGateTransport['renewLease'];
  };
  readonly usage: {
    record: (orgId: string, dto: PostUsageDTO) => ReturnType<UsageService['record']>;
    recordBatch: (orgId: string, events: PostUsageDTO[]) => Promise<Array<Awaited<ReturnType<UsageService['record']>>>>;
    breakdown: (
      orgId: string,
      params: {
        from: string;
        to: string;
        by?: 'VENDOR' | 'MODEL';
        includeDescendants?: boolean;
        groupBy?: 'model' | 'org' | 'cost_center' | 'erp_entity';
      },
    ) => Promise<UsageBreakdownResponseDTO>;
  };
  readonly meters: {
    record: (orgId: string, dto: PostMeterEventDTO) => ReturnType<MeterEventsService['record']>;
    recordBatch: (orgId: string, events: PostMeterEventDTO[]) => Promise<Array<Awaited<ReturnType<MeterEventsService['record']>>>>;
    checkCap: (orgId: string, meterSlug: string, dto?: MeterCapCheckRequestDTO) => ReturnType<MeterCapService['check']>;
  };
  readonly organizations: {
    create: (dto: CreateOrgDto) => Promise<OrgRowDTO>;
    createChild: (parentOrgId: string, dto: Omit<CreateOrgDto, 'parentOrgId'>) => Promise<OrgRowDTO>;
    reparent: (orgId: string, newParentOrgId: string | null) => Promise<OrgRowDTO>;
    getTree: (orgId: string) => Promise<OrgTreeNodeDTO>;
    listDescendants: (orgId: string) => Promise<OrgDescendantRowDTO[]>;
    rotateEncryptionKey: (orgId: string) => Promise<OrgEncryptionKeyStatusDTO>;
  };
  readonly billing: {
    previewTarget: (targetId: string, dto: PreviewBillingTargetDTO) => ReturnType<BillingTargetsService['preview']>;
    submitTarget: (targetId: string, dto: TriggerBillingSubmissionDTO) => Promise<BillingSubmissionDTO>;
    enqueueExport: (orgId: string, periodStart: Date) => ReturnType<BillingExportService['enqueueIfMissing']>;
  };
  /**
   * Returns a zero-HTTP-hop `CreditGateTransport` directly consumable by
   * `TokenSvcCreditGate` and `TokenSvcCreditLeaseManager` from `@redbricksoftware/token-svc-sdk`.
   */
  asCreditGateTransport: () => CreditGateTransport;
  runAsOrg: typeof runWithOrg;
  runAsOrgSubtree: typeof runWithOrgSubtree;
  runAsAdmin: typeof runAsAdmin;
  close: () => Promise<void>;
}

function mapOrgEntityToDto(o: {
  id: string;
  name: string;
  emailRecipients?: string[];
  currency: string;
  isActive: boolean;
  billingExportDayOfMonth: number;
  parentOrgId?: string | null;
  rootOrgId?: string;
  depth?: number;
  billingMode?: OrgRowDTO['billingMode'];
  billingOrgId?: string;
  creditPoolMode?: OrgRowDTO['creditPoolMode'];
  creditPoolOrgId?: string;
  erpEntityCode?: string | null;
  costCenterCode?: string | null;
  externalBillingId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}): OrgRowDTO {
  return {
    id: o.id,
    name: o.name,
    emailRecipients: o.emailRecipients ?? [],
    currency: o.currency,
    isActive: o.isActive,
    billingExportDayOfMonth: o.billingExportDayOfMonth,
    parentOrgId: o.parentOrgId ?? null,
    rootOrgId: o.rootOrgId,
    depth: o.depth,
    billingMode: o.billingMode,
    billingOrgId: o.billingOrgId,
    creditPoolMode: o.creditPoolMode,
    creditPoolOrgId: o.creditPoolOrgId,
    erpEntityCode: o.erpEntityCode ?? null,
    costCenterCode: o.costCenterCode ?? null,
    externalBillingId: o.externalBillingId ?? null,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

/**
 * Boots an embedded (in-process) token-svc metering runtime backed directly by
 * PostgreSQL + Redis — zero HTTP hops while strictly preserving RLS tenant isolation
 * (every org-scoped call binds `runWithOrg` / `runWithOrgSubtree` in AsyncLocalStorage).
 */
export async function createEmbeddedTokenSvc(
  options: EmbeddedTokenSvcOptions,
): Promise<EmbeddedTokenSvc> {
  const app = await NestFactory.createApplicationContext(TokenSvcCoreModule.forRoot(options), {
    logger: ['error', 'warn'],
  });

  return wrapEmbeddedContext(app);
}

/**
 * Wraps an existing NestJS application context (useful for unit tests and host NestJS apps
 * that import `TokenSvcCoreModule.forRoot(...)` directly into their own `AppModule`).
 */
export function wrapEmbeddedContext(app: INestApplicationContext): EmbeddedTokenSvc {
  const gateSvc = app.get(CreditGateService);
  const resSvc = app.get(CreditReservationService);
  const usageSvc = app.get(UsageService);
  const usageAgg = app.get(UsageAggregationService);
  const meterEvents = app.get(MeterEventsService);
  const meterCaps = app.get(MeterCapService);
  const orgsSvc = app.get(OrganizationsService);
  const hierarchySvc = app.get(OrgHierarchyService);
  const cryptoSvc = app.get(TenantCryptoService);
  const billingTargets = app.get(BillingTargetsService);
  const billingExports = app.get(BillingExportService);

  const credit: EmbeddedTokenSvc['credit'] = {
    verdict: (orgId, at) => runWithOrg(orgId, async () => toCreditVerdictDTO(await gateSvc.creditVerdict(orgId, at))),
    reserve: (orgId, body) =>
      runWithOrg(orgId, async () =>
        toCreditReserveResponseDTO(await resSvc.reserve(orgId, body.amountCreditsMicro, new Date(), body.idempotencyKey)),
      ),
    consume: (orgId, body) =>
      runWithOrg(orgId, () => resSvc.consume(orgId, body.reservationId, body.actualCreditsMicro)),
    release: (orgId, body) => runWithOrg(orgId, () => resSvc.release(orgId, body.reservationId)),
    extend: (orgId, body) =>
      runWithOrg(orgId, async () => {
        const res = await resSvc.extend(orgId, body.reservationId, new Date(), body.ttlMs);
        return {
          extended: res.extended,
          status: res.status,
          expiresAt: res.expiresAt ? res.expiresAt.toISOString() : null,
        };
      }),
    acquireLease: (orgId, body) =>
      runWithOrg(orgId, async () => {
        const res = await resSvc.acquireLease(orgId, body.amountCreditsMicro, {
          ttlMs: body.ttlMs,
          idempotencyKey: body.idempotencyKey,
        });
        return {
          ...toCreditReserveResponseDTO(res),
          expiresAt: res.expiresAt ? res.expiresAt.toISOString() : null,
          leaseTtlMs: res.leaseTtlMs,
          outagePolicy: res.outagePolicy,
        };
      }),
    renewLease: (orgId, leaseId, body) =>
      runWithOrg(orgId, async () => {
        const res = await resSvc.renewLease(orgId, leaseId, {
          spentCreditsMicro: body.spentCreditsMicro,
          nextAmountCreditsMicro: body.nextAmountCreditsMicro,
          ttlMs: body.ttlMs,
        });
        return {
          ...toCreditReserveResponseDTO(res),
          expiresAt: res.expiresAt ? res.expiresAt.toISOString() : null,
          leaseTtlMs: res.leaseTtlMs,
          outagePolicy: res.outagePolicy,
          settledStatus: res.settledStatus,
          releasedDeltaMicro: res.releasedDeltaMicro,
        };
      }),
  };

  const usage: EmbeddedTokenSvc['usage'] = {
    record: (orgId, dto) => runWithOrg(orgId, () => usageSvc.record(orgId, dto)),
    recordBatch: (orgId, events) =>
      runWithOrg(orgId, async () => {
        const out = [];
        for (const ev of events) out.push(await usageSvc.record(orgId, ev));
        return out;
      }),
    breakdown: (orgId, params) => {
      const fn = () =>
        usageAgg.getBreakdownByDimension(orgId, params.from, params.to, params.by ?? 'MODEL', {
          includeDescendants: params.includeDescendants,
          groupBy: params.groupBy,
        });
      return params.includeDescendants ? runWithOrgSubtree(orgId, fn) : runWithOrg(orgId, fn);
    },
  };

  const meters: EmbeddedTokenSvc['meters'] = {
    record: (orgId, dto) => runWithOrg(orgId, () => meterEvents.record(orgId, dto)),
    recordBatch: (orgId, events) =>
      runWithOrg(orgId, async () => {
        const out = [];
        for (const ev of events) out.push(await meterEvents.record(orgId, ev));
        return out;
      }),
    checkCap: (orgId, meterSlug, dto) => runWithOrg(orgId, () => meterCaps.check(orgId, meterSlug, dto ?? {})),
  };

  const organizations: EmbeddedTokenSvc['organizations'] = {
    create: (dto) => runAsAdmin(async () => mapOrgEntityToDto(await orgsSvc.create(dto))),
    createChild: (parentOrgId, dto) =>
      runWithOrgSubtree(parentOrgId, async () =>
        mapOrgEntityToDto(await orgsSvc.create({ ...dto, parentOrgId })),
      ),
    reparent: (orgId, newParentOrgId) =>
      runAsAdmin(async () => mapOrgEntityToDto(await hierarchySvc.reparent(orgId, newParentOrgId))),
    getTree: (orgId) => runWithOrgSubtree(orgId, () => hierarchySvc.getTree(orgId)),
    listDescendants: (orgId) => runWithOrgSubtree(orgId, () => hierarchySvc.listDescendants(orgId)),
    rotateEncryptionKey: (orgId) => runWithOrg(orgId, () => cryptoSvc.rotateOrgKey(orgId)),
  };

  const billing: EmbeddedTokenSvc['billing'] = {
    previewTarget: (targetId, dto) => runWithOrgSubtree(dto.orgId, () => billingTargets.preview(targetId, dto)),
    submitTarget: (targetId, dto) =>
      runWithOrgSubtree(dto.orgId, async () => toBillingSubmissionDTO(await billingTargets.submit(targetId, dto))),
    enqueueExport: (orgId, periodStart) =>
      runWithOrgSubtree(orgId, () => billingExports.enqueueIfMissing(orgId, periodStart)),
  };

  return {
    app,
    credit,
    usage,
    meters,
    organizations,
    billing,
    asCreditGateTransport: (): CreditGateTransport => ({
      reserve: credit.reserve,
      consume: credit.consume,
      release: credit.release,
      extend: credit.extend,
      acquireLease: credit.acquireLease,
      renewLease: credit.renewLease,
      recordUsage: async (orgId, body) => {
        const res = await usage.record(orgId, body);
        return {
          id: res.event?.id ?? '',
          costCents: res.event?.costCents?.toString() ?? null,
          costUsd: null,
          balances: { year: '0' },
        };
      },
    }),
    runAsOrg: runWithOrg,
    runAsOrgSubtree: runWithOrgSubtree,
    runAsAdmin: runAsAdmin,
    close: () => app.close(),
  };
}
