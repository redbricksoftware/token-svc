/**
 * TOKSVC-TEST-002: fetch-pinned.ts is the sole delivery-time SSRF defense for
 * every outbound webhook (alerts, billing) and the Ollama-style admin probe
 * path. Every consumer spec mocks the whole module or bypasses it entirely via
 * WEBHOOK_URL_POLICY_RELAXED=true, so none of the actual guard logic
 * (resolveAndValidatePinnedTarget, the DNS-pinning fetch wrapper, the
 * relaxation bypass itself) was ever exercised. Adapted from svc's
 * src/shared/network/fetchPinned.spec.ts (same design, token-svc-local copy).
 */
import { jest as jestEsm } from '@jest/globals';

// Mock node:dns/promises.lookup so we can model a DNS-rebinding host (record
// flips between resolutions) and assert the SINGLE-resolution pinning closes
// the TOCTOU window.
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup }));

// Mock undici.Agent so we can capture the pinned `connect.lookup` and confirm
// fetch is invoked with a dispatcher (no second resolution path).
const agentInstances: Array<{ connect: { lookup: unknown }; close: jest.Mock }> = [];
class FakeAgent {
  connect: { lookup: unknown };
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(opts: { connect: { lookup: unknown } }) {
    this.connect = opts.connect;
    agentInstances.push(this);
  }
}
// fetchPinned now uses undici's OWN `fetch` (pinnedFetch), version-matched to the
// package Agent — NOT globalThis.fetch (Flux D Task 22 review finding: passing a
// package Agent to global fetch throws UND_ERR_INVALID_ARG on Node 22/24/25). So
// the mock must provide `fetch` too, and it must be declared BEFORE the dynamic
// import below (the factory runs at import time — referencing an as-yet-
// uninitialized const would hit the TDZ).
const fetchMock = jest.fn();
jestEsm.unstable_mockModule('undici', () => ({ Agent: FakeAgent, fetch: fetchMock }));

const { parseAllowedHosts } = await import('./network/allowedHosts.js');
const { fetchPinned, createPinnedFetch, readResponseTextBounded, resolveAndValidatePinnedTarget, SsrfPolicyError } = await import('./fetch-pinned.js');

describe('resolveAndValidatePinnedTarget', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
  });

  it('rejects non-http(s) schemes', async () => {
    await expect(resolveAndValidatePinnedTarget('file:///etc/passwd', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('rejects URLs carrying userinfo', async () => {
    await expect(resolveAndValidatePinnedTarget('https://user:pass@example.com/', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('rejects an unparseable URL', async () => {
    await expect(resolveAndValidatePinnedTarget('not a url', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it.each(['http://localhost/x', 'http://localhost.localdomain/x', 'http://foo.localhost/x', 'http://LOCALHOST/x'])('rejects the localhost variant %s without any DNS lookup', async (url) => {
    await expect(resolveAndValidatePinnedTarget(url, 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects a literal loopback IP without DNS', async () => {
    await expect(resolveAndValidatePinnedTarget('http://127.0.0.1/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects the cloud metadata IP literal without DNS', async () => {
    await expect(resolveAndValidatePinnedTarget('http://169.254.169.254/latest/meta-data', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects an RFC-1918 private IP literal without DNS', async () => {
    await expect(resolveAndValidatePinnedTarget('http://10.0.0.5/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects a literal IPv6 loopback ([::1])', async () => {
    await expect(resolveAndValidatePinnedTarget('http://[::1]/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects a decimal-encoded private IP (numeric-host normalization)', async () => {
    // 2130706433 === 127.0.0.1
    await expect(resolveAndValidatePinnedTarget('http://2130706433/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('resolves a public host ONCE and pins to the validated addresses', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    const target = await resolveAndValidatePinnedTarget('https://example.com/hook', 'u');
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(target.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('rejects when ANY resolved address is blocked (mixed-record rebinding)', async () => {
    dns.lookup.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    await expect(resolveAndValidatePinnedTarget('https://rebind.test/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('fails closed on an unresolvable host (DNS error)', async () => {
    dns.lookup.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(resolveAndValidatePinnedTarget('https://nope.test/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('fails closed when DNS resolves to zero addresses', async () => {
    dns.lookup.mockResolvedValueOnce([]);
    await expect(resolveAndValidatePinnedTarget('https://empty.test/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });
});

describe('a webhook target on a private network', () => {
  const to = (url: string, list: string) => resolveAndValidatePinnedTarget(url, 'u', { allowedHosts: parseAllowedHosts(list) });
  const resolvesTo = (...addresses: string[]) => dns.lookup.mockResolvedValueOnce(addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  beforeEach(() => jest.resetAllMocks());

  it.each(['http', 'https'])('is reached over %s when its host is listed, at the one address it resolved to', async (scheme) => {
    resolvesTo('10.0.0.5');
    expect((await to(`${scheme}://app:3000/hook`, 'app:3000')).addresses).toEqual([{ address: '10.0.0.5', family: 4 }]);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it('is reached by a listed address, without DNS', async () => {
    expect((await to('http://10.0.0.5/hook', '10.0.0.5')).addresses).toEqual([{ address: '10.0.0.5', family: 4 }]);
    expect((await to('http://[fd12::7]:81/hook', '[fd12::7]:81')).addresses).toEqual([{ address: 'fd12::7', family: 6 }]);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it.each([
    ['another port', 'http://app:3001/', 'app:3000'],
    ['another host', 'http://other:3000/', 'app:3000'],
    ['no list', 'https://app:3000/', ''],
  ])('is refused for %s', async (_name, url, list) => {
    resolvesTo('10.0.0.5');
    await expect(to(url, list)).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it.each([['169.254.169.254'], ['fd00:ec2::254'], ['127.0.0.1'], ['::ffff:10.0.0.5'], ['10.0.0.5', '169.254.169.254']])('is refused when the listed name points to %s', async (...addresses) => {
    resolvesTo(...addresses);
    await expect(to('http://app:3000/', 'app:3000')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('may be this machine when the list says so', async () => {
    resolvesTo('::1', '127.0.0.1');
    expect((await to('http://localhost:3000/', 'localhost:3000')).addresses).toHaveLength(2);
    await expect(to('http://localhost:3001/', 'localhost:3000')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('refuses http to a public host that is not listed, and credentials on one that is', async () => {
    await expect(to('http://example.com/', 'app')).rejects.toBeInstanceOf(SsrfPolicyError);
    await expect(to('http://u:p@app/', 'app')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('does not open anything for a caller that passes no list', async () => {
    process.env.WEBHOOK_ALLOWED_HOSTS = '10.0.0.5';
    try {
      await expect(resolveAndValidatePinnedTarget('https://10.0.0.5/', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    } finally {
      delete process.env.WEBHOOK_ALLOWED_HOSTS;
    }
  });
});

describe('fetchPinned', () => {
  const originalRelaxed = process.env.WEBHOOK_URL_POLICY_RELAXED;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
    delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    global.fetch = fetchMock;
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve('ok') });
  });

  afterAll(() => {
    if (originalRelaxed == null) delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    else process.env.WEBHOOK_URL_POLICY_RELAXED = originalRelaxed;
    if (originalNodeEnv == null) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('DNS-rebinding TOCTOU is closed: the connection is pinned to the validated IP, undici never re-resolves', async () => {
    // First (and only) resolution returns a PUBLIC IP and passes validation.
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);

    await fetchPinned('https://victim.test/hook', { method: 'POST' }, (r) => Promise.resolve(r.status));

    // Exactly one resolution happened (no second lookup a rebind could exploit).
    expect(dns.lookup).toHaveBeenCalledTimes(1);

    // fetch was given a dispatcher (the pinned Agent) and redirect:'error'.
    const [, init] = fetchMock.mock.calls[0] as [string, { dispatcher?: unknown; redirect?: string }];
    expect(init.dispatcher).toBeDefined();
    expect(init.redirect).toBe('error');

    // The Agent's pinned lookup returns the validated address regardless of what
    // the system resolver would now say (the rebind target). Simulate undici
    // calling the pinned lookup with the same hostname.
    expect(agentInstances).toHaveLength(1);
    const pinnedLookup = agentInstances[0].connect.lookup as (h: string, o: unknown, cb: (e: unknown, addrs: unknown) => void) => void;
    const captured: Array<{ address: string; family: number }> = [];
    pinnedLookup('victim.test', { all: true }, (_e, addrs) => {
      captured.push(...(addrs as Array<{ address: string; family: number }>));
    });
    await new Promise(setImmediate);
    expect(captured).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('throws SsrfPolicyError BEFORE issuing any fetch when the resolved IP is blocked', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);
    await expect(fetchPinned('https://rebind.test/x', { method: 'POST' }, (r) => Promise.resolve(r.status))).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws SsrfPolicyError for a literal blocked target without ever touching DNS or fetch', async () => {
    await expect(fetchPinned('http://169.254.169.254/latest/meta-data', {}, (r) => Promise.resolve(r.status))).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes the pinned Agent after the body is consumed', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.resolve('hello') });
    const out = await fetchPinned('https://example.com/x', { method: 'GET' }, async (r) => r.text());
    expect(out).toBe('hello');
    expect(agentInstances[0].close).toHaveBeenCalledTimes(1);
  });

  it('closes the pinned Agent even when consume() throws', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    await expect(
      fetchPinned('https://example.com/x', { method: 'GET' }, () => {
        throw new Error('consumer blew up');
      }),
    ).rejects.toThrow('consumer blew up');
    expect(agentInstances[0].close).toHaveBeenCalledTimes(1);
  });

  describe('WEBHOOK_URL_POLICY_RELAXED=true (e2e-only escape hatch)', () => {
    beforeEach(() => {
      process.env.WEBHOOK_URL_POLICY_RELAXED = 'true';
    });

    it('skips DNS pinning and the policy guard entirely, calling the global fetch directly', async () => {
      const out = await fetchPinned('http://127.0.0.1:9999/hook', { method: 'POST' }, (r) => Promise.resolve(r.status));

      // No resolution/validation happened at all in relaxed mode.
      expect(dns.lookup).not.toHaveBeenCalled();
      expect(agentInstances).toHaveLength(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, { redirect?: string }];
      expect(url).toBe('http://127.0.0.1:9999/hook');
      // Redirect is still disabled even in relaxed mode.
      expect(init.redirect).toBe('error');
      expect(out).toBe(200);
    });
  });

  it('rejects a loopback target when WEBHOOK_URL_POLICY_RELAXED is unset (guard is fail-closed by default)', async () => {
    expect(process.env.WEBHOOK_URL_POLICY_RELAXED).toBeUndefined();
    await expect(fetchPinned('http://127.0.0.1:9999/hook', { method: 'POST' }, (r) => Promise.resolve(r.status))).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // SEV-M1 (Flux D Task 27 review): WEBHOOK_URL_POLICY_RELAXED had no
  // isDeployedEnv() gate, so setting it in production/staging fully bypassed
  // SSRF pinning. It must be inert in a deployed env even when the var is
  // (mis)set to 'true'.
  describe('WEBHOOK_URL_POLICY_RELAXED=true in a deployed env (SEV-M1 — must be inert)', () => {
    beforeEach(() => {
      process.env.WEBHOOK_URL_POLICY_RELAXED = 'true';
    });

    it.each(['production', 'staging'])('is ignored when NODE_ENV=%s — pinning still applies and a loopback target is rejected', async (nodeEnv) => {
      process.env.NODE_ENV = nodeEnv;

      await expect(fetchPinned('http://127.0.0.1:9999/hook', { method: 'POST' }, (r) => Promise.resolve(r.status))).rejects.toBeInstanceOf(SsrfPolicyError);

      expect(dns.lookup).not.toHaveBeenCalled(); // literal IP: rejected before any DNS
      expect(fetchMock).not.toHaveBeenCalled(); // never took the relaxed branch
      expect(agentInstances).toHaveLength(0); // never took the pinned branch either — rejected outright
    });

    it.each(['production', 'staging'])('is ignored when NODE_ENV=%s — a public host still gets real DNS-pinned delivery, not the relaxed global-fetch shortcut', async (nodeEnv) => {
      process.env.NODE_ENV = nodeEnv;
      dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);

      await fetchPinned('https://hook.example.com/x', { method: 'POST' }, (r) => Promise.resolve(r.status));

      expect(dns.lookup).toHaveBeenCalledTimes(1); // took the pinned resolution path — the relaxed branch never calls dns.lookup
      expect(agentInstances).toHaveLength(1); // a pinned Agent was built — the relaxed branch never builds one
      const [, init] = fetchMock.mock.calls[0] as [string, { dispatcher?: unknown }];
      expect(init.dispatcher).toBeDefined(); // dispatcher present == the pinned branch's fetch call, not the relaxed one (which omits it)
    });

    it.each(['development', 'test'])('still relaxes when NODE_ENV=%s (non-deployed) — existing e2e/int-spec behavior is preserved', async (nodeEnv) => {
      process.env.NODE_ENV = nodeEnv;

      const out = await fetchPinned('http://127.0.0.1:9999/hook', { method: 'POST' }, (r) => Promise.resolve(r.status));

      expect(dns.lookup).not.toHaveBeenCalled();
      expect(agentInstances).toHaveLength(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(out).toBe(200);
    });

    // TOKSVC-SEC-012 (port of svc's SVC-SEC-009): unset NODE_ENV used to be
    // treated as "non-deployed" (fail-open denylist), so this exact scenario
    // previously relaxed. isDeployedEnv() is now a fail-safe allowlist —
    // unset counts as deployed — so an unset NODE_ENV must now be rejected
    // exactly like production/staging above, not relaxed like development/test.
    it('is ignored when NODE_ENV is unset — fail-safe allowlist treats unset as deployed, not non-deployed', async () => {
      delete process.env.NODE_ENV;

      await expect(fetchPinned('http://127.0.0.1:9999/hook', { method: 'POST' }, (r) => Promise.resolve(r.status))).rejects.toBeInstanceOf(SsrfPolicyError);

      expect(dns.lookup).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(agentInstances).toHaveLength(0);
    });
  });
});

describe('createPinnedFetch (streaming-safe SSRF fetch)', () => {
  const originalRelaxed = process.env.WEBHOOK_URL_POLICY_RELAXED;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
    delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    process.env.NODE_ENV = 'test';
  });

  afterAll(() => {
    if (originalRelaxed == null) delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    else process.env.WEBHOOK_URL_POLICY_RELAXED = originalRelaxed;
    if (originalNodeEnv == null) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('rejects private/metadata targets before calling fetch', async () => {
    const pinned = createPinnedFetch('baseUrl');
    await expect(pinned('http://169.254.169.254/v1/chat/completions')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the pinned Agent open while streaming chunks and closes it when done', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('chunk-1'));
        controller.enqueue(encoder.encode('chunk-2'));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));

    const pinned = createPinnedFetch('baseUrl');
    const resp = await pinned('https://llm.example.com/v1/chat/completions', { method: 'POST' });

    // Agent MUST still be open immediately after fetch() resolves so the stream can drain.
    expect(agentInstances).toHaveLength(1);
    expect(agentInstances[0].close).not.toHaveBeenCalled();

    const text = await resp.text();
    expect(text).toBe('chunk-1chunk-2');
    expect(agentInstances[0].close).toHaveBeenCalledTimes(1);
  });

  it('closes the pinned Agent when the response stream is cancelled', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));

    const pinned = createPinnedFetch('baseUrl');
    const resp = await pinned('https://llm.example.com/stream');
    const reader = resp.body!.getReader();
    await reader.read();
    expect(agentInstances[0].close).not.toHaveBeenCalled();

    await reader.cancel('client-closed');
    expect(agentInstances[0].close).toHaveBeenCalledTimes(1);
  });
});

describe('readResponseTextBounded', () => {
  it('reads up to maxBytes and cancels the stream early', async () => {
    let cancelled = false;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1;
          controller.enqueue(new TextEncoder().encode('abcdefghij'));
        },
        cancel() {
          cancelled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    const resp = new Response(body, { status: 500 });
    const text = await readResponseTextBounded(resp, 15);
    expect(text).toBe('abcdefghijabcde');
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(2);
  });
});
