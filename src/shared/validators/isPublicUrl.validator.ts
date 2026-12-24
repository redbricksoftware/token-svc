import { registerDecorator, ValidationOptions } from 'class-validator';
import { isLiteralHostBlocked } from '../network/hostnameGuard.js';

export interface IsPublicUrlOptions extends ValidationOptions {
  /**
   * Allowed URL schemes (without the colon). Defaults to ['https'].
   * Pass ['http', 'https'] for self-hosted services (e.g. Ollama).
   */
  protocols?: string[];
}

/** The check behind `@IsPublicUrl`, for validators that inspect nested values themselves. */
export function isPublicUrlLiteral(v: unknown, protocols: readonly string[] = ['https']): boolean {
  if (typeof v !== 'string' || v.length === 0) return false;

  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }

  // Scheme must be in the allowed list (URL.protocol includes the colon).
  if (!protocols.some((p) => `${p}:` === u.protocol)) return false;

  // No embedded credentials.
  if (u.username || u.password) return false;

  // Reject the loopback hostname ('localhost' et al.) and any literal
  // IP in the blocklist — including numeric-encoded forms (decimal/
  // hex/octal/dotted-mixed) that `new URL()` does not canonicalize.
  // Strip IPv6 brackets that URL leaves on .hostname for [::1].
  let hostname = u.hostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  return !isLiteralHostBlocked(hostname);
}

/**
 * DTO-layer defense: rejects non-http(s) schemes, embedded credentials, the
 * 'localhost' hostname family, and literal private/loopback IP hosts
 * (RFC-1918, loopback, IMDS, etc.) — including decimal/hex/octal/dotted-mixed
 * numeric encodings of those IPs, which `new URL()` does not canonicalize.
 *
 * This is a SYNCHRONOUS validator — it cannot do DNS resolution. It only
 * blocks literal IP addresses (and the loopback hostname). For DNS-based SSRF
 * protection, the runtime must also call assertPublicUrlAsync() at the point
 * of outbound fetch.
 *
 * Usage:
 *   @IsPublicUrl()                              // https-only (default)
 *   @IsPublicUrl({ protocols: ['http','https']}) // http allowed (self-hosted)
 *
 * Audit ref: 2026-05-29-shared-dto-findings.md HIGH-1 (G9)
 */
export function IsPublicUrl(opts?: IsPublicUrlOptions) {
  const protocols = opts?.protocols ?? ['https'];
  const { protocols: _p, ...validationOpts } = opts ?? {};

  return (object: object, propertyName: string) =>
    registerDecorator({
      name: 'isPublicUrl',
      target: object.constructor,
      propertyName,
      options: validationOpts,
      validator: {
        validate(v: unknown): boolean {
          return isPublicUrlLiteral(v, protocols);
        },

        defaultMessage(): string {
          return `${propertyName}: must be a public ${protocols.join('/')} URL without embedded credentials or private IP addresses`;
        },
      },
    });
}
