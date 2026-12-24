import { Client } from 'pg';
import { isInfraDbError } from './db-infra-error.classifier.js';

/** A closed port: refused instantly, so no infrastructure is required. */
const CLOSED_PORT = 1;

async function captureConnectError(host: string): Promise<Error> {
  const client = new Client({ host, port: CLOSED_PORT, user: 'nobody', database: 'nothing', connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
  } catch (err) {
    return err as Error;
  } finally {
    // connect() failed, so there is nothing to close; end() is a no-op guard.
    await client.end().catch(() => undefined);
  }
  throw new Error(`expected a connection to ${host}:${CLOSED_PORT} to be refused`);
}

/**
 * TOK-CLASSIFIER-INSTANCEOF — the shapes the REAL `pg` driver produces, asked
 * of the driver rather than hand-written from memory.
 *
 * Hand-written fixtures encode the author's belief about the error. That
 * belief was wrong twice over here: a stopped Postgres raises no SQLSTATE (the
 * server never answers), and on a dual-stack host the driver returns an
 * AggregateError whose own message is the EMPTY STRING. These tests also pin
 * the shape itself, so a future pg/Node change that stops aggregating, or
 * stops hoisting `code`, fails loudly instead of passing for a new reason.
 */
describe('isInfraDbError — real pg driver shapes', () => {
  it("classifies the dual-stack 'localhost' refusal, whose own message is empty", async () => {
    const err = await captureConnectError('localhost');

    // Asserted structurally, never with toBeInstanceOf: jest's native-ESM VM
    // builds the error in a different realm, so `instanceof` is false even for
    // the genuine article. Pinned here because it is the entire reason the
    // classifier is structural — if a future harness change makes instanceof
    // start working, this says so.
    expect(err.constructor.name).toBe('AggregateError');
    expect(err instanceof AggregateError).toBe(false);
    expect(err instanceof Error).toBe(false);

    expect(Array.isArray((err as Error & { errors?: unknown[] }).errors)).toBe(true);
    expect(err.message).toBe('');
    expect((err as Error & { code?: string }).code).toBe('ECONNREFUSED');

    expect(isInfraDbError(err)).toBe(true);
  }, 15_000);

  it('classifies the single-stack explicit-IP refusal', async () => {
    const err = await captureConnectError('127.0.0.1');

    // The plain-Error shape fails `instanceof Error` in this realm too, which
    // is why the old `if (!(err instanceof Error)) return false` guard
    // rejected every real driver error the harness could produce.
    expect(err.constructor.name).toBe('Error');
    expect(err instanceof Error).toBe(false);

    expect((err as Error & { errors?: unknown[] }).errors).toBeUndefined();
    expect((err as Error & { code?: string }).code).toBe('ECONNREFUSED');

    expect(isInfraDbError(err)).toBe(true);
  }, 15_000);

  it('classifies each inner error of the real aggregate on its own', async () => {
    const err = await captureConnectError('localhost');
    const inner = (err as Error & { errors: Error[] }).errors;

    expect(inner.length).toBeGreaterThan(1);
    for (const e of inner) {
      expect(e instanceof Error).toBe(false);
      expect(isInfraDbError(e)).toBe(true);
    }
  }, 15_000);
});

describe('isInfraDbError (RES-TOK-3)', () => {
  describe('SQLSTATE class prefixes', () => {
    it.each([
      ['08006', 'connection_failure (class 08)'],
      ['08003', 'connection_does_not_exist (class 08)'],
      ['53300', 'too_many_connections (class 53)'],
      ['53400', 'configuration_limit_exceeded (class 53)'],
      ['57014', 'query_canceled — our own statement_timeout fires this (class 57)'],
      ['57P01', 'admin_shutdown (class 57)'],
      ['57P03', 'cannot_connect_now (class 57)'],
    ])('code=%s (%s) is infra', (code) => {
      expect(isInfraDbError(Object.assign(new Error('db error'), { code }))).toBe(true);
    });

    it.each([
      ['23505', 'unique_violation — a real conflict, not infra'],
      ['23503', 'foreign_key_violation'],
      ['42P01', 'undefined_table — a real query bug'],
      ['42601', 'syntax_error — a real query bug'],
      ['22001', 'string_data_right_truncation'],
      ['42883', 'undefined_function'],
    ])('code=%s (%s) is NOT infra', (code) => {
      expect(isInfraDbError(Object.assign(new Error('db error'), { code }))).toBe(false);
    });
  });

  describe('Node errno codes (connection-establishment failures with no SQLSTATE)', () => {
    it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN'])('code=%s is infra', (code) => {
      expect(isInfraDbError(Object.assign(new Error('connect failed'), { code }))).toBe(true);
    });

    it('an unrelated Node errno (e.g. EACCES) is NOT infra', () => {
      expect(isInfraDbError(Object.assign(new Error('perm denied'), { code: 'EACCES' }))).toBe(false);
    });
  });

  describe('driverError fallback (a wrapper that does not spread the driver code onto itself)', () => {
    it('checks err.driverError.code when err.code is absent', () => {
      const err = Object.assign(new Error('wrapped'), { driverError: { code: '08006' } });
      expect(isInfraDbError(err)).toBe(true);
    });

    it('a non-infra driverError.code is NOT infra', () => {
      const err = Object.assign(new Error('wrapped'), { driverError: { code: '23505' } });
      expect(isInfraDbError(err)).toBe(false);
    });
  });

  describe('TypeORM QueryFailedError shape (code spread directly onto the error)', () => {
    it('a QueryFailedError-shaped object with an infra code is infra', () => {
      class FakeQueryFailedError extends Error {
        code = '08006';
      }
      expect(isInfraDbError(new FakeQueryFailedError('connection failure'))).toBe(true);
    });
  });

  describe('message-pattern fallback (connection-establishment failures with no .code at all)', () => {
    it.each([
      'Connection terminated unexpectedly',
      'timeout exceeded when trying to connect',
      'Connection terminated due to connection error and is not queryable',
      'the server closed the connection unexpectedly',
      'Cannot use a pool after calling end on it: the pool has ended',
    ])('message %j is infra', (message) => {
      expect(isInfraDbError(new Error(message))).toBe(true);
    });

    it('an unrelated message with no code is NOT infra', () => {
      expect(isInfraDbError(new Error('invalid input syntax for type uuid'))).toBe(false);
    });
  });

  describe('aggregate errors (dual-stack DNS combining multiple failed connection attempts)', () => {
    it('is infra when ANY inner error is infra-class', () => {
      const agg = new AggregateError([Object.assign(new Error('::1 refused'), { code: 'ECONNREFUSED' }), new Error('127.0.0.1 refused (no code)')], 'connect failed');
      expect(isInfraDbError(agg)).toBe(true);
    });

    it('is infra from the hoisted code alone, even with an empty message and no infra inner', () => {
      // The real dual-stack shape: `code` hoisted onto the wrapper, message ''.
      const agg = Object.assign(new AggregateError([new Error('')], ''), { code: 'ECONNREFUSED' });
      expect(isInfraDbError(agg)).toBe(true);
    });

    it('unwraps a PLAIN OBJECT carrying an errors array, with no AggregateError prototype', () => {
      // Exactly what a cross-realm aggregate looks like to `instanceof`, and
      // the reason detection is `Array.isArray(err.errors)`.
      const agg = { message: '', code: undefined, errors: [{ message: 'connect ECONNREFUSED ::1:5432', code: 'ECONNREFUSED' }] };
      expect(isInfraDbError(agg)).toBe(true);
    });

    it('is NOT infra when every inner error is non-infra', () => {
      const agg = new AggregateError([new Error('bad input'), new Error('also unrelated')], 'multiple failures');
      expect(isInfraDbError(agg)).toBe(false);
    });

    it('NEGATIVE CONTROL: an ordinary error that happens to carry an errors array is NOT infra', () => {
      // Structural detection must not turn "has an `errors` property" into a
      // free pass — only an inner error that classifies on its own counts.
      const err = Object.assign(new TypeError("Cannot read properties of undefined (reading 'id')"), { errors: [new TypeError('nope'), 'ECONNREFUSED'] });
      expect(isInfraDbError(err)).toBe(false);
    });
  });

  describe('non-object / malformed input', () => {
    it.each([undefined, null, 'a plain string', 'ECONNREFUSED', 42])('%j is NOT infra (not an object)', (val) => {
      expect(isInfraDbError(val)).toBe(false);
    });

    it('a plain object carrying an infra code IS infra (no instanceof Error gate)', () => {
      // BEHAVIOUR CHANGE, deliberate. The old `instanceof Error` guard failed
      // every real driver error captured under the ESM harness (see the
      // real-pg tests above), so it had to go. The cost is that a bare
      // `{ code: '08006' }` — previously rejected for its prototype, never for
      // its content — now classifies. That is the right answer: a value
      // carrying a Postgres connection SQLSTATE is a connection failure
      // whatever its prototype, and the codes cannot be produced by accident.
      expect(isInfraDbError({ code: '08006' })).toBe(true);
      expect(isInfraDbError({ code: 'ECONNREFUSED' })).toBe(true);
      // Content still decides: a non-infra code on the same shape stays out.
      expect(isInfraDbError({ code: '23505' })).toBe(false);
      expect(isInfraDbError({ nothing: 'useful' })).toBe(false);
    });
  });
});
