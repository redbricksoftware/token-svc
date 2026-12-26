import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  BillingSubmissionStatusENUM,
  BillingTargetTypeENUM,
  type BillingSubmissionDTO,
  type BillingTargetConfigDTO,
  type BillingTargetDTO,
  type CreateBillingTargetDTO,
  type ListBillingSubmissionsParams,
  type PreviewBillingTargetDTO,
  type PreviewBillingTargetResponseDTO,
  type TriggerBillingSubmissionDTO,
  type UpdateBillingTargetDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Optional } from '@nestjs/common';
import { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';
import { DiscountsService } from '../../discounts/services/discounts.service.js';
import { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import { CsvTemplateAdapter } from '../adapters/csv-template.adapter.js';
import { HttpMappedAdapter } from '../adapters/http-mapped.adapter.js';
import { StripeSubmissionAdapter } from '../adapters/stripe-submission.adapter.js';
import { BillingSubmission } from '../entities/billing-submission.entity.js';
import { BillingTarget } from '../entities/billing-target.entity.js';

import { Repository } from 'typeorm';

const MAX_ERROR_LEN = 2048;

export function redactTargetConfig(config: BillingTargetConfigDTO): BillingTargetConfigDTO {
  if (config.type === 'HTTP_MAPPED') {
    const { authSecret, ...rest } = config;
    return { ...rest, authSecretConfigured: Boolean(authSecret || config.authSecretConfigured) };
  }
  if (config.type === 'STRIPE') {
    const { apiKey, ...rest } = config;
    return { ...rest, apiKeyConfigured: Boolean(apiKey || config.apiKeyConfigured) };
  }
  return config;
}

function sanitizeTargetConfig(config: BillingTargetConfigDTO): BillingTargetConfigDTO {
  if (config.type === 'HTTP_MAPPED') {
    const rest = { ...config };
    delete rest.authSecretConfigured;
    return rest;
  }
  if (config.type === 'STRIPE') {
    const rest = { ...config };
    delete rest.apiKeyConfigured;
    return rest;
  }
  return config;
}

function mergeTargetConfig(
  existing: BillingTargetConfigDTO,
  incoming: BillingTargetConfigDTO,
): BillingTargetConfigDTO {
  if (incoming.type === 'HTTP_MAPPED' && existing.type === 'HTTP_MAPPED') {
    return sanitizeTargetConfig({
      ...incoming,
      authSecret: incoming.authSecret === undefined ? existing.authSecret : incoming.authSecret,
    });
  }
  if (incoming.type === 'STRIPE' && existing.type === 'STRIPE') {
    return sanitizeTargetConfig({
      ...incoming,
      apiKey: incoming.apiKey === undefined ? existing.apiKey : incoming.apiKey,
    });
  }
  return sanitizeTargetConfig(incoming);
}

export function toBillingTargetDTO(t: BillingTarget): BillingTargetDTO {
  return {
    id: t.id,
    orgId: t.orgId,
    name: t.name,
    type: t.type,
    cadence: t.cadence,
    isActive: t.isActive,
    config: redactTargetConfig(t.config),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export function toBillingSubmissionDTO(s: BillingSubmission): BillingSubmissionDTO {
  return {
    id: s.id,
    targetId: s.targetId,
    orgId: s.orgId,
    periodStart: s.periodStart.toISOString(),
    periodEnd: s.periodEnd.toISOString(),
    status: s.status,
    attempts: s.attempts,
    externalRef: s.externalRef,
    totalCents: s.totalCents.toString(),
    lineCount: s.lineCount,
    outputPreview: s.outputPreview,
    lastError: s.lastError,
    submittedAt: s.submittedAt ? s.submittedAt.toISOString() : null,
    createdAt: s.createdAt.toISOString(),
  };
}

@Injectable()
export class BillingTargetsService {
  constructor(
    @InjectRepository(BillingTarget) private readonly targetsRepo: Repository<BillingTarget>,
    @InjectRepository(BillingSubmission) private readonly submissionsRepo: Repository<BillingSubmission>,
    private readonly agg: MeterAggregationService,
    private readonly csvAdapter: CsvTemplateAdapter,
    private readonly httpAdapter: HttpMappedAdapter,
    private readonly stripeAdapter: StripeSubmissionAdapter,
    @Optional() private readonly tenantCrypto?: TenantCryptoService,
    @Optional() private readonly discountsService?: DiscountsService,
  ) {}

  async encryptTargetConfig(orgId: string | null, config: BillingTargetConfigDTO): Promise<{ storedConfig: BillingTargetConfigDTO; configEnc: Buffer | null }> {
    if (!this.tenantCrypto) return { storedConfig: config, configEnc: null };
    const serialized = JSON.stringify(config);
    const configEnc = orgId
      ? await this.tenantCrypto.encryptForOrg(orgId, 'billing_targets.config', serialized)
      : await this.tenantCrypto.encryptGlobal('billing_targets.config', serialized);
    return { storedConfig: redactTargetConfig(config), configEnc };
  }

  async resolveTargetConfig(target: BillingTarget): Promise<BillingTargetConfigDTO> {
    if (target.configEnc && this.tenantCrypto) {
      const raw = target.orgId
        ? await this.tenantCrypto.decryptForOrg(target.orgId, 'billing_targets.config', target.configEnc)
        : await this.tenantCrypto.decryptGlobal('billing_targets.config', target.configEnc);
      return JSON.parse(raw) as BillingTargetConfigDTO;
    }
    return target.config;
  }

  listTargets(orgId?: string): Promise<BillingTarget[]> {
    return this.targetsRepo.find({
      where: orgId ? { orgId } : {},
      order: { createdAt: 'DESC' },
    });
  }

  listActiveTargets(): Promise<BillingTarget[]> {
    return this.targetsRepo.find({ where: { isActive: true } });
  }

  async getTargetById(id: string): Promise<BillingTarget> {
    const t = await this.targetsRepo.findOneBy({ id });
    if (!t) throw new NotFoundException(`billing target ${id} not found`);
    return t;
  }

  async createTarget(dto: CreateBillingTargetDTO): Promise<BillingTarget> {
    if (dto.config.type !== dto.type) {
      throw new BadRequestException(`config.type '${dto.config.type}' must match target type '${dto.type}'`);
    }
    const clean = sanitizeTargetConfig(dto.config);
    const { storedConfig, configEnc } = await this.encryptTargetConfig(dto.orgId ?? null, clean);
    return this.targetsRepo.save(
      this.targetsRepo.create({
        orgId: dto.orgId ?? null,
        name: dto.name,
        type: dto.type,
        cadence: dto.cadence ?? undefined,
        isActive: dto.isActive ?? true,
        config: storedConfig,
        configEnc,
      }),
    );
  }

  async updateTarget(id: string, dto: UpdateBillingTargetDTO): Promise<BillingTarget> {
    const t = await this.getTargetById(id);
    if (dto.name !== undefined) t.name = dto.name;
    if (dto.cadence !== undefined) t.cadence = dto.cadence;
    if (dto.isActive !== undefined) t.isActive = dto.isActive;
    if (dto.config !== undefined) {
      if (dto.config.type !== t.type) {
        throw new BadRequestException(`config.type '${dto.config.type}' must match target type '${t.type}'`);
      }
      const existingConfig = await this.resolveTargetConfig(t);
      const merged = mergeTargetConfig(existingConfig, dto.config);
      const { storedConfig, configEnc } = await this.encryptTargetConfig(t.orgId, merged);
      t.config = storedConfig;
      t.configEnc = configEnc;
    }
    return this.targetsRepo.save(t);
  }

  async deleteTarget(id: string): Promise<void> {
    const res = await this.targetsRepo.delete({ id });
    if (!res.affected) throw new NotFoundException(`billing target ${id} not found`);
  }

  private async runAdapter(
    target: BillingTarget,
    orgId: string,
    from: Date,
    to: Date,
    idempotencyKey: string,
    dryRun: boolean,
  ) {
    const summary = await this.agg.buildOrgPeriodSummary(orgId, from, to);
    const cfg = await this.resolveTargetConfig(target);
    let result;
    if (cfg.type === 'CSV_TEMPLATE') {
      result = this.csvAdapter.execute(summary, cfg);
    } else if (cfg.type === 'HTTP_MAPPED') {
      result = await this.httpAdapter.execute(summary, cfg, idempotencyKey, dryRun);
    } else {
      result = await this.stripeAdapter.execute(summary, cfg, idempotencyKey, dryRun);
    }
    return { summary, result };
  }

  async preview(targetId: string, dto: PreviewBillingTargetDTO): Promise<PreviewBillingTargetResponseDTO> {
    const target = await this.getTargetById(targetId);
    const { summary, result } = await this.runAdapter(
      target,
      dto.orgId,
      new Date(dto.from),
      new Date(dto.to),
      `preview:${target.id}:${dto.orgId}`,
      true,
    );
    return {
      targetId: target.id,
      type: target.type,
      contentType: result.contentType,
      output: result.outputPreview,
      lineCount: summary.lines.length,
      totalCents: summary.totalCents,
    };
  }

  async submit(
    targetId: string,
    dto: TriggerBillingSubmissionDTO & { idempotencyKey?: string },
  ): Promise<BillingSubmission> {
    const target = await this.getTargetById(targetId);
    const from = new Date(dto.from);
    const to = new Date(dto.to);
    const callerKey = dto.idempotencyKey?.trim() || undefined;
    let submission: BillingSubmission | null = null;
    if (callerKey) {
      submission = await this.submissionsRepo.findOneBy({
        targetId: target.id,
        idempotencyKey: callerKey,
      });
      if (submission && submission.status === BillingSubmissionStatusENUM.SUBMITTED) {
        return submission;
      }
    }
    if (!submission) {
      submission = await this.submissionsRepo.findOneBy({
        targetId: target.id,
        orgId: dto.orgId,
        periodStart: from,
        periodEnd: to,
      });
    }
    if (!submission) {
      submission = this.submissionsRepo.create({
        targetId: target.id,
        orgId: dto.orgId,
        periodStart: from,
        periodEnd: to,
        idempotencyKey: callerKey ?? null,
        status: BillingSubmissionStatusENUM.PENDING,
        attempts: 0,
        totalCents: 0n,
        lineCount: 0,
      });
    } else if (callerKey && !submission.idempotencyKey) {
      submission.idempotencyKey = callerKey;
    }
    submission.attempts += 1;
    const idempotencyKey =
      callerKey ?? `sub:${target.id}:${dto.orgId}:${from.toISOString()}:${to.toISOString()}`;

    let submittedSummary: Awaited<ReturnType<BillingTargetsService['runAdapter']>>['summary'] | null = null;
    try {
      const { summary, result } = await this.runAdapter(target, dto.orgId, from, to, idempotencyKey, false);
      submittedSummary = summary;
      submission.status = BillingSubmissionStatusENUM.SUBMITTED;
      submission.externalRef = result.externalRef;
      submission.totalCents = BigInt(summary.totalCents);
      submission.lineCount = summary.lines.length;
      submission.outputPreview = result.outputPreview;
      submission.lastError = null;
      submission.submittedAt = new Date();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      submission.status = BillingSubmissionStatusENUM.FAILED;
      submission.lastError = msg.slice(0, MAX_ERROR_LEN);
    }

    const saved = await this.submissionsRepo.save(submission);
    if (submittedSummary && this.discountsService && submittedSummary.discountBreakdown?.length) {
      await this.discountsService.recordApplications(dto.orgId, submittedSummary, from, to, saved.id);
    }
    return saved;
  }

  async listSubmissions(params: ListBillingSubmissionsParams = {}): Promise<{ items: BillingSubmission[]; nextCursor: string | null }> {
    const limit = params.limit == null ? 50 : Math.min(Math.max(Math.trunc(params.limit), 1), 200);
    const qb = this.submissionsRepo.createQueryBuilder('s');
    if (params.targetId) qb.andWhere('s.targetId = :targetId', { targetId: params.targetId });
    if (params.orgId) qb.andWhere('s.orgId = :orgId', { orgId: params.orgId });
    if (params.status) qb.andWhere('s.status = :status', { status: params.status });
    if (params.cursor) {
      const idx = params.cursor.lastIndexOf('|');
      if (idx === -1) throw new BadRequestException('invalid submissions cursor');
      const createdAt = new Date(params.cursor.slice(0, idx));
      const id = params.cursor.slice(idx + 1);
      if (Number.isNaN(createdAt.getTime()) || !id) {
        throw new BadRequestException('invalid submissions cursor');
      }
      qb.andWhere('(s.createdAt, s.id) < (:cAt, :cId)', { cAt: createdAt, cId: id });
    }
    qb.orderBy('s.createdAt', 'DESC').addOrderBy('s.id', 'DESC').take(limit + 1);
    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null;
    return { items, nextCursor };
  }

  async getSubmissionCsv(submissionId: string): Promise<string> {
    const s = await this.submissionsRepo.findOneBy({ id: submissionId });
    if (!s) throw new NotFoundException(`billing submission ${submissionId} not found`);
    if (s.outputPreview !== null) return s.outputPreview;
    const target = await this.getTargetById(s.targetId);
    if (target.type !== BillingTargetTypeENUM.CSV_TEMPLATE) {
      return '';
    }
    const preview = await this.preview(target.id, {
      orgId: s.orgId,
      from: s.periodStart.toISOString(),
      to: s.periodEnd.toISOString(),
    });
    return preview.output;
  }

  async replaySubmission(submissionId: string): Promise<BillingSubmission> {
    const s = await this.submissionsRepo.findOneBy({ id: submissionId });
    if (!s) throw new NotFoundException(`billing submission ${submissionId} not found`);
    return this.submit(s.targetId, {
      orgId: s.orgId,
      from: s.periodStart.toISOString(),
      to: s.periodEnd.toISOString(),
    });
  }
}
