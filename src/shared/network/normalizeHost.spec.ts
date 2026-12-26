import { normalizeNumericHost } from './normalizeHost.js';

describe('normalizeNumericHost', () => {
  it('canonicalizes dotted-quad, IPv6, and inet_aton numeric encodings via ipaddr.js', () => {
    expect(normalizeNumericHost('127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeNumericHost('2130706433')).toBe('127.0.0.1');
    expect(normalizeNumericHost('0x7f000001')).toBe('127.0.0.1');
    expect(normalizeNumericHost('0177.0.0.1')).toBe('127.0.0.1');
    expect(normalizeNumericHost('::1')).toBe('::1');
  });

  it('folds leading-zero decimal octets rejected by ipaddr.js (IMDS/RFC1918 bypass prevention)', () => {
    expect(normalizeNumericHost('00169.254.169.254')).toBe('169.254.169.254');
    expect(normalizeNumericHost('0192.168.1.1')).toBe('192.168.1.1');
    expect(normalizeNumericHost('0192.0x00.010.01')).toBe('192.0.8.1');
  });

  it('folds 1-, 2-, and 3-part fallback numeric hosts', () => {
    expect(normalizeNumericHost('010.009')).toBe('8.0.0.9');
    expect(normalizeNumericHost('010.008.009')).toBe('8.8.0.9');
    expect(normalizeNumericHost('008')).toBe('0.0.0.8');
  });

  it('leaves DNS hostnames, empty parts, >4 parts, and out-of-range numbers unchanged', () => {
    expect(normalizeNumericHost('example.com')).toBe('example.com');
    expect(normalizeNumericHost('1.2.3.4.5')).toBe('1.2.3.4.5');
    expect(normalizeNumericHost('0192..1.1')).toBe('0192..1.1');
    expect(normalizeNumericHost('0299.1.1.1')).toBe('0299.1.1.1');
    expect(normalizeNumericHost('0192.1.1.999')).toBe('0192.1.1.999');
    expect(normalizeNumericHost('0999999999999')).toBe('0999999999999');
    expect(normalizeNumericHost('0192.abc.1.1')).toBe('0192.abc.1.1');
  });
});
