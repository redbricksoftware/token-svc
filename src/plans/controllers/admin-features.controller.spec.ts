import { FeatureValueTypeENUM } from '../entities/feature-definition.entity.js';
import type { FeatureDefinitionsService } from '../services/feature-definitions.service.js';
import { AdminFeaturesController } from './admin-features.controller.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const feat = {
  id: '01900000-0000-7000-8000-000000000501',
  key: 'exports',
  name: 'Exports',
  description: null,
  valueType: FeatureValueTypeENUM.BOOLEAN,
  options: null,
  defaultValue: true,
  isActive: true,
  createdAt: NOW,
  updatedAt: NOW,
};

describe('AdminFeaturesController', () => {
  const service = {
    listFeatures: jest.fn(),
    getFeatureById: jest.fn(),
    createFeature: jest.fn(),
    updateFeature: jest.fn(),
    deleteFeature: jest.fn(),
  };

  let controller: AdminFeaturesController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new AdminFeaturesController(service as unknown as FeatureDefinitionsService);
  });

  it('delegates CRUD endpoints to FeatureDefinitionsService', async () => {
    service.listFeatures.mockResolvedValue([feat]);
    service.getFeatureById.mockResolvedValue(feat);
    service.createFeature.mockResolvedValue(feat);
    service.updateFeature.mockResolvedValue(feat);
    service.deleteFeature.mockResolvedValue(undefined);

    expect((await controller.list()).items).toHaveLength(1);
    expect((await controller.get(feat.id)).key).toBe('exports');
    expect((await controller.create({ key: 'exports', name: 'Exports', valueType: FeatureValueTypeENUM.BOOLEAN })).id).toBe(feat.id);
    expect((await controller.update(feat.id, { name: 'Exports v2' })).id).toBe(feat.id);
    await expect(controller.remove(feat.id)).resolves.toBeUndefined();
    expect(service.deleteFeature).toHaveBeenCalledWith(feat.id);
  });
});
