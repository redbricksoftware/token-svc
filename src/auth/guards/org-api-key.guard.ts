import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ApiKeyService } from '../services/api-key.service.js';
import { resolveNonHttpCaller, type RequestWithApiAuth } from './auth-context.helper.js';

@Injectable()
export class OrgApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const type = ctx.getType<string>();
    if (type === 'ai' || type === 'mcp') {
      const caller = resolveNonHttpCaller(ctx);
      if (!caller || caller.scope !== 'org' || !caller.orgId) {
        throw new UnauthorizedException('Org scope with orgId required');
      }
      return true;
    }

    const req = ctx.switchToHttp().getRequest<RequestWithApiAuth>();
    const header = req.header('authorization') ?? '';
    const match = /^Bearer\s+(tok_live_\S+)$/.exec(header);
    if (!match) throw new UnauthorizedException('Missing or malformed Authorization header');
    const record = await this.apiKeys.verify(match[1]);
    if (!record || record.scope !== 'org' || !record.orgId) throw new UnauthorizedException('Invalid API key');
    req.orgId = record.orgId;
    req.apiKeyId = record.id;
    req.apiKey = { id: record.id, scope: record.scope };
    return true;
  }
}
