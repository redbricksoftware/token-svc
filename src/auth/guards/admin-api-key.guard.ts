import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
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
      return true;
    }

    const req = ctx.switchToHttp().getRequest<RequestWithApiAuth>();
    const key = req.header('x-admin-key');
    if (!key) throw new UnauthorizedException('Missing X-Admin-Key header');
    const record = await this.apiKeys.verify(key);
    if (!record || record.scope !== 'admin') throw new UnauthorizedException('Invalid admin key');
    req.apiKeyId = record.id;
    req.apiKey = { id: record.id, scope: record.scope };
    return true;
  }
}
