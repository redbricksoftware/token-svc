import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ApiKeyService } from '../services/api-key.service.js';
import { resolveNonHttpCaller, type RequestWithApiAuth } from './auth-context.helper.js';

@Injectable()
export class OrgOrAdminApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const type = ctx.getType<string>();
    if (type === 'ai' || type === 'mcp') {
      const caller = resolveNonHttpCaller(ctx);
      if (!caller) {
        throw new UnauthorizedException('Authenticated org or admin scope required');
      }
      return true;
    }

    const req = ctx.switchToHttp().getRequest<RequestWithApiAuth>();

    const adminKey = req.header('x-admin-key')?.trim();
    if (adminKey) {
      const record = await this.apiKeys.verify(adminKey);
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

    const header = req.header('authorization') ?? '';
    const adminBearerMatch = /^Bearer\s+((?:tok_admin_|tok_ops_)\S+)$/.exec(header);
    if (adminBearerMatch) {
      const record = await this.apiKeys.verify(adminBearerMatch[1]);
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

    const match = /^Bearer\s+((?:tok_live_|tok_orgadmin_)\S+)$/.exec(header);
    if (match) {
      const record = await this.apiKeys.verify(match[1]);
      if (!record || record.scope !== 'org' || !record.orgId) throw new UnauthorizedException('Invalid API key');
      req.orgId = record.orgId;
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

    throw new UnauthorizedException('Missing X-Admin-Key or Authorization Bearer header');
  }
}
