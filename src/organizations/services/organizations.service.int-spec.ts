import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OrgHierarchyClosure } from '../entities/org-hierarchy-closure.entity.js';
import { Organization } from '../entities/organization.entity.js';
import { OrgHierarchyService } from './org-hierarchy.service.js';
import { OrganizationsService } from './organizations.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('OrganizationsService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: OrganizationsService;
  let ds: DataSource;
  let orgId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, OrgHierarchyClosure],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, OrgHierarchyClosure]),
      ],
      providers: [OrganizationsService, OrgHierarchyService],
    }).compile();
    await module.init();
    svc = module.get(OrganizationsService);
    ds = module.get(DataSource);
  });

  beforeEach(async () => {
    // The org_budget_configs cleanup that used to run here is gone along with
    // the table (FLUX-UX-1 C3, 1781120000000-drop-cents-budget-dimension.ts) —
    // every test below exercises current create()/list() behavior and is
    // otherwise unaffected; this was the only dead line in this file.
    await ds.query(`DELETE FROM organizations`);
    ({ id: orgId } = await seedOrganization(ds, { name: 'Test' }));
  });

  afterAll(async () => {
    await module.close();
  });

  it('create uses the provided id when present', async () => {
    const fixedId = '22222222-2222-2222-2222-222222222222';
    const org = await svc.create({ name: 'Explicit ID Org', id: fixedId });
    expect(org.id).toBe(fixedId);
  });

  it('create generates an id when none is provided', async () => {
    const org = await svc.create({ name: 'Auto ID Org' });
    expect(org.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('create rejects a duplicate id with ConflictException', async () => {
    const fixedId = '33333333-3333-3333-3333-333333333333';
    await svc.create({ name: 'First Org', id: fixedId });
    await expect(svc.create({ name: 'Duplicate Org', id: fixedId })).rejects.toThrow(ConflictException);
  });

  // TOKSVC-PERF-014: list() previously had no take/limit at all — a plain
  // repo.find() behind a fake {items, nextCursor:null} envelope.
  describe('list — real pagination (TOKSVC-PERF-014)', () => {
    beforeEach(async () => {
      // beforeEach above already seeded one org ('Test'); clear it so this
      // block owns a deterministic, explicitly-ordered fixture set.
      await ds.query(`DELETE FROM organizations`);
      // Explicit, strictly-increasing created_at values (real inserts in a
      // tight loop can land in the same millisecond, making DESC order among
      // ties nondeterministic — irrelevant to what this test asserts).
      const start = Date.now();
      for (let i = 0; i < 5; i++) {
        await seedOrganization(ds, { name: `Org ${i}`, createdAt: new Date(start + i * 1000) });
      }
    });

    it('caps the page at the requested limit and returns a nextCursor', async () => {
      const page = await svc.list({ limit: 2 });
      expect(page.items).toHaveLength(2);
      expect(page.items[0].name).toBe('Org 4'); // newest first (DESC)
      expect(page.items[1].name).toBe('Org 3');
      expect(page.nextCursor).not.toBeNull();
    });

    it('the cursor from page 1 fetches page 2 with no overlap, and the final page has nextCursor: null', async () => {
      const page1 = await svc.list({ limit: 2 });
      const page2 = await svc.list({ limit: 2, cursor: page1.nextCursor! });
      expect(page2.items.map((o) => o.name)).toEqual(['Org 2', 'Org 1']);
      expect(page2.nextCursor).not.toBeNull();

      const page3 = await svc.list({ limit: 2, cursor: page2.nextCursor! });
      expect(page3.items.map((o) => o.name)).toEqual(['Org 0']);
      expect(page3.nextCursor).toBeNull();
    });

    it('an unbounded call (no limit) still returns nextCursor: null when everything fits on one page', async () => {
      const page = await svc.list();
      expect(page.items).toHaveLength(5);
      expect(page.nextCursor).toBeNull();
    });

    it('rejects a malformed cursor with BadRequestException', async () => {
      await expect(svc.list({ cursor: 'not-a-date' })).rejects.toThrow(/invalid cursor/);
    });
  });
});
