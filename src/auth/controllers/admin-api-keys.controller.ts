import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Request } from 'express';
import { AdminApiKeyGuard } from '../guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../throttler/api-key-throttler.guard.js';
import { ApiKey } from '../entities/api-key.entity.js';
import { ApiKeyService } from '../services/api-key.service.js';
import { CreateAdminKeyDto } from '../dto/create-admin-key.dto.js';

// Shape injected by AdminApiKeyGuard onto the Express request after successful auth.
type AuthedRequest = Request & { apiKey?: { id: string; scope: 'org' | 'admin' } };

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

function serializeKey(k: ApiKey) {
  return {
    id: k.id,
    name: k.name,
    keyPrefix: k.keyPrefix,
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
    createdAt: k.createdAt.toISOString(),
  };
}

@ApiTags('admin · api-keys')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/api-keys')
export class AdminApiKeysController {
  constructor(private readonly svc: ApiKeyService) {}

  /**
   * List API keys filtered by scope.
   *
   * Response shape: `{ items, nextCursor }` — nextCursor is an opaque ISO
   * timestamp string. Pass it as the `cursor` query param to fetch the next
   * page. Omit cursor for the first page (AUTH-7).
   *
   * Wire-shape change: previously returned `{ items }` with no nextCursor.
   * Now always returns `{ items, nextCursor }` where nextCursor may be null.
   * UI consumers (token-svc-ui) must be updated to handle the new shape.
   */
  @Get()
  @ApiOperation({ summary: 'List API keys filtered by scope — paginated (no plaintext, no hash)' })
  @ApiQuery({ name: 'scope', required: false, enum: ['admin', 'org'] })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async list(@Query('scope') scope?: string, @Query('limit') limitRaw?: string, @Query('cursor') cursor?: string) {
    const s = (scope ?? 'admin').toLowerCase();
    if (s !== 'admin' && s !== 'org') {
      throw new BadRequestException(`scope must be 'admin' or 'org', got '${scope}'`);
    }
    const limit = limitRaw !== undefined ? Math.min(Math.max(1, parseInt(limitRaw, 10) || DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
    const { items, nextCursor } = await this.svc.listByScope(s, { limit, cursor });
    return { items: items.map(serializeKey), nextCursor };
  }

  /**
   * Issue a new admin-scoped API key.
   *
   * The plaintext key is returned **exactly once** in this response and is
   * never re-served by any subsequent GET endpoint.  Only the bcrypt hash and
   * the display prefix are persisted to the database.
   *
   * `Cache-Control: no-store` prevents any intermediary or browser cache from
   * storing the response that contains the plaintext (AUTH-5).
   *
   * Scope is forced server-side to 'admin' — the DTO has no scope field, and
   * the global ValidationPipe rejects unknown fields with 400.
   */
  @Post()
  @HttpCode(201)
  // The plaintext key is returned exactly once — must never be cached by a
  // proxy, CDN, or browser (AUTH-5).
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Issue a new admin API key — plaintext returned once, never re-served' })
  @ApiResponse({ status: 201, description: 'Key issued. Plaintext in response body — store it now.' })
  @ApiResponse({ status: 400, description: 'Validation error (name missing, too long, or contains control chars).' })
  @ApiResponse({ status: 401, description: 'Missing or invalid X-Admin-Key header.' })
  @ApiResponse({ status: 409, description: 'An active admin key with that name already exists.' })
  async issue(@Body() dto: CreateAdminKeyDto, @Req() req: AuthedRequest) {
    const actorKeyId = req.apiKey?.id;
    const { plaintext, record } = await this.svc.issue({ scope: 'admin', orgId: null, name: dto.name, actorKeyId });
    // Return plaintext ONCE alongside safe metadata; keyHash and orgId are intentionally excluded.
    return {
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      createdAt: record.createdAt.toISOString(),
      plaintext,
    };
  }

  /**
   * Revoke an admin-scoped API key by its UUID.
   *
   * Semantics (AUTH-5):
   *   - Key not found (or scope != 'admin') → 404 NotFoundException
   *   - Key already revoked → idempotent 200 `{ revoked: true }` (no error)
   *
   * Revocation is effective immediately: the next call to `verify()` filters
   * `revokedAt IS NULL`, so a revoked key will be rejected on the very next
   * request without any cache or propagation delay.
   *
   * An org-scoped key cannot be revoked via this admin-only route because
   * `revokeAdminKey` scopes the DB predicate to `scope='admin'`.
   */
  @Delete(':keyId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke an admin API key by ID (idempotent — already-revoked returns 200)' })
  @ApiResponse({ status: 200, description: 'Key revoked (or was already revoked).' })
  @ApiResponse({ status: 404, description: 'Key not found or not admin-scoped.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid X-Admin-Key header.' })
  @ApiResponse({ status: 409, description: 'Cannot revoke the last active admin key.' })
  async revoke(@Param('keyId', new ParseUUIDPipe()) keyId: string, @Req() req: AuthedRequest) {
    const actorKeyId = req.apiKey?.id;
    await this.svc.revokeAdminKey(keyId, actorKeyId);
    return { revoked: true };
  }
}
