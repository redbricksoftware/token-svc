import { Writable } from 'node:stream';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { QueryFailedError } from 'typeorm';
import { AppLogger } from './shared/logger.js';

interface Line {
  msg: string;
  err: Record<string, unknown> & { stack: string };
}

describe('an error at the start', () => {
  let text: string;
  let logger: AppLogger;
  const failed = (err: unknown) => logger.error('FATAL boot error', { err });
  const line = () => JSON.parse(text.trim().split('\n').at(-1)!) as Line;
  beforeEach(() => {
    text = '';
    const destination = new Writable({
      write(chunk: Buffer, _enc, done) {
        text += chunk.toString();
        done();
      },
    });
    logger = new AppLogger({ service: 't', level: 'error', destination });
  });

  const query = () => {
    const driver = Object.assign(new Error('duplicate key'), { severity: 'ERROR', code: '23505', constraint: 'orgs_uq', table: 'orgs', detail: 'Key (email)=(HIDE-1) already exists.', where: 'COPY orgs, line 1, column email: "HIDE-2"' });
    return new QueryFailedError('INSERT INTO orgs VALUES ($1)', ['HIDE-3'], driver);
  };
  const redis = () => Object.assign(new Error('WRONGPASS invalid username-password pair'), { command: { name: 'auth', args: ['HIDE-4'] } });

  it('tells code, SQL, constraint and stack of a query that failed, but none of its values', () => {
    failed(query());
    expect(line().msg).toBe('FATAL boot error');
    expect(line().err).toMatchObject({ type: 'QueryFailedError', message: 'duplicate key', code: '23505', constraint: 'orgs_uq', table: 'orgs', query: 'INSERT INTO orgs VALUES ($1)' });
    expect(line().err.stack).toContain('boot-errors.spec');
    expect(text).not.toContain('HIDE');
  });

  it('tells the name of a refused Redis command without its arguments', () => {
    failed(redis());
    expect(line().err).toMatchObject({ message: 'WRONGPASS invalid username-password pair', command: { name: 'auth' } });
    failed({ password: 'HIDE-5' });
    expect(text).not.toContain('HIDE');
  });

  it('holds for what is inside of an error too', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', address: '127.0.0.1', port: 5432 });
    failed(new Error('outer', { cause: query() }));
    failed(new AggregateError([refused, redis()], 'all failed'));
    expect(text).toContain('ECONNREFUSED');
    const round = new Error('round');
    round.cause = round;
    failed(round);
    expect(text).not.toContain('HIDE');
  });

  it('is what Nest prints a provider that fails with', async () => {
    const providers = [
      {
        provide: 'x',
        useFactory: () => {
          throw query();
        },
      },
    ];
    class Failing {}
    Module({ providers })(Failing);
    await expect(NestFactory.create(Failing, { logger, bufferLogs: true, abortOnError: false })).rejects.toThrow('duplicate key');
    expect(line().err).toMatchObject({ type: 'QueryFailedError', code: '23505' });
    expect(text).not.toContain('HIDE');
  });
});
