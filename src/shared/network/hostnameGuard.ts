import ipaddr from 'ipaddr.js';
import { isBlockedIp } from './isBlockedIp.js';
import { normalizeNumericHost } from './normalizeHost.js';

/**
 * Strip any trailing dot(s) from a hostname (the FQDN-root form). `new URL()`
 * preserves a trailing dot on NAME hosts — `http://localhost./` yields hostname
 * `localhost.` (and `localhost..` for a double dot) — but `localhost.` is
 * semantically identical to `localhost`. Without normalizing it, the
 * loopback-name and literal-IP guards below both MISS the trailing-dot variant
 * (DTO-BUG-015). Numeric IPv4 hosts are already dot-stripped by `new URL()`, so
 * this only affects name hosts, but it is applied uniformly for safety.
 */
export function stripTrailingDots(hostname: string): string {
  // A loop, because `/\.+$/` takes quadratic time on a long run of dots elsewhere.
  let end = hostname.length;
  while (hostname[end - 1] === '.') end--;
  return hostname.slice(0, end);
}

/**
 * True for the loopback hostname forms that are never a valid literal IP (so
 * `isBlockedIp` never sees them): 'localhost', any '*.localhost' subdomain,
 * and the classic '/etc/hosts' alias 'localhost.localdomain'. A trailing-dot
 * FQDN-root form ('localhost.', 'foo.localhost.') is normalized first so it is
 * classified identically to its dotless form (DTO-BUG-015).
 *
 * Callers must pass an already-lowercased hostname with any IPv6 brackets
 * stripped (`[::1]` -> `::1`).
 */
export function isLoopbackHostname(hostname: string): boolean {
  const h = stripTrailingDots(hostname);
  return h === 'localhost' || h.endsWith('.localhost') || h === 'localhost.localdomain';
}

/**
 * Shared hostname-classification core for every SYNCHRONOUS, literal-IP-only
 * SSRF guard in the package (the `@IsPublicUrl` / `@IsPublicBrokerList`
 * class-validator decorators). A hostname is "blocked" if either:
 *   - it is the loopback hostname 'localhost' / '*.localhost' /
 *     'localhost.localdomain' (name-based — `isBlockedIp` cannot see these
 *     since they are not IP literals), or
 *   - it is (or numerically encodes — decimal/hex/octal/dotted-mixed) a
 *     literal IP in isBlockedIp's blocklist (loopback/RFC-1918/link-local/
 *     IMDS/etc).
 *
 * Callers must have already lowercased the hostname and stripped IPv6
 * brackets (`[::1]` -> `::1`) before calling this — same contract as
 * `assertPublicUrl.ts`'s `preflight()`, which this mirrors so the sync
 * decorators and the async runtime guard cannot drift on hostname
 * classification (DTO-BUG-008).
 */
export function isLiteralHostBlocked(hostname: string): boolean {
  // Normalize the FQDN-root trailing-dot form so `127.0.0.1.` / `localhost.`
  // are classified identically to their dotless forms (DTO-BUG-015).
  const host = stripTrailingDots(hostname);
  if (isLoopbackHostname(host)) return true;
  const normalized = normalizeNumericHost(host);
  return ipaddr.isValid(normalized) && isBlockedIp(normalized);
}
