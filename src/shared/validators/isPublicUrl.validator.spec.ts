import { validate } from 'class-validator';
import { IsPublicUrl, isPublicUrlLiteral } from './isPublicUrl.validator.js';

class TestHttpsDto {
  @IsPublicUrl()
  url!: string;
}

class TestHttpDto {
  @IsPublicUrl({ protocols: ['http', 'https'] })
  url!: string;
}

describe('IsPublicUrl validator', () => {
  it('validates public URLs and rejects invalid/private/credentialed URLs', () => {
    expect(isPublicUrlLiteral('https://example.com/hook')).toBe(true);
    expect(isPublicUrlLiteral('http://example.com/hook')).toBe(false);
    expect(isPublicUrlLiteral('http://example.com/hook', ['http', 'https'])).toBe(true);
    expect(isPublicUrlLiteral('')).toBe(false);
    expect(isPublicUrlLiteral(123)).toBe(false);
    expect(isPublicUrlLiteral('not-a-url')).toBe(false);
    expect(isPublicUrlLiteral('https://user:pass@example.com/')).toBe(false);
    expect(isPublicUrlLiteral('https://[::1]/')).toBe(false);
    expect(isPublicUrlLiteral('https://localhost/')).toBe(false);
    expect(isPublicUrlLiteral('https://00169.254.169.254/')).toBe(false);
  });

  it('works as a class-validator decorator with default message', async () => {
    const bad = new TestHttpsDto();
    bad.url = 'http://127.0.0.1/hook';
    const errs = await validate(bad);
    expect(errs).toHaveLength(1);
    expect(errs[0].constraints?.isPublicUrl).toContain('must be a public https URL');

    const ok = new TestHttpDto();
    ok.url = 'http://93.184.216.34/hook';
    expect(await validate(ok)).toHaveLength(0);
  });
});
