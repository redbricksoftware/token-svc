import type { INestApplication } from '@nestjs/common';
import { applySecurityMiddleware } from './security-middleware.js';

describe('applySecurityMiddleware', () => {
  it('registers helmet middleware for /docs and globally', () => {
    const use = jest.fn();
    const app = { use } as unknown as INestApplication;

    applySecurityMiddleware(app);

    expect(use).toHaveBeenCalledTimes(2);
    expect(use.mock.calls[0][0]).toBe('/docs');
    expect(typeof use.mock.calls[0][1]).toBe('function');
    expect(typeof use.mock.calls[1][0]).toBe('function');
  });
});
