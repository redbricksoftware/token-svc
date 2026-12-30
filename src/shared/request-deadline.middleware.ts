import { Logger, type INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { parsePositiveIntEnv } from './env-int.helper.js';
import { requestPath } from './request-path.js';

const logger = new Logger('RequestDeadlineMiddleware');

const DEFAULT_REQUEST_DEADLINE_MS = 30_000;

/** REQUEST_DEADLINE_MS, re-read per request (mirrors resolveCsvIdleTimeoutMs's own pattern) rather than cached at boot, so a live env change (e.g. a test) takes effect immediately. */
export function resolveRequestDeadlineMs(): number {
  return parsePositiveIntEnv('REQUEST_DEADLINE_MS', DEFAULT_REQUEST_DEADLINE_MS);
}

/**
 * RES-TOK-2: routes that stream a long-lived response body and own their own
 * bounded-idle-progress timeout (csv-http-stream.ts's streamCsvLines, gated by
 * CSV_STREAM_IDLE_TIMEOUT_MS) — a fixed request deadline here would sever an
 * otherwise-healthy, slow-but-still-progressing export download. Matched
 * against `req.path` with the `:id`/`:exportId` route params collapsed to a
 * `[^/]+` wildcard segment so this stays correct if either route gains
 * additional static suffix segments.
 *
 *   - AdminCsvDownloadController.download: GET /v1/admin/organizations/:id/exports/:exportId.csv
 *   - AdminOrganizationsController (usage CSV route): GET /v1/admin/organizations/:id/usage.csv
 */
const CSV_STREAM_ROUTE_PATTERNS: RegExp[] = [/^\/v1\/admin\/organizations\/[^/]+\/exports\/[^/]+\.csv$/, /^\/v1\/admin\/organizations\/[^/]+\/usage\.csv$/];

export function isCsvStreamRoute(path: string): boolean {
  return CSV_STREAM_ROUTE_PATTERNS.some((re) => re.test(path));
}

/** Long-lived streaming AI chat and MCP Streamable HTTP routes that own their own timeouts/keep-alives. */
const AI_STREAM_ROUTE_PATTERNS: RegExp[] = [/^\/v1\/admin\/ai\/chat$/, /^\/v1\/ai\/chat$/, /^\/v1\/mcp(\/|$)/];

export function isAiStreamRoute(path: string): boolean {
  return AI_STREAM_ROUTE_PATTERNS.some((re) => re.test(path));
}

export function isStreamingRoute(path: string): boolean {
  return isCsvStreamRoute(path) || isAiStreamRoute(path);
}

/**
 * RES-TOK-2: bounds how long token-svc will hold a request open before giving
 * up and answering 503, so a wedged/degraded Postgres (or any other slow
 * dependency on the request path) fails fast instead of hanging svc's proxy
 * indefinitely — see DB_STATEMENT_TIMEOUT_MS in data-source.ts/app.module.ts
 * for the matching DB-side cutoff this backstops (a query past
 * statement_timeout still has to unwind through the exception filter and
 * write a response; this is the outer bound on the WHOLE request, not just
 * the query).
 *
 * Deliberately implemented as a bare Express-level `app.use()` middleware
 * (the established pattern here — see security-middleware.ts's
 * applySecurityMiddleware) rather than a Nest interceptor: an interceptor
 * observes the RxJS pipeline Nest builds around a controller's return value,
 * which does not correspond to actual response completion for a route that
 * writes the response itself via `@Res()` (every CSV route) — the excluded
 * routes above included, this stays correct regardless of how any given
 * controller method returns.
 *
 * Fires at most once per request: the deadline timer is cleared on the
 * response's 'finish'/'close' event, and the callback itself checks
 * `res.headersSent`/`res.writableEnded` before writing (a response can start
 * writing between the timer firing and the callback running under real
 * event-loop scheduling).
 */
export function requestDeadlineMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (isStreamingRoute(req.path)) {
    next();
    return;
  }

  const deadlineMs = resolveRequestDeadlineMs();
  const timer = setTimeout(() => {
    if (res.headersSent || res.writableEnded) return;
    logger.warn(`Request exceeded the ${deadlineMs}ms deadline: ${req.method} ${requestPath(req)}`);
    res.status(503).json({
      statusCode: 503,
      code: 'REQUEST_DEADLINE_EXCEEDED',
      message: 'The request took too long to process. Please retry.',
    });
  }, deadlineMs);
  timer.unref?.();

  const clearDeadline = (): void => clearTimeout(timer);
  res.once('finish', clearDeadline);
  res.once('close', clearDeadline);

  next();
}

/** Registers the middleware on the Nest app — mirrors applySecurityMiddleware's `app.use(...)` shape. Called from main.ts. */
export function applyRequestDeadlineMiddleware(app: INestApplication): void {
  app.use(requestDeadlineMiddleware);
}
