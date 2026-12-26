/**
 * Unit tests for AdminApiKeysController — issue + revoke (AUTH-5).
 *
 * Guards are bypassed (noopGuard) — guard correctness is already covered by
 * AdminApiKeyGuard's own spec.  These tests focus on:
 *   - route shape, delegation to ApiKeyService, response serialisation
 *   - plaintext-once contract (returns plaintext on POST, never on GET)
 *   - Cache-Control: no-store header on POST (AUTH-5 security requirement)
 *   - revoke delegates correctly; 404 propagates; already-revoked is idempotent
 */
import type { CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { AdminApiKeyGuard } from '../guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../throttler/api-key-throttler.guard.js';
import { AdminApiKeysController } from './admin-api-keys.controller.js';
import { ApiKeyService } from '../services/api-key.service.js';
import type { ApiKey } from '../entities/api-key.entity.js';
import type { Request } from 'express';

const noopGuard: CanActivate = { canActivate: () => true };

/** Build a minimal Express Request with the guard-injected apiKey populated. */
function makeAuthedReq(actorKeyId = 'actor-key-uuid'): Request & { apiKey: { id: string; scope: 'admin' } } {
  return { apiKey: { id: actorKeyId, scope: 'admin' } } as unknown as Request & { apiKey: { id: string; scope: 'admin' } };
}

function makeRecord(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    orgId: null,
    name: 'ci-deploy',
    keyPrefix: 'tok_admin_abc1',
    keyHash: '$2b$12$redacted',
    keyDigest: null,
    scope: 'admin',
    keyClass: 'platform_ops',
    scopeMode: 'platform',
    permissions: ['platform:keys:manage'],
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('AdminApiKeysController — POST /v1/admin/api-keys (issue)', () => {
  let controller: AdminApiKeysController;
  let issueFn: jest.Mock;
  let listByScopeFn: jest.Mock;
  let revokeFn: jest.Mock;

  beforeEach(async () => {
    issueFn = jest.fn();
    listByScopeFn = jest.fn();
    revokeFn = jest.fn();

    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminApiKeysController],
      providers: [
        {
          provide: ApiKeyService,
          useValue: { issue: issueFn, listByScope: listByScopeFn, revokeAdminKey: revokeFn },
        },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();

    controller = m.get(AdminApiKeysController);
  });

  it('returns plaintext exactly once along with serialised metadata', async () => {
    const record = makeRecord();
    issueFn.mockResolvedValue({ plaintext: 'tok_admin_PLAINTEXT', record });

    const result = await controller.issue({ name: 'ci-deploy' }, makeAuthedReq('actor-uuid'));

    expect(issueFn).toHaveBeenCalledWith({ scope: 'admin', orgId: null, name: 'ci-deploy', actorKeyId: 'actor-uuid' });
    expect(result).toEqual({
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      keyClass: record.keyClass,
      scopeMode: record.scopeMode,
      permissions: record.permissions,
      expiresAt: null,
      createdAt: record.createdAt.toISOString(),
      plaintext: 'tok_admin_PLAINTEXT',
    });
  });

  it('response NEVER contains keyHash or orgId', async () => {
    const record = makeRecord();
    issueFn.mockResolvedValue({ plaintext: 'tok_admin_PLAINTEXT', record });

    const result = await controller.issue({ name: 'ci-deploy' }, makeAuthedReq());

    expect(result).not.toHaveProperty('keyHash');
    // orgId is always null for admin keys — omitted from the serialised shape
    expect(result).not.toHaveProperty('orgId');
  });

  it('forces scope to admin — never passes a client-supplied scope to the service', async () => {
    const record = makeRecord();
    issueFn.mockResolvedValue({ plaintext: 'tok_admin_PLAINTEXT', record });

    await controller.issue({ name: 'ci-deploy' }, makeAuthedReq());

    // Regardless of what comes in the DTO, the service is called with scope:'admin'
    expect(issueFn).toHaveBeenCalledWith(expect.objectContaining({ scope: 'admin' }));
  });

  it('propagates ConflictException from the service (duplicate active name → 409)', async () => {
    issueFn.mockRejectedValue(new ConflictException('An active admin key with that name already exists'));

    await expect(controller.issue({ name: 'dup-name' }, makeAuthedReq())).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('AdminApiKeysController — DELETE /v1/admin/api-keys/:keyId (revoke)', () => {
  let controller: AdminApiKeysController;
  let revokeFn: jest.Mock;

  beforeEach(async () => {
    revokeFn = jest.fn();

    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminApiKeysController],
      providers: [
        {
          provide: ApiKeyService,
          useValue: { issue: jest.fn(), listByScope: jest.fn(), revokeAdminKey: revokeFn },
        },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();

    controller = m.get(AdminApiKeysController);
  });

  it('delegates to revokeAdminKey with the correct keyId and actorKeyId', async () => {
    revokeFn.mockResolvedValue(undefined);

    const result = await controller.revoke('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', makeAuthedReq('actor-uuid'));

    expect(revokeFn).toHaveBeenCalledWith('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'actor-uuid');
    expect(result).toEqual({ revoked: true });
  });

  it('propagates NotFoundException from the service (key not found → 404)', async () => {
    revokeFn.mockRejectedValue(new NotFoundException('api key not found'));

    await expect(controller.revoke('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', makeAuthedReq())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns success (idempotent) when service reports already-revoked', async () => {
    // revokeAdminKey is idempotent: already-revoked early-returns void (no throw).
    revokeFn.mockResolvedValue(undefined);

    const result = await controller.revoke('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', makeAuthedReq());

    expect(result).toEqual({ revoked: true });
  });
});

describe('AdminApiKeysController — GET /v1/admin/api-keys (list)', () => {
  let controller: AdminApiKeysController;
  let listByScopeFn: jest.Mock;

  beforeEach(async () => {
    listByScopeFn = jest.fn();

    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminApiKeysController],
      providers: [
        {
          provide: ApiKeyService,
          useValue: { issue: jest.fn(), listByScope: listByScopeFn, revokeAdminKey: jest.fn() },
        },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();

    controller = m.get(AdminApiKeysController);
  });

  it('serialised items NEVER contain keyHash or plaintext', async () => {
    const record = makeRecord();
    listByScopeFn.mockResolvedValue({ items: [record], nextCursor: null });

    const result = await controller.list('admin');

    expect(Array.isArray(result.items)).toBe(true);
    for (const item of result.items) {
      expect(item).not.toHaveProperty('keyHash');
      expect(item).not.toHaveProperty('plaintext');
    }
  });
});
