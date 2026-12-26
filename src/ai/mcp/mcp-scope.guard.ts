import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { McpExecutionContext } from '@nestjs/mcp';
import { McpAuthService } from './mcp-auth.service.js';
import {
  attachPrincipalToRequest,
  isPrincipalAuthorizedForScopes,
  MCP_REQUIRED_SCOPES_KEY,
  TOOL_SCOPE_REGISTRY,
  type McpPrincipal,
  type McpRequestLike,
  type TokenMcpScope,
} from './mcp-auth.types.js';

@Injectable()
export class McpScopeGuard implements CanActivate {
  constructor(
    private readonly authService: McpAuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const type = ctx.getType<string>();

    if (type === 'mcp') {
      const mcpCtx = McpExecutionContext.create(ctx);
      const req = (mcpCtx.getRequest<McpRequestLike>() ?? { headers: {} }) as McpRequestLike;
      const toolName = mcpCtx.getName();

      let principal: McpPrincipal | null =
        (mcpCtx.getAuthInfo()?.extra?.principal as McpPrincipal | undefined) ?? req.mcpPrincipal ?? null;

      if (principal) {
        attachPrincipalToRequest(req, principal);
      } else {
        principal = await this.authService.authenticateRequest(req);
      }

      if (!principal) {
        throw new UnauthorizedException('MCP authentication required');
      }

      const metadataScopes = this.reflector.getAllAndOverride<readonly TokenMcpScope[] | undefined>(
        MCP_REQUIRED_SCOPES_KEY,
        [ctx.getHandler(), ctx.getClass()],
      );
      const requiredScopes = metadataScopes && metadataScopes.length > 0
        ? metadataScopes
        : toolName
          ? TOOL_SCOPE_REGISTRY.get(toolName)
          : undefined;

      if (!requiredScopes || requiredScopes.length === 0) {
        throw new ForbiddenException(`MCP tool '${toolName ?? 'unknown'}' has no registered scope policy`);
      }

      if (requiredScopes.includes('token:org:read') && !principal.orgId) {
        throw new UnauthorizedException('Org-scoped MCP caller requires orgId');
      }

      if (!isPrincipalAuthorizedForScopes(principal, requiredScopes)) {
        throw new ForbiddenException(`Insufficient MCP scopes for tool '${toolName ?? 'unknown'}'`);
      }

      return true;
    }

    // HTTP context guard (used when native OAuth McpAuthGate is NOT enabled).
    const req = ctx.switchToHttp().getRequest<McpRequestLike>();
    const principal = await this.authService.authenticateRequest(req);
    if (!principal) {
      throw new UnauthorizedException('MCP authentication required');
    }
    return true;
  }
}
