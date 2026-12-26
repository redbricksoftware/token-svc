import { DynamicModule, Global, LoggerService, Module } from '@nestjs/common';
import pino, { type DestinationStream, type Logger as PinoLogger } from 'pino';

export interface AppLoggerOptions {
  service: string;
  level?: string;
  destination?: DestinationStream;
}

const REDACT_PATHS = [
  'authorization',
  'x-admin-key',
  '*.authorization',
  '*.x-admin-key',
  'headers.authorization',
  'headers["x-admin-key"]',
  'req.headers.authorization',
  'req.headers["x-admin-key"]',
  'password',
  'secret',
  'apiKey',
  'token',
  '*.password',
  '*.secret',
  '*.apiKey',
  '*.token',
  'alertWebhookSecret',
  'billingWebhookSecret',
  'alertWebhookSecretEnc',
  'billingWebhookSecretEnc',
  'wrappedDek',
  'configEnc',
];

function sanitizeError(err: unknown, seen = new WeakSet<object>()): Record<string, unknown> {
  if (!(err instanceof Error)) return { value: '[redacted]' };
  if (seen.has(err)) return { type: err.name, message: '[circular]' };
  seen.add(err);
  const extra = err as unknown as Record<string, unknown>;
  const isRawPgError = err.name !== 'QueryFailedError' && typeof extra.severity === 'string';
  const out: Record<string, unknown> = {
    type: err.name,
    message: isRawPgError ? '[redacted]' : err.message,
  };
  if (typeof extra.code === 'string' || typeof extra.code === 'number') out.code = extra.code;
  if (typeof extra.constraint === 'string') out.constraint = extra.constraint;
  if (typeof extra.table === 'string') out.table = extra.table;
  if (typeof extra.query === 'string') out.query = extra.query;
  if (extra.command && typeof extra.command === 'object' && typeof (extra.command as { name?: unknown }).name === 'string') {
    out.command = { name: (extra.command as { name: string }).name };
  }
  if (err.stack) {
    out.stack = isRawPgError ? `${err.name}: [redacted]\n${err.stack.split('\n').slice(1).join('\n')}` : err.stack;
  }
  if (extra.cause instanceof Error) out.cause = sanitizeError(extra.cause, seen);
  if (Array.isArray(extra.errors)) out.errors = extra.errors.map((e) => sanitizeError(e, seen));
  return out;
}

function serializeMeta(params: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of params) {
    if (p == null) continue;
    if (p instanceof Error) {
      out.err = sanitizeError(p);
    } else if (typeof p === 'object' && !Array.isArray(p)) {
      for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
        out[k] = k === 'err' ? v : v instanceof Error ? sanitizeError(v) : v;
      }
    } else if (typeof p === 'string' && !out.context) {
      out.context = p;
    }
  }
  return out;
}

export class AppLogger implements LoggerService {
  private readonly logger: PinoLogger;

  constructor(opts: AppLoggerOptions) {
    const level = opts.level ?? process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info');
    const baseOpts: pino.LoggerOptions = {
      level,
      base: { service: opts.service },
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: {
        err: (value: unknown) => (value instanceof Error ? sanitizeError(value) : value),
      },
    };
    this.logger = opts.destination ? pino(baseOpts, opts.destination) : pino(baseOpts);
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.info(serializeMeta(optionalParams), String(message));
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    if (message instanceof Error) {
      this.logger.error({ err: message, ...serializeMeta(optionalParams) }, message.message);
      return;
    }
    const meta = serializeMeta(optionalParams);
    this.logger.error(meta, String(message));
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.warn(serializeMeta(optionalParams), String(message));
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.debug(serializeMeta(optionalParams), String(message));
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.trace(serializeMeta(optionalParams), String(message));
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.fatal(serializeMeta(optionalParams), String(message));
  }
}

@Global()
@Module({})
export class AppLoggerModule {
  static forRoot(opts: AppLoggerOptions): DynamicModule {
    const logger = new AppLogger(opts);
    return {
      module: AppLoggerModule,
      providers: [{ provide: AppLogger, useValue: logger }],
      exports: [AppLogger],
    };
  }
}
