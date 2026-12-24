import { canonicalJson } from './canonical-json.js';

describe('canonicalJson', () => {
  it('passes primitives through unchanged', () => {
    expect(canonicalJson(42)).toBe('42');
    expect(canonicalJson('hi')).toBe('"hi"');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(null)).toBe('null');
  });

  it('sorts object keys at the top level', () => {
    const a = canonicalJson({ b: 1, a: 2, c: 3 });
    const b = canonicalJson({ c: 3, a: 2, b: 1 });
    expect(a).toBe('{"a":2,"b":1,"c":3}');
    expect(a).toBe(b);
  });

  it('sorts object keys recursively at every depth', () => {
    const out = canonicalJson({ z: { y: 1, x: 2 }, a: { b: { d: 4, c: 3 } } });
    expect(out).toBe('{"a":{"b":{"c":3,"d":4}},"z":{"x":2,"y":1}}');
  });

  it('preserves array element order (does not sort arrays)', () => {
    expect(canonicalJson(['c', 'a', 'b'])).toBe('["c","a","b"]');
    expect(
      canonicalJson([
        { b: 2, a: 1 },
        { d: 4, c: 3 },
      ]),
    ).toBe('[{"a":1,"b":2},{"c":3,"d":4}]');
  });

  it('produces identical output regardless of input key order', () => {
    const x = canonicalJson({
      period: { end: '2024-02-01', start: '2024-01-01' },
      orgId: 'org-1',
      breakdownByModel: [{ model: 'm1', llm: 'a' }],
    });
    const y = canonicalJson({
      breakdownByModel: [{ llm: 'a', model: 'm1' }],
      orgId: 'org-1',
      period: { start: '2024-01-01', end: '2024-02-01' },
    });
    expect(x).toBe(y);
  });
});
