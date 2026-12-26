import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, EntityManager, Repository } from 'typeorm';
import type { OrgHierarchyClosure } from '../entities/org-hierarchy-closure.entity.js';
import type { Organization } from '../entities/organization.entity.js';
import { OrgHierarchyService } from './org-hierarchy.service.js';

function makeHarness(
  orgsById: Record<string, Partial<Organization>>,
  opts: {
    cycleExists?: boolean;
    maxDepthResult?: string;
    closureRows?: Array<{ descendant_org_id: string; rel_depth: number }>;
    descendantRows?: unknown[];
    treeRows?: unknown[];
    ancestorRows?: unknown[];
    findOneClosure?: OrgHierarchyClosure | null;
  } = {},
) {
  const savedOrgs: Array<Partial<Organization>> = [];
  const updatedOrgs: Array<{ where: unknown; data: Partial<Organization> }> = [];
  const rawQueries: Array<{ sql: string; params?: unknown[] }> = [];

  const em = {
    getRepository: () => ({
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => orgsById[where.id] ?? null),
      create: jest.fn((data: Partial<Organization>) => data),
      save: jest.fn(async (data: Partial<Organization>) => {
        savedOrgs.push(data);
        if (data.id) orgsById[data.id] = { ...orgsById[data.id], ...data };
        return data as Organization;
      }),
      update: jest.fn(async (where: unknown, data: Partial<Organization>) => {
        updatedOrgs.push({ where, data });
        return { affected: 1 };
      }),
      createQueryBuilder: jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        getMany: jest.fn(async () => Object.values(orgsById).filter((o) => o && o.id)),
      })),
    }),
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      rawQueries.push({ sql, params });
      if (sql.includes('AS exists')) return [{ exists: opts.cycleExists ?? false }];
      if (sql.includes('AS max_depth')) return [{ max_depth: opts.maxDepthResult ?? '1' }];
      if (sql.includes('rel_depth')) return opts.closureRows ?? [];
      if (sql.includes('WHERE c.ancestor_org_id = $1') && sql.includes('relative_depth')) {
        return opts.descendantRows ?? [];
      }
      if (sql.includes('WHERE c.ancestor_org_id = $1') && sql.includes('"emailRecipients"')) {
        return opts.treeRows ?? [];
      }
      if (sql.includes('WHERE c.descendant_org_id = $1') && sql.includes('relative_depth')) {
        return opts.ancestorRows ?? [];
      }
      return [];
    }),
  };

  const ds = {
    transaction: async (fn: (m: typeof em) => Promise<unknown>) => fn(em),
    query: em.query,
  } as unknown as DataSource;

  const closureRepo = {
    findOne: jest.fn(async () => opts.findOneClosure ?? null),
  } as unknown as Repository<OrgHierarchyClosure>;

  const svc = new OrgHierarchyService(ds, {} as Repository<Organization>, closureRepo);

  return { svc, em: em as unknown as EntityManager, savedOrgs, updatedOrgs, rawQueries, closureRepo };
}

describe('OrgHierarchyService', () => {
  const origEnv = process.env;

  beforeEach(() => {
    process.env = { ...origEnv };
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('derives billingOrgId & creditPoolOrgId across a 3-level ERP tree', async () => {
    const { svc } = makeHarness({
      root: {
        id: 'root',
        rootOrgId: 'root',
        depth: 0,
        billingMode: OrgBillingModeENUM.INDEPENDENT,
        billingOrgId: 'root',
        creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
        creditPoolOrgId: 'root',
      },
      child: {
        id: 'child',
        parentOrgId: 'root',
        rootOrgId: 'root',
        depth: 1,
        billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT,
        billingOrgId: 'root',
        creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT,
        creditPoolOrgId: 'root',
      },
      indChild: {
        id: 'indChild',
        parentOrgId: 'root',
        rootOrgId: 'root',
        depth: 1,
        billingMode: OrgBillingModeENUM.INDEPENDENT,
        billingOrgId: 'indChild',
        creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
        creditPoolOrgId: 'indChild',
      },
    });

    const grandRolled = await svc.createOrganization({
      name: 'Grand Rolled',
      parentOrgId: 'child',
      billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT,
      creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT,
    });
    expect(grandRolled.rootOrgId).toBe('root');
    expect(grandRolled.depth).toBe(2);
    expect(grandRolled.billingOrgId).toBe('root');
    expect(grandRolled.creditPoolOrgId).toBe('root');

    const grandIndParent = await svc.createOrganization({
      name: 'EMEA Sales',
      parentOrgId: 'indChild',
      billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT,
      creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
    });
    expect(grandIndParent.billingOrgId).toBe('indChild');
    expect(grandIndParent.creditPoolOrgId).toBe(grandIndParent.id);
  });

  it('rejects duplicate id, missing parent, exceeded max depth, and root shared credit pool', async () => {
    process.env.ORG_MAX_HIERARCHY_DEPTH = '1';
    const { svc } = makeHarness({
      existing: { id: 'existing', depth: 1, rootOrgId: 'existing' },
    });

    await expect(svc.createOrganization({ id: 'existing', name: 'Dup' })).rejects.toThrow(ConflictException);
    await expect(svc.createOrganization({ name: 'Orphan', parentOrgId: 'missing' })).rejects.toThrow(NotFoundException);
    await expect(svc.createOrganization({ name: 'Too Deep', parentOrgId: 'existing' })).rejects.toThrow(BadRequestException);
    await expect(
      svc.createOrganization({ name: 'Bad Root', creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects invalid reparent cases (missing, self, missing parent, cycle, depth, root modes)', async () => {
    process.env.ORG_MAX_HIERARCHY_DEPTH = '2';
    const { svc: cycleSvc } = makeHarness(
      {
        parent: { id: 'parent', depth: 0, rootOrgId: 'parent', billingMode: OrgBillingModeENUM.INDEPENDENT, creditPoolMode: OrgCreditPoolModeENUM.ISOLATED },
        child: { id: 'child', parentOrgId: 'parent', depth: 1, rootOrgId: 'parent', billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT, creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT },
        indChild: { id: 'indChild', parentOrgId: 'parent', depth: 1, rootOrgId: 'parent', billingMode: OrgBillingModeENUM.INDEPENDENT, creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT },
      },
      { cycleExists: true },
    );

    await expect(cycleSvc.reparent('missing', null)).rejects.toThrow(NotFoundException);
    await expect(cycleSvc.reparent('parent', 'parent')).rejects.toThrow(BadRequestException);
    await expect(cycleSvc.reparent('parent', 'missing')).rejects.toThrow(NotFoundException);
    await expect(cycleSvc.reparent('parent', 'child')).rejects.toThrow(BadRequestException);
    await expect(cycleSvc.reparent('child', null)).rejects.toThrow(BadRequestException);
    await expect(cycleSvc.reparent('indChild', null)).rejects.toThrow(BadRequestException);

    const { svc: depthSvc } = makeHarness(
      {
        a: { id: 'a', depth: 1, rootOrgId: 'r', billingMode: OrgBillingModeENUM.INDEPENDENT, creditPoolMode: OrgCreditPoolModeENUM.ISOLATED },
        b: { id: 'b', depth: 0, rootOrgId: 'b', billingMode: OrgBillingModeENUM.INDEPENDENT, creditPoolMode: OrgCreditPoolModeENUM.ISOLATED },
      },
      { cycleExists: false, maxDepthResult: '1' },
    );
    await expect(depthSvc.reparent('b', 'a')).rejects.toThrow(BadRequestException);
  });

  it('reparents subtree cleanly and recomputes metadata top-down', async () => {
    const { svc, updatedOrgs } = makeHarness(
      {
        newRoot: {
          id: 'newRoot',
          parentOrgId: null,
          rootOrgId: 'newRoot',
          depth: 0,
          billingMode: OrgBillingModeENUM.INDEPENDENT,
          billingOrgId: 'newRoot',
          creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
          creditPoolOrgId: 'newRoot',
        },
        moved: {
          id: 'moved',
          parentOrgId: 'oldRoot',
          rootOrgId: 'oldRoot',
          depth: 1,
          billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT,
          billingOrgId: 'oldRoot',
          creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT,
          creditPoolOrgId: 'oldRoot',
        },
        leaf: {
          id: 'leaf',
          parentOrgId: 'moved',
          rootOrgId: 'oldRoot',
          depth: 2,
          billingMode: OrgBillingModeENUM.INDEPENDENT,
          billingOrgId: 'leaf',
          creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT,
          creditPoolOrgId: 'oldRoot',
        },
      },
      {
        cycleExists: false,
        closureRows: [
          { descendant_org_id: 'moved', rel_depth: 0 },
          { descendant_org_id: 'leaf', rel_depth: 1 },
        ],
      },
    );

    const res = await svc.reparent('moved', 'newRoot');
    expect(res.parentOrgId).toBe('newRoot');
    expect(updatedOrgs).toEqual([
      {
        where: { id: 'moved' },
        data: { rootOrgId: 'newRoot', depth: 1, billingOrgId: 'newRoot', creditPoolOrgId: 'newRoot' },
      },
      {
        where: { id: 'leaf' },
        data: { rootOrgId: 'newRoot', depth: 2, billingOrgId: 'leaf', creditPoolOrgId: 'newRoot' },
      },
    ]);
  });

  it('reparent to null promotes independent org to root', async () => {
    const { svc, updatedOrgs } = makeHarness(
      {
        node: {
          id: 'node',
          parentOrgId: 'oldRoot',
          rootOrgId: 'oldRoot',
          depth: 1,
          billingMode: OrgBillingModeENUM.INDEPENDENT,
          billingOrgId: 'node',
          creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
          creditPoolOrgId: 'node',
        },
      },
      { closureRows: [{ descendant_org_id: 'node', rel_depth: 0 }] },
    );

    const res = await svc.reparent('node', null);
    expect(res.parentOrgId).toBeNull();
    expect(updatedOrgs[0].data).toEqual({
      rootOrgId: 'node',
      depth: 0,
      billingOrgId: 'node',
      creditPoolOrgId: 'node',
    });
  });

  it('recomputeSubtreeMetadata looks up parent when parentOverride is omitted', async () => {
    const { svc, em, updatedOrgs } = makeHarness(
      {
        root: {
          id: 'root',
          rootOrgId: 'root',
          depth: 0,
          billingMode: OrgBillingModeENUM.INDEPENDENT,
          billingOrgId: 'root',
          creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
          creditPoolOrgId: 'root',
        },
        child: {
          id: 'child',
          parentOrgId: 'root',
          rootOrgId: 'root',
          depth: 1,
          billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT,
          billingOrgId: 'child',
          creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
          creditPoolOrgId: 'child',
        },
      },
      { closureRows: [{ descendant_org_id: 'child', rel_depth: 0 }] },
    );

    await svc.recomputeSubtreeMetadata(em, 'child');
    expect(updatedOrgs[0].data.billingOrgId).toBe('root');
  });

  it('isDescendant returns true for same id (case-insensitive) and queries closure otherwise', async () => {
    const hTrue = makeHarness({}, { findOneClosure: { ancestorOrgId: 'a', descendantOrgId: 'b', depth: 1 } as OrgHierarchyClosure });
    expect(await hTrue.svc.isDescendant('ABC', 'abc')).toBe(true);
    expect(await hTrue.svc.isDescendant('a', 'b')).toBe(true);

    const hFalse = makeHarness({}, { findOneClosure: null });
    expect(await hFalse.svc.isDescendant('a', 'z')).toBe(false);
  });

  it('listDescendants, getTree, and getAncestors map rows and throw 404 when empty', async () => {
    const empty = makeHarness({});
    await expect(empty.svc.listDescendants('missing')).rejects.toThrow(NotFoundException);
    await expect(empty.svc.getTree('missing')).rejects.toThrow(NotFoundException);
    expect(await empty.svc.getAncestors('missing')).toEqual([]);

    const now = new Date('2026-01-01T00:00:00.000Z');
    const row = {
      id: 'root',
      name: 'Root',
      parent_org_id: null,
      root_org_id: 'root',
      depth: 0,
      relative_depth: 0,
      billing_mode: OrgBillingModeENUM.INDEPENDENT,
      billing_org_id: 'root',
      credit_pool_mode: OrgCreditPoolModeENUM.ISOLATED,
      credit_pool_org_id: 'root',
      erp_entity_code: 'ENT-1',
      cost_center_code: 'CC-1',
      external_billing_id: 'EXT-1',
      is_active: true,
    };
    const childRow = {
      ...row,
      id: 'child',
      name: 'Child',
      parent_org_id: 'root',
      depth: 1,
      relative_depth: 1,
    };
    const h = makeHarness({}, {
      descendantRows: [row, childRow],
      ancestorRows: [row],
      treeRows: [
        {
          id: 'root',
          name: 'Root',
          emailRecipients: ['a@b.com'],
          currency: 'USD',
          isActive: true,
          billingExportDayOfMonth: 1,
          parentOrgId: null,
          rootOrgId: 'root',
          depth: 0,
          billingMode: OrgBillingModeENUM.INDEPENDENT,
          billingOrgId: 'root',
          creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
          creditPoolOrgId: 'root',
          erpEntityCode: 'ENT-1',
          costCenterCode: 'CC-1',
          externalBillingId: 'EXT-1',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'child',
          name: 'Child',
          emailRecipients: undefined,
          currency: 'USD',
          isActive: true,
          billingExportDayOfMonth: 1,
          parentOrgId: 'root',
          rootOrgId: 'root',
          depth: 1,
          billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT,
          billingOrgId: 'root',
          creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT,
          creditPoolOrgId: 'root',
          erpEntityCode: null,
          costCenterCode: null,
          externalBillingId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    const desc = await h.svc.listDescendants('root');
    expect(desc).toHaveLength(2);
    expect(desc[0].erpEntityCode).toBe('ENT-1');

    const anc = await h.svc.getAncestors('root');
    expect(anc).toHaveLength(1);
    expect(anc[0].id).toBe('root');

    const tree = await h.svc.getTree('root');
    expect(tree.id).toBe('root');
    expect(tree.children).toHaveLength(1);
    expect(tree.children[0].id).toBe('child');
    expect(tree.children[0].emailRecipients).toEqual([]);
  });

  it('rejects root createOrganization with ROLL_UP_TO_PARENT', async () => {
    const { svc } = makeHarness({});
    await expect(
      svc.createOrganization({ name: 'Bad Root', billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT }),
    ).rejects.toThrow(BadRequestException);
  });
});
