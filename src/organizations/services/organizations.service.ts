import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { Organization } from '../entities/organization.entity.js';
import { CreateOrgDto } from '../dto/create-org.dto.js';
import { UpdateOrgDto } from '../dto/update-org.dto.js';
import { UpdateWebhooksDto } from '../dto/update-webhooks.dto.js';
import { parseTimestampCursor } from '../../shared/opaque-cursor.helper.js';

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
}

@Injectable()
export class OrganizationsService {
  private readonly logger = new Logger(OrganizationsService.name);

  constructor(
    @InjectRepository(Organization) private readonly repo: Repository<Organization>,
  ) {}

  async create(dto: CreateOrgDto) {
    const entity = this.repo.create(dto);
    if (dto.id) {
      const existing = await this.repo.findOne({ where: { id: dto.id } });
      if (existing) throw new ConflictException(`Organization with id ${dto.id} already exists`);
      entity.id = dto.id;
    }
    return this.repo.save(entity);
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
    await this.get(id);
    // Belt-and-suspenders: strip immutable fields before passing to TypeORM so
    // a body-parser quirk or DTO drift cannot rewrite the PK or billing currency
    // (UpdateOrgDto already omits both via OmitType, but service-layer defence
    // adds zero cost and guards against direct service invocations) (BOC-2).
    const { id: _id, currency: _currency, ...safePayload } = dto as UpdateOrgDto & { id?: string; currency?: string };
    // An empty PATCH/PUT body (or one carrying only the stripped id/currency) yields
    // an empty payload; TypeORM's Repository.update() throws UpdateValuesMissingError
    // (→ 500) on an empty value object. Treat it as a no-op instead (token-svc-06-F1).
    if (Object.keys(safePayload).length === 0) return this.get(id);
    await this.repo.update({ id }, safePayload);
    return this.get(id);
  }
}
