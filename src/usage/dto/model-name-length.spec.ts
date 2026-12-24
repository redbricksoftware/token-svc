import { ValidationPipe } from '@nestjs/common';
import { PostAdminUsageDto } from './post-admin-usage.dto.js';
import { PostUsageDto } from './post-usage.dto.js';

/** Names that customers type for Hugging Face, OpenRouter or Bedrock are longer than ours. (D100) */
describe('the name of a model in a usage event', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const body = (model: unknown) => ({ name: 'step', occurredAt: '2026-12-23T00:00:00.000Z', llm: 'bedrock', model, inputTokens: '1', outputTokens: '1' });
  const arn = `arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/${'a'.repeat(40)}`;

  it.each([
    ['org', PostUsageDto, {}],
    ['admin', PostAdminUsageDto, { orgId: '00000000-0000-4000-8000-000000000000' }],
  ])('may be long (%s)', async (_name, metatype, extra) => {
    const check = (model: unknown) => pipe.transform({ ...body(model), ...extra }, { type: 'body', metatype }) as Promise<PostUsageDto>;
    expect((await check(arn)).model).toBe(arn);
    await expect(check('a'.repeat(2049))).rejects.toThrow();
    await expect(check('')).rejects.toThrow();
    await expect(check(7)).rejects.toThrow();
  });
});
