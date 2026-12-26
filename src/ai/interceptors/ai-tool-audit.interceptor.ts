import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { AiExecutionContext } from '@nestjs/ai';
import { McpExecutionContext } from '@nestjs/mcp';
import { map, Observable, tap } from 'rxjs';
import { resolveNonHttpCaller } from '../../auth/guards/auth-context.helper.js';
import type { McpRequestLike } from '../mcp/mcp-auth.types.js';
import { redactSecretString, sanitizeMcpOutput } from '../mcp/mcp-output-sanitizer.js';

/**
 * Structured audit logging interceptor for `@AgentFunction()` and `@nestjs/mcp`
 * `@Tool()` handlers. Records tool name, transport type, caller scope, org/key
 * identifier, duration, and failure status without ever logging tool inputs,
 * API keys, or sensitive payloads. For MCP calls, outputs and error messages
 * are passed through `sanitizeMcpOutput` / `redactSecretString`.
 */
@Injectable()
export class AiToolAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AiToolAuditInterceptor.name);

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const type = context.getType<string>();
    const startedAt = Date.now();
    const caller = resolveNonHttpCaller(context);

    if (type === 'mcp') {
      const mcpCtx = McpExecutionContext.create(context);
      const req = mcpCtx.getRequest<McpRequestLike>();
      const principal = (mcpCtx.getAuthInfo()?.extra?.principal as McpRequestLike['mcpPrincipal'] | undefined) ?? req?.mcpPrincipal;
      const toolName = mcpCtx.getName() ?? context.getHandler().name;
      const rawInput = context.getArgByIndex<unknown>(0);
      const dryRun =
        rawInput !== null &&
        typeof rawInput === 'object' &&
        (rawInput as Record<string, unknown>).dryRun === true;

      const mcpMeta = {
        transport: 'mcp',
        tool: toolName,
        actorId: principal?.actorId ?? null,
        authMode: principal?.authMode ?? null,
        role: principal?.role ?? null,
        scope: caller?.scope ?? (principal ? [...principal.scopes].join(' ') : 'unknown'),
        orgId: principal?.orgId ?? caller?.orgId ?? null,
        apiKeyId: principal?.apiKeyId ?? caller?.apiKeyId ?? null,
        dryRun,
      };

      return next.handle().pipe(
        map((val) => sanitizeMcpOutput(val)),
        tap({
          next: () => {
            this.logger.log({ ...mcpMeta, ok: true, durationMs: Date.now() - startedAt }, 'mcp.tool.call');
          },
          error: (err: unknown) => {
            const rawMessage = err instanceof Error ? err.message : String(err);
            const message = redactSecretString(rawMessage);
            this.logger.warn(
              { ...mcpMeta, ok: false, durationMs: Date.now() - startedAt, error: message },
              'mcp.tool.call',
            );
          },
        }),
      );
    }

    const toolName =
      type === 'ai'
        ? (AiExecutionContext.create(context).getName() ?? context.getHandler().name)
        : context.getHandler().name;

    const meta = {
      transport: type,
      tool: toolName,
      scope: caller?.scope ?? 'unknown',
      orgId: caller?.orgId ?? null,
      apiKeyId: caller?.apiKeyId ?? null,
    };

    return next.handle().pipe(
      tap({
        next: () => {
          this.logger.log({ ...meta, ok: true, durationMs: Date.now() - startedAt }, 'ai.tool.call');
        },
        error: (err: unknown) => {
          const message = redactSecretString(err instanceof Error ? err.message : String(err));
          this.logger.warn({ ...meta, ok: false, durationMs: Date.now() - startedAt, error: message }, 'ai.tool.call');
        },
      }),
    );
  }
}
