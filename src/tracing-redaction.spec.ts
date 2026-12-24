/** runner-224-02: attributes that only some instrumentations set, cleaned at the exporter. */
import { withoutSecrets, type ReadableSpan } from './tracing-redaction.js';

function exported(attributes: Record<string, string>): ReadableSpan {
  const sent: ReadableSpan[] = [];
  const exporter = { export: (spans: ReadableSpan[]) => sent.push(...spans), shutdown: () => Promise.resolve() };
  const span = { name: 's', attributes, events: [], links: [], status: { code: 2, message: 'KEY' } };
  withoutSecrets(exporter).export([span as never], () => {});
  return sent[0];
}

describe('withoutSecrets (runner-224-02)', () => {
  it.each(['http.error_message', 'db.statement', 'db.query.text', 'url.path', 'url.query', 'http.target'])('%s does not leave', (key) => {
    expect(exported({ [key]: 'text with KEY', 'server.address': 'h' }).attributes).toEqual({ 'server.address': 'h' });
  });

  it.each(['url.full', 'http.url'])('%s leaves as the origin, without a login', (key) => {
    expect(exported({ [key]: 'https://user:KEY@api.test/botKEY/x?k=KEY#KEY' }).attributes).toEqual({ [key]: 'https://api.test' });
    expect(exported({ [key]: 'KEY is no address' }).attributes).toEqual({ [key]: '' });
  });

  it('http.route stays: it is the pattern of the path, without a value', () => {
    expect(exported({ 'http.route': '/webhooks/:token', 'url.path': '/webhooks/KEY' }).attributes).toEqual({ 'http.route': '/webhooks/:token' });
  });

  it('keeps the name and the code of the status, not its text', () => {
    const span = exported({});
    expect([span.name, span.status]).toEqual(['s', { code: 2 }]);
  });
});

describe('what a query leaves in the name of a span and in db.operation.name (runner-224-02)', () => {
  const send = (span: object): ReadableSpan => {
    const sent: ReadableSpan[] = [];
    const exporter = { export: (spans: ReadableSpan[]) => sent.push(...spans), shutdown: () => Promise.resolve() };
    withoutSecrets(exporter).export([{ events: [], links: [], status: { code: 0 }, attributes: {}, ...span } as never], () => {});
    return sent[0];
  };

  it.each([
    ['/*KEY*/SELECT', '/*KEY*/SELECT 1', 'SELECT'],
    ['/*', '/* KEY */ -- KEY\n select 1', 'SELECT'],
    ['--KEY\nDELETE', '--KEY\nDELETE FROM t', 'DELETE'],
    ["SELECT'KEY'", "SELECT'KEY'", 'SELECT'],
    ["SELECT\n'KEY'", "SELECT\n'KEY'", 'SELECT'],
    ["'KEY'", "'KEY'", 'query'],
    ['/*', '/* a /* b */ KEY */ SELECT 1', 'query'],
    ['SELECT', 'SELECT 1', 'SELECT'],
    ['SELECT--KEY', 'SELECT--KEY\n 1', 'SELECT'],
    ['KEY', 'KEY', 'query'],
    ['select', 'select 1', 'select'],
    ['COMMIT;', 'COMMIT;', 'COMMIT;'],
  ])('%j becomes the operation', (word, query, operation) => {
    const attributes = { 'db.system.name': 'postgresql', 'db.query.text': query, 'db.operation.name': word };
    expect(send({ name: word, attributes })).toMatchObject({ name: operation, attributes: { 'db.system.name': 'postgresql', 'db.operation.name': operation } });
    expect(send({ name: `pg.query:${word}`, attributes }).name).toBe(`pg.query:${operation}`);
  });

  it.each(['pg.query:SELECT shop', 'pg.query:load-orders shop', 'pg-pool.connect', 'mongodb.find', 'redis-GET', 'EXECUTE;', 'insert orders'])('%s stays', (name) => {
    expect(send({ name, attributes: { 'db.system': 'x' } }).name).toBe(name);
  });

  it.each(['redis', 'mongodb', 'memcached'])('a command of %s stays: it is no SQL', (system) => {
    const attributes = { 'db.system': system, 'db.statement': 'hgetall KEY' };
    expect(send({ name: 'hgetall', attributes })).toMatchObject({ name: 'hgetall', attributes: { 'db.system': system } });
  });

  it('the name of another span stays', () => {
    expect(send({ name: '/*' }).name).toBe('/*');
  });

  it('a link to another span has no secret either', () => {
    const context = { traceId: 't', spanId: 's', traceFlags: 1 };
    expect(send({ name: 'n', links: [{ context, attributes: { 'http.url': 'https://a.test/KEY', kind: 'k' } }] }).links).toEqual([{ context, attributes: { 'http.url': 'https://a.test', kind: 'k' } }]);
  });
});
