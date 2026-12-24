import { creditsChargedMicro, isAdmissible, marginFor } from './credit-conversion.service.js';

describe('credit-conversion.service', () => {
  const rate = {
    inPerCredit: 3000,
    outPerCredit: 600,
    cacheReadPerCredit: 30000,
    cacheWritePerCredit: 2400,
  };

  it('computes exact rational micro-credits rounded half-up once', () => {
    // 3000 in = 1 credit, 600 out = 1 credit => 2,000,000 micro-credits
    expect(
      creditsChargedMicro(
        { inputTokens: 3000n, outputTokens: 600n, cacheReadTokens: 0n, cacheWriteTokens: 0n },
        rate,
      ),
    ).toBe(2_000_000n);

    // Sub-credit mix without intermediate rounding drift:
    // 1000/3000 + 200/600 + 10000/30000 = 1 credit exact = 1,000,000 micro-credits
    expect(
      creditsChargedMicro(
        { inputTokens: 1000n, outputTokens: 200n, cacheReadTokens: 10000n, cacheWriteTokens: 0n },
        rate,
      ),
    ).toBe(1_000_000n);
  });

  it('rejects non-positive rates and negative tokens', () => {
    expect(() =>
      creditsChargedMicro(
        { inputTokens: 1n, outputTokens: 0n, cacheReadTokens: 0n, cacheWriteTokens: 0n },
        { ...rate, inPerCredit: 0 },
      ),
    ).toThrow('perCredit rate must be positive');

    expect(() =>
      creditsChargedMicro(
        { inputTokens: -1n, outputTokens: 0n, cacheReadTokens: 0n, cacheWriteTokens: 0n },
        rate,
      ),
    ).toThrow('token counts must be non-negative');
  });

  it('computes per-type and blended margin bps and checks admissibility', () => {
    const price = {
      inputMicroCentsPerToken: 300, // 3000 * 300 = 900_000 µ¢ per credit
      outputMicroCentsPerToken: 1500, // 600 * 1500 = 900_000 µ¢ per credit
      cacheReadMicroCentsPerToken: 30, // 30000 * 30 = 900_000 µ¢ per credit
      cacheWriteMicroCentsPerToken: 375, // 2400 * 375 = 900_000 µ¢ per credit
    };
    const peg = 1_350_000; // 1.5x margin = 15000 bps
    const readout = marginFor(rate, price, peg);
    expect(readout.perTypeMarginBps).toEqual({
      input: 15000,
      output: 15000,
      cacheRead: 15000,
      cacheWrite: 15000,
    });
    expect(readout.blendedMarginBps).toBe(15000);
    expect(isAdmissible(rate, price, peg, 12000)).toBe(true);
    expect(isAdmissible(rate, price, peg, 16000)).toBe(false);
    // Floor disabled when <= 0
    expect(isAdmissible(rate, price, peg, 0)).toBe(true);
  });
});
