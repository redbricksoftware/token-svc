/**
 * fetch-pinned.ts — integration tests with a REAL undici Agent and a REAL
 * socket (Flux D Task 22 review finding #1 / svc-33-F2 precedent).
 *
 * `fetch-pinned.spec.ts` mocks `undici` entirely (both `Agent` and `fetch`),
 * which proves the validation logic and the shape of the call into `fetch`
 * (dispatcher present, redirect:'error') but can NEVER prove the actual
 * runtime invariant that matters most: that undici's `Agent` (from the
 * `undici` npm PACKAGE) is version-compatible with whatever `fetch`
 * `fetchPinned` hands it as `dispatcher`. It is NOT — `globalThis.fetch` on
 * Node 22/24/25 is Node's INTERNAL, different-version undici, and passing a
 * package `Agent` to it throws `UND_ERR_INVALID_ARG` at connect time. This
 * broke every non-relaxed (i.e. every real-deployment) pinned webhook POST in
 * this repo silently, because every existing spec/int-spec either fully
 * mocked `undici` or routed around pinning via `WEBHOOK_URL_POLICY_RELAXED`.
 *
 * These tests use a REAL local HTTP server, a REAL undici `Agent`, and the
 * REAL production `pinnedFetch` (undici's own `fetch`, not mocked) — the only
 * thing mocked is `@kineticflux/shared-dto/network`'s `isBlockedIp`, and ONLY
 * so a loopback target (otherwise always rejected — correctly — by the real
 * SSRF blocklist) can reach the connection-establishment code under test.
 * `isBlockedIp`'s own decision logic is exhaustively covered elsewhere
 * (`fetch-pinned.spec.ts`'s literal-IP/DNS-name block tests, run against the
 * REAL unmocked `isBlockedIp`) — this file's job is narrowly "does the pinned
 * Agent + fetch combination actually deliver bytes over a real socket," not
 * "is the blocklist correct." `normalizeNumericHost` is stubbed to identity
 * (safe here — none of this file's URLs use decimal/hex/octal IP encodings
 * that need folding; see shared-dto's normalizeHost.ts for what it actually
 * does).
 *
 * No DB / Redis required — loopback TCP socket only.
 */

import { jest as jestEsm } from '@jest/globals';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { AddressInfo } from 'node:net';

const isBlockedIpMock = jest.fn();
const dnsLookupMock = jest.fn();

jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  isBlockedIp: isBlockedIpMock,
  normalizeNumericHost: (hostname: string) => hostname,
}));
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dnsLookupMock }));

// Do NOT mock 'undici' — this file's entire point is exercising the REAL
// Agent + REAL pinnedFetch together.
const { fetchPinned, SsrfPolicyError } = await import('./fetch-pinned.js');

let server: Server;
let baseUrl: string;
let requestCount = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = createServer((_req, res) => {
      requestCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('pong');
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}, 15_000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  jest.clearAllMocks();
  requestCount = 0;
  delete process.env.WEBHOOK_URL_POLICY_RELAXED;
});

describe('fetchPinned — real undici Agent + real socket (Flux D Task 22 review finding #1)', () => {
  it('sanity: the local server is actually reachable via a raw fetch', async () => {
    const resp = await fetch(`${baseUrl}/ping`);
    expect(resp.ok).toBe(true);
    expect(await resp.text()).toBe('pong');
  });

  it('REGRESSION GUARD: successfully fetches a body over a REAL pinned socket (literal-IP path)', async () => {
    // Literal-IP path: no DNS lookup, so the only thing standing between us and
    // a real socket is (a) the isBlockedIp permit below and (b) the pinned
    // Agent/pinnedFetch combination actually working. If fetchPinned regresses
    // to using globalThis.fetch with the package Agent, this throws
    // `UND_ERR_INVALID_ARG` here instead of returning 'pong'.
    isBlockedIpMock.mockReturnValueOnce(false);

    const body = await fetchPinned(`${baseUrl}/ping`, { method: 'GET' }, async (resp) => {
      expect(resp.ok).toBe(true);
      return resp.text();
    });

    expect(body).toBe('pong');
    expect(requestCount).toBe(1);
    expect(isBlockedIpMock).toHaveBeenCalledTimes(1);
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it('single-resolution invariant holds for the DNS-name path with a real Agent (connection to an unreachable pinned address fails, not a version-mismatch error)', async () => {
    // Mirrors svc's fetchPinned.int-spec.ts "real socket" DNS-name test: stub
    // dns.lookup to return a TEST-NET-3 address (RFC 5737 — reserved for
    // documentation, guaranteed unroutable, distinct from our loopback server).
    // The real undici Agent will attempt an actual TCP connect to it and fail
    // (ECONNREFUSED/ENETUNREACH/timeout) — that failure proves dns.lookup was
    // consulted exactly once (no rebind window) and that a real connection
    // attempt was made using the pinned address, not that the request
    // succeeded. A successful body round-trip is proven by the literal-IP
    // test above; this test's job is the single-DNS-resolution invariant.
    dnsLookupMock.mockResolvedValueOnce([{ address: '203.0.113.99', family: 4 }]);
    isBlockedIpMock.mockReturnValueOnce(false);

    let threw = false;
    try {
      await fetchPinned('http://pinned-name.example-test/ping', { method: 'GET', signal: AbortSignal.timeout(3000) }, async (resp) => resp.text());
    } catch {
      threw = true;
    }

    expect(threw).toBe(true);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
    expect(requestCount).toBe(0); // never reached our real server — connected to the pinned (unreachable) address instead
  }, 10_000);

  it('still throws SsrfPolicyError BEFORE opening any socket when isBlockedIp reports the target blocked', async () => {
    isBlockedIpMock.mockReturnValueOnce(true);

    await expect(fetchPinned(`${baseUrl}/ping`, { method: 'GET' }, async (resp) => resp.text())).rejects.toBeInstanceOf(SsrfPolicyError);

    expect(requestCount).toBe(0);
  });
});
