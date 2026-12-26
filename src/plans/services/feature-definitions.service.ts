import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { CreateFeatureDefinitionDto, UpdateFeatureDefinitionDto } from '../dto/feature-definitions.dto.js';
import {
  FeatureDefinition,
  FeatureValueTypeENUM,
  type FeatureEntitlementValue,
} from '../entities/feature-definition.entity.js';
import { OrgPlanAssignment } from '../entities/org-plan-assignment.entity.js';
import { Plan } from '../entities/plan.entity.js';

export function isSelectFeatureType(valueType: FeatureValueTypeENUM): boolean {
  return valueType === FeatureValueTypeENUM.SINGLE_SELECT || valueType === FeatureValueTypeENUM.MULTI_SELECT;
}

export function normalizeOptions(valueType: FeatureValueTypeENUM, rawOptions: string[] | undefined): string[] {
  if (!isSelectFeatureType(valueType)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawOptions ?? []) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length === 0) {
    throw new BadRequestException(`options must contain at least one non-empty value for ${valueType} features`);
  }
  return out;
}

export function validateFeatureValue(
  def: Pick<FeatureDefinition, 'key' | 'valueType' | 'options'>,
  value: unknown,
  label: string,
): FeatureEntitlementValue {
  switch (def.valueType) {
    case FeatureValueTypeENUM.BOOLEAN:
      if (typeof value !== 'boolean') {
        throw new BadRequestException(`${label} must be a boolean`);
      }
      return value;
    case FeatureValueTypeENUM.NUMBER:
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new BadRequestException(`${label} must be a finite number`);
      }
      return value;
    case FeatureValueTypeENUM.STRING:
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be a string`);
      }
      return value;
    case FeatureValueTypeENUM.SINGLE_SELECT:
      if (typeof value !== 'string' || !def.options.includes(value)) {
        throw new BadRequestException(
          `${label} must be one of: ${def.options.join(', ')}`,
        );
      }
      return value;
    case FeatureValueTypeENUM.MULTI_SELECT:
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && def.options.includes(v))) {
        throw new BadRequestException(
          `${label} must be an array of values from: ${def.options.join(', ')}`,
        );
      }
      return Array.from(new Set(value));
    default:
      throw new BadRequestException(`${label} has unsupported feature type`);
  }
}

@Injectable()
export class FeatureDefinitionsService {
  constructor(
    @InjectRepository(FeatureDefinition) private readonly featuresRepo: Repository<FeatureDefinition>,
    @InjectRepository(Plan) private readonly plansRepo: Repository<Plan>,
    @InjectRepository(OrgPlanAssignment) private readonly assignmentsRepo: Repository<OrgPlanAssignment>,
  ) {}

  listFeatures(): Promise<FeatureDefinition[]> {
    return this.featuresRepo.find({ order: { key: 'ASC' } });
  }

  async getFeatureById(id: string): Promise<FeatureDefinition> {
    const feature = await this.featuresRepo.findOneBy({ id });
    if (!feature) throw new NotFoundException(`feature ${id} not found`);
    return feature;
  }

  async getFeatureByKey(key: string): Promise<FeatureDefinition> {
    const feature = await this.featuresRepo.findOneBy({ key });
    if (!feature) throw new NotFoundException(`feature '${key}' not found`);
    return feature;
  }

  async createFeature(dto: CreateFeatureDefinitionDto): Promise<FeatureDefinition> {
    const key = dto.key.trim();
    const existing = await this.featuresRepo.findOneBy({ key });
    if (existing) {
      throw new ConflictException(`feature '${key}' already exists`);
    }
    const options = normalizeOptions(dto.valueType, dto.options);
    let defaultValue: FeatureEntitlementValue | null = null;
    if (dto.defaultValue !== undefined && dto.defaultValue !== null) {
      defaultValue = validateFeatureValue({ key, valueType: dto.valueType, options }, dto.defaultValue, 'defaultValue');
    }
    const entity = this.featuresRepo.create({
      key,
      name: dto.name.trim(),
      description: dto.description?.trim() || null,
      valueType: dto.valueType,
      options,
      defaultValue,
      isActive: dto.isActive ?? true,
    });
    return this.featuresRepo.save(entity);
  }

  async updateFeature(id: string, dto: UpdateFeatureDefinitionDto): Promise<FeatureDefinition> {
    const feature = await this.getFeatureById(id);
    if (dto.name !== undefined) feature.name = dto.name.trim();
    if (dto.description !== undefined) feature.description = dto.description?.trim() || null;
    if (dto.isActive !== undefined) feature.isActive = dto.isActive;

    const nextType = dto.valueType ?? feature.valueType;
    const typeChanged = nextType !== feature.valueType;
    const nextOptions =
      dto.options !== undefined || typeChanged
        ? normalizeOptions(nextType, dto.options ?? feature.options)
        : feature.options;

    if (typeChanged || dto.options !== undefined) {
      const candidate = { key: feature.key, valueType: nextType, options: nextOptions };
      const plans = await this.plansRepo.find();
      const incompatiblePlan = plans.some((p) => {
        if (!Object.prototype.hasOwnProperty.call(p.entitlements ?? {}, feature.key)) return false;
        try {
          validateFeatureValue(candidate, p.entitlements[feature.key], `entitlements.${feature.key}`);
          return false;
        } catch {
          return true;
        }
      });
      const assignments = await this.assignmentsRepo.find({ where: { isActive: true } });
      const incompatibleOverride = assignments.some((a) => {
        if (!Object.prototype.hasOwnProperty.call(a.entitlementOverrides ?? {}, feature.key)) return false;
        try {
          validateFeatureValue(candidate, a.entitlementOverrides[feature.key], `entitlementOverrides.${feature.key}`);
          return false;
        } catch {
          return true;
        }
      });
      if (incompatiblePlan || incompatibleOverride) {
        throw new ConflictException(
          `cannot update feature '${feature.key}' type/options: existing plan(s) or active organization override(s) have incompatible values`,
        );
      }
    }

    feature.valueType = nextType;
    feature.options = nextOptions;

    if (dto.defaultValue !== undefined) {
      feature.defaultValue =
        dto.defaultValue === null
          ? null
          : validateFeatureValue(feature, dto.defaultValue, 'defaultValue');
    } else if (feature.defaultValue !== null) {
      try {
        feature.defaultValue = validateFeatureValue(feature, feature.defaultValue, 'defaultValue');
      } catch (err) {
        if (typeChanged || dto.options !== undefined) {
          feature.defaultValue = null;
        } else {
          throw err;
        }
      }
    }
    return this.featuresRepo.save(feature);
  }

  async deleteFeature(id: string): Promise<void> {
    const feature = await this.getFeatureById(id);
    const plans = await this.plansRepo.find();
    const plansUsing = plans.filter((p) => Object.prototype.hasOwnProperty.call(p.entitlements ?? {}, feature.key));
    if (plansUsing.length > 0) {
      throw new ConflictException(
        `cannot delete feature '${feature.key}': used by ${plansUsing.length} plan(s); deactivate it or remove it from plans first`,
      );
    }
    const assignments = await this.assignmentsRepo.find({ where: { isActive: true } });
    const assignmentsUsing = assignments.filter((a) =>
      Object.prototype.hasOwnProperty.call(a.entitlementOverrides ?? {}, feature.key),
    );
    if (assignmentsUsing.length > 0) {
      throw new ConflictException(
        `cannot delete feature '${feature.key}': used by ${assignmentsUsing.length} active organization override(s); deactivate it or remove those overrides first`,
      );
    }
    await this.featuresRepo.delete({ id });
  }
}
