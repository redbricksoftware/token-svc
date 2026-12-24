import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateOrgDto } from './create-org.dto.js';

async function errorsFor(obj: Record<string, unknown>) {
  const dto = plainToInstance(CreateOrgDto, obj);
  return validate(dto);
}

describe('CreateOrgDto — emailRecipients per-element length (shared-dto-10-parallel)', () => {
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
    const errors = await errorsFor({ name: 'Acme', emailRecipients: ['ops@example.com', EMAIL_254] });
    expect(errors.some((e) => e.property === 'emailRecipients')).toBe(false);
  });

  it('rejects an array containing a 255-char email via the maxLength constraint', async () => {
    const errors = await errorsFor({ name: 'Acme', emailRecipients: ['ops@example.com', EMAIL_255] });
    const recipientErr = errors.find((e) => e.property === 'emailRecipients');
    expect(recipientErr).toBeDefined();
    expect(recipientErr?.constraints).toHaveProperty('maxLength');
  });
});
