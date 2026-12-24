import { microCentsToCentsCeil, costFromTokens, costFromUsage, centsToUsdString } from './money.helpers.js';

const NO_TOKENS = { inputTokens: 0n, outputTokens: 0n, cacheWriteTokens: 0n, cacheReadTokens: 0n };

describe('money.helpers', () => {
  it('microCentsToCentsCeil ceilings to next cent', () => {
    expect(microCentsToCentsCeil(0n)).toBe(0n);
    expect(microCentsToCentsCeil(1n)).toBe(1n);
    expect(microCentsToCentsCeil(999_999n)).toBe(1n);
    expect(microCentsToCentsCeil(1_000_000n)).toBe(1n);
    expect(microCentsToCentsCeil(1_000_001n)).toBe(2n);
  });

  it('costFromTokens computes cents = ceil(Σ tokens × µ¢/token / 1e6)', () => {
    expect(
      costFromTokens(
        {
          inputTokens: 1_000_000n,
          outputTokens: 0n,
          cacheWriteTokens: 0n,
          cacheReadTokens: 0n,
        },
        {
          inputMicroCentsPerToken: 300n,
          outputMicroCentsPerToken: 0n,
          cacheWriteMicroCentsPerToken: 0n,
          cacheReadMicroCentsPerToken: 0n,
        },
      ),
    ).toBe(300n);

    expect(
      costFromTokens(
        {
          inputTokens: 1n,
          outputTokens: 0n,
          cacheWriteTokens: 0n,
          cacheReadTokens: 0n,
        },
        {
          inputMicroCentsPerToken: 1n,
          outputMicroCentsPerToken: 0n,
          cacheWriteMicroCentsPerToken: 0n,
          cacheReadMicroCentsPerToken: 0n,
        },
      ),
    ).toBe(1n);
  });

  it('costFromTokens handles all four token categories', () => {
    expect(
      costFromTokens(
        {
          inputTokens: 1_000_000n,
          outputTokens: 500_000n,
          cacheWriteTokens: 100_000n,
          cacheReadTokens: 200_000n,
        },
        {
          inputMicroCentsPerToken: 300n,
          outputMicroCentsPerToken: 1500n,
          cacheWriteMicroCentsPerToken: 375n,
          cacheReadMicroCentsPerToken: 30n,
        },
      ),
    ).toBe(1094n); // = ceil((300e6 + 750e6 + 37.5e6 + 6e6) / 1e6)
  });

  it('costFromUsage bills STT per audio-second (ms precision, fractional seconds)', () => {
    // whisper-1: 10000 µ¢/s. 12.5 s → 125000 µ¢ → ceil(125000/1e6) = 1¢.
    expect(costFromUsage(NO_TOKENS, { inputMicroCentsPerToken: 0n, outputMicroCentsPerToken: 0n, cacheWriteMicroCentsPerToken: 0n, cacheReadMicroCentsPerToken: 0n, audioSecondMicroCents: 10000n }, { durationSec: 12.5 })).toBe(1n);
    // 600 s at 10000 µ¢/s = 6,000,000 µ¢ = 6¢ exactly.
    expect(costFromUsage(NO_TOKENS, { inputMicroCentsPerToken: 0n, outputMicroCentsPerToken: 0n, cacheWriteMicroCentsPerToken: 0n, cacheReadMicroCentsPerToken: 0n, audioSecondMicroCents: 10000n }, { durationSec: 600 })).toBe(6n);
  });

  it('costFromUsage bills TTS per character', () => {
    // tts-1: 1500 µ¢/char. 1840 chars → 2,760,000 µ¢ → ceil = 3¢.
    expect(costFromUsage(NO_TOKENS, { inputMicroCentsPerToken: 0n, outputMicroCentsPerToken: 0n, cacheWriteMicroCentsPerToken: 0n, cacheReadMicroCentsPerToken: 0n, charMicroCents: 1500n }, { characterCount: 1840n })).toBe(3n);
  });

  it('costFromUsage ignores non-token units when the model carries no such rate', () => {
    // A token model (no audioSec/char rate) given units bills 0 for them.
    expect(costFromUsage(NO_TOKENS, { inputMicroCentsPerToken: 300n, outputMicroCentsPerToken: 0n, cacheWriteMicroCentsPerToken: 0n, cacheReadMicroCentsPerToken: 0n }, { durationSec: 999, characterCount: 999n })).toBe(0n);
  });

  it('costFromUsage sums tokens AND non-token units when both present', () => {
    // 1e6 input tokens × 300 = 300e6 µ¢ (300¢) + 100 chars × 1500 = 150000 µ¢ (→ +1¢ via ceiling of the combined total).
    expect(
      costFromUsage(
        { inputTokens: 1_000_000n, outputTokens: 0n, cacheWriteTokens: 0n, cacheReadTokens: 0n },
        { inputMicroCentsPerToken: 300n, outputMicroCentsPerToken: 0n, cacheWriteMicroCentsPerToken: 0n, cacheReadMicroCentsPerToken: 0n, charMicroCents: 1500n },
        { characterCount: 100n },
      ),
    ).toBe(301n); // ceil((300_000_000 + 150_000) / 1e6) = ceil(300.15) = 301
  });

  it('costFromTokens still delegates to the token-only path', () => {
    expect(costFromTokens({ inputTokens: 1_000_000n, outputTokens: 0n, cacheWriteTokens: 0n, cacheReadTokens: 0n }, { inputMicroCentsPerToken: 300n, outputMicroCentsPerToken: 0n, cacheWriteMicroCentsPerToken: 0n, cacheReadMicroCentsPerToken: 0n })).toBe(
      300n,
    );
  });

  it('centsToUsdString formats with 2 decimals', () => {
    expect(centsToUsdString(0n)).toBe('$0.00');
    expect(centsToUsdString(1n)).toBe('$0.01');
    expect(centsToUsdString(123_456n)).toBe('$1234.56');
  });
});
