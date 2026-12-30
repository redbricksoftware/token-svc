import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import {
  WebhookDeliveryStatusENUM,
  WebhookEventTypeENUM,
  type ListWebhookDeliveriesParams,
  type TestWebhookEventDTO,
  type TestWebhookResponseDTO,
  type WebhookDeliveryRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { fetchPinned, readResponseTextBounded } from '../../shared/fetch-pinned.js';
import { webhookAllowedHosts } from '../../shared/webhook-url-policy.js';
import { signedWebhookHeaders } from '../../shared/signed-webhook-headers.helper.js';
import { WebhookDelivery } from '../entities/webhook-delivery.entity.js';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_ERR_BODY = 512;

export function toWebhookDeliveryRowDTO(d: WebhookDelivery): WebhookDeliveryRowDTO {
  return {
    id: d.id,
    orgId: d.orgId,
    eventId: d.eventId,
    eventType: d.eventType,
    url: d.url,
    status: d.status,
    httpStatus: d.httpStatus,
    latencyMs: d.latencyMs,
    attempts: d.attempts,
    errorMessage: d.errorMessage,
    payload: d.payload,
    deliveredAt: d.deliveredAt ? d.deliveredAt.toISOString() : null,
    createdAt: d.createdAt.toISOString(),
  };
}

export function isWebhookEventAllowed(org: Pick<Organization, 'alertEventFilter'>, eventType: WebhookEventTypeENUM | string): boolean {
  if (!org.alertEventFilter || org.alertEventFilter.length === 0) return true;
  return org.alertEventFilter.includes(eventType);
}

@Injectable()
export class WebhookDeliveriesService {
  constructor(
    @InjectRepository(WebhookDelivery) private readonly deliveriesRepo: Repository<WebhookDelivery>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @Optional() private readonly tenantCrypto?: TenantCryptoService,
  ) {}

  private async resolveAlertWebhookSecret(org: Organization): Promise<string | null> {
    if (org.alertWebhookSecretEnc && this.tenantCrypto) {
      return this.tenantCrypto.decryptForOrg(org.id, 'organizations.alert_webhook_secret', org.alertWebhookSecretEnc);
    }
    return org.alertWebhookSecret ?? null;
  }

  async deliverAndLog(opts: {
    org: Organization;
    eventId: string;
    eventType: WebhookEventTypeENUM | string;
    payload: Record<string, unknown>;
    attempt?: number;
    existingDelivery?: WebhookDelivery;
    ignoreFilter?: boolean;
    throwOnFailure?: boolean;
  }): Promise<WebhookDelivery> {
    const { org, eventId, eventType, payload } = opts;
    const url = org.alertWebhookUrl;
    if (!url) {
      throw new BadRequestException(`alertWebhookUrl is not configured for org ${org.id}`);
    }

    const row =
      opts.existingDelivery ??
      this.deliveriesRepo.create({
        orgId: org.id,
        eventId,
        eventType,
        url,
        payload,
        status: WebhookDeliveryStatusENUM.FAILED,
        httpStatus: null,
        latencyMs: null,
        attempts: opts.attempt ?? 1,
        errorMessage: null,
        deliveredAt: null,
      });

    if (opts.existingDelivery) {
      row.url = url;
      row.attempts += 1;
    } else if (opts.attempt !== undefined) {
      row.attempts = opts.attempt;
    }

    if (!opts.ignoreFilter && !isWebhookEventAllowed(org, eventType)) {
      row.status = WebhookDeliveryStatusENUM.SKIPPED;
      row.errorMessage = `Filtered by alertEventFilter (${eventType})`;
      return this.deliveriesRepo.save(row);
    }

    const alertSecret = await this.resolveAlertWebhookSecret(org);
    if (!alertSecret) {
      row.status = WebhookDeliveryStatusENUM.FAILED;
      row.errorMessage = `alert_webhook_secret missing for org ${org.id}`;
      await this.deliveriesRepo.save(row);
      if (opts.throwOnFailure !== false) {
        throw new Error(row.errorMessage);
      }
      return row;
    }

    const body = JSON.stringify(payload);
    const start = Date.now();
    try {
      const { status, errorBody } = await fetchPinned(
        url,
        {
          method: 'POST',
          headers: signedWebhookHeaders(body, alertSecret, eventId),
          body,
          signal: AbortSignal.timeout(parsePositiveIntEnv('WEBHOOK_TIMEOUT_MS', DEFAULT_WEBHOOK_TIMEOUT_MS)),
        },
        async (res) => ({
          status: res.status,
          errorBody:
            res.status < 200 || res.status >= 300
              ? await readResponseTextBounded(res, MAX_ERR_BODY)
              : '',
        }),
        'alertWebhookUrl',
        { allowedHosts: webhookAllowedHosts() },
      );
      row.latencyMs = Date.now() - start;
      row.httpStatus = status;

      if (status >= 200 && status < 300) {
        row.status = WebhookDeliveryStatusENUM.DELIVERED;
        row.errorMessage = null;
        row.deliveredAt = new Date();
      } else {
        row.status = WebhookDeliveryStatusENUM.FAILED;
        row.errorMessage = errorBody ? `webhook returned ${status}: ${errorBody}` : `webhook returned ${status}`;
      }
    } catch (err) {
      row.latencyMs = Date.now() - start;
      row.status = WebhookDeliveryStatusENUM.FAILED;
      row.errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERR_BODY);
    }

    const saved = await this.deliveriesRepo.save(row);
    if (saved.status === WebhookDeliveryStatusENUM.FAILED && opts.throwOnFailure !== false) {
      throw new Error(saved.errorMessage ?? 'webhook delivery failed');
    }
    return saved;
  }

  async listForOrg(
    orgId: string,
    params: ListWebhookDeliveriesParams = {},
  ): Promise<{ items: WebhookDelivery[]; nextCursor: string | null }> {
    const limit = params.limit == null ? 50 : Math.min(Math.max(Math.trunc(params.limit), 1), 200);
    const qb = this.deliveriesRepo.createQueryBuilder('d').where('d.orgId = :orgId', { orgId });

    if (params.eventType) qb.andWhere('d.eventType = :eventType', { eventType: params.eventType });
    if (params.status) qb.andWhere('d.status = :status', { status: params.status });
    if (params.cursor) {
      const idx = params.cursor.lastIndexOf('|');
      if (idx === -1) throw new BadRequestException('invalid webhook deliveries cursor');
      const at = new Date(params.cursor.slice(0, idx));
      const id = params.cursor.slice(idx + 1);
      if (Number.isNaN(at.getTime()) || !id) throw new BadRequestException('invalid webhook deliveries cursor');
      qb.andWhere('(d.createdAt, d.id) < (:cAt, :cId)', { cAt: at, cId: id });
    }

    qb.orderBy('d.createdAt', 'DESC').addOrderBy('d.id', 'DESC').take(limit + 1);
    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null;
    return { items, nextCursor };
  }

  async replay(orgId: string, deliveryId: string): Promise<WebhookDelivery> {
    const org = await this.orgRepo.findOne({ where: { id: orgId } });
    if (!org) throw new NotFoundException(`Organization ${orgId} not found`);
    const existing = await this.deliveriesRepo.findOne({ where: { id: deliveryId, orgId } });
    if (!existing) throw new NotFoundException(`Webhook delivery ${deliveryId} not found`);
    return this.deliverAndLog({
      org,
      eventId: existing.eventId,
      eventType: existing.eventType,
      payload: existing.payload,
      existingDelivery: existing,
      ignoreFilter: true,
      throwOnFailure: false,
    });
  }

  async sendTestWebhook(orgId: string, message?: string): Promise<TestWebhookResponseDTO> {
    const org = await this.orgRepo.findOne({ where: { id: orgId } });
    if (!org) throw new NotFoundException(`Organization ${orgId} not found`);
    if (!org.alertWebhookUrl || (!org.alertWebhookSecret && !org.alertWebhookSecretEnc)) {
      throw new BadRequestException('alertWebhookUrl and alertWebhookSecret must be configured before sending a test webhook');
    }
    const payload: TestWebhookEventDTO = {
      eventType: WebhookEventTypeENUM.WEBHOOK_TEST,
      occurredAt: new Date().toISOString(),
      orgId,
      message: message?.trim() || 'Test webhook from token-svc',
    };
    const eventId = `test_${randomUUID()}`;
    const delivery = await this.deliverAndLog({
      org,
      eventId,
      eventType: WebhookEventTypeENUM.WEBHOOK_TEST,
      payload: payload as unknown as Record<string, unknown>,
      ignoreFilter: true,
      throwOnFailure: false,
    });
    return {
      delivered: delivery.status === WebhookDeliveryStatusENUM.DELIVERED,
      delivery: toWebhookDeliveryRowDTO(delivery),
    };
  }
}
