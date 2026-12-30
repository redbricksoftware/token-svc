import 'reflect-metadata';
import { Writable } from 'node:stream';
import { ArgumentsHost, BadRequestException, HttpException, HttpStatus, Logger, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { QueryFailedError } from 'typeorm';
import { AppLogger } from './shared/logger.js';
import { GlobalExceptionFilter } from './exception.filter.js';

interface CapturedResponse {
  res: Response;
  statusOf: () => number;
  bodyOf: () => Record<string, unknown>;
}

function makeResponse(): CapturedResponse {
  let capturedStatus = 0;
  let capturedBody: Record<string, unknown> = {};
  const res = {
    status(code: number) {
      capturedStatus = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      capturedBody = body;
      return this;
    },
  } as unknown as Response;
  return { res, statusOf: () => capturedStatus, bodyOf: () => capturedBody };
}

function makeHost(res: Response, type = 'http'): ArgumentsHost {
  return {
    getType: () => type,
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ method: 'GET', originalUrl: '/v1/test', path: '/v1/test' }),
    }),
  } as unknown as ArgumentsHost;
}

describe('GlobalExceptionFilter', () => {
  const filter = new GlobalExceptionFilter();

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('coded error → { statusCode, code, message } with the error code', () => {
    const captured = makeResponse();
    const err = Object.assign(new Error('boom'), { code: 'TEST_CODE', statusCode: 422, userMessage: 'friendly' });
    filter.catch(err, makeHost(captured.res));
    expect(captured.statusOf()).toBe(422);
    expect(captured.bodyOf()).toEqual({
      statusCode: 422,
      code: 'TEST_CODE',
      message: 'friendly',
    });
  });

  it('validation error (BadRequestException with message array) → stable code + flattened message', () => {
    const captured = makeResponse();
    filter.catch(new BadRequestException(['name must be a string', 'age must be positive']), makeHost(captured.res));
    expect(captured.statusOf()).toBe(400);
    const body = captured.bodyOf();
    expect(body.statusCode).toBe(400);
    expect(body.code).toBe('BAD_REQUEST');
    expect(body.message).toBe('name must be a string; age must be positive');
    expect(body.error).toBe('Bad Request');
  });

  it('NotFoundException → canonical NOT_FOUND', () => {
    const captured = makeResponse();
    filter.catch(new NotFoundException('nope'), makeHost(captured.res));
    expect(captured.statusOf()).toBe(404);
    expect(captured.bodyOf()).toMatchObject({ statusCode: 404, code: 'NOT_FOUND', message: 'nope' });
  });

  it('structured HttpException body WITHOUT a message → human fallback', () => {
    const captured = makeResponse();
    filter.catch(new HttpException({ error: 'Conflict', details: { reason: 'duplicate' } }, HttpStatus.CONFLICT), makeHost(captured.res));
    expect(captured.statusOf()).toBe(409);
    expect(captured.bodyOf()).toMatchObject({ statusCode: 409, code: 'CONFLICT', message: 'Request failed', error: 'Conflict', details: { reason: 'duplicate' } });
  });

  it('structured HttpException body WITH a stable string code preserves body code', () => {
    const captured = makeResponse();
    filter.catch(new HttpException({ code: 'BUDGET_CUTOFF_EXCEEDED', message: 'over cap', blockedBy: 'month' }, HttpStatus.PAYMENT_REQUIRED), makeHost(captured.res));
    expect(captured.statusOf()).toBe(402);
    expect(captured.bodyOf()).toMatchObject({ statusCode: 402, code: 'BUDGET_CUTOFF_EXCEEDED', message: 'over cap', blockedBy: 'month' });
  });

  it('generic Error → fixed "Internal server error" (no detail leak)', () => {
    const captured = makeResponse();
    filter.catch(new Error('secret internal detail with stack'), makeHost(captured.res));
    expect(captured.statusOf()).toBe(500);
    expect(captured.bodyOf()).toEqual({ statusCode: 500, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' });
  });

  it('logs SQL and code of a failed query without parameter values', () => {
    jest.restoreAllMocks();
    const lines: string[] = [];
    const destination = new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(chunk.toString()), done()) });
    Logger.overrideLogger(new AppLogger({ service: 'token-svc', level: 'error', destination }));
    const failed = new QueryFailedError('INSERT INTO "organizations" VALUES ($1)', ['the-parameter'], Object.assign(new Error('duplicate key value'), { severity: 'ERROR', code: '23505', detail: 'Key (name)=(the-detail) already exists.' }));
    const { res, bodyOf } = makeResponse();
    try {
      new GlobalExceptionFilter().catch(failed, makeHost(res));
    } finally {
      Logger.overrideLogger(false);
    }
    const logged = lines.join('');
    expect(logged).toContain('INSERT INTO');
    expect(logged).toContain('23505');
    expect(logged).not.toMatch(/the-parameter|the-detail/);
    expect(bodyOf().message).toBe('Internal server error');
  });

  it.each(['ai', 'mcp'])('re-throws exceptions directly for non-HTTP %s contexts', (type) => {
    const err = new BadRequestException('tool validation failed');
    const host = {
      getType: () => type,
      switchToHttp: jest.fn(),
    } as unknown as ArgumentsHost;
    expect(() => filter.catch(err, host)).toThrow(err);
    expect(host.switchToHttp).not.toHaveBeenCalled();
  });

  it.each(['', '"'])('logs the path without its query, which can hold a signature, also with %j in it', (extra) => {
    const lines: string[] = [];
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation((line: unknown) => void lines.push(String(line)));
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation((line: unknown) => void lines.push(String(line)));
    const originalUrl = '/v1/admin/organizations/o/exports/e.csv?sig=secret-signature' + extra;
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => makeResponse().res, getRequest: () => ({ method: 'GET', originalUrl, path: originalUrl.split('?')[0] }) }),
    } as unknown as ArgumentsHost;
    const errors = [
      Object.assign(new Error('boom'), { code: 'TEST_CODE', statusCode: 500 }),
      new BadRequestException('bad'),
      // As Nest answers a route that is not there.
      new NotFoundException(`Cannot GET ${originalUrl}`),
      new HttpException('down', 503),
      new Error('unknown'),
    ];
    for (const err of errors) filter.catch(err, host);
    warn.mockRestore();
    error.mockRestore();
    expect(lines).toHaveLength(errors.length);
    for (const line of lines) {
      expect(line).toContain('/v1/admin/organizations/o/exports/e.csv');
      expect(line).not.toContain('secret-signature');
    }
  });
});
