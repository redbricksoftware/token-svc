import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, Repository } from 'typeorm';
import type { OrgHierarchyClosure } from '../entities/org-hierarchy-closure.entity.js';
import type { Organization } from '../entities/organization.entity.js';
import { OrgHierarchyService } from './org-hierarchy.service.js';

function makeHarness(orgsById: Record<string, Partial<Organization>>, cycleExists = false) {
  const savedOrgs: Array<Partial<Organization>> = [];
  const rawQueries: Array<{ sql: string; params?: unknown[] }> = [];

  const em = {
    getRepository: () => ({
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => orgsById[where.id] ?? null),
      create: jest.fn((data: Partial<Organization>) => data),
      save: jest.fn(async (data: Partial<Organization>) => {
        savedOrgs.push(data);
        return data as Organization;
      }),
      update: jest.fn(async () => ({ affected: 1 })),
    }),
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      rawQueries.push({ sql, params });
      if (sql.includes('AS exists')) return [{ exists: cycleExists }];
      if (sql.includes('AS max_depth')) return [{ max_depth: '1' }];
      return [];
    }),
  };

  const ds = {
    transaction: async (fn: (m: typeof em) => Promise<unknown>) => fn(em),
    query: em.query,
  } as unknown as DataSource;

  const svc = new OrgHierarchyService(
    ds,
    {} as Repository<Organization>,
    {} as Repository<OrgHierarchyClosure>,
  );

  return { svc, savedOrgs, rawQueries };
}

describe('OrgHierarchyService', () => {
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

  it('rejects cycles on reparent and rejects root ROLL_UP_TO_PARENT', async () => {
    const { svc } = makeHarness(
      {
        parent: { id: 'parent', depth: 0, rootOrgId: 'parent', billingMode: OrgBillingModeENUM.INDEPENDENT, creditPoolMode: OrgCreditPoolModeENUM.ISOLATED },
        child: { id: 'child', parentOrgId: 'parent', depth: 1, rootOrgId: 'parent', billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT, creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT },
      },
      true,
    );

    await expect(svc.reparent('parent', 'child')).rejects.toThrow(BadRequestException);
    await expect(
      svc.createOrganization({ name: 'Bad Root', billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT }),
    ).rejects.toThrow(BadRequestException);
  });
});
