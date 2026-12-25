import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { CreditGrantSourceENUM, UpdateOrgMeterCapDTO } from '@redbricksoftware/token-svc-sdk/types';
import type { Redis } from 'ioredis';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import type { AiProposalConfirmResultDTO, AiProposalDTO } from '../dto/ai.dto.js';

export type AiProposalAction =
  | 'credit_grant'
  | 'credit_rate_card_publish'
  | 'credit_rate_card_retire'
  | 'meter_cap_update'
  | 'meter_event_void'
  | 'billing_submission_replay'
  | 'meter_rate_card_publish'
  | 'meter_rate_card_retire';

export interface StoredAiProposal {
  id: string;
  action: AiProposalAction;
  targetOrgId: string | null;
  createdByApiKeyId: string;
  summary: string;
  dryRunDiff: Record<string, unknown>;
  payload: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
}

export interface AiProposalExternalHandlers {
  updateMeterCap?: (orgId: string, capId: string, dto: UpdateOrgMeterCapDTO) => Promise<unknown>;
  voidMeterEvent?: (orgId: string, eventId: string, reason: string) => Promise<unknown>;
  replayBillingSubmission?: (submissionId: string) => Promise<unknown>;
  publishMeterRateCard?: (id: string) => Promise<unknown>;
  retireMeterRateCard?: (id: string) => Promise<unknown>;
}

const PROPOSAL_TTL_SECONDS = 10 * 60;
const KEY_PREFIX = 'ai:proposal:';

/**
 * Human-in-the-loop **Proposal/Confirm** engine for mutating and financial
 * operations requested through the AI copilot or MCP server.
 *
 * Tools NEVER execute mutations directly. Instead they validate inputs, build
 * a dry-run diff, and persist a short-lived proposal in Redis bound to the
 * creating admin `apiKeyId`. Execution happens exclusively via the explicit
 * `POST /v1/admin/ai/proposals/:id/confirm` HTTP endpoint, using an atomic
 * Redis delete-on-read (`GETDEL`) so each proposal executes at most once.
 */
@Injectable()
export class AiProposalService {
  private externalHandlers: AiProposalExternalHandlers = {};

  constructor(
    @Inject(REDIS_CLIENT)
    private readonly redis: Redis,
    private readonly creditGrants: CreditGrantService,
    private readonly creditRateCards: CreditRateCardService,
  ) {}

  registerExternalHandlers(handlers: AiProposalExternalHandlers): void {
    this.externalHandlers = { ...this.externalHandlers, ...handlers };
  }

  async createProposal(input: {
    action: AiProposalAction;
    targetOrgId: string | null;
    createdByApiKeyId: string;
    summary: string;
    dryRunDiff: Record<string, unknown>;
    payload: Record<string, unknown>;
  }): Promise<AiProposalDTO> {
    const id = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL_SECONDS * 1000);
    const stored: StoredAiProposal = {
      id,
      action: input.action,
      targetOrgId: input.targetOrgId,
      createdByApiKeyId: input.createdByApiKeyId,
      summary: input.summary,
      dryRunDiff: input.dryRunDiff,
      payload: input.payload,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    await this.redis.set(`${KEY_PREFIX}${id}`, JSON.stringify(stored), 'EX', PROPOSAL_TTL_SECONDS);
    return this.toDTO(stored, 'pending_confirmation');
  }

  async getProposal(id: string, callerApiKeyId: string): Promise<AiProposalDTO> {
    const raw = await this.redis.get(`${KEY_PREFIX}${id}`);
    if (!raw) throw new NotFoundException(`AI proposal ${id} not found or expired`);
    const stored = JSON.parse(raw) as StoredAiProposal;
    if (stored.createdByApiKeyId !== callerApiKeyId) {
      throw new ForbiddenException('Proposal belongs to a different API key');
    }
    return this.toDTO(stored, 'pending_confirmation');
  }

  async confirmProposal(id: string, callerApiKeyId: string): Promise<AiProposalConfirmResultDTO> {
    const key = `${KEY_PREFIX}${id}`;
    const raw = await this.redis.get(key);
    if (!raw) throw new NotFoundException(`AI proposal ${id} not found or expired`);
    const preview = JSON.parse(raw) as StoredAiProposal;
    if (preview.createdByApiKeyId !== callerApiKeyId) {
      throw new ForbiddenException('Proposal belongs to a different API key');
    }

    // Atomic single-use claim: only one concurrent confirm wins.
    const claimedRaw = await this.redis.getdel(key);
    if (!claimedRaw) {
      throw new ConflictException(`AI proposal ${id} has already been executed or cancelled`);
    }
    const stored = JSON.parse(claimedRaw) as StoredAiProposal;
    const result = await this.execute(stored);

    return {
      proposalId: stored.id,
      action: stored.action,
      status: 'executed',
      result,
    };
  }

  async cancelProposal(id: string, callerApiKeyId: string): Promise<{ proposalId: string; status: 'cancelled' }> {
    const key = `${KEY_PREFIX}${id}`;
    const raw = await this.redis.get(key);
    if (!raw) throw new NotFoundException(`AI proposal ${id} not found or expired`);
    const stored = JSON.parse(raw) as StoredAiProposal;
    if (stored.createdByApiKeyId !== callerApiKeyId) {
      throw new ForbiddenException('Proposal belongs to a different API key');
    }
    await this.redis.del(key);
    return { proposalId: id, status: 'cancelled' };
  }

  private async execute(p: StoredAiProposal): Promise<unknown> {
    switch (p.action) {
      case 'credit_grant': {
        const result = await this.creditGrants.grantDetailed({
          orgId: String(p.payload.orgId),
          source: p.payload.source as CreditGrantSourceENUM,
          amountCredits: BigInt(String(p.payload.amountCredits)),
          expiresAt: p.payload.expiresAt ? new Date(String(p.payload.expiresAt)) : undefined,
          periodKey: typeof p.payload.periodKey === 'string' ? p.payload.periodKey : undefined,
          idempotencyKey: typeof p.payload.idempotencyKey === 'string' ? p.payload.idempotencyKey : `ai-proposal:${p.id}`,
          metadata: {
            ...(typeof p.payload.metadata === 'object' && p.payload.metadata !== null ? (p.payload.metadata as Record<string, unknown>) : {}),
            aiProposalId: p.id,
          },
        });
        return {
          grantId: result.grant.id,
          orgId: result.grant.orgId,
          source: result.grant.source,
          amountCredits: result.grant.amountCredits.toString(),
          inserted: result.inserted,
        };
      }

      case 'credit_rate_card_publish':
        return this.creditRateCards.publish(String(p.payload.rateCardId), {
          expectedRevision: Number(p.payload.expectedRevision),
          publishedBy: typeof p.payload.publishedBy === 'string' ? p.payload.publishedBy : 'admin-ai-confirmed',
        });

      case 'credit_rate_card_retire':
        return this.creditRateCards.retire(String(p.payload.rateCardId));

      case 'meter_cap_update':
        if (!this.externalHandlers.updateMeterCap) {
          throw new NotFoundException('Meter cap handler is not enabled on this deployment');
        }
        return this.externalHandlers.updateMeterCap(
          String(p.payload.orgId),
          String(p.payload.capId),
          p.payload.dto as UpdateOrgMeterCapDTO,
        );

      case 'meter_event_void':
        if (!this.externalHandlers.voidMeterEvent) {
          throw new NotFoundException('Meter event void handler is not enabled on this deployment');
        }
        return this.externalHandlers.voidMeterEvent(
          String(p.payload.orgId),
          String(p.payload.eventId),
          String(p.payload.reason),
        );

      case 'billing_submission_replay':
        if (!this.externalHandlers.replayBillingSubmission) {
          throw new NotFoundException('Billing submission replay handler is not enabled on this deployment');
        }
        return this.externalHandlers.replayBillingSubmission(String(p.payload.submissionId));

      case 'meter_rate_card_publish':
        if (!this.externalHandlers.publishMeterRateCard) {
          throw new NotFoundException('Meter rate card publish handler is not enabled on this deployment');
        }
        return this.externalHandlers.publishMeterRateCard(String(p.payload.rateCardId));

      case 'meter_rate_card_retire':
        if (!this.externalHandlers.retireMeterRateCard) {
          throw new NotFoundException('Meter rate card retire handler is not enabled on this deployment');
        }
        return this.externalHandlers.retireMeterRateCard(String(p.payload.rateCardId));
    }
  }

  private toDTO(p: StoredAiProposal, status: AiProposalDTO['status']): AiProposalDTO {
    return {
      id: p.id,
      action: p.action,
      status,
      targetOrgId: p.targetOrgId,
      summary: p.summary,
      dryRunDiff: p.dryRunDiff,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
      confirmEndpoint: `/v1/admin/ai/proposals/${p.id}/confirm`,
      cancelEndpoint: `/v1/admin/ai/proposals/${p.id}`,
    };
  }
}
