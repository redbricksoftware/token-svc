import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateWebhooksDto } from './update-webhooks.dto.js';

async function errorsFor(obj: Record<string, unknown>) {
  const dto = plainToInstance(UpdateWebhooksDto, obj);
  return validate(dto);
}

describe('UpdateWebhooksDto — webhook URL validation', () => {
  it('rejects a URL with no TLD', async () => {
    const errors = await errorsFor({ alertWebhookUrl: 'https://x' });
    expect(errors.some((e) => e.property === 'alertWebhookUrl')).toBe(true);
  });

  it('rejects a non-https scheme', async () => {
    const errors = await errorsFor({ alertWebhookUrl: 'ftp://host.example.com/h' });
    expect(errors.some((e) => e.property === 'alertWebhookUrl')).toBe(true);
  });

  it('rejects http (non-https) scheme', async () => {
    const errors = await errorsFor({ billingWebhookUrl: 'http://host.example.com/h' });
    expect(errors.some((e) => e.property === 'billingWebhookUrl')).toBe(true);
  });

  it('rejects private/IMDS IP https URLs at the DTO layer via @IsPublicUrl()', async () => {
    const privateErrs = await errorsFor({ alertWebhookUrl: 'https://10.0.0.1/h' });
    expect(privateErrs.some((e) => e.property === 'alertWebhookUrl')).toBe(true);

    const imdsErrs = await errorsFor({ billingWebhookUrl: 'https://169.254.169.254/latest' });
    expect(imdsErrs.some((e) => e.property === 'billingWebhookUrl')).toBe(true);
  });

  it('accepts a well-formed https URL', async () => {
    const errors = await errorsFor({ alertWebhookUrl: 'https://hook.example.com/alert' });
    expect(errors.some((e) => e.property === 'alertWebhookUrl')).toBe(false);
  });
});

describe('UpdateWebhooksDto — webhook secret length validation (BOC-11)', () => {
  const SHORT_SECRET = 'tooshort'; // < 16 chars
  const VALID_SECRET = 'a'.repeat(16); // exactly 16 chars — minimum
  const LONG_VALID = 'b'.repeat(256); // exactly 256 chars — maximum
  const TOO_LONG = 'c'.repeat(257); // > 256 chars

  it('rejects alertWebhookSecret shorter than 16 characters', async () => {
    const errors = await errorsFor({ alertWebhookSecret: SHORT_SECRET });
    expect(errors.some((e) => e.property === 'alertWebhookSecret')).toBe(true);
  });

  it('accepts alertWebhookSecret of exactly 16 characters', async () => {
    const errors = await errorsFor({ alertWebhookSecret: VALID_SECRET });
    expect(errors.some((e) => e.property === 'alertWebhookSecret')).toBe(false);
  });

  it('accepts alertWebhookSecret of exactly 256 characters', async () => {
    const errors = await errorsFor({ alertWebhookSecret: LONG_VALID });
    expect(errors.some((e) => e.property === 'alertWebhookSecret')).toBe(false);
  });

  it('rejects alertWebhookSecret longer than 256 characters', async () => {
    const errors = await errorsFor({ alertWebhookSecret: TOO_LONG });
    expect(errors.some((e) => e.property === 'alertWebhookSecret')).toBe(true);
  });

  it('rejects billingWebhookSecret shorter than 16 characters', async () => {
    const errors = await errorsFor({ billingWebhookSecret: SHORT_SECRET });
    expect(errors.some((e) => e.property === 'billingWebhookSecret')).toBe(true);
  });

  it('accepts billingWebhookSecret of exactly 16 characters', async () => {
    const errors = await errorsFor({ billingWebhookSecret: VALID_SECRET });
    expect(errors.some((e) => e.property === 'billingWebhookSecret')).toBe(false);
  });

  it('accepts null alertWebhookSecret (clearing a secret)', async () => {
    const errors = await errorsFor({ alertWebhookSecret: null });
    expect(errors.some((e) => e.property === 'alertWebhookSecret')).toBe(false);
  });

  it('accepts null billingWebhookSecret (clearing a secret)', async () => {
    const errors = await errorsFor({ billingWebhookSecret: null });
    expect(errors.some((e) => e.property === 'billingWebhookSecret')).toBe(false);
  });
});

describe('UpdateWebhooksDto — emailRecipients per-element length (shared-dto-10-parallel)', () => {
  // Build long-but-valid emails (short local part + multi-label domain) so the
  // 254-char case still passes @IsEmail; a 242-char *local* part would fail
  // @IsEmail's 64-char local-part cap before @MaxLength ever ran.
  const emailOfLength = (totalLen: number): string => {
    const local = 'ops@';
    const tld = '.com';
    let domain = '';
    let remaining = totalLen - local.length - tld.length;
    while (remaining > 0) {
      if (domain.length > 0) {
        domain += '.';
        remaining -= 1;
        if (remaining <= 0) break;
      }
      const chunk = Math.min(63, remaining);
      domain += 'a'.repeat(chunk);
      remaining -= chunk;
    }
    return local + domain + tld;
  };
  const EMAIL_254 = emailOfLength(254); // exactly 254 chars (RFC-5321 max) — valid email
  const EMAIL_255 = emailOfLength(255); // exactly 255 chars — one over @MaxLength(254)

  it('accepts an array of valid <=254-char emails', async () => {
    const errors = await errorsFor({ emailRecipients: ['ops@example.com', EMAIL_254] });
    expect(errors.some((e) => e.property === 'emailRecipients')).toBe(false);
  });

  it('rejects an array containing a 255-char email via the maxLength constraint', async () => {
    const errors = await errorsFor({ emailRecipients: ['ops@example.com', EMAIL_255] });
    const recipientErr = errors.find((e) => e.property === 'emailRecipients');
    expect(recipientErr).toBeDefined();
    expect(recipientErr?.constraints).toHaveProperty('maxLength');
  });
});
