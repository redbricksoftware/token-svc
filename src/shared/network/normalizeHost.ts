import ipaddr from 'ipaddr.js';

/**
 * Node's `new URL()` does NOT canonicalize numeric IPv4 forms the way browsers do:
 * `http://2130706433/` keeps hostname '2130706433'. dns.lookup() of that string is
 * undefined behavior. Normalize decimal / hex / octal / dotted-mixed numeric hosts to
 * canonical dotted-quad here so the IP blocklist can see them, and so a caller that
 * PINS the returned value hands its socket layer a real address rather than an
 * encoding. Returns the original hostname unchanged if it is not an IP in any form.
 *
 * The canonicalization delegates to the SAME `ipaddr.js` parser `isBlockedIp` uses,
 * so there is exactly one notion of "what counts as an address" in the package.
 *
 * Until 2026-08-06 this function opened with `if (ipaddr.isValid(hostname)) return
 * hostname` on the belief that only a canonical textual IP satisfies `isValid`. It
 * does not: ipaddr.js's IPv4 parser implements the classic inet_aton encodings
 * itself, so `isValid('0x7f000001')` is TRUE and every form the fold below targets
 * returned unchanged — the fold was unreachable and the function was a no-op for its
 * entire stated purpose (measured against ipaddr.js 2.4.0). runner's
 * `canonicalizeIpLiteral()` in `src/components/shared/net/pinnedHost.ts` was a local
 * stand-in for this and goes inert now that the shared helper works.
 */
export function normalizeNumericHost(hostname: string): string {
  // An address in ANY encoding the shared parser recognises (dotted-quad, IPv6,
  // and every inet_aton form) — hand back its canonical textual form.
  try {
    return ipaddr.parse(hostname).toString();
  } catch {
    // Not an address ipaddr.js accepts. Fall through to the fold below, which
    // covers the encodings it rejects but a real resolver still honors.
  }

  // FALLBACK, not a second canonicalization policy: this runs ONLY for inputs the
  // parser rejected outright. It exists because ipaddr.js reads a leading `0` as an
  // octal prefix, so a part holding an 8 or 9 (`00169`, `0192`) fails to parse —
  // while getaddrinfo reads it as decimal. Measured: `00169.254.169.254` resolves to
  // 169.254.169.254 (IMDS) and `0192.168.1.1` to 192.168.1.1. Dropping this fold
  // would stop the SYNCHRONOUS literal-IP guards (`@IsPublicUrl` /
  // `@IsPublicBrokerList`, which never resolve DNS) from blocking a live SSRF target.
  const parts = hostname.split('.');
  // Each part may be decimal, 0x-hex, or 0-prefixed octal. 1..4 parts allowed (a, a.b, a.b.c, a.b.c.d).
  if (parts.length < 1 || parts.length > 4) return hostname;

  const nums: number[] = [];
  for (const p of parts) {
    if (p === '') return hostname;
    let n: number;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p, 16);
    else if (/^0[0-7]+$/.test(p)) n = parseInt(p, 8);
    else if (/^[0-9]+$/.test(p)) n = parseInt(p, 10);
    else return hostname; // contains a letter → real DNS name
    if (!Number.isFinite(n) || n < 0) return hostname;
    nums.push(n);
  }

  // Fold per the classic inet_aton rules: the LAST part absorbs all remaining low bytes.
  // Range-guard every part: each NON-final part must be a single byte (< 256), and the
  // FINAL part must fit the remaining byte-width. Out-of-range garbage (e.g.
  // '256.256.256.256', '999999999999') is left UNCHANGED so it falls through to DNS /
  // rejection rather than being folded into a plausible (and possibly public) IP.
  const last = nums.length - 1;
  for (let i = 0; i < last; i++) {
    if (nums[i] > 0xff) return hostname;
  }
  const finalMax = [0xffffffff, 0xffffff, 0xffff, 0xff][last]; // by part count: 1→2^32, 2→2^24, 3→2^16, 4→2^8
  if (nums[last] > finalMax) return hostname;

  let value: number;
  switch (nums.length) {
    case 1: value = nums[0]; break;
    case 2: value = (nums[0] << 24) | nums[1]; break;
    case 3: value = (nums[0] << 24) | (nums[1] << 16) | nums[2]; break;
    case 4: value = (nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]; break;
    default: return hostname;
  }
  const u = value >>> 0;
  const dotted = `${(u >>> 24) & 0xff}.${(u >>> 16) & 0xff}.${(u >>> 8) & 0xff}.${u & 0xff}`;
  return ipaddr.isValid(dotted) ? dotted : hostname;
}
