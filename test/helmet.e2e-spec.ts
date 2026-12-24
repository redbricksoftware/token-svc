// token-svc/test/helmet.e2e-spec.ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { applySecurityMiddleware } from '../src/security-middleware.js';
import type { Server } from 'node:http';

jest.setTimeout(240_000);

import supertestFn from 'supertest';

describe('helmet security headers (e2e) — G18', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    // Exercise the SAME wiring bootstrap() uses (the harness builds the app
    // without running main()).
    applySecurityMiddleware(app);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('sets x-content-type-options: nosniff via helmet', async () => {
    const res = await server.get('/healthz').expect(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('strips x-powered-by and sets a content-security-policy', async () => {
    const res = await server.get('/healthz').expect(200);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['content-security-policy']).toBeDefined();
  });
});
