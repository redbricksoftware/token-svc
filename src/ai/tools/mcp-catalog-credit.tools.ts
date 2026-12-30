import { BadRequestException, Injectable, NotFoundException, UseGuards, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import { CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { z } from 'zod';
import { serializeLlm, serializeModelPrice, serializeModelWithPrice } from '../../catalog/serialize.js';
import { CatalogService, ZERO_CAPS } from '../../catalog/services/catalog.service.js';
import { toCreditRateCardDTO } from '../../credit/dto/credit-rate-card.dto.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { CreditReconService } from '../../credit/services/credit-recon.service.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { McpScopes, type McpRequestLike } from '../mcp/mcp-auth.types.js';
import { McpScopeGuard } from '../mcp/mcp-scope.guard.js';

function actorIdFromCtx(ctx: McpContext): string {
  const req = ctx.request as McpRequestLike | undefined;
  return req?.mcpPrincipal?.actorId ?? req?.apiKeyId ?? 'admin';
}

const SetCreditPegSchema = z.object({
  creditValueMicroCents: z.string().regex(/^\d+$/).describe('Credit value in micro-cents as positive integer string'),
  effectiveFrom: z.string().describe('ISO-8601 timestamp when peg becomes effective'),
  createdBy: z.string().max(200).optional().describe('Optional actor override (defaults to authenticated principal)'),
  dryRun: z.boolean().optional().describe('Preview without writing when true'),
});

const CreateLlmSchema = z.object({
  slug: z.string().min(1).max(64).describe('Unique LLM provider slug (e.g. anthropic, openai)'),
  displayName: z.string().min(1).max(160).describe('Human-readable provider name'),
});

const ListModelsSchema = z.object({
  llmSlug: z.string().min(1).max(64).optional().describe('Optional provider slug filter'),
});

const CreateModelSchema = z.object({
  llmSlug: z.string().min(1).max(64),
  slug: z.string().min(1).max(128),
  displayName: z.string().min(1).max(200),
  maxContextTokens: z.number().int().min(0).optional(),
  supportsToolCalling: z.boolean().optional(),
  supportsStructuredOutput: z.boolean().optional(),
  supportsStreaming: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
});

const UpdateModelCapabilitiesSchema = z.object({
  provider: z.string().min(1).max(64).describe('LLM provider slug'),
  modelSlug: z.string().min(1).max(128).describe('Model slug'),
  maxContextTokens: z.number().int().min(0),
  supportsToolCalling: z.boolean(),
  supportsStructuredOutput: z.boolean(),
  supportsStreaming: z.boolean(),
  supportsVision: z.boolean(),
});

const ModelIdSchema = z.object({
  modelId: z.string().uuid(),
});

const SetModelPriceSchema = z.object({
  modelId: z.string().uuid(),
  inputMicroCentsPerToken: z.string().regex(/^\d+$/),
  outputMicroCentsPerToken: z.string().regex(/^\d+$/),
  cacheWriteMicroCentsPerToken: z.string().regex(/^\d+$/),
  cacheReadMicroCentsPerToken: z.string().regex(/^\d+$/),
  audioSecondMicroCents: z.string().regex(/^\d+$/).optional(),
  charMicroCents: z.string().regex(/^\d+$/).optional(),
  dryRun: z.boolean().optional().describe('Preview price change without mutating'),
});

const ListCreditRateCardsSchema = z.object({
  status: z.nativeEnum(CreditRateCardStatusENUM).optional(),
  llmSlug: z.string().optional(),
  modelSlug: z.string().optional(),
});

const RateCardIdSchema = z.object({
  id: z.string().uuid(),
});

const CreateCreditRateCardSchema = z.object({
  slug: z.string().min(1).max(64),
  version: z.string().min(1).max(16),
  llmSlug: z.string().min(1).max(64),
  modelSlug: z.string().min(1).max(128),
  inPerCredit: z.number().int().min(1),
  outPerCredit: z.number().int().min(1),
  cacheReadPerCredit: z.number().int().min(1),
  cacheWritePerCredit: z.number().int().min(1),
  marginTargetBps: z.number().int().min(0).optional(),
  marginFloorBps: z.number().int().min(0).optional(),
  rateChangeNote: z.string().max(2000).optional(),
});

const UpdateCreditRateCardSchema = z.object({
  id: z.string().uuid(),
  expectedRevision: z.number().int().min(1),
  llmSlug: z.string().min(1).max(64).optional(),
  modelSlug: z.string().min(1).max(128).optional(),
  inPerCredit: z.number().int().min(1).optional(),
  outPerCredit: z.number().int().min(1).optional(),
  cacheReadPerCredit: z.number().int().min(1).optional(),
  cacheWritePerCredit: z.number().int().min(1).optional(),
  marginTargetBps: z.number().int().min(0).optional(),
  marginFloorBps: z.number().int().min(0).optional(),
  rateChangeNote: z.string().max(2000).nullable().optional(),
});

const PublishCreditRateCardSchema = z.object({
  id: z.string().uuid(),
  expectedRevision: z.number().int().min(1),
  publishedBy: z.string().max(200).optional(),
  dryRun: z.boolean().optional().describe('Return margin readout preview without publishing'),
});

const RetireCreditRateCardSchema = z.object({
  id: z.string().uuid(),
  dryRun: z.boolean().optional().describe('Preview retirement without mutating'),
});

const CreditReconSchema = z.object({
  from: z.string().describe('ISO-8601 start timestamp (inclusive)'),
  to: z.string().describe('ISO-8601 end timestamp (exclusive)'),
  orgId: z.string().uuid().optional(),
  groupBy: z.enum(['org', 'model', 'period']).optional(),
});

@Injectable()
@UseGuards(McpScopeGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class McpCatalogCreditTools {
  constructor(
    private readonly catalog: CatalogService,
    private readonly pricing: CreditPricingService,
    private readonly rateCards: CreditRateCardService,
    private readonly recon: CreditReconService,
  ) {}

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_credit_peg',
    description: 'Get the currently effective credit peg in micro-cents.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getCreditPeg() {
    const value = await this.pricing.currentOrNull();
    if (value === null) {
      throw new NotFoundException('no credit peg configured — set one via token_svc_set_credit_peg');
    }
    return { creditValueMicroCents: value.toString() };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_set_credit_peg',
    description: 'Set a new append-only effective-dated credit peg in micro-cents. Supports dryRun.',
    inputSchema: SetCreditPegSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async setCreditPeg(input: z.infer<typeof SetCreditPegSchema>, ctx: McpContext) {
    const createdBy = input.createdBy ?? actorIdFromCtx(ctx);
    const effectiveFrom = new Date(input.effectiveFrom);
    if (Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException(`effectiveFrom must be ISO-8601 (got '${input.effectiveFrom}')`);
    }
    if (input.dryRun) {
      const current = await this.pricing.currentOrNull();
      return {
        dryRun: true,
        currentCreditValueMicroCents: current ? current.toString() : null,
        proposedCreditValueMicroCents: input.creditValueMicroCents,
        effectiveFrom: effectiveFrom.toISOString(),
        createdBy,
      };
    }
    const row = await this.pricing.setPeg(BigInt(input.creditValueMicroCents), effectiveFrom, createdBy);
    return { ...row, creditValueMicroCents: row.creditValueMicroCents.toString() };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_llms',
    description: 'List all configured LLM providers.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listLlms() {
    const { items, nextCursor } = await this.catalog.listLlms();
    return { items: items.map(serializeLlm), nextCursor };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_llm',
    description: 'Create a new LLM provider in the catalog.',
    inputSchema: CreateLlmSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createLlm(input: z.infer<typeof CreateLlmSchema>) {
    return serializeLlm(await this.catalog.createLlm(input.slug, input.displayName));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_models',
    description: 'List catalog models and their current prices, optionally filtered by LLM provider slug.',
    inputSchema: ListModelsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listModels(input: z.infer<typeof ListModelsSchema>) {
    const { items, nextCursor } = input.llmSlug
      ? await this.catalog.listModelsByLlmSlug(input.llmSlug)
      : await this.catalog.listModels();
    return { items: items.map(serializeModelWithPrice), nextCursor };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_model',
    description: 'Create a new model under an existing LLM provider.',
    inputSchema: CreateModelSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createModel(input: z.infer<typeof CreateModelSchema>) {
    const caps = {
      maxContextTokens: input.maxContextTokens ?? ZERO_CAPS.maxContextTokens,
      supportsToolCalling: input.supportsToolCalling ?? ZERO_CAPS.supportsToolCalling,
      supportsStructuredOutput: input.supportsStructuredOutput ?? ZERO_CAPS.supportsStructuredOutput,
      supportsStreaming: input.supportsStreaming ?? ZERO_CAPS.supportsStreaming,
      supportsVision: input.supportsVision ?? ZERO_CAPS.supportsVision,
    };
    return serializeModelWithPrice(await this.catalog.createModel(input.llmSlug, input.slug, input.displayName, caps));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_model_capabilities',
    description: 'Replace declared capabilities for a model (full 5-field set).',
    inputSchema: UpdateModelCapabilitiesSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  })
  async updateModelCapabilities(input: z.infer<typeof UpdateModelCapabilitiesSchema>) {
    const { provider, modelSlug, ...caps } = input;
    return this.catalog.updateModelCapabilities(provider, modelSlug, caps);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_model_prices',
    description: 'List price history for a catalog model (newest first).',
    inputSchema: ModelIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getModelPrices(input: z.infer<typeof ModelIdSchema>) {
    const { items, nextCursor } = await this.catalog.listPriceHistory(input.modelId);
    return { items: items.map(serializeModelPrice), nextCursor };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_set_model_price',
    description: 'Set the active price for a model (closing any previous price row). Supports dryRun.',
    inputSchema: SetModelPriceSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async setModelPrice(input: z.infer<typeof SetModelPriceSchema>) {
    const rates = {
      input: BigInt(input.inputMicroCentsPerToken),
      output: BigInt(input.outputMicroCentsPerToken),
      cw: BigInt(input.cacheWriteMicroCentsPerToken),
      cr: BigInt(input.cacheReadMicroCentsPerToken),
      audioSec: input.audioSecondMicroCents !== undefined ? BigInt(input.audioSecondMicroCents) : 0n,
      char: input.charMicroCents !== undefined ? BigInt(input.charMicroCents) : 0n,
    };
    if (input.dryRun) {
      const history = await this.catalog.listPriceHistory(input.modelId);
      // Not simply the first: that can be a price that only begins later.
      const now = new Date();
      const current = history.items.find((p) => p.effectiveFrom <= now && (p.effectiveTo === null || p.effectiveTo > now)) ?? null;
      return {
        dryRun: true,
        modelId: input.modelId,
        currentPrice: serializeModelPrice(current),
        proposedPrice: {
          inputMicroCentsPerToken: rates.input.toString(),
          outputMicroCentsPerToken: rates.output.toString(),
          cacheWriteMicroCentsPerToken: rates.cw.toString(),
          cacheReadMicroCentsPerToken: rates.cr.toString(),
          audioSecondMicroCents: rates.audioSec.toString(),
          charMicroCents: rates.char.toString(),
        },
      };
    }
    return serializeModelPrice(await this.catalog.setCurrentPrice(input.modelId, rates));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_credit_rate_cards',
    description: 'List token-to-credit rate cards with optional status/llm/model filters.',
    inputSchema: ListCreditRateCardsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listCreditRateCards(input: z.infer<typeof ListCreditRateCardsSchema>) {
    const rows = await this.rateCards.list({
      status: input.status,
      llmSlug: input.llmSlug,
      modelSlug: input.modelSlug,
    });
    return { items: rows.map(toCreditRateCardDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_credit_rate_card',
    description: 'Fetch a single token-to-credit rate card by ID.',
    inputSchema: RateCardIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getCreditRateCard(input: z.infer<typeof RateCardIdSchema>) {
    return toCreditRateCardDTO(await this.rateCards.getById(input.id));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_credit_rate_card',
    description: 'Create a DRAFT token-to-credit rate card.',
    inputSchema: CreateCreditRateCardSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createCreditRateCard(input: z.infer<typeof CreateCreditRateCardSchema>) {
    return toCreditRateCardDTO(await this.rateCards.createDraft(input));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_credit_rate_card',
    description: 'Update a DRAFT token-to-credit rate card using optimistic revision locking.',
    inputSchema: UpdateCreditRateCardSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateCreditRateCard(input: z.infer<typeof UpdateCreditRateCardSchema>) {
    const { id, ...dto } = input;
    return toCreditRateCardDTO(await this.rateCards.updateDraft(id, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_delete_credit_rate_card',
    description: 'Delete a DRAFT token-to-credit rate card.',
    inputSchema: RateCardIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deleteCreditRateCard(input: z.infer<typeof RateCardIdSchema>) {
    await this.rateCards.deleteDraft(input.id);
    return { deleted: true, id: input.id };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_publish_credit_rate_card',
    description: 'Publish a DRAFT credit rate card after verifying its margin readout. Supports dryRun.',
    inputSchema: PublishCreditRateCardSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async publishCreditRateCard(input: z.infer<typeof PublishCreditRateCardSchema>, ctx: McpContext) {
    const publishedBy = input.publishedBy ?? actorIdFromCtx(ctx);
    const marginReadout = await this.rateCards.marginReadout(input.id);
    if (input.dryRun) {
      const card = await this.rateCards.getById(input.id);
      return {
        dryRun: true,
        rateCard: toCreditRateCardDTO(card),
        expectedRevision: input.expectedRevision,
        publishedBy,
        marginReadout,
      };
    }
    const published = await this.rateCards.publish(input.id, {
      expectedRevision: input.expectedRevision,
      publishedBy,
    });
    return {
      rateCard: toCreditRateCardDTO(published),
      marginReadout,
    };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_retire_credit_rate_card',
    description: 'Retire a PUBLISHED credit rate card. Supports dryRun.',
    inputSchema: RetireCreditRateCardSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async retireCreditRateCard(input: z.infer<typeof RetireCreditRateCardSchema>) {
    if (input.dryRun) {
      const card = await this.rateCards.getById(input.id);
      return {
        dryRun: true,
        rateCard: toCreditRateCardDTO(card),
        proposedStatus: CreditRateCardStatusENUM.RETIRED,
      };
    }
    return toCreditRateCardDTO(await this.rateCards.retire(input.id));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_credit_reconciliation',
    description: 'Realized margin reconciliation (revenue at credit peg vs actual provider cost).',
    inputSchema: CreditReconSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async creditReconciliation(input: z.infer<typeof CreditReconSchema>) {
    const fromDate = new Date(input.from);
    const toDate = new Date(input.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 timestamps with from < to');
    }
    return this.recon.reconcile(input);
  }
}
