import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  OrgBillingModeENUM,
  OrgCreditPoolModeENUM,
  type OrgDescendantRowDTO,
  type OrgRowDTO,
  type OrgTreeNodeDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { CreateOrgDto } from '../dto/create-org.dto.js';
import { OrgHierarchyClosure } from '../entities/org-hierarchy-closure.entity.js';
import { Organization } from '../entities/organization.entity.js';

function resolveMaxDepth(): number | null {
  const raw = process.env.ORG_MAX_HIERARCHY_DEPTH?.trim();
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function toOrgRowDTO(o: Organization): OrgRowDTO {
  return {
    id: o.id,
    name: o.name,
    emailRecipients: o.emailRecipients ?? [],
    currency: o.currency,
    isActive: o.isActive,
    billingExportDayOfMonth: o.billingExportDayOfMonth,
    parentOrgId: o.parentOrgId ?? null,
    rootOrgId: o.rootOrgId,
    depth: o.depth,
    billingMode: o.billingMode,
    billingOrgId: o.billingOrgId,
    creditPoolMode: o.creditPoolMode,
    creditPoolOrgId: o.creditPoolOrgId,
    erpEntityCode: o.erpEntityCode ?? null,
    costCenterCode: o.costCenterCode ?? null,
    externalBillingId: o.externalBillingId ?? null,
    createdAt: o.createdAt instanceof Date ? o.createdAt.toISOString() : String(o.createdAt),
    updatedAt: o.updatedAt instanceof Date ? o.updatedAt.toISOString() : String(o.updatedAt),
  };
}

@Injectable()
export class OrgHierarchyService {
  constructor(
    private readonly ds: DataSource,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(OrgHierarchyClosure) private readonly closureRepo: Repository<OrgHierarchyClosure>,
  ) {}

  async createOrganization(dto: CreateOrgDto): Promise<Organization> {
    return this.ds.transaction(async (em) => {
      const orgs = em.getRepository(Organization);
      const id = dto.id ?? randomUUID();

      if (dto.id) {
        const existing = await orgs.findOne({ where: { id: dto.id } });
        if (existing) throw new ConflictException(`Organization with id ${dto.id} already exists`);
      }

      const parentId = dto.parentOrgId ?? null;
      let parent: Organization | null = null;
      if (parentId) {
        parent = await orgs.findOne({ where: { id: parentId } });
        if (!parent) throw new NotFoundException(`Parent organization ${parentId} not found`);
        const maxDepth = resolveMaxDepth();
        if (maxDepth !== null && parent.depth + 1 > maxDepth) {
          throw new BadRequestException(`Maximum organization hierarchy depth (${maxDepth}) exceeded`);
        }
      }

      const billingMode = dto.billingMode ?? OrgBillingModeENUM.INDEPENDENT;
      const creditPoolMode = dto.creditPoolMode ?? OrgCreditPoolModeENUM.ISOLATED;

      if (!parent && billingMode === OrgBillingModeENUM.ROLL_UP_TO_PARENT) {
        throw new BadRequestException('Root organization cannot use billingMode ROLL_UP_TO_PARENT');
      }
      if (!parent && creditPoolMode === OrgCreditPoolModeENUM.SHARED_WITH_PARENT) {
        throw new BadRequestException('Root organization cannot use creditPoolMode SHARED_WITH_PARENT');
      }

      const rootOrgId = parent ? parent.rootOrgId : id;
      const depth = parent ? parent.depth + 1 : 0;
      const billingOrgId =
        parent && billingMode === OrgBillingModeENUM.ROLL_UP_TO_PARENT ? parent.billingOrgId : id;
      const creditPoolOrgId =
        parent && creditPoolMode === OrgCreditPoolModeENUM.SHARED_WITH_PARENT
          ? parent.creditPoolOrgId
          : id;

      const entity = orgs.create({
        ...dto,
        id,
        parentOrgId: parent ? parent.id : null,
        rootOrgId,
        depth,
        billingMode,
        billingOrgId,
        creditPoolMode,
        creditPoolOrgId,
        erpEntityCode: dto.erpEntityCode ?? null,
        costCenterCode: dto.costCenterCode ?? null,
        externalBillingId: dto.externalBillingId ?? null,
      });

      const saved = await orgs.save(entity);

      // Insert self row + inherited ancestor rows into org_hierarchy_closures.
      await em.query(
        `INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth) VALUES ($1, $1, 0) ON CONFLICT DO NOTHING`,
        [saved.id],
      );
      if (parent) {
        await em.query(
          `INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth)
           SELECT ancestor_org_id, $2, depth + 1
           FROM org_hierarchy_closures
           WHERE descendant_org_id = $1
           ON CONFLICT DO NOTHING`,
          [parent.id, saved.id],
        );
      }

      return saved;
    });
  }

  async reparent(orgId: string, newParentOrgId: string | null): Promise<Organization> {
    return this.ds.transaction(async (em) => {
      const orgs = em.getRepository(Organization);
      const org = await orgs.findOne({ where: { id: orgId } });
      if (!org) throw new NotFoundException(`Organization ${orgId} not found`);

      if (newParentOrgId === orgId) {
        throw new BadRequestException('An organization cannot be its own parent');
      }

      let newParent: Organization | null = null;
      if (newParentOrgId) {
        newParent = await orgs.findOne({ where: { id: newParentOrgId } });
        if (!newParent) throw new NotFoundException(`Parent organization ${newParentOrgId} not found`);

        const cycle = await em.query<Array<{ exists: boolean }>>(
          `SELECT EXISTS(
             SELECT 1 FROM org_hierarchy_closures
             WHERE ancestor_org_id = $1 AND descendant_org_id = $2
           ) AS exists`,
          [orgId, newParentOrgId],
        );
        if (cycle[0]?.exists) {
          throw new BadRequestException('Cannot reparent organization under one of its descendants (cycle)');
        }

        const maxDepth = resolveMaxDepth();
        if (maxDepth !== null) {
          const maxSub = await em.query<Array<{ max_depth: string | null }>>(
            `SELECT MAX(depth)::text AS max_depth FROM org_hierarchy_closures WHERE ancestor_org_id = $1`,
            [orgId],
          );
          const subtreeHeight = Number(maxSub[0]?.max_depth ?? '0');
          if (newParent.depth + 1 + subtreeHeight > maxDepth) {
            throw new BadRequestException(`Reparenting would exceed maximum organization hierarchy depth (${maxDepth})`);
          }
        }
      }

      if (!newParent && org.billingMode === OrgBillingModeENUM.ROLL_UP_TO_PARENT) {
        throw new BadRequestException('Cannot promote organization with ROLL_UP_TO_PARENT billingMode to root without changing billingMode to INDEPENDENT');
      }
      if (!newParent && org.creditPoolMode === OrgCreditPoolModeENUM.SHARED_WITH_PARENT) {
        throw new BadRequestException('Cannot promote organization with SHARED_WITH_PARENT creditPoolMode to root without changing creditPoolMode to ISOLATED');
      }

      // 1. Delete old ancestor links connecting strict ancestors of orgId to orgId's subtree.
      await em.query(
        `DELETE FROM org_hierarchy_closures
         WHERE descendant_org_id IN (SELECT descendant_org_id FROM org_hierarchy_closures WHERE ancestor_org_id = $1)
           AND ancestor_org_id IN (SELECT ancestor_org_id FROM org_hierarchy_closures WHERE descendant_org_id = $1 AND ancestor_org_id <> $1)`,
        [orgId],
      );

      // 2. Connect new parent's ancestors to every node in orgId's subtree.
      if (newParent) {
        await em.query(
          `INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth)
           SELECT supertree.ancestor_org_id, subtree.descendant_org_id, supertree.depth + subtree.depth + 1
           FROM org_hierarchy_closures supertree
           CROSS JOIN org_hierarchy_closures subtree
           WHERE supertree.descendant_org_id = $1
             AND subtree.ancestor_org_id = $2
           ON CONFLICT DO NOTHING`,
          [newParent.id, orgId],
        );
      }

      // 3. Update parentOrgId and cascade root/depth/billingOrgId/creditPoolOrgId across subtree top-down.
      org.parentOrgId = newParent ? newParent.id : null;
      await orgs.save(org);
      await this.recomputeSubtreeMetadata(em, orgId, newParent);

      const updated = await orgs.findOne({ where: { id: orgId } });
      if (!updated) throw new NotFoundException(`Organization ${orgId} not found`);
      return updated;
    });
  }

  async recomputeSubtreeMetadata(
    em: EntityManager,
    startOrgId: string,
    parentOverride?: Organization | null,
  ): Promise<void> {
    const rows = await em.query<Array<{ descendant_org_id: string; rel_depth: number }>>(
      `SELECT descendant_org_id, depth AS rel_depth
       FROM org_hierarchy_closures
       WHERE ancestor_org_id = $1
       ORDER BY depth ASC`,
      [startOrgId],
    );
    if (rows.length === 0) return;

    const ids = rows.map((r) => r.descendant_org_id);
    const orgs = await em
      .getRepository(Organization)
      .createQueryBuilder('o')
      .where('o.id IN (:...ids)', { ids })
      .getMany();
    const byId = new Map<string, Organization>(orgs.map((o) => [o.id, o]));

    const startOrg = byId.get(startOrgId);
    if (!startOrg) return;

    let parent: Organization | null = parentOverride === undefined ? null : parentOverride;
    if (parentOverride === undefined && startOrg.parentOrgId) {
      parent = await em.getRepository(Organization).findOne({ where: { id: startOrg.parentOrgId } });
    }

    for (const row of rows) {
      const node = byId.get(row.descendant_org_id);
      if (!node) continue;
      const p = node.id === startOrgId ? parent : node.parentOrgId ? byId.get(node.parentOrgId) ?? null : null;

      node.rootOrgId = p ? p.rootOrgId : node.id;
      node.depth = p ? p.depth + 1 : 0;
      node.billingOrgId =
        p && node.billingMode === OrgBillingModeENUM.ROLL_UP_TO_PARENT ? p.billingOrgId : node.id;
      node.creditPoolOrgId =
        p && node.creditPoolMode === OrgCreditPoolModeENUM.SHARED_WITH_PARENT
          ? p.creditPoolOrgId
          : node.id;

      await em.getRepository(Organization).update(
        { id: node.id },
        {
          rootOrgId: node.rootOrgId,
          depth: node.depth,
          billingOrgId: node.billingOrgId,
          creditPoolOrgId: node.creditPoolOrgId,
        },
      );
    }
  }

  async isDescendant(ancestorOrgId: string, descendantOrgId: string): Promise<boolean> {
    if (ancestorOrgId.toLowerCase() === descendantOrgId.toLowerCase()) return true;
    const row = await this.closureRepo.findOne({
      where: { ancestorOrgId, descendantOrgId },
    });
    return row !== null;
  }

  async listDescendants(orgId: string): Promise<OrgDescendantRowDTO[]> {
    const rows = await this.ds.query<
      Array<{
        id: string;
        name: string;
        parent_org_id: string | null;
        root_org_id: string;
        depth: number;
        relative_depth: number;
        billing_mode: OrgBillingModeENUM;
        billing_org_id: string;
        credit_pool_mode: OrgCreditPoolModeENUM;
        credit_pool_org_id: string;
        erp_entity_code: string | null;
        cost_center_code: string | null;
        external_billing_id: string | null;
        is_active: boolean;
      }>
    >(
      `SELECT o.id, o.name, o.parent_org_id, o.root_org_id, o.depth, c.depth AS relative_depth,
              o.billing_mode, o.billing_org_id, o.credit_pool_mode, o.credit_pool_org_id,
              o.erp_entity_code, o.cost_center_code, o.external_billing_id, o.is_active
       FROM org_hierarchy_closures c
       JOIN organizations o ON o.id = c.descendant_org_id
       WHERE c.ancestor_org_id = $1
       ORDER BY c.depth ASC, o.name ASC`,
      [orgId],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Organization ${orgId} not found`);
    }
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      parentOrgId: r.parent_org_id,
      rootOrgId: r.root_org_id,
      depth: r.depth,
      relativeDepth: r.relative_depth,
      billingMode: r.billing_mode,
      billingOrgId: r.billing_org_id,
      creditPoolMode: r.credit_pool_mode,
      creditPoolOrgId: r.credit_pool_org_id,
      erpEntityCode: r.erp_entity_code,
      costCenterCode: r.cost_center_code,
      externalBillingId: r.external_billing_id,
      isActive: r.is_active,
    }));
  }

  async getTree(orgId: string): Promise<OrgTreeNodeDTO> {
    const rows = await this.ds.query<Organization[]>(
      `SELECT o.id, o.name, o.email_recipients AS "emailRecipients", o.currency, o.is_active AS "isActive",
              o.billing_export_day_of_month AS "billingExportDayOfMonth",
              o.parent_org_id AS "parentOrgId", o.root_org_id AS "rootOrgId", o.depth,
              o.billing_mode AS "billingMode", o.billing_org_id AS "billingOrgId",
              o.credit_pool_mode AS "creditPoolMode", o.credit_pool_org_id AS "creditPoolOrgId",
              o.erp_entity_code AS "erpEntityCode", o.cost_center_code AS "costCenterCode",
              o.external_billing_id AS "externalBillingId",
              o.created_at AS "createdAt", o.updated_at AS "updatedAt"
       FROM org_hierarchy_closures c
       JOIN organizations o ON o.id = c.descendant_org_id
       WHERE c.ancestor_org_id = $1
       ORDER BY c.depth ASC, o.name ASC`,
      [orgId],
    );
    if (rows.length === 0) throw new NotFoundException(`Organization ${orgId} not found`);

    const nodes = new Map<string, OrgTreeNodeDTO>();
    for (const r of rows) {
      nodes.set(r.id, { ...toOrgRowDTO(r), children: [] });
    }
    for (const node of nodes.values()) {
      if (node.parentOrgId && node.id !== orgId) {
        const parent = nodes.get(node.parentOrgId);
        if (parent) parent.children.push(node);
      }
    }
    return nodes.get(orgId)!;
  }

  async getAncestors(orgId: string): Promise<OrgDescendantRowDTO[]> {
    const rows = await this.ds.query<
      Array<{
        id: string;
        name: string;
        parent_org_id: string | null;
        root_org_id: string;
        depth: number;
        relative_depth: number;
        billing_mode: OrgBillingModeENUM;
        billing_org_id: string;
        credit_pool_mode: OrgCreditPoolModeENUM;
        credit_pool_org_id: string;
        erp_entity_code: string | null;
        cost_center_code: string | null;
        external_billing_id: string | null;
        is_active: boolean;
      }>
    >(
      `SELECT o.id, o.name, o.parent_org_id, o.root_org_id, o.depth, c.depth AS relative_depth,
              o.billing_mode, o.billing_org_id, o.credit_pool_mode, o.credit_pool_org_id,
              o.erp_entity_code, o.cost_center_code, o.external_billing_id, o.is_active
       FROM org_hierarchy_closures c
       JOIN organizations o ON o.id = c.ancestor_org_id
       WHERE c.descendant_org_id = $1
       ORDER BY c.depth ASC`,
      [orgId],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      parentOrgId: r.parent_org_id,
      rootOrgId: r.root_org_id,
      depth: r.depth,
      relativeDepth: r.relative_depth,
      billingMode: r.billing_mode,
      billingOrgId: r.billing_org_id,
      creditPoolMode: r.credit_pool_mode,
      creditPoolOrgId: r.credit_pool_org_id,
      erpEntityCode: r.erp_entity_code,
      costCenterCode: r.cost_center_code,
      externalBillingId: r.external_billing_id,
      isActive: r.is_active,
    }));
  }
}
