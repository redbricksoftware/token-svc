import { CostService } from './cost.service.js';
import type { ModelPrice } from '../../catalog/entities/model-price.entity.js';

describe('CostService', () => {
  const svc = new CostService();
  it('computes cost from a ModelPrice entity', () => {
    const price = {
      inputMicroCentsPerToken: 300n,
      outputMicroCentsPerToken: 1500n,
      cacheWriteMicroCentsPerToken: 375n,
      cacheReadMicroCentsPerToken: 30n,
    } as unknown as ModelPrice;
    expect(
      svc.microCents(price, {
        inputTokens: 1_000_000n,
        outputTokens: 500_000n,
        cacheWriteTokens: 0n,
        cacheReadTokens: 0n,
      }),
    ).toBe(1_050_000_000n); // 300×1e6 + 1500×500e3 = 1,050,000,000 µ¢ = 1050¢
  });

  it('handles all four token categories without rounding', () => {
    const price = {
      inputMicroCentsPerToken: 300n,
      outputMicroCentsPerToken: 1500n,
      cacheWriteMicroCentsPerToken: 375n,
      cacheReadMicroCentsPerToken: 30n,
    } as unknown as ModelPrice;
    expect(
      svc.microCents(price, {
        inputTokens: 1_000_000n,
        outputTokens: 500_000n,
        cacheWriteTokens: 100_000n,
        cacheReadTokens: 200_000n,
      }),
    ).toBe(1_093_500_000n);
  });

  const ZERO_TOKENS = { inputTokens: 0n, outputTokens: 0n, cacheWriteTokens: 0n, cacheReadTokens: 0n };

  it('costs an STT event by audio-second (zero tokens)', () => {
    const price = {
      inputMicroCentsPerToken: 0n,
      outputMicroCentsPerToken: 0n,
      cacheWriteMicroCentsPerToken: 0n,
      cacheReadMicroCentsPerToken: 0n,
      audioSecondMicroCents: 10000n, // whisper-1
      charMicroCents: 0n,
    } as unknown as ModelPrice;
    // 600 s × 10000 µ¢/s = 6e6 µ¢ = 6¢.
    expect(svc.microCents(price, ZERO_TOKENS, { durationSec: 600 })).toBe(6_000_000n);
  });

  it('costs a TTS event by character (zero tokens)', () => {
    const price = {
      inputMicroCentsPerToken: 0n,
      outputMicroCentsPerToken: 0n,
      cacheWriteMicroCentsPerToken: 0n,
      cacheReadMicroCentsPerToken: 0n,
      audioSecondMicroCents: 0n,
      charMicroCents: 1500n, // tts-1
    } as unknown as ModelPrice;
    // 2000 chars × 1500 µ¢ = 3e6 µ¢ = 3¢.
    expect(svc.microCents(price, ZERO_TOKENS, { characterCount: 2000n })).toBe(3_000_000n);
  });
});
