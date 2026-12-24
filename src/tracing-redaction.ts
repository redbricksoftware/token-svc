import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node';

type SpanExporter = NodeSDKConfiguration['traceExporter'];
export type ReadableSpan = Parameters<SpanExporter['export']>[0][number];

/** Where the instrumentations put a URL, by the current and the earlier names. */
const WHOLE_URL = ['url.full', 'http.url'];
const PART_OF_URL = ['url.path', 'url.query', 'http.target'];
const ERROR_TEXT = ['exception.message', 'exception.stacktrace', 'http.error_message'];
/** Values can stand in the text of a query, above all in one that a customer wrote. */
const QUERY_TEXT = ['db.statement', 'db.query.text'];

/**
 * Some vendors take the key in the path or the query (Telegram, SerpAPI, AdRoll), and
 * error texts quote URLs and credentials. So a span leaves with the origin of a URL only,
 * and with the type of an error only; its text is in the run, where secrets are removed.
 * Done at the exporter, so that it holds for every instrumentation.
 */
export function withoutSecrets(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, done) => exporter.export(spans.map(cleaned), done),
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}

/**
 * Instrumentations take the first word of the SQL for the name of a span (`pg.query:SELECT db`)
 * and for this attribute. A comment, or a text right behind the word, is in it then.
 */
const OPERATION = 'db.operation.name';
const NAME_OF_QUERY = /^(pg\.query:)?([\s\S]*)$/;
const ONE_WORD = /^\w[\w.-]*;?(?= |$)/;
const COMMENTS = /^(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))+/;

const KNOWN: ReadonlySet<string> = new Set('SELECT INSERT UPDATE DELETE MERGE REPLACE WITH VALUES CALL EXEC EXECUTE DO BEGIN START COMMIT ROLLBACK SET SHOW CREATE ALTER DROP TRUNCATE EXPLAIN COPY'.split(' '));

/** Their commands are no SQL, and they come from our code or its libraries. */
const NOT_SQL: ReadonlySet<unknown> = new Set(['redis', 'mongodb', 'memcached']);

/** The text as it is if it starts with a plain word, one of SQL when we have the query, otherwise only the first word of the query. */
function operation(text: string, attributes: ReadableSpan['attributes']): string {
  const query = attributes['db.query.text'] ?? attributes['db.statement'];
  const isKnown = (): boolean => KNOWN.has(/^\w[\w.-]*/.exec(text)![0].toUpperCase());
  if (ONE_WORD.test(text) && (query === undefined || NOT_SQL.has(attributes['db.system.name'] ?? attributes['db.system']) || isKnown())) return text;
  const word = /^[a-z]+/i.exec((typeof query === 'string' ? query : text).replace(COMMENTS, ''))?.[0].toUpperCase();
  return word !== undefined && KNOWN.has(word) ? word : 'query';
}

function cleanedName({ name, attributes }: ReadableSpan): string {
  if (attributes['db.system.name'] === undefined && attributes['db.system'] === undefined) return name;
  const [, prefix = '', text = ''] = NAME_OF_QUERY.exec(name) ?? [];
  return prefix + operation(text, attributes);
}

function cleaned(span: ReadableSpan): ReadableSpan {
  // A span is an instance with getters, so it is shadowed rather than copied.
  return Object.create(span, {
    name: { value: cleanedName(span), enumerable: true },
    attributes: { value: cleanedAttributes(span.attributes), enumerable: true },
    events: { value: span.events.map((e) => ({ ...e, attributes: cleanedAttributes(e.attributes ?? {}) })), enumerable: true },
    links: { value: span.links.map((l) => ({ ...l, attributes: cleanedAttributes(l.attributes ?? {}) })), enumerable: true },
    status: { value: { code: span.status.code }, enumerable: true },
  }) as ReadableSpan;
}

function cleanedAttributes(attributes: ReadableSpan['attributes']): ReadableSpan['attributes'] {
  const out = { ...attributes };
  if (typeof out[OPERATION] === 'string') out[OPERATION] = operation(out[OPERATION], attributes);
  for (const key of [...PART_OF_URL, ...ERROR_TEXT, ...QUERY_TEXT]) delete out[key];
  for (const key of WHOLE_URL) {
    const url = out[key];
    if (url !== undefined) out[key] = (typeof url === 'string' && URL.parse(url)?.origin) || '';
  }
  return out;
}
