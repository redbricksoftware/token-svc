/**
 * Unit tests for the RES-TOK-2 server-side request deadline. A minimal but
 * REAL EventEmitter stands in for http.ServerResponse (mirrors
 * csv-http-stream.spec.ts's FakeResponse) since the middleware subscribes via
 * `res.once('finish'/'close', ...)`.
 */
import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { applyRequestDeadlineMiddleware, isAiStreamRoute, isCsvStreamRoute, requestDeadlineMiddleware, resolveRequestDeadlineMs } from './request-deadline.middleware.js';

class FakeResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  status = jest.fn().mockReturnThis();
  json = jest.fn().mockReturnThis();
}

function makeReq(path: string): Request {
  return { path, method: 'GET', originalUrl: path } as unknown as Request;
}

describe('isCsvStreamRoute', () => {
  it('matches the billing-export CSV download route', () => {
    expect(isCsvStreamRoute('/v1/admin/organizations/11111111-1111-1111-1111-111111111111/exports/22222222-2222-2222-2222-222222222222.csv')).toBe(true);
  });

  it('matches the usage CSV route', () => {
    expect(isCsvStreamRoute('/v1/admin/organizations/org-1/usage.csv')).toBe(true);
  });

  it('does not match a non-CSV admin organizations route', () => {
    expect(isCsvStreamRoute('/v1/admin/organizations/org-1/usage')).toBe(false);
    expect(isCsvStreamRoute('/v1/admin/organizations/org-1')).toBe(false);
  });

  it('does not match an unrelated route', () => {
    expect(isCsvStreamRoute('/v1/credit/reserve')).toBe(false);
  });
});

describe('resolveRequestDeadlineMs', () => {
  const ORIGINAL = process.env.REQUEST_DEADLINE_MS;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.REQUEST_DEADLINE_MS;
    else process.env.REQUEST_DEADLINE_MS = ORIGINAL;
  });

  it('defaults to 30 seconds when unset', () => {
    delete process.env.REQUEST_DEADLINE_MS;
    expect(resolveRequestDeadlineMs()).toBe(30_000);
  });

  it('honors a valid override', () => {
    process.env.REQUEST_DEADLINE_MS = '5000';
    expect(resolveRequestDeadlineMs()).toBe(5000);
  });

  it('falls back to the default on an invalid override', () => {
    process.env.REQUEST_DEADLINE_MS = '0';
    expect(resolveRequestDeadlineMs()).toBe(30_000);
  });
});

describe('requestDeadlineMiddleware', () => {
  const ORIGINAL = process.env.REQUEST_DEADLINE_MS;

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.REQUEST_DEADLINE_MS = '1000';
  });

  afterEach(() => {
    jest.useRealTimers();
    if (ORIGINAL === undefined) delete process.env.REQUEST_DEADLINE_MS;
    else process.env.REQUEST_DEADLINE_MS = ORIGINAL;
  });

  it('logs the path without its query, which can hold a signature', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const req = { path: '/v1/files', method: 'GET', originalUrl: '/v1/files?sig=secret-signature' } as unknown as Request;
    requestDeadlineMiddleware(req, new FakeResponse() as unknown as Response, jest.fn());
    jest.advanceTimersByTime(1001);
    expect(warn).toHaveBeenCalledWith('Request exceeded the 1000ms deadline: GET /v1/files');
    warn.mockRestore();
  });

  it('calls next() immediately and answers 503 if the deadline elapses with no response sent', () => {
    const req = makeReq('/v1/credit/reserve');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1000);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 503,
        code: 'REQUEST_DEADLINE_EXCEEDED',
      }),
    );
  });

  it('does NOT answer 503 when the response finishes before the deadline (timer cleared on finish)', () => {
    const req = makeReq('/v1/credit/reserve');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    res.emit('finish');

    jest.advanceTimersByTime(60_000);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('does NOT answer 503 when the response closes before the deadline (timer cleared on close)', () => {
    const req = makeReq('/v1/credit/reserve');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    res.emit('close');

    jest.advanceTimersByTime(60_000);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('guards against a response already in flight when the deadline fires (headersSent)', () => {
    const req = makeReq('/v1/credit/reserve');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    res.headersSent = true; // handler started writing but hasn't emitted 'finish' yet

    jest.advanceTimersByTime(1000);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('guards against an already-ended response when the deadline fires (writableEnded)', () => {
    const req = makeReq('/v1/credit/reserve');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    res.writableEnded = true;

    jest.advanceTimersByTime(1000);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('skips the deadline entirely for a CSV stream route — no timer fires even far past the deadline', () => {
    const req = makeReq('/v1/admin/organizations/org-1/usage.csv');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('skips the deadline for the billing-export CSV download route', () => {
    const req = makeReq('/v1/admin/organizations/org-1/exports/exp-1.csv');
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each(['/v1/admin/ai/chat', '/v1/ai/chat', '/v1/mcp', '/v1/mcp/stream'])('skips the deadline for AI/MCP streaming route %s', (path) => {
    expect(isAiStreamRoute(path)).toBe(true);
    const req = makeReq(path);
    const res = new FakeResponse();
    const next: NextFunction = jest.fn();

    requestDeadlineMiddleware(req, res as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('applyRequestDeadlineMiddleware', () => {
  it('registers requestDeadlineMiddleware on the app via app.use', () => {
    const use = jest.fn();
    const app = { use } as unknown as Parameters<typeof applyRequestDeadlineMiddleware>[0];

    applyRequestDeadlineMiddleware(app);

    expect(use).toHaveBeenCalledWith(requestDeadlineMiddleware);
  });
});
