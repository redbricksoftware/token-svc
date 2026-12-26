import { Logger, type ExecutionContext } from '@nestjs/common';
import { jest } from '@jest/globals';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';

describe('AiToolAuditInterceptor', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sanitizes MCP output and reads principal from authInfo.extra', async () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const principal = {
      actorId: 'oauth-user-1',
      authMode: 'oauth' as const,
      role: 'viewer',
      scopes: new Set(['token:admin:read']),
    };
    const mcpObj = { request: { headers: {} }, authInfo: { extra: { principal } }, name: 'token_svc_list_orgs' };
    const ctx = {
      getType: () => 'mcp',
      getHandler: () => ({ name: 'token_svc_list_orgs' }),
      getArgByIndex: (i: number) => (i === 0 ? { dryRun: true } : mcpObj),
      getArgs: () => [{ dryRun: true }, mcpObj],
    } as unknown as ExecutionContext;

    const interceptor = new AiToolAuditInterceptor();
    const out = await lastValueFrom(
      interceptor.intercept(ctx, { handle: () => of({ api_key: 'sk_live_secret1234', safe: 'ok' }) }),
    );
    expect(out).toEqual({ api_key: '[REDACTED]', safe: 'ok' });
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: 'mcp',
        actorId: 'oauth-user-1',
        authMode: 'oauth',
        dryRun: true,
        ok: true,
      }),
      'mcp.tool.call',
    );
  });

  it('redacts secret patterns from errors logged on non-MCP ai path', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const aiObj = { request: { headers: {} }, user: { scope: 'admin' } };
    const ctx = {
      getType: () => 'ai',
      getHandler: () => ({ name: 'admin_org_deep_dive' }),
      getArgByIndex: (i: number) => (i === 0 ? {} : aiObj),
      getArgs: () => [{}, aiObj],
    } as unknown as ExecutionContext;

    const interceptor = new AiToolAuditInterceptor();
    await expect(
      lastValueFrom(
        interceptor.intercept(ctx, {
          handle: () => throwError(() => new Error('failed using tok_admin_supersecret and Bearer my.jwt.tok')),
        }),
      ),
    ).rejects.toThrow();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: 'ai',
        ok: false,
        error: 'failed using [REDACTED] and Bearer [REDACTED]',
      }),
      'ai.tool.call',
    );
  });
});
