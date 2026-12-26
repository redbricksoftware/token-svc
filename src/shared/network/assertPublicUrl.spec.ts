import { jest } from '@jest/globals';

const mockLookup = jest.fn<() => Promise<Array<{ address: string; family: number }>>>();
jest.unstable_mockModule('node:dns/promises', () => ({ lookup: mockLookup }));

const { assertPublicUrlAsync, assertPublicUrlResolved, assertPublicUrlSync } = await import('./assertPublicUrl.js');

describe('assertPublicUrl', () => {
  beforeEach(() => {
    mockLookup.mockReset();
  });

  describe('assertPublicUrlSync', () => {
    it('accepts valid public HTTP/HTTPS URLs and literal public IPs', () => {
      expect(() => assertPublicUrlSync('https://example.com/hook', 'url')).not.toThrow();
      expect(() => assertPublicUrlSync('http://93.184.216.34/hook', 'url')).not.toThrow();
    });

    it('rejects invalid URLs, disallowed schemes, and embedded credentials', () => {
      expect(() => assertPublicUrlSync('not a url', 'url')).toThrow('url: not a valid URL');
      expect(() => assertPublicUrlSync('file:///etc/passwd', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('ftp://example.com', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('https://user:pass@example.com/hook', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('https://user@example.com/hook', 'url')).toThrow('url: host not allowed');
    });

    it('rejects loopback hostnames, trailing-dot localhost, and private/loopback/IMDS literal IPs', () => {
      expect(() => assertPublicUrlSync('http://localhost/hook', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('http://sub.localhost./hook', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('http://127.0.0.1/hook', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('http://169.254.169.254/latest/meta-data', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('http://00169.254.169.254/hook', 'url')).toThrow('url: not a valid URL');
      expect(() => assertPublicUrlSync('http://2130706433/hook', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('http://[::1]:8080/hook', 'url')).toThrow('url: host not allowed');
      expect(() => assertPublicUrlSync('http://::1/hook', 'url')).toThrow('url: host not allowed');
    });

    it('respects custom allowedSchemes and rejectLoopbackHostname=false', () => {
      expect(() =>
        assertPublicUrlSync('wss://example.com/ws', 'ws', { allowedSchemes: new Set(['wss:']) }),
      ).not.toThrow();
      expect(() =>
        assertPublicUrlSync('http://localhost/hook', 'url', { rejectLoopbackHostname: false }),
      ).not.toThrow();
    });

    it('rejects malformed bracket-less IPv6-like URLs as invalid URL', () => {
      expect(() => assertPublicUrlSync('http://::1:bad:not:ip/path', 'url')).toThrow('url: not a valid URL');
    });
  });

  describe('assertPublicUrlAsync / assertPublicUrlResolved', () => {
    it('returns literal public IP without calling DNS lookup', async () => {
      const ips = await assertPublicUrlResolved('https://93.184.216.34/hook', 'url');
      expect(ips).toEqual(['93.184.216.34']);
      expect(mockLookup).not.toHaveBeenCalled();
    });

    it('rejects blocked literal IP without calling DNS lookup', async () => {
      await expect(assertPublicUrlAsync('https://10.0.0.1/hook', 'url')).rejects.toThrow('url: host not allowed');
      expect(mockLookup).not.toHaveBeenCalled();
    });

    it('resolves DNS hostname and returns all vetted public IPs', async () => {
      mockLookup.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ]);
      const ips = await assertPublicUrlResolved('https://example.com/hook', 'url');
      expect(ips).toEqual(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
    });

    it('rejects mixed DNS results when any record is private', async () => {
      mockLookup.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '192.168.1.1', family: 4 },
      ]);
      await expect(assertPublicUrlAsync('https://evil.example.com/hook', 'url')).rejects.toThrow('url: host not allowed');
    });

    it('fails closed on DNS error preserving only error code in cause', async () => {
      mockLookup.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND secret.internal'), { code: 'ENOTFOUND' }));
      await expect(assertPublicUrlAsync('https://secret.internal/hook', 'url')).rejects.toMatchObject({
        message: 'url: host not allowed',
        cause: { code: 'ENOTFOUND' },
      });
    });

    it('fails closed with ETIMEOUT when DNS lookup exceeds dnsTimeoutMs', async () => {
      mockLookup.mockImplementation(() => new Promise(() => undefined));
      await expect(assertPublicUrlAsync('https://slow.example.com/hook', 'url', { dnsTimeoutMs: 15 })).rejects.toMatchObject({
        message: 'url: host not allowed',
        cause: { code: 'ETIMEOUT' },
      });
    });
  });
});
