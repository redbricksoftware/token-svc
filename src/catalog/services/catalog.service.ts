import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThanOrEqual, MoreThan, Repository } from 'typeorm';

export interface ModelCapabilityDTO {
  maxContextTokens: number;
  supportsToolCalling: boolean;
  supportsStructuredOutput: boolean;
  supportsStreaming: boolean;
  supportsVision: boolean;
}
import { Llm } from '../entities/llm.entity.js';
import { Model } from '../entities/model.entity.js';
import { ModelPrice } from '../entities/model-price.entity.js';

/** Postgres unique-constraint violation error code. */
const PG_UNIQUE_VIOLATION = '23505';

export interface ModelCapabilityInput {
  maxContextTokens: number;
  supportsToolCalling: boolean;
  supportsStructuredOutput: boolean;
  supportsStreaming: boolean;
  supportsVision: boolean;
}

/** Conservative defaults for a model created without explicit capability data. */
export const ZERO_CAPS: ModelCapabilityInput = {
  maxContextTokens: 0,
  supportsToolCalling: false,
  supportsStructuredOutput: false,
  supportsStreaming: false,
  supportsVision: false,
};

/**
 * Returns true when `err` is a Postgres unique-constraint violation for the
 * specified constraint name.  Requiring the constraint name prevents a 23505
 * from an unrelated future constraint inside the same transaction being
 * silently mapped to a ConflictException.
 */
function isUniqueViolation(err: unknown, constraint: string): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as Record<string, unknown>;
  return e['code'] === PG_UNIQUE_VIOLATION && e['constraint'] === constraint;
}

// TOKSVC-PERF-013: resolvePriceAt() sits on the hottest write path in the
// service (every UsageService.record() and every BudgetService.check() with
// an estimate) yet re-reads tiny, rarely-mutated admin catalog data (llm →
// model → current price) via three sequential round-trips on every call.
/** How long a resolved CURRENT price is cached before being re-verified against the DB. */
const PRICE_CACHE_TTL_MS = 30_000;

interface CachedPrice {
  model: Model;
  price: ModelPrice;
  expiresAt: number;
}

/** There is no price for this use. `model` is the one of the catalog, if it has it. */
export class UnpricedModelError extends BadRequestException {
  constructor(
    message: string,
    readonly model: Model | null,
  ) {
    super(message);
  }
}

@Injectable()
export class CatalogService {
  // Keyed on `${llmSlug}/${modelSlug}`. Only CURRENT prices (effectiveTo ===
  // null) are cached — a price-at-historical-timestamp lookup (occurredAt far
  // in the past) always bypasses the cache and hits the DB, since the point of
  // caching is to skip re-resolving "the price right now", not to serve
  // arbitrary historical snapshots.
  private readonly priceCache = new Map<string, CachedPrice>();

  constructor(
    @InjectRepository(Llm) private readonly llmRepo: Repository<Llm>,
    @InjectRepository(Model) private readonly modelRepo: Repository<Model>,
    @InjectRepository(ModelPrice) private readonly priceRepo: Repository<ModelPrice>,
    private readonly ds: DataSource,
  ) {}

  async listLlms(): Promise<{ items: Llm[]; nextCursor: null }> {
    const items = await this.llmRepo.find({ order: { slug: 'ASC' } });
    return { items, nextCursor: null };
  }

  async listModelsByLlmSlug(llmSlug: string): Promise<{ items: Array<Model & { currentPrice: ModelPrice | null; llm: Llm }>; nextCursor: null }> {
    const llm = await this.llmRepo.findOne({ where: { slug: llmSlug } });
    if (!llm) return { items: [], nextCursor: null };
    const models = await this.modelRepo.find({ where: { llmId: llm.id }, order: { slug: 'ASC' } });
    return { items: await this.withCurrentPrices(models.map((m) => ({ ...m, llm }))), nextCursor: null };
  }

  /** The models of all LLMs, by LLM slug and model slug. */
  async listModels(): Promise<{ items: Array<Model & { currentPrice: ModelPrice | null }>; nextCursor: null }> {
    const models = await this.modelRepo.find({ relations: { llm: true }, order: { llm: { slug: 'ASC' }, slug: 'ASC' } });
    return { items: await this.withCurrentPrices(models), nextCursor: null };
  }

  private async withCurrentPrices<M extends Model>(models: M[]): Promise<Array<M & { currentPrice: ModelPrice | null }>> {
    if (!models.length) return [];
    // In force now: the price without an end can be one that only begins later.
    const now = new Date();
    const begun = { modelId: In(models.map((m) => m.id)), effectiveFrom: LessThanOrEqual(now) };
    const currentPrices = await this.priceRepo.find({ where: [{ ...begun, effectiveTo: IsNull() }, { ...begun, effectiveTo: MoreThan(now) }], order: { effectiveFrom: 'ASC' } });
    const byModel = new Map(currentPrices.map((p) => [p.modelId, p]));
    return models.map((m) => ({ ...m, currentPrice: byModel.get(m.id) ?? null }));
  }

  async resolvePriceAt(llmSlug: string, modelSlug: string, occurredAt: Date): Promise<{ model: Model; price: ModelPrice }> {
    const cacheKey = `${llmSlug}/${modelSlug}`;
    const cached = this.priceCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && occurredAt.getTime() >= cached.price.effectiveFrom.getTime()) {
      return { model: cached.model, price: cached.price };
    }

    const llm = await this.llmRepo.findOne({ where: { slug: llmSlug } });
    if (!llm) throw new UnpricedModelError(`Unknown LLM '${llmSlug}'`, null);
    const model = await this.modelRepo.findOne({ where: { llmId: llm.id, slug: modelSlug } });
    if (!model) throw new UnpricedModelError(`Unknown model '${llmSlug}/${modelSlug}'`, null);
    // NOTE (roulette 2026-07-10-cat-1): deliberately NO `!model.isActive` gate here.
    // resolvePriceAt is a POINT-IN-TIME function — it must price whatever occurred
    // at `occurredAt`, including late-arriving usage for a model that has since been
    // retired. A current-state gate would drop that billable usage (a 400 out of
    // usage.service.record()) AND diverge from the cache-hit path above, which never
    // re-checked isActive anyway (warm vs cold pods would disagree). Retirement is
    // enforced where it belongs — tier-routing's publish gate rejects retired
    // candidates up front via CatalogService.resolveModelStatus.
    const inForce = await this.priceRepo
      .createQueryBuilder('p')
      .where('p.model_id = :id', { id: model.id })
      .andWhere('p.effective_from <= :t', { t: occurredAt })
      .andWhere('(p.effective_to IS NULL OR p.effective_to > :t)', { t: occurredAt })
      .orderBy('p.effective_from', 'DESC')
      .limit(1)
      .getOne();
    // Usage from before a model came into the catalog waits to be sent again. The
    // first price of the model is what it is worth, not nothing.
    const price = inForce ?? (await this.priceRepo.findOne({ where: { modelId: model.id }, order: { effectiveFrom: 'ASC' } }));
    // Not in a gap between two prices: there nobody knows which of them was meant.
    if (!price || (!inForce && price.effectiveFrom <= occurredAt)) throw new UnpricedModelError(`No active price for '${llmSlug}/${modelSlug}' at ${occurredAt.toISOString()}`, model);

    // Only cache the CURRENT price (effectiveTo === null) — a resolved
    // historical snapshot is specific to the requested occurredAt and would
    // be wrong to serve for a later "now" lookup against the same cache key.
    if (price.effectiveTo === null) {
      this.priceCache.set(cacheKey, { model, price, expiresAt: Date.now() + PRICE_CACHE_TTL_MS });
    }
    return { model, price };
  }

  async setCurrentPrice(modelId: string, rates: { input: bigint; output: bigint; cw: bigint; cr: bigint; audioSec?: bigint; char?: bigint }): Promise<ModelPrice> {
    const audioSec = rates.audioSec ?? 0n;
    const char = rates.char ?? 0n;
    if (rates.input < 0n || rates.output < 0n || rates.cw < 0n || rates.cr < 0n || audioSec < 0n || char < 0n) {
      throw new BadRequestException('Price rates must be non-negative');
    }
    try {
      const result = await this.ds.transaction(async (em) => {
        // Lock the model row to serialise concurrent setCurrentPrice calls
        // and avoid races on the one_current_per_model partial-unique index.
        // Also serves as the existence check — zero rows means unknown modelId.
        const rows = await em.query<Array<{ id: string }>>('SELECT id FROM models WHERE id = $1 FOR UPDATE', [modelId]);
        if (rows.length === 0) {
          throw new NotFoundException(`Model '${modelId}' not found`);
        }
        const now = new Date();
        // Ends the price in force, and any that was to begin later: that one never counts.
        await em.query('UPDATE model_prices SET effective_to = GREATEST(effective_from, $2) WHERE model_id = $1 AND (effective_to IS NULL OR effective_to > $2)', [modelId, now]);
        return em.getRepository(ModelPrice).save(
          em.getRepository(ModelPrice).create({
            modelId,
            inputMicroCentsPerToken: rates.input,
            outputMicroCentsPerToken: rates.output,
            cacheWriteMicroCentsPerToken: rates.cw,
            cacheReadMicroCentsPerToken: rates.cr,
            audioSecondMicroCents: audioSec,
            charMicroCents: char,
            effectiveFrom: now,
            effectiveTo: null,
          }),
        );
      });
      // TOKSVC-PERF-013: invalidate resolvePriceAt's cache — a stale cached
      // price would otherwise keep serving the OLD rate for up to
      // PRICE_CACHE_TTL_MS. Clears the whole cache (not just this model's
      // entry) since setCurrentPrice only has modelId, not the llmSlug/
      // modelSlug cache key, and catalog price changes are rare admin
      // mutations — correctness is worth more here than a partial-clear
      // optimization.
      //
      // SCOPE — SINGLE PROCESS ONLY: priceCache is an in-process Map, so this
      // clear() evicts only the pod that handled this write. Under horizontal
      // scaling, other pods keep serving their own cached current price until
      // each entry's own PRICE_CACHE_TTL_MS elapses; the cluster therefore
      // converges on the new rate within one TTL window (<=30s), NOT instantly.
      // This is an acceptable bounded skew because repricing is a rare admin
      // action. If cross-pod invalidation ever becomes required, publish the
      // modelId on a Redis channel and have every pod evict on receipt.
      this.priceCache.clear();
      return result;
    } catch (err) {
      if (isUniqueViolation(err, 'model_prices_one_current_per_model')) {
        throw new ConflictException('A current price for this model already exists — concurrent update detected');
      }
      throw err;
    }
  }

  // INTENTIONALLY UNBOUNDED (roulette 2026-07-10-cat-4, won't-fix): returns the
  // model's FULL price history in a single query. `nextCursor` is hard-null purely
  // to satisfy the {items,nextCursor} list-envelope contract — it is NOT real
  // pagination and callers must not treat it as pageable. This is safe because
  // model_prices is append-only and grows only on admin repricing, which is rare
  // and low-volume per model (a handful of rows in the realistic worst case). If
  // reprice volume ever becomes high, replace this with keyset pagination on
  // (effectiveFrom DESC, id) and populate nextCursor for real.
  async listPriceHistory(modelId: string): Promise<{ items: ModelPrice[]; nextCursor: null }> {
    const items = await this.priceRepo.find({
      where: { modelId },
      order: { effectiveFrom: 'DESC' },
    });
    return { items, nextCursor: null };
  }

  async createLlm(slug: string, displayName: string): Promise<Llm> {
    try {
      return await this.llmRepo.save(this.llmRepo.create({ slug, displayName }));
    } catch (err) {
      if (isUniqueViolation(err, 'llms_slug_key')) {
        throw new ConflictException(`LLM with slug '${slug}' already exists`);
      }
      throw err;
    }
  }

  async createModel(llmSlug: string, slug: string, displayName: string, caps?: ModelCapabilityInput): Promise<Model> {
    const llm = await this.llmRepo.findOne({ where: { slug: llmSlug } });
    if (!llm) throw new NotFoundException(`Unknown LLM '${llmSlug}'`);
    const c = caps ?? ZERO_CAPS;
    try {
      return await this.modelRepo.save(this.modelRepo.create({ llmId: llm.id, slug, displayName, ...c }));
    } catch (err) {
      if (isUniqueViolation(err, 'models_llm_id_slug_key')) {
        throw new ConflictException(`Model with slug '${slug}' already exists under LLM '${llmSlug}'`);
      }
      throw err;
    }
  }

  /**
   * Resolves the (llm, model) pair or throws a 400 naming whichever side is
   * unknown. Shared by every catalog lookup keyed on the llmSlug/modelSlug
   * pair (resolveModelCapabilities, resolveModelStatus, updateModelCapabilities)
   * so the find-llm→find-model dance + error copy live in exactly one place.
   */
  private async findModelOrThrow(llmSlug: string, modelSlug: string): Promise<Model> {
    const llm = await this.llmRepo.findOne({ where: { slug: llmSlug } });
    if (!llm) throw new BadRequestException(`Unknown LLM '${llmSlug}'`);
    const model = await this.modelRepo.findOne({ where: { llmId: llm.id, slug: modelSlug } });
    if (!model) throw new BadRequestException(`Unknown model '${llmSlug}/${modelSlug}'`);
    return model;
  }

  async resolveModelCapabilities(llmSlug: string, modelSlug: string): Promise<ModelCapabilityDTO> {
    const model = await this.findModelOrThrow(llmSlug, modelSlug);
    return {
      maxContextTokens: model.maxContextTokens,
      supportsToolCalling: model.supportsToolCalling,
      supportsStructuredOutput: model.supportsStructuredOutput,
      supportsStreaming: model.supportsStreaming,
      supportsVision: model.supportsVision,
    };
  }

  /**
   * Full-set capability update (all 5 fields required — no partial patch).
   * Admin-only surface for correcting/backfilling capabilities on an EXISTING
   * model row; createModel only sets capabilities at creation time and
   * ConflictExceptions on an existing slug, so this is the only way to change
   * capabilities after the fact.
   */
  async updateModelCapabilities(llmSlug: string, modelSlug: string, caps: ModelCapabilityInput): Promise<ModelCapabilityDTO> {
    const model = await this.findModelOrThrow(llmSlug, modelSlug);
    const result = await this.modelRepo.update({ id: model.id }, { ...caps });
    // Assert the write actually landed before echoing success. `id` is the PK,
    // so affected is 0 or 1: affected === 0 means the row vanished between
    // findModelOrThrow and here (narrow TOCTOU, e.g. a concurrent delete), and
    // returning `caps` then would falsely report a persisted update for a no-op.
    // Surface it as NotFound. (=== 0 rather than !== 1 so a driver that leaves
    // affected undefined does not spuriously throw on a real update.)
    if (result.affected === 0) {
      throw new NotFoundException(`Model '${llmSlug}/${modelSlug}' not found`);
    }
    return { ...caps };
  }

  /** Resolves a model's active/retired status — used by tier-routing's publish gate to reject retired candidates. */
  async resolveModelStatus(llmSlug: string, modelSlug: string): Promise<{ isActive: boolean; retiredAt: Date | null }> {
    const model = await this.findModelOrThrow(llmSlug, modelSlug);
    return { isActive: model.isActive, retiredAt: model.retiredAt };
  }
}
