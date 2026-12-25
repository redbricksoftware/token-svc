import { createParamDecorator, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { resolveNonHttpCaller, type ResolvedNonHttpCaller } from '../../auth/guards/auth-context.helper.js';

/**
 * Extracts the verified caller identity (`scope`, `orgId`, `apiKeyId`) from
 * an `@AgentFunction()` (`'ai'`) or `@Tool()` (`'mcp'`) execution context.
 * Fails closed with `UnauthorizedException` if no verified auth context exists.
 */
export const AiCallerInfo = createParamDecorator((_data: unknown, ctx: ExecutionContext): ResolvedNonHttpCaller => {
  const caller = resolveNonHttpCaller(ctx);
  if (!caller) {
    throw new UnauthorizedException('Authenticated AI/MCP caller context required');
  }
  return caller;
});

/**
 * Extracts the hard-pinned `orgId` from a verified org-scoped `'ai'`/`'mcp'`
 * caller. Tool handlers must use this instead of accepting an `orgId` argument
 * from the model.
 */
export const CallerOrgId = createParamDecorator((_data: unknown, ctx: ExecutionContext): string => {
  const caller = resolveNonHttpCaller(ctx);
  if (!caller || caller.scope !== 'org' || !caller.orgId) {
    throw new UnauthorizedException('Org-scoped caller with orgId required');
  }
  return caller.orgId;
});
