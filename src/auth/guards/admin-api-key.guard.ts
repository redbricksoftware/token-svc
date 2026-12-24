import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { ApiKeyService } from '../services/api-key.service.js';

@Injectable()
export class AdminApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<
      Request & {
        apiKeyId?: string;
        apiKey?: { id: string; scope: 'org' | 'admin' };
      }
    >();
    const key = req.header('x-admin-key');
    if (!key) throw new UnauthorizedException('Missing X-Admin-Key header');
    const record = await this.apiKeys.verify(key);
    if (!record || record.scope !== 'admin') throw new UnauthorizedException('Invalid admin key');
    req.apiKeyId = record.id;
    req.apiKey = { id: record.id, scope: record.scope };
    return true;
  }
}
