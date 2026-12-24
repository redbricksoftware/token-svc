import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SetPriceDto } from './set-price.dto.js';

async function errorsFor(obj: Record<string, unknown>) {
  const dto = plainToInstance(SetPriceDto, obj);
  return validate(dto);
}

const VALID_PAYLOAD = {
  inputMicroCentsPerToken: '300',
  outputMicroCentsPerToken: '1500',
  cacheWriteMicroCentsPerToken: '375',
  cacheReadMicroCentsPerToken: '30',
};

describe('SetPriceDto — price field validation (BOC-5)', () => {
  it('accepts a valid all-positive payload', async () => {
    const errors = await errorsFor(VALID_PAYLOAD);
    expect(errors).toHaveLength(0);
  });

  it('accepts zero (free-model semantics)', async () => {
    const errors = await errorsFor({
      ...VALID_PAYLOAD,
      inputMicroCentsPerToken: '0',
      outputMicroCentsPerToken: '0',
      cacheWriteMicroCentsPerToken: '0',
      cacheReadMicroCentsPerToken: '0',
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects "abc" as inputMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, inputMicroCentsPerToken: 'abc' });
    expect(errors.some((e) => e.property === 'inputMicroCentsPerToken')).toBe(true);
  });

  it('rejects "-100" (negative with symbol) as inputMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, inputMicroCentsPerToken: '-100' });
    expect(errors.some((e) => e.property === 'inputMicroCentsPerToken')).toBe(true);
  });

  it('rejects "+300" (positive symbol) as inputMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, inputMicroCentsPerToken: '+300' });
    expect(errors.some((e) => e.property === 'inputMicroCentsPerToken')).toBe(true);
  });

  it('rejects "1.5" (decimal) as inputMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, inputMicroCentsPerToken: '1.5' });
    expect(errors.some((e) => e.property === 'inputMicroCentsPerToken')).toBe(true);
  });

  it('rejects "abc" as outputMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, outputMicroCentsPerToken: 'abc' });
    expect(errors.some((e) => e.property === 'outputMicroCentsPerToken')).toBe(true);
  });

  it('rejects "-100" as outputMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, outputMicroCentsPerToken: '-100' });
    expect(errors.some((e) => e.property === 'outputMicroCentsPerToken')).toBe(true);
  });

  it('rejects "abc" as cacheWriteMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, cacheWriteMicroCentsPerToken: 'abc' });
    expect(errors.some((e) => e.property === 'cacheWriteMicroCentsPerToken')).toBe(true);
  });

  it('rejects "-100" as cacheWriteMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, cacheWriteMicroCentsPerToken: '-100' });
    expect(errors.some((e) => e.property === 'cacheWriteMicroCentsPerToken')).toBe(true);
  });

  it('rejects "abc" as cacheReadMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, cacheReadMicroCentsPerToken: 'abc' });
    expect(errors.some((e) => e.property === 'cacheReadMicroCentsPerToken')).toBe(true);
  });

  it('rejects "-100" as cacheReadMicroCentsPerToken', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, cacheReadMicroCentsPerToken: '-100' });
    expect(errors.some((e) => e.property === 'cacheReadMicroCentsPerToken')).toBe(true);
  });

  it('rejects missing inputMicroCentsPerToken', async () => {
    const { inputMicroCentsPerToken: _omit, ...without } = VALID_PAYLOAD;
    const errors = await errorsFor(without);
    expect(errors.some((e) => e.property === 'inputMicroCentsPerToken')).toBe(true);
  });
});
