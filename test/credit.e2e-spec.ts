import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

interface PegResponse {
  id: string;
  creditValueMicroCents: string;
  effectiveFrom: string;
  createdBy: string | null;
}

describe('Admin credit peg HTTP surface (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);

    adminKey = await seedAdminApiKey();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('rejects a request with no X-Admin-Key header (401)', async () => {
    await server.get('/v1/admin/credit/peg').expect(401);
  });

  it('sets a peg and reads it back as a string', async () => {
    const pegPost = await server
      .post('/v1/admin/credit/peg')
      .set('X-Admin-Key', adminKey)
      .send({ creditValueMicroCents: '990000', effectiveFrom: '2020-01-01T00:00:00.000Z', createdBy: 'e2e-test' })
      .expect(201);
    const posted = jsonBody<PegResponse>(pegPost);
    expect(posted.creditValueMicroCents).toBe('990000');
    expect(typeof posted.creditValueMicroCents).toBe('string');

    const pegGet = await server.get('/v1/admin/credit/peg').set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<{ creditValueMicroCents: string }>(pegGet)).toEqual({ creditValueMicroCents: '990000' });
  });
});
