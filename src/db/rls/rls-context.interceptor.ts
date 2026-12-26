import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { resolveNonHttpCaller, type RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { runWithRlsPrincipal, type RlsPrincipal } from './rls-context.js';

function resolvePrincipalFromContext(ctx: ExecutionContext): RlsPrincipal {
  const type = ctx.getType<string>();

  if (type === 'ai' || type === 'mcp') {
    const caller = resolveNonHttpCaller(ctx);
    if (!caller) return { scope: 'none' };
    if (caller.scope === 'admin') return { scope: 'admin' };
    if (caller.scope === 'org' && caller.orgId) {
      return { scope: 'org', orgId: caller.orgId };
    }
    return { scope: 'none' };
  }

  if (type === 'http') {
    const req = ctx.switchToHttp().getRequest<RequestWithApiAuth>();
    if (!req?.apiKey) return { scope: 'none' };
    if (req.apiKey.scope === 'admin') return { scope: 'admin' };
    if (req.apiKey.scope === 'org' && req.orgId) {
      return req.apiKey.scopeMode === 'org_subtree'
        ? { scope: 'org_subtree', orgId: req.orgId }
        : { scope: 'org', orgId: req.orgId };
    }
  }

  return { scope: 'none' };
}

/**
 * Global NestJS interceptor that binds the verified caller's RLS principal into
 * AsyncLocalStorage for the lifetime of the handler Observable subscription
 * (preserving tenant context across all async/await DB calls inside HTTP, AI, and MCP handlers).
 */
@Injectable()
export class RlsContextInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const principal = resolvePrincipalFromContext(ctx);
    return new Observable((subscriber) => {
      let innerSub: { unsubscribe: () => void } | undefined;
      runWithRlsPrincipal(principal, () => {
        innerSub = next.handle().subscribe({
          next: (val) => subscriber.next(val),
          error: (err) => subscriber.error(err),
          complete: () => subscriber.complete(),
        });
      });
      return () => {
        innerSub?.unsubscribe();
      };
    });
  }
}
