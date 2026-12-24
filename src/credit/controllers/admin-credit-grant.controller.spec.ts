import { BadRequestException, CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { AdminCreditGrantController } from './admin-credit-grant.controller.js';
import { CreditGrantService } from '../services/credit-grant.service.js';
import type { CreditGrant } from '../entities/credit-grant.entity.js';

const noopGuard: CanActivate = { canActivate: () => true };
const ORG = '11111111-1111-1111-1111-111111111111';
const ACTOR = '22222222-2222-2222-2222-222222222222';

function grantRow(overrides: Partial<CreditGrant> = {}): CreditGrant {
  return {
    id: 'grant-1',
    orgId: ORG,
    source: CreditGrantSourceENUM.ADJUSTMENT,
    amountCredits: 500n,
    grantedAt: new Date('2026-08-02T00:00:00.000Z'),
    expiresAt: null,
    periodKey: null,
    metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: ACTOR, reason: 'seed' },
    idempotencyKey: 'ops-grant:1',
    createdAt: new Date('2026-08-02T00:00:00.000Z'),
    ...overrides,
  } as CreditGrant;
}

/**
 * FLUX-UX-3 C2 (T5) — the ops manual credit-grant endpoint. Unit-level: the
 * service itself (CreditGrantService) already owns the idempotent-INSERT and
 * clawback-floor logic and has its own dedicated spec (credit-grant.service.spec.ts) —
 * this file verifies the CONTROLLER's contract: it always passes source=ADJUSTMENT,
 * it shapes metadata as { kind: 'OPS_ADJUSTMENT', actorUserId, reason }, it
 * converts the wire amount string to bigint, and it does not swallow a service
 * rejection (the floor-at-zero guard's BadRequestException).
 */
describe('AdminCreditGrantController', () => {
  let controller: AdminCreditGrantController;
  let grant: jest.Mock;

  beforeEach(async () => {
    grant = jest.fn();
    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminCreditGrantController],
      providers: [{ provide: CreditGrantService, useValue: { grant } }],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = m.get(AdminCreditGrantController);
  });

  it('issues a positive grant: source=ADJUSTMENT, metadata.kind=OPS_ADJUSTMENT, amount converted to bigint', async () => {
    grant.mockResolvedValue(grantRow());

    const result = await controller.grant(ORG, { amountCredits: '500', reason: 'seed', idempotencyKey: 'ops-grant:1', actorUserId: ACTOR });

    expect(grant).toHaveBeenCalledWith({
      orgId: ORG,
      source: CreditGrantSourceENUM.ADJUSTMENT,
      amountCredits: 500n,
      idempotencyKey: 'ops-grant:1',
      metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: ACTOR, reason: 'seed' },
    });
    expect(result.id).toBe('grant-1');
    expect(result.amountCredits).toBe('500');
    expect(result.source).toBe(CreditGrantSourceENUM.ADJUSTMENT);
  });

  it('forwards a negative amount (clawback) unchanged — the floor-at-zero guard lives in the service, not here', async () => {
    grant.mockResolvedValue(grantRow({ amountCredits: -200n, id: 'grant-2', metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: ACTOR, reason: 'clawback' } }));

    const result = await controller.grant(ORG, { amountCredits: '-200', reason: 'clawback', idempotencyKey: 'ops-clawback:1', actorUserId: ACTOR });

    expect(grant).toHaveBeenCalledWith(expect.objectContaining({ amountCredits: -200n, source: CreditGrantSourceENUM.ADJUSTMENT }));
    expect(result.amountCredits).toBe('-200');
  });

  it('does not swallow the service floor-at-zero rejection — a clawback that would overdraw still throws', async () => {
    grant.mockRejectedValue(new BadRequestException('Clawback of 300 credits would take org below a zero balance (available: 100).'));

    await expect(controller.grant(ORG, { amountCredits: '-300', reason: 'clawback', idempotencyKey: 'ops-clawback:2', actorUserId: ACTOR })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('idempotency replay: the same (orgId, idempotencyKey) call returns the SAME grant row rather than a second one', async () => {
    // The service (real Postgres ON CONFLICT DO NOTHING) is what makes this true;
    // here we assert the controller does nothing that would defeat it — it always
    // delegates straight through to grant() with the caller's idempotencyKey intact,
    // and returns exactly what the service resolves.
    const row = grantRow();
    grant.mockResolvedValue(row);

    const dto = { amountCredits: '500', reason: 'seed', idempotencyKey: 'ops-grant:1', actorUserId: ACTOR };
    const first = await controller.grant(ORG, dto);
    const second = await controller.grant(ORG, dto);

    expect(first.id).toBe(second.id);
    expect(grant).toHaveBeenNthCalledWith(1, expect.objectContaining({ idempotencyKey: 'ops-grant:1' }));
    expect(grant).toHaveBeenNthCalledWith(2, expect.objectContaining({ idempotencyKey: 'ops-grant:1' }));
  });

  it('serializes bigint amountCredits, Date fields, and nullable expiresAt/periodKey/idempotencyKey to the wire DTO', async () => {
    grant.mockResolvedValue(grantRow({ expiresAt: new Date('2026-12-31T00:00:00.000Z'), periodKey: null, idempotencyKey: null }));

    const result = await controller.grant(ORG, { amountCredits: '500', reason: 'seed', idempotencyKey: 'ops-grant:1', actorUserId: ACTOR });

    expect(result.expiresAt).toBe('2026-12-31T00:00:00.000Z');
    expect(result.periodKey).toBeNull();
    expect(result.idempotencyKey).toBeNull();
    expect(result.grantedAt).toBe('2026-08-02T00:00:00.000Z');
    expect(result.createdAt).toBe('2026-08-02T00:00:00.000Z');
  });
});
