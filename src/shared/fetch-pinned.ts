/**
 * SSRF-safe `fetch` that closes the DNS-rebinding TOCTOU window.
 *
 * XC-injection-sandbox-F5: the previous pattern —
 *   `await assertPublicUrlAsync(url); await fetch(url, init)`
 * — performs TWO independent DNS resolutions. A hostname that flips its A record
 * between the two lookups (DNS rebinding) passes the guard but connects to a
 * private/metadata IP.
 *
 * `fetchPinned` resolves the hostname EXACTLY ONCE, validates every address against
 * `isBlockedIp`, and pins the undici connection to those validated addresses via a
 * custom `connect.lookup`. undici therefore never re-resolves — the IP it connects
 * to is provably the IP we validated. Redirect following is disabled (`redirect:
 * 'error'`) so a public host that 302-redirects to 169.254.169.254 cannot bypass
 * the guard.
 *
 * Ported from svc/src/shared/network/fetchPinned.ts — kept as a token-svc-local
 * copy because token-svc cannot import from the svc package.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, fetch as undiciFetchImpl } from 'undici';
import ipaddr from 'ipaddr.js';
import { isBlockedIp, normalizeNumericHost } from './network/index.js';
import { type AllowedHost, findAllowedHost, isBlockedForAllowedHost } from './network/allowedHosts.js';
import { isDeployedEnv } from './config/isDeployedEnv.js';

/**
 * The version-matched `fetch` that MUST be used with a {@link buildPinnedAgent}
 * `Agent`. The `Agent` comes from the `undici` PACKAGE; `globalThis.fetch` on
 * Node 22/24/25 is Node's INTERNAL, different-version undici. Passing a package
 * Agent as `dispatcher` to the internal fetch throws `UND_ERR_INVALID_ARG`
 * ("invalid onRequestStart method") at connect time — the custom `connect.lookup`
 * contract differs between the two undici versions, so every real pinned
 * connection fails. Using undici's OWN `fetch` keeps the fetch and the Agent on
 * the same undici version. Ported from svc's `fetchPinned.ts`'s `pinnedFetch`
 * (same fix, same rationale) after this exact bug was found in review to have
 * silently broken every non-relaxed webhook delivery (Flux D Task 22 review).
 *
 * undici's `fetch` is runtime-identical to the standard fetch, so we expose it
 * under the global `fetch` type to keep the call site + `consume` callback on
 * the standard DOM `RequestInit`/`Response` types.
 */
const pinnedFetch: typeof fetch = undiciFetchImpl as unknown as typeof fetch;

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/**
 * Reads up to `maxBytes` bytes from a `Response` body as UTF-8 text and cancels
 * the underlying stream immediately once the cap is hit, preventing unbounded
 * memory buffering from malicious or runaway upstream error responses.
 */
export async function readResponseTextBounded(resp: Response, maxBytes: number): Promise<string> {
  if (maxBytes <= 0) {
    if (resp.body) await resp.body.cancel().catch(() => undefined);
    return '';
  }
  if (!resp.body) {
    return (await resp.text().catch(() => '')).slice(0, maxBytes);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } catch {
    await reader.cancel().catch(() => undefined);
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return '';
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Thrown when a URL is rejected by SSRF policy. Callers can distinguish this from
 * transient network failures (an SSRF block is permanent; a reset is retryable).
 */
export class SsrfPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfPolicyError';
  }
}

export interface PinnedOptions {
  /**
   * Hosts that may be on a private network. Only for the webhooks of organizations, whose list the
   * operator sets. With it, even when it is empty, http is refused for every host that is not on it.
   */
  allowedHosts?: readonly AllowedHost[];
}

interface PinnedTarget {
  url: string;
  addresses: ReadonlyArray<{ address: string; family: number }>;
}

/**
 * Resolve + validate a URL ONCE, returning the validated addresses to pin to.
 * Exported for unit testing in isolation.
 */
export async function resolveAndValidatePinnedTarget(rawUrl: string, field = 'url', options: PinnedOptions = {}): Promise<PinnedTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfPolicyError(`${field}: not a valid URL`);
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) throw new SsrfPolicyError(`${field}: host not allowed`);
  if (parsed.username || parsed.password) throw new SsrfPolicyError(`${field}: host not allowed`);

  let hostname = parsed.hostname.toLowerCase();
  // strip IPv6 brackets that URL leaves on .hostname for [::1]
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  const listed = options.allowedHosts && findAllowedHost(parsed, options.allowedHosts);
  if (options.allowedHosts && !listed && parsed.protocol !== 'https:') throw new SsrfPolicyError(`${field}: host not allowed`);
  const isRefused = listed ? (address: string) => isBlockedForAllowedHost(address, listed) : isBlockedIp;
  if (!listed && (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === 'localhost.localdomain')) {
    throw new SsrfPolicyError(`${field}: host not allowed`);
  }

  const normalized = normalizeNumericHost(hostname);

  // Literal IP: validate directly, no DNS — no second-resolution window.
  if (ipaddr.isValid(normalized)) {
    if (isRefused(normalized)) throw new SsrfPolicyError(`${field}: host not allowed`);
    const family = ipaddr.parse(normalized).kind() === 'ipv6' ? 6 : 4;
    return { url: rawUrl, addresses: [{ address: normalized, family }] };
  }

  // DNS name: resolve ALL addresses ONCE, reject if ANY is blocked.
  let results: Array<{ address: string; family: number }>;
  try {
    results = await dnsLookup(normalized, { all: true });
  } catch {
    throw new SsrfPolicyError(`${field}: host not allowed`);
  }
  if (results.length === 0) throw new SsrfPolicyError(`${field}: host not allowed`);
  for (const { address } of results) {
    if (isRefused(address)) throw new SsrfPolicyError(`${field}: host not allowed`);
  }
  return { url: rawUrl, addresses: results };
}

function buildPinnedAgent(addresses: ReadonlyArray<{ address: string; family: number }>): Agent {
  return new Agent({
    connect: {
      lookup(_hostname, _options, cb) {
        // Only after this has returned, as dns.lookup does: Node connects from inside the
        // callback, and if that fails at once (no route), undici cannot listen for the
        // error yet and the uncaught error ends the process. (runner-225-01)
        process.nextTick(cb, null, addresses);
      },
    },
  });
}

/**
 * SSRF-safe fetch with single-resolution IP pinning and redirect disabled.
 * Drop-in for the `assertWebhookTargetAllowed(url) + fetch(url, init)` pair.
 *
 * Redirects are set to 'error' so a public host that 302s to 169.254.169.254 (or any
 * other internal target) cannot bypass the guard.
 *
 * Takes a `consume` callback that receives the `Response` and reads the body. The
 * pinned Agent is closed only after `consume` resolves — closing it earlier aborts
 * the response stream.
 *
 * In e2e tests (WEBHOOK_URL_POLICY_RELAXED=true) the pinning + policy are both
 * skipped so the loopback in-process listener is reachable. The relaxation is
 * honored ONLY when `!isDeployedEnv()` (Flux D Task 27 review SEV-M1) — a
 * value leaked/copy-pasted into production or staging must not disable SSRF
 * pinning. Mirrors svc's `allowPrivateTargets` gate on
 * `svc/src/shared/network/fetchPinned.ts`.
 */
export async function fetchPinned<T>(rawUrl: string, init: RequestInit, consume: (resp: Response) => Promise<T>, field = 'url', options: PinnedOptions = {}): Promise<T> {
  // e2e loopback relaxation — mirrors the existing assertWebhookTargetAllowed gate.
  // Gated on !isDeployedEnv() so the flag is inert in production/staging even
  // if set (SEV-M1).
  if (process.env.WEBHOOK_URL_POLICY_RELAXED === 'true' && !isDeployedEnv()) {
    const resp = await fetch(rawUrl, { ...init, redirect: 'error' });
    return consume(resp);
  }
  const { url, addresses } = await resolveAndValidatePinnedTarget(rawUrl, field, options);
  const agent = buildPinnedAgent(addresses);
  try {
    // pinnedFetch (undici's own fetch) — NOT the global fetch — so the dispatcher
    // Agent is version-matched (see pinnedFetch's doc comment above).
    const resp = await pinnedFetch(url, {
      ...init,
      redirect: 'error',
      // undici dispatcher; not in standard RequestInit type.
      dispatcher: agent,
    } as RequestInit & { dispatcher: Agent });
    return await consume(resp);
  } finally {
    void agent.close().catch(() => undefined);
  }
}

/**
 * Streaming-safe SSRF-pinned `fetch` adapter matching the standard `typeof fetch`
 * signature (for Vercel AI SDK providers and custom OpenAI-compatible base URLs).
 *
 * Unlike `fetchPinned`, this returns a `Response` whose body stream is read AFTER
 * `fetch()` resolves. The pinned `undici.Agent` is kept open until the response
 * body stream finishes, errors, or is cancelled (or closed immediately if the
 * response has no body).
 */
export function createPinnedFetch(field = 'url'): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (process.env.WEBHOOK_URL_POLICY_RELAXED === 'true' && !isDeployedEnv()) {
      return fetch(rawUrl, { ...init, redirect: 'error' });
    }

    const { url, addresses } = await resolveAndValidatePinnedTarget(rawUrl, field);
    const agent = buildPinnedAgent(addresses);
    let closed = false;
    const closeAgent = (): void => {
      if (closed) return;
      closed = true;
      void agent.close().catch(() => undefined);
    };

    let resp: Response;
    try {
      resp = await pinnedFetch(url, {
        ...init,
        redirect: 'error',
        dispatcher: agent,
      } as RequestInit & { dispatcher: Agent });
    } catch (err) {
      closeAgent();
      throw err;
    }

    if (!resp.body) {
      closeAgent();
      return resp;
    }

    const reader = resp.body.getReader();
    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            closeAgent();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          closeAgent();
          controller.error(err);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          closeAgent();
        }
      },
    });

    return new Response(wrappedBody, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  };
}
