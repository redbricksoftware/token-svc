/**
 * Unit tests for the CSV escape helper. Pure-function, no DB.
 *
 * Round-trip tests parse our output back through a tiny RFC 4180 dequoter
 * to confirm every value survives the encode/decode cycle.
 */
import { csvEscape, csvEscapeWithDelimiter } from './csv.helpers.js';

/**
 * Minimal CSV field parser sufficient for round-trip tests. Accepts a single
 * field that may be quoted (with `""` escapes) or unquoted.
 */
function csvParseField(s: string): string {
  if (!s.startsWith('"')) return s;
  if (!s.endsWith('"') || s.length < 2) {
    throw new Error(`malformed quoted field: ${s}`);
  }
  return s.slice(1, -1).replace(/""/g, '"');
}

describe('csvEscape', () => {
  it('passes plain strings through unchanged', () => {
    expect(csvEscape('plain')).toBe('plain');
  });

  it('returns empty string for null', () => {
    expect(csvEscape(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(csvEscape(undefined)).toBe('');
  });

  it('quotes values containing a comma', () => {
    expect(csvEscape('with,comma')).toBe('"with,comma"');
    expect(csvParseField(csvEscape('with,comma'))).toBe('with,comma');
  });

  it('quotes values containing a double-quote and doubles the inner quote', () => {
    expect(csvEscape('with"quote')).toBe('"with""quote"');
    expect(csvParseField(csvEscape('with"quote'))).toBe('with"quote');
  });

  it('quotes values containing a newline', () => {
    expect(csvEscape('with\nnewline')).toBe('"with\nnewline"');
    expect(csvParseField(csvEscape('with\nnewline'))).toBe('with\nnewline');
  });

  it('quotes values containing a carriage return', () => {
    expect(csvEscape('with\rcr')).toBe('"with\rcr"');
    expect(csvParseField(csvEscape('with\rcr'))).toBe('with\rcr');
  });

  it('round-trips a fully-quoted string', () => {
    const original = '"quoted"';
    const encoded = csvEscape(original);
    expect(encoded).toBe('"""quoted"""');
    expect(csvParseField(encoded)).toBe(original);
  });

  it('coerces BigInt to its decimal string', () => {
    expect(csvEscape(BigInt(123))).toBe('123');
  });

  it('coerces numbers to strings', () => {
    expect(csvEscape(42)).toBe('42');
    expect(csvEscape(0)).toBe('0');
  });

  it('returns empty string for empty input rather than wrapping in quotes', () => {
    expect(csvEscape('')).toBe('');
  });

  describe('formula-injection neutralization (OWASP)', () => {
    it.each(['=', '+', '-', '@', '\t', '\r'])('prefixes a single quote when value starts with %j', (trigger) => {
      const out = csvEscape(`${trigger}cmd`);
      // The neutralized payload must start with a single quote so a spreadsheet
      // treats it as text, not a formula. (May then be wrapped in quotes if the
      // value also contains comma/quote/newline/CR — the first inner char is
      // still the apostrophe.)
      const inner = out.startsWith('"') ? out.slice(1) : out;
      expect(inner.startsWith("'")).toBe(true);
    });

    it('neutralizes a classic =cmd|... injection payload', () => {
      expect(csvEscape('=cmd|/c calc')).toBe("'=cmd|/c calc");
    });

    it('does not prefix values that merely contain a trigger char mid-string', () => {
      expect(csvEscape('a=b')).toBe('a=b');
      expect(csvEscape('1+2')).toBe('1+2');
    });

    it('still quotes a neutralized value that also contains a comma', () => {
      expect(csvEscape('=a,b')).toBe('"\'=a,b"');
    });

    it('quotes values containing custom delimiters and neutralizes formulas', () => {
      expect(csvEscapeWithDelimiter('a;b', ';')).toBe('"a;b"');
      expect(csvEscapeWithDelimiter('a|b', '|')).toBe('"a|b"');
      expect(csvEscapeWithDelimiter('=a;b', ';')).toBe('"\'=a;b"');
      expect(csvEscapeWithDelimiter('plain', ';')).toBe('plain');
    });
  });
});
