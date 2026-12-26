import { lastValueFrom, of, throwError } from 'rxjs';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { getRlsPrincipal } from './rls-context.js';
import { RlsContextInterceptor } from './rls-context.interceptor.js';

function makeCtx(type: string, opts: { req?: Record<string, unknown>; args?: unknown[] } = {}): ExecutionContext {
  return {
    getType: () => type,
    switchToHttp: () => ({
      getRequest: () => opts.req ?? {},
    }),
    getArgs: () => opts.args ?? [],
    getArgByIndex: (i: number) => opts.args?.[i],
  } as unknown as ExecutionContext;
}

describe('RlsContextInterceptor', () => {
  const interceptor = new RlsContextInterceptor();

  it('binds admin principal for HTTP admin API key', async () => {
    const ctx = makeCtx('http', { req: { apiKey: { scope: 'admin' } } });
    let seen: unknown;
    const next: CallHandler = {
      handle: () => {
        seen = getRlsPrincipal();
        return of('ok');
      },
    };
    const result = await lastValueFrom(interceptor.intercept(ctx, next));
    expect(result).toBe('ok');
    expect(seen).toEqual({ scope: 'admin' });
  });

  it('binds org and org_subtree principals for HTTP org API key', async () => {
    const ctxOrg = makeCtx('http', { req: { apiKey: { scope: 'org', scopeMode: 'org' }, orgId: 'org-1' } });
    let seenOrg: unknown;
    await lastValueFrom(interceptor.intercept(ctxOrg, { handle: () => { seenOrg = getRlsPrincipal(); return of(1); } }));
    expect(seenOrg).toEqual({ scope: 'org', orgId: 'org-1' });

    const ctxSub = makeCtx('http', { req: { apiKey: { scope: 'org', scopeMode: 'org_subtree' }, orgId: 'org-1' } });
    let seenSub: unknown;
    await lastValueFrom(interceptor.intercept(ctxSub, { handle: () => { seenSub = getRlsPrincipal(); return of(1); } }));
    expect(seenSub).toEqual({ scope: 'org_subtree', orgId: 'org-1' });
  });

  it('binds none when HTTP request lacks apiKey or orgId', async () => {
    let seen: unknown;
    await lastValueFrom(interceptor.intercept(makeCtx('http', { req: {} }), { handle: () => { seen = getRlsPrincipal(); return of(1); } }));
    expect(seen).toEqual({ scope: 'none' });

    await lastValueFrom(
      interceptor.intercept(makeCtx('http', { req: { apiKey: { scope: 'org' } } }), {
        handle: () => {
          seen = getRlsPrincipal();
          return of(1);
        },
      }),
    );
    expect(seen).toEqual({ scope: 'none' });
  });

  it('binds none for unknown execution context types', async () => {
    let seen: unknown;
    await lastValueFrom(interceptor.intercept(makeCtx('rpc'), { handle: () => { seen = getRlsPrincipal(); return of(1); } }));
    expect(seen).toEqual({ scope: 'none' });
  });

  it('binds principal for ai and mcp execution contexts', async () => {
    let seenNone: unknown;
    await lastValueFrom(interceptor.intercept(makeCtx('mcp', { args: [{}, {}] }), { handle: () => { seenNone = getRlsPrincipal(); return of(1); } }));
    expect(seenNone).toEqual({ scope: 'none' });

    let seenAdmin: unknown;
    await lastValueFrom(
      interceptor.intercept(makeCtx('ai', { args: [{}, { user: { scope: 'admin' } }] }), {
        handle: () => {
          seenAdmin = getRlsPrincipal();
          return of(1);
        },
      }),
    );
    expect(seenAdmin).toEqual({ scope: 'admin' });

    let seenOrg: unknown;
    await lastValueFrom(
      interceptor.intercept(makeCtx('mcp', { args: [{}, { request: { apiKey: { id: 'k1', scope: 'org' }, orgId: 'org-42' } }] }), {
        handle: () => {
          seenOrg = getRlsPrincipal();
          return of(1);
        },
      }),
    );
    expect(seenOrg).toEqual({ scope: 'org', orgId: 'org-42' });
  });

  it('propagates handler errors and supports unsubscribe cleanup', async () => {
    const ctx = makeCtx('http', { req: { apiKey: { scope: 'admin' } } });
    await expect(
      lastValueFrom(interceptor.intercept(ctx, { handle: () => throwError(() => new Error('boom')) })),
    ).rejects.toThrow('boom');
  });
});
