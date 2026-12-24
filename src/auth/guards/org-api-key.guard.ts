import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { ApiKeyService } from '../services/api-key.service.js';

@Injectable()
export class OrgApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<
      Request & {
        orgId?: string;
        apiKeyId?: string;
        apiKey?: { id: string; scope: 'org' | 'admin' };
      }
    >();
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
