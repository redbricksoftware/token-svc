import ipaddr from 'ipaddr.js';
import { isLoopbackHostname, stripTrailingDots } from './hostnameGuard.js';
import { isBlockedIp } from './isBlockedIp.js';
import { normalizeNumericHost } from './normalizeHost.js';

/** A host on a private network that the operator lets webhooks go to. */
export interface AllowedHost {
  /** Lowercase, without the brackets of an IPv6 address. */
  host: string;
  /** null: every port. */
  port: number | null;
}

/** What a private network uses. Loopback is not here: see {@link isBlockedForAllowedHost}. */
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7'].map((r) => ipaddr.parseCIDR(r));

/** Metadata services of cloud providers inside those ranges. They hand out credentials, so no list opens them. */
const METADATA_RANGES = ['100.100.100.200/32', 'fd00:ec2::/32', 'fd20:ce::/32', 'fd00:c1::a9fe:a9fe/128', 'fd00:42::42/128'].map((r) => ipaddr.parseCIDR(r));

function inRanges(address: ipaddr.IPv4 | ipaddr.IPv6, ranges: Array<[ipaddr.IPv4 | ipaddr.IPv6, number]>): boolean {
  return ranges.some(([base, prefix]) => base.kind() === address.kind() && address.match(base as never, prefix));
}

function isLoopbackHost(host: string): boolean {
  return isLoopbackHostname(host) || (ipaddr.isValid(host) && ipaddr.parse(host).range() === 'loopback');
}

/**
 * Like `isBlockedIp`, for a host on the list: private addresses pass. Link-local, metadata, multicast,
 * reserved and IPv4-in-IPv6 addresses never do. Loopback only passes when the entry itself names it,
 * so that no DNS record can point a listed name at this machine.
 */
export function isBlockedForAllowedHost(address: string, allowed: AllowedHost): boolean {
  if (!isBlockedIp(address)) return false;
  if (!ipaddr.isValid(address)) return true;
  const ip = ipaddr.parse(address);
  if (inRanges(ip, METADATA_RANGES)) return true;
  if (ip.range() === 'loopback') return !isLoopbackHost(allowed.host);
  return !inRanges(ip, PRIVATE_RANGES);
}

/** The host of a URL as the list has it. */
function hostOf(url: URL): string {
  return normalizeNumericHost(stripTrailingDots(url.hostname.toLowerCase().replace(/^\[|\]$/g, '')));
}

export function findAllowedHost(url: URL, allowed: readonly AllowedHost[]): AllowedHost | undefined {
  const host = hostOf(url);
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return allowed.find((a) => a.host === host && (a.port === null || a.port === port));
}

const ENTRY = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?)\.?)(?::(\d{1,5}))?$/;

/**
 * Reads `host` or `host:port`, separated by commas. Throws on anything else: an entry that means
 * something other than what its author thought must stop the start, not open a door.
 */
export function parseAllowedHosts(raw: string | undefined): AllowedHost[] {
  const entries = (raw ?? '').split(',').map((e) => e.trim()).filter((e) => e !== '');
  return entries.map((entry) => {
    const refuse = (why: string): never => {
      throw new Error(`'${entry}': ${why}`);
    };
    const m = ENTRY.exec(entry.toLowerCase());
    if (!m) return refuse('must be host or host:port, without scheme, path or wildcard, and with an IPv6 address in brackets');
    const port = m[3] === undefined ? null : Number(m[3]);
    if (port !== null && (port < 1 || port > 65_535)) return refuse('the port must be between 1 and 65535');

    if (m[1] !== undefined && !ipaddr.IPv6.isValid(m[1])) return refuse('not an IPv6 address');
    const host = normalizeNumericHost(m[1] ?? m[2]);
    if (m[2] !== undefined && host !== m[2]) return refuse(`write the address as ${host}`);
    // The last label of a name is never a number; such a host is an address that is not valid.
    if (!ipaddr.isValid(host) && /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/.test(host)) return refuse('not an IPv4 address');

    const parsed = { host, port };
    if (ipaddr.isValid(host) && isBlockedForAllowedHost(host, parsed)) return refuse('link-local, cloud metadata and reserved addresses cannot be allowed');
    return parsed;
  });
}
