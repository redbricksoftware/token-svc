import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import {
  CreditRateCardStatusENUM,
  type CreateCreditRateCardDTO,
  type CreditRateCardMarginReadoutDTO,
  type ListCreditRateCardsParams,
  type PublishCreditRateCardDTO,
  type UpdateCreditRateCardDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { CatalogService, UnpricedModelError } from '../../catalog/services/catalog.service.js';
import { CreditRateCard } from '../entities/credit-rate-card.entity.js';
import { isAdmissible, marginFor } from './credit-conversion.service.js';
import { CreditPricingService } from './credit-pricing.service.js';

/** Two requests at once: the check before the write saw nothing, and the unique index refused the second. */
function conflictIfTaken(err: unknown, message: string): unknown {
  const taken = err instanceof QueryFailedError && (err.driverError as { code?: string }).code === '23505';
  return taken ? new ConflictException(message) : err;
}

@Injectable()
export class CreditRateCardService {
  constructor(
    @InjectRepository(CreditRateCard) private readonly repo: Repository<CreditRateCard>,
    private readonly catalog: CatalogService,
    private readonly creditPricing: CreditPricingService,
    private readonly ds: DataSource,
  ) {}

  async createDraft(dto: CreateCreditRateCardDTO): Promise<CreditRateCard> {
    const marginFloorBps = dto.marginFloorBps ?? 12000;
    const marginTargetBps = dto.marginTargetBps ?? 15000;
    if (marginTargetBps < marginFloorBps) {
      throw new BadRequestException('marginTargetBps must be >= marginFloorBps');
    }
    const existing = await this.repo.findOneBy({ slug: dto.slug, version: dto.version });
    if (existing) {
      throw new ConflictException(`rate card ${dto.slug}@${dto.version} already exists`);
    }
    const row = this.repo.create({
      slug: dto.slug,
      version: dto.version,
      status: CreditRateCardStatusENUM.DRAFT,
      llmSlug: dto.llmSlug,
      modelSlug: dto.modelSlug,
      inPerCredit: dto.inPerCredit,
      outPerCredit: dto.outPerCredit,
      cacheReadPerCredit: dto.cacheReadPerCredit,
      cacheWritePerCredit: dto.cacheWritePerCredit,
      marginTargetBps,
      marginFloorBps,
      rateChangeNote: dto.rateChangeNote ?? null,
    });
    try {
      return await this.repo.save(row);
    } catch (err) {
      throw conflictIfTaken(err, `rate card ${dto.slug}@${dto.version} already exists`);
    }
  }

  /** Runs `change` with the card locked, so that nobody publishes or edits it between the check and the write. */
  private async withLocked<T>(id: string, change: (repo: Repository<CreditRateCard>, row: CreditRateCard) => Promise<T>): Promise<T> {
    return this.ds.transaction(async (em) => {
      const repo = em.getRepository(CreditRateCard);
      const row = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException(`rate card ${id} not found`);
      return change(repo, row);
    });
  }

  async list(params: ListCreditRateCardsParams = {}): Promise<CreditRateCard[]> {
    const where: Partial<Pick<CreditRateCard, 'status' | 'llmSlug' | 'modelSlug'>> = {};
    if (params.status) where.status = params.status;
    if (params.llmSlug) where.llmSlug = params.llmSlug;
    if (params.modelSlug) where.modelSlug = params.modelSlug;
    return this.repo.find({ where, order: { createdAt: 'DESC', slug: 'ASC', version: 'DESC' } });
  }

  async getById(id: string): Promise<CreditRateCard> {
    const row = await this.repo.findOneBy({ id });
    if (!row) throw new NotFoundException(`rate card ${id} not found`);
    return row;
  }

  async updateDraft(id: string, dto: UpdateCreditRateCardDTO): Promise<CreditRateCard> {
    return this.withLocked(id, async (repo, row) => {
      if (row.status !== CreditRateCardStatusENUM.DRAFT) {
        throw new ConflictException(`only DRAFT rate cards can be edited (current status: ${row.status})`);
      }
      if (row.revision !== dto.expectedRevision) {
        throw new ConflictException(`revision mismatch: expected ${dto.expectedRevision}, current ${row.revision}`);
      }
      if (dto.llmSlug !== undefined) row.llmSlug = dto.llmSlug;
      if (dto.modelSlug !== undefined) row.modelSlug = dto.modelSlug;
      if (dto.inPerCredit !== undefined) row.inPerCredit = dto.inPerCredit;
      if (dto.outPerCredit !== undefined) row.outPerCredit = dto.outPerCredit;
      if (dto.cacheReadPerCredit !== undefined) row.cacheReadPerCredit = dto.cacheReadPerCredit;
      if (dto.cacheWritePerCredit !== undefined) row.cacheWritePerCredit = dto.cacheWritePerCredit;
      if (dto.marginTargetBps !== undefined) row.marginTargetBps = dto.marginTargetBps;
      if (dto.marginFloorBps !== undefined) row.marginFloorBps = dto.marginFloorBps;
      if (dto.rateChangeNote !== undefined) row.rateChangeNote = dto.rateChangeNote;
      if (row.marginTargetBps < row.marginFloorBps) {
        throw new BadRequestException('marginTargetBps must be >= marginFloorBps');
      }
      return repo.save(row);
    });
  }

  async deleteDraft(id: string): Promise<void> {
    return this.withLocked(id, async (repo, row) => {
      if (row.status !== CreditRateCardStatusENUM.DRAFT) {
        throw new ConflictException(`only DRAFT rate cards can be deleted (current status: ${row.status})`);
      }
      await repo.delete({ id });
    });
  }

  async marginReadout(id: string): Promise<CreditRateCardMarginReadoutDTO> {
    const row = await this.getById(id);
    return this.computeMarginReadout(row);
  }

  private async computeMarginReadout(row: CreditRateCard): Promise<CreditRateCardMarginReadoutDTO> {
    let price;
    try {
      const resolved = await this.catalog.resolvePriceAt(row.llmSlug, row.modelSlug, new Date());
      price = resolved.price;
    } catch (err) {
      if (err instanceof UnpricedModelError) {
        throw new UnprocessableEntityException(`no active model price for ${row.llmSlug}/${row.modelSlug}`);
      }
      throw err;
    }
    if (!price) {
      throw new UnprocessableEntityException(`no active model price for ${row.llmSlug}/${row.modelSlug}`);
    }
    const peg = await this.creditPricing.currentOrNull();
    if (peg === null || peg <= 0n) {
      throw new UnprocessableEntityException('no credit peg configured — set one via POST /v1/admin/credit/peg');
    }
    const rate = {
      inPerCredit: row.inPerCredit,
      outPerCredit: row.outPerCredit,
      cacheReadPerCredit: row.cacheReadPerCredit,
      cacheWritePerCredit: row.cacheWritePerCredit,
    };
    const modelPrice = {
      inputMicroCentsPerToken: Number(price.inputMicroCentsPerToken),
      outputMicroCentsPerToken: Number(price.outputMicroCentsPerToken),
      cacheReadMicroCentsPerToken: Number(price.cacheReadMicroCentsPerToken),
      cacheWriteMicroCentsPerToken: Number(price.cacheWriteMicroCentsPerToken),
    };
    const creditValueMicroCents = Number(peg);
    const readout = marginFor(rate, modelPrice, creditValueMicroCents);
    const admissible = isAdmissible(rate, modelPrice, creditValueMicroCents, row.marginFloorBps);
    return {
      rateCardId: row.id,
      slug: row.slug,
      version: row.version,
      llmSlug: row.llmSlug,
      modelSlug: row.modelSlug,
      modelPriceId: price.id,
      creditValueMicroCents: peg.toString(),
      costPerCreditMicroCents: readout.costPerCreditMicroCents,
      perTypeMarginBps: readout.perTypeMarginBps,
      blendedMarginBps: readout.blendedMarginBps,
      marginTargetBps: row.marginTargetBps,
      marginFloorBps: row.marginFloorBps,
      admissible,
    };
  }

  async publish(id: string, dto: PublishCreditRateCardDTO): Promise<CreditRateCard> {
    return this.withLocked(id, async (repo, row) => {
      if (row.status !== CreditRateCardStatusENUM.DRAFT) {
        throw new ConflictException(`only DRAFT rate cards can be published (current status: ${row.status})`);
      }
      if (row.revision !== dto.expectedRevision) {
        throw new ConflictException(`revision mismatch: expected ${dto.expectedRevision}, current ${row.revision}`);
      }
      const readout = await this.computeMarginReadout(row);
      if (!readout.admissible) {
        throw new UnprocessableEntityException(
          `rate card ${row.slug}@${row.version} fails margin floor ${row.marginFloorBps} bps`,
        );
      }
      // Retire any prior PUBLISHED card with the same slug atomically.
      await repo.update(
        { slug: row.slug, status: CreditRateCardStatusENUM.PUBLISHED },
        { status: CreditRateCardStatusENUM.RETIRED },
      );
      row.status = CreditRateCardStatusENUM.PUBLISHED;
      row.computedBlendedMarginBps = readout.blendedMarginBps;
      row.modelPriceIdAtPublish = readout.modelPriceId;
      row.publishedAt = new Date();
      row.publishedBy = dto.publishedBy ?? 'admin';
      try {
        return await repo.save(row);
      } catch (err) {
        throw conflictIfTaken(err, `another version of rate card ${row.slug} was published at the same moment`);
      }
    });
  }

  async retire(id: string): Promise<CreditRateCard> {
    return this.withLocked(id, async (repo, row) => {
      if (row.status !== CreditRateCardStatusENUM.PUBLISHED) {
        throw new ConflictException(`only PUBLISHED rate cards can be retired (current status: ${row.status})`);
      }
      row.status = CreditRateCardStatusENUM.RETIRED;
      return repo.save(row);
    });
  }

  async resolvePublished(args: {
    slug?: string;
    llmSlug: string;
    modelSlug: string;
  }): Promise<CreditRateCard | null> {
    if (args.slug) {
      return this.repo.findOne({
        where: { slug: args.slug, status: CreditRateCardStatusENUM.PUBLISHED },
      });
    }
    return this.repo.findOne({
      where: {
        llmSlug: args.llmSlug,
        modelSlug: args.modelSlug,
        status: CreditRateCardStatusENUM.PUBLISHED,
      },
      order: { publishedAt: 'DESC', createdAt: 'DESC' },
    });
  }
}
