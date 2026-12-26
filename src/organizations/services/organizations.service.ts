import { ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { LessThan, Repository } from 'typeorm';
import { Organization } from '../entities/organization.entity.js';
import { CreateOrgDto } from '../dto/create-org.dto.js';
import { UpdateOrgDto } from '../dto/update-org.dto.js';
import { UpdateWebhooksDto } from '../dto/update-webhooks.dto.js';
import { parseTimestampCursor } from '../../shared/opaque-cursor.helper.js';
import { OrgHierarchyService } from './org-hierarchy.service.js';
import { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
}

@Injectable()
export class OrganizationsService {
  private readonly logger = new Logger(OrganizationsService.name);

  constructor(
    @InjectRepository(Organization) private readonly repo: Repository<Organization>,
    @Optional() private readonly hierarchy?: OrgHierarchyService,
    @Optional() private readonly tenantCrypto?: TenantCryptoService,
  ) {}

  async create(dto: CreateOrgDto) {
    let created: Organization;
    if (this.hierarchy) {
      created = await this.hierarchy.createOrganization(dto);
    } else {
      const entity = this.repo.create(dto);
      if (dto.id) {
        const existing = await this.repo.findOne({ where: { id: dto.id } });
        if (existing) throw new ConflictException(`Organization with id ${dto.id} already exists`);
        entity.id = dto.id;
      }
      created = await this.repo.save(entity);
    }
    if (this.tenantCrypto) {
      await this.tenantCrypto.ensureOrgKey(created.id);
    }
    return created;
  }

  /**
   * TOKSVC-PERF-014: previously `repo.find({order:{createdAt:'DESC'}})` with no
   * take/limit — an unbounded full-table scan behind a fake
   * {items, nextCursor:null} envelope that never actually paginated. Mirrors
   * ApiKeyService.listByScope's cursor shape (bare ISO createdAt string,
   * TOKSVC-QUAL-008).
   */
  async list(opts?: { limit?: number; cursor?: string }): Promise<PageResult<Organization>> {
    const limit = opts?.limit ?? 50;
    const where: Record<string, unknown> = {};
    if (opts?.cursor) {
      where.createdAt = LessThan(parseTimestampCursor(opts.cursor));
    }
    const rows = await this.repo.find({
      where,
      order: { createdAt: 'DESC' },
      take: limit + 1,
    });
    const hasNext = rows.length > limit;
    const items = hasNext ? rows.slice(0, limit) : rows;
    const nextCursor = hasNext ? items[items.length - 1].createdAt.toISOString() : null;
    return { items, nextCursor };
  }
  async get(id: string) {
    const o = await this.repo.findOne({ where: { id } });
    if (!o) throw new NotFoundException();
    return o;
  }
  async update(id: string, dto: UpdateOrgDto | UpdateWebhooksDto) {
    const current = await this.get(id);
    // Belt-and-suspenders: strip immutable fields before passing to TypeORM so
    // a body-parser quirk or DTO drift cannot rewrite the PK or billing currency
    // (UpdateOrgDto already omits both via OmitType, but service-layer defence
    // adds zero cost and guards against direct service invocations) (BOC-2).
    const {
      id: _id,
      currency: _currency,
      parentOrgId: _parentOrgId,
      ...safePayload
    } = dto as UpdateOrgDto & { id?: string; currency?: string; parentOrgId?: string | null };

    // Encrypt webhook secrets with this tenant's DEK (AAD-bound to org_id + column).
    const updatePayload: Record<string, unknown> = { ...safePayload };
    if (this.tenantCrypto) {
      const webhooks = safePayload as Partial<UpdateWebhooksDto>;
      if (webhooks.alertWebhookSecret !== undefined) {
        if (webhooks.alertWebhookSecret === null || webhooks.alertWebhookSecret === '') {
          updatePayload.alertWebhookSecret = null;
          updatePayload.alertWebhookSecretEnc = null;
        } else {
          updatePayload.alertWebhookSecretEnc = await this.tenantCrypto.encryptForOrg(
            id,
            'organizations.alert_webhook_secret',
            webhooks.alertWebhookSecret,
          );
          updatePayload.alertWebhookSecret = null;
        }
      }
      if (webhooks.billingWebhookSecret !== undefined) {
        if (webhooks.billingWebhookSecret === null || webhooks.billingWebhookSecret === '') {
          updatePayload.billingWebhookSecret = null;
          updatePayload.billingWebhookSecretEnc = null;
        } else {
          updatePayload.billingWebhookSecretEnc = await this.tenantCrypto.encryptForOrg(
            id,
            'organizations.billing_webhook_secret',
            webhooks.billingWebhookSecret,
          );
          updatePayload.billingWebhookSecret = null;
        }
      }
    }

    // Validate root org invariants on billing/credit pool modes.
    const nextBillingMode = (updatePayload.billingMode as OrgBillingModeENUM | undefined) ?? current.billingMode;
    const nextPoolMode = (updatePayload.creditPoolMode as OrgCreditPoolModeENUM | undefined) ?? current.creditPoolMode;
    if (!current.parentOrgId && nextBillingMode === OrgBillingModeENUM.ROLL_UP_TO_PARENT) {
      throw new ConflictException('Root organization cannot use billingMode ROLL_UP_TO_PARENT');
    }
    if (!current.parentOrgId && nextPoolMode === OrgCreditPoolModeENUM.SHARED_WITH_PARENT) {
      throw new ConflictException('Root organization cannot use creditPoolMode SHARED_WITH_PARENT');
    }

    // An empty PATCH/PUT body (or one carrying only the stripped id/currency) yields
    // an empty payload; TypeORM's Repository.update() throws UpdateValuesMissingError
    // (→ 500) on an empty value object. Treat it as a no-op instead (token-svc-06-F1).
    if (Object.keys(updatePayload).length === 0) return current;
    await this.repo.update({ id }, updatePayload);

    const modeChanged =
      (updatePayload.billingMode !== undefined && updatePayload.billingMode !== current.billingMode) ||
      (updatePayload.creditPoolMode !== undefined && updatePayload.creditPoolMode !== current.creditPoolMode);
    if (modeChanged && this.hierarchy) {
      await this.repo.manager.transaction((em) => this.hierarchy!.recomputeSubtreeMetadata(em, id));
    }

    return this.get(id);
  }

  /** Decrypts a tenant webhook secret (encrypted column preferred, plaintext fallback). */
  async resolveWebhookSecret(org: Organization, kind: 'alert' | 'billing'): Promise<string | null> {
    const enc = kind === 'alert' ? org.alertWebhookSecretEnc : org.billingWebhookSecretEnc;
    const plain = kind === 'alert' ? org.alertWebhookSecret : org.billingWebhookSecret;
    if (enc && this.tenantCrypto) {
      return this.tenantCrypto.decryptForOrg(
        org.id,
        kind === 'alert' ? 'organizations.alert_webhook_secret' : 'organizations.billing_webhook_secret',
        enc,
      );
    }
    return plain ?? null;
  }
}
