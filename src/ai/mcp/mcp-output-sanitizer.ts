export const ALLOW_ONE_TIME_PLAINTEXT = Symbol('MCP_ALLOW_ONE_TIME_PLAINTEXT');

const REDACTED = '[REDACTED]';

const SECRET_FIELD_NAMES = new Set([
  'authsecret',
  'apikey',
  'apikeysecret',
  'apikeyvalue',
  'webhooksecret',
  'alertwebhooksecret',
  'billingwebhooksecret',
  'signingsecret',
  'clientsecret',
  'stripesecretkey',
  'encryptionkey',
  'authorization',
  'cookie',
  'setcookie',
  'xapikey',
  'xadminkey',
  'secret',
  'password',
  'privatekey',
  'keyhash',
  'keydigest',
  'accesstoken',
  'refreshtoken',
  'bearertoken',
  'sessiontoken',
  'idtoken',
  'plaintext',
]);

const SECRET_FIELD_SUFFIXES: readonly string[] = [
  'apikey',
  'apikeysecret',
  'secret',
  'secretkey',
  'password',
  'privatekey',
  'keyhash',
  'keydigest',
  'accesstoken',
  'refreshtoken',
  'bearertoken',
  'sessiontoken',
  'idtoken',
  'encryptionkey',
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, '');
}

function isSecretFieldName(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SECRET_FIELD_NAMES.has(normalized)) return true;
  return SECRET_FIELD_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

const SECRET_STRING_PATTERNS: readonly RegExp[] = [
  /tok_admin_[A-Za-z0-9_-]+/g,
  /tok_live_[A-Za-z0-9_-]+/g,
  /eval_mcp_[A-Za-z0-9_-]+/g,
  /\bsk_(?:live|test)_[A-Za-z0-9_-]{8,}/g,
  /\brk_(?:live|test)_[A-Za-z0-9_-]{8,}/g,
  /\bwhsec_[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bBearer\s+[^\s"',}]+/gi,
];

export function redactSecretString(value: string): string {
  let out = value;
  for (const pattern of SECRET_STRING_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match) => {
      if (/^Bearer\s+/i.test(match)) {
        return `Bearer ${REDACTED}`;
      }
      if (/^Basic\s+/i.test(match)) {
        return `Basic ${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
}

function redactUrl(url: URL): string {
  const safe = new URL(url.toString());
  if (safe.username) safe.username = REDACTED;
  if (safe.password) safe.password = REDACTED;
  if (safe.search) safe.search = `?${REDACTED}`;
  return redactSecretString(safe.toString());
}

export function sanitizeMcpOutput<T>(value: T): T {
  const allowTopLevelPlaintext =
    value !== null &&
    typeof value === 'object' &&
    Boolean((value as Record<symbol, unknown>)[ALLOW_ONE_TIME_PLAINTEXT]);

  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'bigint') return node.toString();
    if (typeof node === 'string') return redactSecretString(node);
    if (typeof node !== 'object') return node;
    if (node instanceof Date) return Number.isNaN(node.getTime()) ? null : node.toISOString();
    if (node instanceof URL) return redactUrl(node);
    if (node instanceof RegExp) return node.toString();
    if (Buffer.isBuffer(node) || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      return '[BINARY]';
    }

    if (seen.has(node)) {
      return '[CIRCULAR]';
    }
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }
      if (node instanceof Error) {
        return {
          name: node.name,
          message: redactSecretString(node.message),
        };
      }
      if (node instanceof Map) {
        const mapOut: Record<string, unknown> = {};
        for (const [k, v] of node.entries()) {
          const ks = typeof k === 'string' ? k : String(k);
          mapOut[ks] = isSecretFieldName(ks) ? (v === null || v === undefined ? v : REDACTED) : walk(v, depth + 1);
        }
        return mapOut;
      }
      if (node instanceof Set) {
        return [...node].map((item) => walk(item, depth + 1));
      }

      const out: Record<string, unknown> = {};
      for (const key of Object.keys(node as Record<string, unknown>)) {
        let val: unknown;
        try {
          val = (node as Record<string, unknown>)[key];
        } catch {
          continue;
        }
        const normalizedKey = normalizeKey(key);
        if (
          depth === 0 &&
          allowTopLevelPlaintext &&
          normalizedKey === 'plaintext' &&
          (typeof val === 'string' || typeof val === 'bigint')
        ) {
          out[key] = typeof val === 'bigint' ? val.toString() : val;
          continue;
        }
        if (isSecretFieldName(key)) {
          out[key] = val === null || val === undefined ? val : REDACTED;
          continue;
        }
        out[key] = walk(val, depth + 1);
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  return walk(value, 0) as T;
}

export function markOneTimePlaintext<T extends Record<string, unknown>>(obj: T): T {
  Object.defineProperty(obj, ALLOW_ONE_TIME_PLAINTEXT, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return obj;
}
