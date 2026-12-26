import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  MeterRateCardStatusENUM,
  PricingModelENUM,
  type CreateMeterDTO,
  type CreateMeterRateCardDTO,
  type SimulateMeterRateResponseDTO,
  type UpdateMeterDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { DataSource, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { centsToUsdString } from '../../shared/money.helpers.js';
import { Meter } from '../entities/meter.entity.js';
import { MeterRateCard } from '../entities/meter-rate-card.entity.js';
import { formatMicroToDecimal, parseDecimalToMicro, rateQuantityMicro } from './meter-rating.service.js';

@Injectable()
export class MetersService {
  constructor(
    @InjectRepository(Meter) private readonly metersRepo: Repository<Meter>,
    @InjectRepository(MeterRateCard) private readonly rateCardsRepo: Repository<MeterRateCard>,
    private readonly creditPricing: CreditPricingService,
    private readonly ds: DataSource,
  ) {}

  listMeters(): Promise<Meter[]> {
    return this.metersRepo.find({ order: { slug: 'ASC' } });
  }

  async getMeterById(id: string): Promise<Meter> {
    const m = await this.metersRepo.findOneBy({ id });
    if (!m) throw new NotFoundException(`meter ${id} not found`);
    return m;
  }

  async getMeterBySlug(slug: string): Promise<Meter> {
    const m = await this.metersRepo.findOneBy({ slug });
    if (!m) throw new NotFoundException(`meter '${slug}' not found`);
    return m;
  }

  async createMeter(dto: CreateMeterDTO): Promise<Meter> {
    const existing = await this.metersRepo.findOneBy({ slug: dto.slug });
    if (existing) throw new ConflictException(`meter '${dto.slug}' already exists`);
    return this.metersRepo.save(
      this.metersRepo.create({
        slug: dto.slug,
        displayName: dto.displayName,
        unit: dto.unit,
        aggregation: dto.aggregation,
        description: dto.description ?? null,
        featureKey: dto.featureKey ?? null,
        isActive: true,
      }),
    );
  }

  async updateMeter(id: string, dto: UpdateMeterDTO): Promise<Meter> {
    const m = await this.getMeterById(id);
    if (dto.displayName !== undefined) m.displayName = dto.displayName;
    if (dto.unit !== undefined) m.unit = dto.unit;
    if (dto.description !== undefined) m.description = dto.description;
    if (dto.featureKey !== undefined) m.featureKey = dto.featureKey;
    if (dto.isActive !== undefined) m.isActive = dto.isActive;
    return this.metersRepo.save(m);
  }

  listRateCards(meterId: string): Promise<MeterRateCard[]> {
    return this.rateCardsRepo.find({
      where: { meterId },
      order: { createdAt: 'DESC' },
    });
  }

  async getRateCardById(id: string): Promise<MeterRateCard> {
    const card = await this.rateCardsRepo.findOneBy({ id });
    if (!card) throw new NotFoundException(`meter rate card ${id} not found`);
    return card;
  }

  async createRateCard(meterId: string, dto: CreateMeterRateCardDTO): Promise<MeterRateCard> {
    await this.getMeterById(meterId);
    if (
      (dto.pricingModel === PricingModelENUM.GRADUATED || dto.pricingModel === PricingModelENUM.VOLUME) &&
      (!dto.tiers || dto.tiers.length === 0)
    ) {
      throw new BadRequestException(`${dto.pricingModel} pricing requires at least one tier`);
    }
    const includedQuantityMicro =
      dto.includedQuantity !== undefined && dto.includedQuantity !== ''
        ? parseDecimalToMicro(dto.includedQuantity, 'includedQuantity')
        : 0n;
    const minimumChargeCents =
      dto.minimumChargeCents != null && dto.minimumChargeCents !== '' ? BigInt(dto.minimumChargeCents) : null;
    const maximumChargeCents =
      dto.maximumChargeCents != null && dto.maximumChargeCents !== '' ? BigInt(dto.maximumChargeCents) : null;
    if (minimumChargeCents !== null && minimumChargeCents < 0n) {
      throw new BadRequestException('minimumChargeCents must be non-negative');
    }
    if (maximumChargeCents !== null && maximumChargeCents < 0n) {
      throw new BadRequestException('maximumChargeCents must be non-negative');
    }
    if (minimumChargeCents !== null && maximumChargeCents !== null && minimumChargeCents > maximumChargeCents) {
      throw new BadRequestException('minimumChargeCents cannot exceed maximumChargeCents');
    }
    const unitPriceMicroCents = dto.unitPriceMicroCents ? BigInt(dto.unitPriceMicroCents) : 0n;
    if (unitPriceMicroCents < 0n) {
      throw new BadRequestException('unitPriceMicroCents must be non-negative');
    }
    const packageSizeMicro = dto.packageSizeMicro ? BigInt(dto.packageSizeMicro) : null;
    if (packageSizeMicro !== null && packageSizeMicro <= 0n) {
      throw new BadRequestException('packageSizeMicro must be positive');
    }

    const card = this.rateCardsRepo.create({
      meterId,
      orgId: dto.orgId ?? null,
      version: dto.version,
      status: MeterRateCardStatusENUM.DRAFT,
      pricingModel: dto.pricingModel,
      currency: dto.currency ?? 'USD',
      unitPriceMicroCents,
      packageSizeMicro,
      includedQuantityMicro,
      minimumChargeCents,
      maximumChargeCents,
      tiers: dto.tiers ?? null,
      effectiveFrom: dto.effectiveFrom ? new Date(dto.effectiveFrom) : new Date(),
    });
    return this.rateCardsRepo.save(card);
  }

  async publishRateCard(id: string): Promise<MeterRateCard> {
    return this.ds.transaction(async (em) => {
      const repo = em.getRepository(MeterRateCard);
      const card = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!card) throw new NotFoundException(`meter rate card ${id} not found`);
      if (card.status !== MeterRateCardStatusENUM.DRAFT) {
        throw new ConflictException(`only DRAFT meter rate cards can be published (current: ${card.status})`);
      }
      await repo.update(
        {
          meterId: card.meterId,
          orgId: card.orgId === null ? IsNull() : card.orgId,
          status: MeterRateCardStatusENUM.PUBLISHED,
        },
        { status: MeterRateCardStatusENUM.RETIRED },
      );
      card.status = MeterRateCardStatusENUM.PUBLISHED;
      card.publishedAt = new Date();
      return repo.save(card);
    });
  }

  async retireRateCard(id: string): Promise<MeterRateCard> {
    const card = await this.getRateCardById(id);
    if (card.status !== MeterRateCardStatusENUM.PUBLISHED) {
      throw new ConflictException(`only PUBLISHED meter rate cards can be retired (current: ${card.status})`);
    }
    card.status = MeterRateCardStatusENUM.RETIRED;
    return this.rateCardsRepo.save(card);
  }

  async resolveActiveRateCard(meterId: string, orgId: string, at: Date): Promise<MeterRateCard | null> {
    const orgCard = await this.rateCardsRepo.findOne({
      where: {
        meterId,
        orgId,
        status: MeterRateCardStatusENUM.PUBLISHED,
        effectiveFrom: LessThanOrEqual(at),
      },
      order: { effectiveFrom: 'DESC', publishedAt: 'DESC' },
    });
    if (orgCard) return orgCard;
    return this.rateCardsRepo.findOne({
      where: {
        meterId,
        orgId: IsNull(),
        status: MeterRateCardStatusENUM.PUBLISHED,
        effectiveFrom: LessThanOrEqual(at),
      },
      order: { effectiveFrom: 'DESC', publishedAt: 'DESC' },
    });
  }

  async simulateRateCard(id: string, quantity: string): Promise<SimulateMeterRateResponseDTO> {
    const card = await this.getRateCardById(id);
    const quantityMicro = parseDecimalToMicro(quantity, 'quantity');
    const peg = await this.creditPricing.currentOrNull();
    const rated = rateQuantityMicro(quantityMicro, card, peg);
    return {
      rateCardId: card.id,
      pricingModel: card.pricingModel,
      quantityMicro: quantityMicro.toString(),
      quantityDecimal: formatMicroToDecimal(quantityMicro),
      includedQuantityDecimal: formatMicroToDecimal(rated.includedQuantityMicro),
      billableQuantityDecimal: formatMicroToDecimal(rated.billableQuantityMicro),
      minimumChargeCents: card.minimumChargeCents === null ? null : card.minimumChargeCents.toString(),
      maximumChargeCents: card.maximumChargeCents === null ? null : card.maximumChargeCents.toString(),
      totalMicroCents: rated.totalMicroCents.toString(),
      totalCents: rated.totalCents.toString(),
      totalUsd: centsToUsdString(rated.totalCents),
      creditsMicro: rated.creditsMicro.toString(),
    };
  }
}
