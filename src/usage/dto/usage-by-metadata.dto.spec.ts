import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { UsageAggregationService } from '../services/usage-aggregation.service.js';
import type { UsageService } from '../services/usage.service.js';
import { AdminUsageController } from '../controllers/admin-usage.controller.js';
import { UsageByMetadataQueryDto } from './usage-by-metadata.dto.js';

describe('the query of GET /v1/admin/usage/:orgId/by-metadata', () => {
  const getByMetadata = jest.fn();
  const controller = new AdminUsageController({} as UsageService, { getByMetadata } as unknown as UsageAggregationService);
  // As in main.ts.
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const call = async (query: Record<string, unknown>) => controller.getByMetadata('org', (await pipe.transform(query, { type: 'query', metatype: UsageByMetadataQueryDto })) as UsageByMetadataQueryDto);
  const WINDOW = { from: '2026-05-01', to: '2026-06-01T00:00:00Z' };
  beforeEach(() => getByMetadata.mockReset());

  it('is passed on, with limit as a number', async () => {
    const query = { ...WINDOW, key: 'project.id:x-1_', distinctKey: 'a', filterKey: '_b', filterValue: '', splitBy: 'MODEL' };
    await call({ ...query, limit: '100' });
    expect(getByMetadata).toHaveBeenCalledWith('org', { ...query, limit: 100 });
    await call({ ...WINDOW, key: 'a'.repeat(64) });
    expect(getByMetadata).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no key', { ...WINDOW }],
    ['an empty key', { ...WINDOW, key: '' }],
    ['a key with a quote', { ...WINDOW, key: `a'b` }],
    ['a key with a line break at the end', { ...WINDOW, key: 'a\n' }],
    ['a key that is too long', { ...WINDOW, key: 'a'.repeat(65) }],
    ['two keys', { ...WINDOW, key: ['a', 'b'] }],
    ['no window', { key: 'a' }],
    ['a date that is none', { ...WINDOW, key: 'a', from: 'yesterday' }],
    ['a day that does not exist', { ...WINDOW, key: 'a', from: '2026-02-30' }],
    ['a window that ends before it begins', { key: 'a', from: '2026-06-01', to: '2026-05-01' }],
    ['limit 0', { ...WINDOW, key: 'a', limit: '0' }],
    ['limit 101', { ...WINDOW, key: 'a', limit: '101' }],
    ['limit 1.5', { ...WINDOW, key: 'a', limit: '1.5' }],
    ['an empty limit', { ...WINDOW, key: 'a', limit: '' }],
    ['a bad distinctKey', { ...WINDOW, key: 'a', distinctKey: 'b c' }],
    ['a filterKey alone', { ...WINDOW, key: 'a', filterKey: 'b' }],
    ['a filterValue alone', { ...WINDOW, key: 'a', filterValue: 'b' }],
    ['a null character', { ...WINDOW, key: 'a', filterKey: 'b', filterValue: 'x\0' }],
    ['another splitBy', { ...WINDOW, key: 'a', splitBy: 'VENDOR' }],
    ['an unknown parameter', { ...WINDOW, key: 'a', orgId: 'x' }],
  ])('refuses %s', async (_name, query) => {
    await expect(call(query)).rejects.toBeInstanceOf(BadRequestException);
    expect(getByMetadata).not.toHaveBeenCalled();
  });
});
