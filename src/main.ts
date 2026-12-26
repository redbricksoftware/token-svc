import 'reflect-metadata';

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppLogger } from './shared/logger.js';
import { AppModule } from './app.module.js';
import { GlobalExceptionFilter } from './exception.filter.js';
import { applySecurityMiddleware } from './security-middleware.js';
import { applyRequestDeadlineMiddleware } from './shared/request-deadline.middleware.js';
import { installProcessGuards, logFatal } from './process-guards.js';
import { enableShutdown } from './shutdown.js';
import { assertMailProductionConfig } from './notifications/mail-startup-assertions.js';
import { runUnauthenticated } from './db/rls/rls-context.js';

assertMailProductionConfig();

function resolveCorsOrigins(): string[] | boolean {
  const raw = process.env.CORS_ALLOWED_ORIGINS;
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: CORS_ALLOWED_ORIGINS must be set in production.');
  }
  return ['http://localhost:5173'];
}

const logger = new AppLogger({ service: 'token-svc' });

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger, rawBody: true, abortOnError: false });

  enableShutdown(app);

  app.enableCors({
    origin: resolveCorsOrigins(),
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Admin-Key'],
  });

  applySecurityMiddleware(app);
  applyRequestDeadlineMiddleware(app);
  // Isolate every incoming HTTP request in a fail-closed AsyncLocalStorage RLS frame.
  app.use((_req: unknown, _res: unknown, next: () => void) => {
    runUnauthenticated(next);
  });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new GlobalExceptionFilter());

  if (process.env.NODE_ENV !== 'production') {
    const swagger = new DocumentBuilder()
      .setTitle('Token Service')
      .setDescription('Authoritative LLM token usage, pricing catalog, credit ledger, and billing export service')
      .setVersion('1.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'tok_live_…' }, 'orgKey')
      .addApiKey({ type: 'apiKey', name: 'X-Admin-Key', in: 'header' }, 'adminKey')
      .build();
    const doc = SwaggerModule.createDocument(app, swagger);
    SwaggerModule.setup('docs', app, doc);
  }

  const port = process.env.PORT ?? 3001;
  const host = process.env.HOST ?? '0.0.0.0';
  await app.listen(port, host);
}

installProcessGuards();

bootstrap().catch((err) => {
  logFatal('FATAL boot error', err);
  process.exit(1);
});
