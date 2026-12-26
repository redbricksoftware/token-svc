export const ALLOW_ONE_TIME_PLAINTEXT = Symbol('MCP_ALLOW_ONE_TIME_PLAINTEXT');

const REDACTED = '[REDACTED]';

const SECRET_FIELD_NAMES = new Set([
  'authsecret',
  'apikey',
  'apikeysecret',
  'webhooksecret',
  'signingsecret',
  'secret',
  'password',
  'privatekey',
  'keyhash',
  'keydigest',
  'accesstoken',
  'refreshtoken',
  'plaintext',
]);

const SECRET_STRING_PATTERNS: readonly RegExp[] = [
  /tok_admin_[A-Za-z0-9_-]+/g,
  /tok_live_[A-Za-z0-9_-]+/g,
  /eval_mcp_[A-Za-z0-9_-]+/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+\S+/gi,
];

export function redactSecretString(value: string): string {
  let out = value;
  for (const pattern of SECRET_STRING_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (/^Bearer\s+/i.test(match)) {
        return `Bearer ${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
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
    if (node instanceof Date) return node.toISOString();

    if (seen.has(node)) {
      return '[CIRCULAR]';
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase();
      if (depth === 0 && allowTopLevelPlaintext && lowerKey === 'plaintext') {
        out[key] = typeof val === 'bigint' ? val.toString() : val;
        continue;
      }
      if (SECRET_FIELD_NAMES.has(lowerKey)) {
        out[key] = val === null || val === undefined ? val : REDACTED;
        continue;
      }
      out[key] = walk(val, depth + 1);
    }
    return out;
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
