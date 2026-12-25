import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { AiExecutionContext } from '@nestjs/ai';
import { McpExecutionContext } from '@nestjs/mcp';
import { Observable, tap } from 'rxjs';
import { resolveNonHttpCaller } from '../../auth/guards/auth-context.helper.js';

/**
 * Structured audit logging interceptor for `@AgentFunction()` and `@nestjs/mcp`
 * `@Tool()` handlers. Records tool name, transport type, caller scope, org/key
 * identifier, duration, and failure status without ever logging tool inputs,
 * API keys, or sensitive payloads.
 */
@Injectable()
export class AiToolAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AiToolAuditInterceptor.name);

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const type = context.getType<string>();
    const startedAt = Date.now();
    const caller = resolveNonHttpCaller(context);
    const toolName =
      type === 'ai'
        ? (AiExecutionContext.create(context).getName() ?? context.getHandler().name)
        : type === 'mcp'
          ? (McpExecutionContext.create(context).getName() ?? context.getHandler().name)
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
          const message = err instanceof Error ? err.message : String(err);
          this.logger.warn({ ...meta, ok: false, durationMs: Date.now() - startedAt, error: message }, 'ai.tool.call');
        },
      }),
    );
  }
}
