import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCreditGrantDTO } from './create-credit-grant.dto.js';

async function errorsFor(obj: Record<string, unknown>) {
  const dto = plainToInstance(CreateCreditGrantDTO, obj);
  return validate(dto);
}

const VALID_PAYLOAD = {
  amountCredits: '500',
  reason: 'Support case #4821 — customer overcharged, manual restitution.',
  idempotencyKey: 'ops-grant:4821',
  actorUserId: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
};

describe('CreateCreditGrantDTO — FLUX-UX-3 C2 (T5)', () => {
  it('accepts a valid positive-amount payload', async () => {
    const errors = await errorsFor(VALID_PAYLOAD);
    expect(errors).toHaveLength(0);
  });

  it('accepts a valid negative-amount (clawback) payload — the DTO permits the sign; the service enforces the floor', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: '-200' });
    expect(errors).toHaveLength(0);
  });

  it('rejects a missing reason', async () => {
    const { reason: _omit, ...without } = VALID_PAYLOAD;
    const errors = await errorsFor(without);
    expect(errors.some((e) => e.property === 'reason')).toBe(true);
  });

  it('rejects an empty-string reason', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, reason: '' });
    expect(errors.some((e) => e.property === 'reason')).toBe(true);
  });

  it('rejects a missing idempotencyKey', async () => {
    const { idempotencyKey: _omit, ...without } = VALID_PAYLOAD;
    const errors = await errorsFor(without);
    expect(errors.some((e) => e.property === 'idempotencyKey')).toBe(true);
  });

  it('rejects an empty-string idempotencyKey', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, idempotencyKey: '' });
    expect(errors.some((e) => e.property === 'idempotencyKey')).toBe(true);
  });

  it('rejects "1.5" (decimal) as amountCredits', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: '1.5' });
    expect(errors.some((e) => e.property === 'amountCredits')).toBe(true);
  });

  it('rejects "abc" as amountCredits', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: 'abc' });
    expect(errors.some((e) => e.property === 'amountCredits')).toBe(true);
  });

  it('rejects "+300" (explicit positive symbol) as amountCredits', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: '+300' });
    expect(errors.some((e) => e.property === 'amountCredits')).toBe(true);
  });

  it('rejects a missing actorUserId', async () => {
    const { actorUserId: _omit, ...without } = VALID_PAYLOAD;
    const errors = await errorsFor(without);
    expect(errors.some((e) => e.property === 'actorUserId')).toBe(true);
  });

  it('rejects a non-UUID actorUserId', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, actorUserId: 'not-a-uuid' });
    expect(errors.some((e) => e.property === 'actorUserId')).toBe(true);
  });
});
