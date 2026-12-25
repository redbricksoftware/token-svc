import type { ExecutionContext } from '@nestjs/common';
import { AiExecutionContext } from '@nestjs/ai';
import { McpExecutionContext } from '@nestjs/mcp';
import type { Request } from 'express';

export interface AuthApiKeyInfo {
  id: string;
  scope: 'org' | 'admin';
}

export interface RequestWithApiAuth extends Request {
  orgId?: string;
  apiKeyId?: string;
  apiKey?: AuthApiKeyInfo;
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
    const req = McpExecutionContext.create(ctx).getRequest<RequestWithApiAuth>();
    if (!req?.apiKey) return null;
    if (req.apiKey.scope === 'admin') {
      return { scope: 'admin', apiKeyId: req.apiKeyId ?? req.apiKey.id };
    }
    if (req.apiKey.scope === 'org' && typeof req.orgId === 'string' && req.orgId.length > 0) {
      return { scope: 'org', orgId: req.orgId, apiKeyId: req.apiKeyId ?? req.apiKey.id };
    }
    return null;
  }

  return null;
}
