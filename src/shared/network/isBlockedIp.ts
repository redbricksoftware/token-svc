import ipaddr from 'ipaddr.js';

const BLOCKED_RANGES_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  // Public by its number, but the host platform of a cloud (Azure).
  '168.63.129.16/32',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4', '255.255.255.255/32',
];
const BLOCKED_RANGES_V6 = [
  // `::/96` is the deprecated IPv4-COMPATIBLE space (RFC 4291): `::a.b.c.d`,
  // i.e. 96 leading zero bits + an embedded IPv4 in the low 32 bits. ipaddr.js
  // only collapses IPv4-MAPPED (`::ffff:a.b.c.d`) addresses to v4, so a compat
  // form like `::7f00:1` (127.0.0.1) or `::c0a8:1` (192.168.0.1) would otherwise
  // match no v6 range and pass as public (DTO-BUG-016 / DTO-SEC-019). Blocking
  // the whole `::/96` is safe: it is deprecated/unrouted and no public address
  // lives there; `::` and `::1` (already covered by `::/128` + `::1/128`) fall
  // inside it too, which is harmless. The mapped range `::ffff:0:0/96` is
  // disjoint (bits 80-95 = ffff), so this does not disturb it.
  '::/96',
  '::/128', '::1/128', '::ffff:0:0/96', 'fe80::/10', 'fc00::/7', 'ff00::/8',
  '64:ff9b::/96', '64:ff9b:1::/48', '2002::/16',
];

type ParsedCidr = readonly [base: ipaddr.IPv4 | ipaddr.IPv6, prefix: number];

/** Parse the CIDR strings once at module load — fails loudly here if a range is mistyped. */
function parseCidrs(cidrs: readonly string[]): ParsedCidr[] {
  return cidrs.map((cidr) => {
    const [base, prefix] = cidr.split('/');
    return [ipaddr.parse(base), Number(prefix)] as const;
  });
}

const PARSED_RANGES_V4 = parseCidrs(BLOCKED_RANGES_V4);
const PARSED_RANGES_V6 = parseCidrs(BLOCKED_RANGES_V6);

export function isBlockedIp(addressLiteral: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(addressLiteral);
  } catch {
    return true; // unparseable → treat as blocked (fail closed)
  }
  // Collapse IPv4-mapped IPv6 to its v4 form so v4 ranges apply.
  if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
    parsed = (parsed as ipaddr.IPv6).toIPv4Address();
  }
  const ranges = parsed.kind() === 'ipv4' ? PARSED_RANGES_V4 : PARSED_RANGES_V6;
  for (const [baseParsed, prefix] of ranges) {
    if (baseParsed.kind() !== parsed.kind()) continue;
    if (parsed.kind() === 'ipv4') {
      if ((parsed as ipaddr.IPv4).match(baseParsed as ipaddr.IPv4, prefix)) return true;
    } else {
      if ((parsed as ipaddr.IPv6).match(baseParsed as ipaddr.IPv6, prefix)) return true;
    }
  }
  return false;
}
