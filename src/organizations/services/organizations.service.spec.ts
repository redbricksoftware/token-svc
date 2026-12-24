import { BadRequestException, Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { Organization } from '../entities/organization.entity.js';
import { UpdateOrgDto } from '../dto/update-org.dto.js';
import { OrganizationsService } from './organizations.service.js';

describe('OrganizationsService.update — PK mass-assignment protection (BOC-2)', () => {
  const ORG = '00000000-0000-0000-0000-0000000000b1';
  const OTHER_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  let repo: { findOne: jest.Mock; update: jest.Mock };
  let budgetRepo: { upsert: jest.Mock; findOne: jest.Mock };
  let service: OrganizationsService;

  beforeEach(() => {
    repo = {
      findOne: jest.fn().mockResolvedValue({ id: ORG, name: 'Test Org' }),
      update: jest.fn().mockResolvedValue(undefined),
    };
    budgetRepo = {
      upsert: jest.fn().mockResolvedValue(undefined),
      findOne: jest.fn().mockResolvedValue(null),
    };
    service = new OrganizationsService(repo as unknown as Repository<Organization>);
  });

  it('does NOT pass id to repo.update when dto contains an id field (BOC-2)', async () => {
    // Simulate a DTO that somehow carries an id (e.g. via OmitType not stripping it yet).
    const dto = { id: OTHER_ID, name: 'Renamed' } as UpdateOrgDto & { id?: string };
    await service.update(ORG, dto);
    const [whereClause, updatePayload] = repo.update.mock.calls[0] as [unknown, Record<string, unknown>];
    // The id passed to update() must NOT appear in the payload sent to the DB.
    expect(updatePayload).not.toHaveProperty('id');
    // The where clause must target the path param id, not the body id.
    expect(whereClause).toEqual({ id: ORG });
  });

  it('does NOT pass currency to repo.update (currency is immutable post-creation, BOC-2)', async () => {
    const dto = { currency: 'EUR', name: 'Renamed' } as UpdateOrgDto;
    await service.update(ORG, dto);
    const [, updatePayload] = repo.update.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(updatePayload).not.toHaveProperty('currency');
  });

  it('treats an empty payload as a no-op (does not call repo.update → no UpdateValuesMissingError 500) (token-svc-06-F1)', async () => {
    // An empty PATCH body, or one carrying only the stripped id/currency keys,
    // yields an empty safePayload; repo.update would throw UpdateValuesMissingError.
    const result = await service.update(ORG, { currency: 'EUR' } as UpdateOrgDto);
    expect(repo.update).not.toHaveBeenCalled();
    expect(result).toEqual({ id: ORG, name: 'Test Org' });
  });
});

