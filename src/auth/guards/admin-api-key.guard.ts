import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { McpExecutionContext } from '@nestjs/mcp';
import {
  isPrincipalAuthorizedForScopes,
  TOOL_SCOPE_REGISTRY,
  type McpPrincipal,
} from '../../ai/mcp/mcp-auth.types.js';
import { ApiKeyService } from '../services/api-key.service.js';
import { resolveNonHttpCaller, type RequestWithApiAuth } from './auth-context.helper.js';

@Injectable()
export class AdminApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const type = ctx.getType<string>();
    if (type === 'ai' || type === 'mcp') {
      const caller = resolveNonHttpCaller(ctx);
      if (!caller || caller.scope !== 'admin') {
        throw new UnauthorizedException('Admin scope required');
      }
      if (type === 'mcp') {
        const mcpCtx = McpExecutionContext.create(ctx);
        const toolName = mcpCtx.getName();
        const req = mcpCtx.getRequest<RequestWithApiAuth>();
        const principal = (mcpCtx.getAuthInfo()?.extra?.principal as McpPrincipal | undefined) ?? req?.mcpPrincipal;
        if (principal) {
          const requiredScopes = toolName ? TOOL_SCOPE_REGISTRY.get(toolName) : undefined;
          if (!requiredScopes || requiredScopes.length === 0) {
            throw new ForbiddenException(`MCP tool '${toolName ?? 'unknown'}' has no registered scope policy`);
          }
          if (!isPrincipalAuthorizedForScopes(principal, requiredScopes)) {
            throw new ForbiddenException(`Insufficient MCP scopes for tool '${toolName ?? 'unknown'}'`);
          }
        }
      }
      return true;
    }

    const req = ctx.switchToHttp().getRequest<RequestWithApiAuth>();
    const key = req.header('x-admin-key')?.trim();
    if (!key) throw new UnauthorizedException('Missing X-Admin-Key header');
    const record = await this.apiKeys.verify(key);
    if (!record || record.scope !== 'admin') throw new UnauthorizedException('Invalid admin key');
    req.apiKeyId = record.id;
    req.apiKey = {
      id: record.id,
      scope: record.scope,
      keyClass: record.keyClass,
      scopeMode: record.scopeMode,
      permissions: record.permissions,
    };
    return true;
  }
}
