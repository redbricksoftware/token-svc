import type { ExecutionContext } from '@nestjs/common';
import { AiExecutionContext } from '@nestjs/ai';
import { McpExecutionContext } from '@nestjs/mcp';
import type { Request } from 'express';
import { attachPrincipalToRequest, type McpPrincipal, type McpRequestLike } from '../../ai/mcp/mcp-auth.types.js';

export interface AuthApiKeyInfo {
  id: string;
  scope: 'org' | 'admin';
  keyClass?: 'org_runtime' | 'org_admin' | 'platform_ops';
  scopeMode?: 'single_org' | 'org_subtree' | 'platform';
  permissions?: string[];
}

export interface RequestWithApiAuth extends Request {
  orgId?: string;
  apiKeyId?: string;
  apiKey?: AuthApiKeyInfo;
  mcpPrincipal?: McpPrincipal;
}

export interface AiCallerUser {
  scope?: 'org' | 'admin';
  orgId?: string;
  apiKeyId?: string;
}

export interface ResolvedNonHttpCaller {
  scope: 'org' | 'admin';
  orgId?: string;
  apiKeyId?: string;
}

/**
 * Extracts verified caller auth identity when a guard runs inside a NestJS
 * `@AgentFunction()` (`'ai'`) or `@nestjs/mcp` `@Tool()` (`'mcp'`) context.
 * Returns `null` if the caller has no verified auth context (fail-closed).
 */
export function resolveNonHttpCaller(ctx: ExecutionContext): ResolvedNonHttpCaller | null {
  const type = ctx.getType<string>();

  if (type === 'ai') {
    const callCtx = AiExecutionContext.create(ctx).getContext<RequestWithApiAuth, AiCallerUser>();
    if (!callCtx) return null;
    const req = callCtx.request;
    const user = callCtx.user;
    const scopes = callCtx.scopes;

    const scope = user?.scope ?? req?.apiKey?.scope;
    const orgId = user?.orgId ?? req?.orgId;
    const apiKeyId = user?.apiKeyId ?? req?.apiKeyId ?? req?.apiKey?.id;

    if (scope === 'admin') {
      if (scopes && !scopes.includes('admin')) return null;
      return { scope: 'admin', apiKeyId };
    }
    if (scope === 'org' && typeof orgId === 'string' && orgId.length > 0) {
      if (scopes && !scopes.includes('org')) return null;
      return { scope: 'org', orgId, apiKeyId };
    }
    return null;
  }

  if (type === 'mcp') {
    const mcpCtx = McpExecutionContext.create(ctx);
    const req = mcpCtx.getRequest<RequestWithApiAuth>();
    const authInfoPrincipal = mcpCtx.getAuthInfo()?.extra?.principal as McpPrincipal | undefined;
    const principal = authInfoPrincipal ?? req?.mcpPrincipal;
    if (principal && req) {
      attachPrincipalToRequest(req as unknown as McpRequestLike, principal);
    }
    if (req?.apiKey) {
      if (req.apiKey.scope === 'admin') {
        return { scope: 'admin', apiKeyId: req.apiKeyId ?? req.apiKey.id };
      }
      if (req.apiKey.scope === 'org' && typeof req.orgId === 'string' && req.orgId.length > 0) {
        return { scope: 'org', orgId: req.orgId, apiKeyId: req.apiKeyId ?? req.apiKey.id };
      }
    }
    return null;
  }

  return null;
}
