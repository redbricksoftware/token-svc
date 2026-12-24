import { resolvePublicBaseUrl } from './public-base-url.js';

describe('resolvePublicBaseUrl', () => {
  const ORIGINAL = { ...process.env };

  afterEach(() => {
    process.env = { ...ORIGINAL };
  });

  it('returns the configured PUBLIC_BASE_URL when set', () => {
    process.env.PUBLIC_BASE_URL = 'https://billing.example.com';
    process.env.NODE_ENV = 'production';
    expect(resolvePublicBaseUrl()).toBe('https://billing.example.com');
  });

  it('falls back to the localhost dev URL when unset outside production', () => {
    delete process.env.PUBLIC_BASE_URL;
    process.env.NODE_ENV = 'test';
    expect(resolvePublicBaseUrl()).toBe('http://localhost:3001');
  });

  it('throws when PUBLIC_BASE_URL is unset in production (no silent localhost fallback)', () => {
    delete process.env.PUBLIC_BASE_URL;
    process.env.NODE_ENV = 'production';
    expect(() => resolvePublicBaseUrl()).toThrow(/PUBLIC_BASE_URL/);
  });
});
