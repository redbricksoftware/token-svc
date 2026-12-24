import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ReserveCreditDto } from './reserve-credit.dto.js';

/**
 * `@IsNumberString({ no_symbols: true })` accepts '0', so on its own it let a
 * zero-sized hold through to the service — a row that reserves nothing while
 * consuming the (org, idempotencyKey) slot, which turns the caller's real retry
 * under that key into an IDEMPOTENCY_MISMATCH and unheld spend.
 *
 * The service boundary refuses zero too (parseReserveAmountMicro); this pins the
 * HTTP layer so the caller gets a validation 400 naming the field rather than a
 * generic service exception.
 */
describe('ReserveCreditDto', () => {
  const errorsFor = (amountCreditsMicro: unknown) =>
    validateSync(plainToInstance(ReserveCreditDto, { amountCreditsMicro }), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  it.each([
    ['zero', '0'],
    ['padded zero', '000'],
    ['negative', '-1'],
    ['fractional', '1.5'],
    ['non-numeric', 'abc'],
    ['empty', ''],
  ])('rejects %s', (_label, raw) => {
    const errors = errorsFor(raw);
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('amountCreditsMicro');
  });

  it.each([
    ['one micro-credit', '1'],
    ['one credit', '1000000'],
    ['zero-padded positive', '0001'],
    ['beyond Number.MAX_SAFE_INTEGER', '9007199254740993000000'],
  ])('accepts %s', (_label, raw) => {
    // Negative control for the block above: the rule is "reject zero and
    // malformed", not "reject anything unusual".
    expect(errorsFor(raw)).toEqual([]);
  });
});
