/**
 * RES-TOK-3: distinguishes an INFRA-class Postgres failure (connection lost,
 * pool exhausted/timed out, the server itself unreachable, a statement cut
 * off by our own statement_timeout — RES-TOK-2) from a QUERY/constraint
 * failure (bad SQL, a unique/check violation, a data problem). The former is
 * a transient, caller-should-retry condition; the latter is a bug or a real
 * data conflict that retrying will not fix.
 *
 * Classification is by Postgres SQLSTATE class — the first two characters of
 * the 5-character `err.code` — per
 * https://www.postgresql.org/docs/current/errcodes-appendix.html:
 *   - Class 08 (connection_exception): connection_does_not_exist,
 *     connection_failure, unable_to_connect, protocol_violation, etc.
 *   - Class 53 (insufficient_resources): too_many_connections, disk_full,
 *     out_of_memory, configuration_limit_exceeded.
 *   - Class 57 (operator_intervention): admin_shutdown, crash_shutdown,
 *     cannot_connect_now, AND query_canceled (57014) — the code our own
 *     statement_timeout fires under. A statement cut off by our own timeout
 *     IS the wedged-DB scenario this classifier exists to surface as a
 *     retryable 503, not an opaque 500.
 *
 * TypeORM's QueryFailedError spreads every property of the underlying driver
 * error (including `code`) onto itself (node_modules/typeorm's
 * QueryFailedError constructor: `ObjectUtils.assign(this, {...driverError
 * (minus name)})`), so checking `err.code` on the CAUGHT error covers both a
 * raw `pg` error and a TypeORM-wrapped one without needing to unwrap
 * `.driverError` separately — this classifier still checks `.driverError`
 * too, defensively, for a shape that doesn't hold that property assumption.
 *
 * A connection-establishment failure (before any query even runs) often
 * carries NO SQLSTATE at all — `pg`'s pool synthesizes a plain `Error` with
 * either a Node errno `.code` (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`,
 * …) or, for a few cases, no `.code` and only a distinctive `.message`
 * ("Connection terminated…", "timeout exceeded when trying to connect", …).
 * Both are covered below alongside the SQLSTATE check.
 *
 * NOTHING HERE USES `instanceof` (TOK-CLASSIFIER-INSTANCEOF, back-porting svc
 * d7bb1213). `instanceof` compares against the constructor of the CURRENT
 * realm, and an error that crossed a realm boundary fails it even when it is
 * the genuine article. Jest's native-ESM VM is exactly such a boundary:
 * captured from a real `pg` Client, the dual-stack refusal reports
 * `constructor.name === 'AggregateError'` while BOTH `err instanceof
 * AggregateError` and `err instanceof Error` are FALSE — as is `instanceof
 * Error` on every inner error and on the single-stack plain-Error shape. So
 * the previous `instanceof Error` guard rejected every real driver error
 * inside the harness, and the `instanceof AggregateError` arm never ran there.
 * Both worked in production, but neither could be verified against a real
 * error by the tests that exist to verify them — a check nobody can prove they
 * tested. Everything below is therefore structural: a non-null object, its
 * `code`, its `message`, and `Array.isArray(err.errors)` (realm-agnostic by
 * specification) for the aggregate. See the real-driver tests in the spec.
 */

const INFRA_SQLSTATE_CLASS_PREFIXES = ['08', '53', '57'];

const INFRA_ERRNO_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN']);

const INFRA_MESSAGE_PATTERNS: RegExp[] = [/connection terminated/i, /timeout exceeded when trying to connect/i, /connection error and is not queryable/i, /server closed the connection/i, /the pool has ended/i];

function isInfraCode(code: unknown): boolean {
  if (typeof code !== 'string') return false;
  if (INFRA_ERRNO_CODES.has(code)) return true;
  // Postgres SQLSTATE codes are exactly 5 alphanumeric characters.
  if (/^[0-9A-Z]{5}$/.test(code)) {
    return INFRA_SQLSTATE_CLASS_PREFIXES.some((prefix) => code.startsWith(prefix));
  }
  return false;
}

/** Classify ONE error object, without unwrapping an aggregate. */
function isInfraDbErrorSingle(err: object): boolean {
  const code = (err as { code?: unknown }).code;
  if (isInfraCode(code)) return true;
  const driverCode = (err as { driverError?: { code?: unknown } }).driverError?.code;
  if (isInfraCode(driverCode)) return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && INFRA_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * True when `err` represents an infra-class DB failure rather than a
 * query/constraint error.
 *
 * The aggregate arm is load-bearing, not defensive: a host that resolves
 * dual-stack — `localhost`, the default config — has Node try ::1 and
 * 127.0.0.1, and when both refuse it combines them into an `AggregateError`.
 * Verified against a real `pg` Client on a closed port, that wrapper hoists
 * `code: 'ECONNREFUSED'` but its own `message` is the EMPTY STRING, so a
 * message check sees nothing. The wrapper is checked first (the hoist is the
 * common case) and then each inner error, since nothing guarantees the hoist.
 *
 * Any non-null object is eligible; there is deliberately no `instanceof Error`
 * gate, because a cross-realm error is not an instance of anything here. See
 * the header comment.
 */
export function isInfraDbError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;

  if (isInfraDbErrorSingle(err)) return true;

  const inner: unknown = (err as { errors?: unknown }).errors;
  if (Array.isArray(inner)) {
    return inner.some((e) => e !== null && typeof e === 'object' && isInfraDbErrorSingle(e as object));
  }

  return false;
}
