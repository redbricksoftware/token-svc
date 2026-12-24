import { AdminBillingExportsController } from './admin-billing-exports.controller.js';

describe('AdminBillingExportsController', () => {
  it('asks for the organization it was asked for, and all other filters', async () => {
    const listAll = jest.fn().mockResolvedValue({ items: [], nextCursor: 'next' });
    const controller = new AdminBillingExportsController({ listAll } as never);
    await expect(controller.list('failed', 'cursor', '20', 'org-1')).resolves.toEqual({ items: [], nextCursor: 'next' });
    expect(listAll).toHaveBeenCalledWith({ orgId: 'org-1', status: 'failed', cursor: 'cursor', limit: 20 });
  });
});
