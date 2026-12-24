import { INestApplication } from '@nestjs/common';
import helmet from 'helmet';

/**
 * Apply security response headers via helmet. token-svc is a JSON-only internal
 * service (never browser-facing); the global policy keeps a strict CSP, and a
 * relaxed CSP is scoped to Swagger UI at /docs (dev only). Mirrors
 * svc/src/main.ts.
 *
 * Extracted from main.ts so that helmet.e2e-spec can import this function without
 * triggering the module-level bootstrap() call in main.ts (which would race on
 * port 3001 — TS-token-svc-F1).
 */
export function applySecurityMiddleware(app: INestApplication): void {
  app.use(
    '/docs',
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
}
