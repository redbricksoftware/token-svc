import { jest } from '@jest/globals';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { FeatureValueTypeENUM } from '../entities/feature-definition.entity.js';
import { FeatureDefinitionsService } from './feature-definitions.service.js';

describe('FeatureDefinitionsService', () => {
  const featuresRepo = {
    find: jest.fn<() => Promise<unknown[]>>(),
    findOneBy: jest.fn<() => Promise<unknown>>(),
    create: jest.fn((v: unknown) => v),
    save: jest.fn(async (v: unknown) => ({ id: 'f1', ...(v as Record<string, unknown>) })),
    delete: jest.fn<() => Promise<unknown>>(),
  };
  const plansRepo = {
    find: jest.fn<() => Promise<unknown[]>>(),
  };
  const assignmentsRepo = {
    find: jest.fn<() => Promise<unknown[]>>(),
  };

  let svc: FeatureDefinitionsService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new FeatureDefinitionsService(
      featuresRepo as never,
      plansRepo as never,
      assignmentsRepo as never,
    );
  });

  it('creates a boolean feature and rejects duplicate keys', async () => {
    featuresRepo.findOneBy.mockResolvedValueOnce(null);
    const created = await svc.createFeature({
      key: 'sso',
      name: 'Single Sign-On',
      valueType: FeatureValueTypeENUM.BOOLEAN,
      defaultValue: false,
    });
    expect(created).toMatchObject({
      key: 'sso',
      name: 'Single Sign-On',
      valueType: 'boolean',
      options: [],
      defaultValue: false,
      isActive: true,
    });

    featuresRepo.findOneBy.mockResolvedValueOnce({ id: 'f1', key: 'sso' });
    await expect(
      svc.createFeature({ key: 'sso', name: 'Dup', valueType: FeatureValueTypeENUM.BOOLEAN }),
    ).rejects.toThrow(ConflictException);
  });

  it('validates single_select and multi_select options and defaultValue', async () => {
    featuresRepo.findOneBy.mockResolvedValue(null);

    await expect(
      svc.createFeature({
        key: 'supportTier',
        name: 'Support tier',
        valueType: FeatureValueTypeENUM.SINGLE_SELECT,
        options: ['  ', ''],
      }),
    ).rejects.toThrow(BadRequestException);

    const single = await svc.createFeature({
      key: 'supportTier',
      name: 'Support tier',
      valueType: FeatureValueTypeENUM.SINGLE_SELECT,
      options: [' email ', 'priority', 'email'],
      defaultValue: 'email',
    });
    expect(single.options).toEqual(['email', 'priority']);
    expect(single.defaultValue).toBe('email');

    await expect(
      svc.createFeature({
        key: 'regions',
        name: 'Allowed regions',
        valueType: FeatureValueTypeENUM.MULTI_SELECT,
        options: ['us-east', 'eu-west'],
        defaultValue: ['ap-south'],
      }),
    ).rejects.toThrow(BadRequestException);

    const multi = await svc.createFeature({
      key: 'regions',
      name: 'Allowed regions',
      valueType: FeatureValueTypeENUM.MULTI_SELECT,
      options: ['us-east', 'eu-west'],
      defaultValue: ['us-east', 'us-east'],
    });
    expect(multi.defaultValue).toEqual(['us-east']);
  });

  it('rejects deleting a feature that is used by plans or active org overrides', async () => {
    featuresRepo.findOneBy.mockResolvedValue({ id: 'f1', key: 'maxSeats' });
    plansRepo.find.mockResolvedValue([{ id: 'p1', entitlements: { maxSeats: 5 } }]);

    await expect(svc.deleteFeature('f1')).rejects.toThrow(ConflictException);
    expect(featuresRepo.delete).not.toHaveBeenCalled();

    plansRepo.find.mockResolvedValue([{ id: 'p1', entitlements: { sso: true } }]);
    assignmentsRepo.find.mockResolvedValue([{ id: 'a1', entitlementOverrides: { maxSeats: 40 } }]);
    await expect(svc.deleteFeature('f1')).rejects.toThrow(ConflictException);
    expect(featuresRepo.delete).not.toHaveBeenCalled();

    assignmentsRepo.find.mockResolvedValue([]);
    await svc.deleteFeature('f1');
    expect(featuresRepo.delete).toHaveBeenCalledWith({ id: 'f1' });
  });

  it('allows changing valueType when unused and rejects incompatible stored values', async () => {
    featuresRepo.findOneBy.mockResolvedValue({
      id: 'f1',
      key: 'maxSeats',
      name: 'Max Seats',
      description: null,
      valueType: FeatureValueTypeENUM.BOOLEAN,
      options: [],
      defaultValue: false,
      isActive: true,
    });
    plansRepo.find.mockResolvedValue([]);
    assignmentsRepo.find.mockResolvedValue([]);

    const updated = await svc.updateFeature('f1', { valueType: FeatureValueTypeENUM.NUMBER });
    expect(updated.valueType).toBe(FeatureValueTypeENUM.NUMBER);
    expect(updated.defaultValue).toBeNull();

    featuresRepo.findOneBy.mockResolvedValue({
      id: 'f1',
      key: 'maxSeats',
      name: 'Max Seats',
      description: null,
      valueType: FeatureValueTypeENUM.BOOLEAN,
      options: [],
      defaultValue: false,
      isActive: true,
    });
    plansRepo.find.mockResolvedValue([{ id: 'p1', entitlements: { maxSeats: true } }]);

    await expect(
      svc.updateFeature('f1', { valueType: FeatureValueTypeENUM.NUMBER }),
    ).rejects.toThrow(ConflictException);
  });
});
