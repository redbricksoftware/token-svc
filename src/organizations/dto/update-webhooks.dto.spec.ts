import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateOrgWebhooksSchema } from '../../ai/tools/mcp-orgs-ops.tools.js';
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

describe('UpdateWebhooksDto — WEBHOOK_URL_POLICY_RELAXED runtime evaluation', () => {
  let prevRelaxed: string | undefined;
  let prevNodeEnv: string | undefined;

  beforeEach(() => {
    prevRelaxed = process.env.WEBHOOK_URL_POLICY_RELAXED;
    prevNodeEnv = process.env.NODE_ENV;
  });

  afterEach(() => {
    if (prevRelaxed === undefined) delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    else process.env.WEBHOOK_URL_POLICY_RELAXED = prevRelaxed;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  });

  it('allows localhost and loopback http URLs when WEBHOOK_URL_POLICY_RELAXED=true in development', async () => {
    process.env.WEBHOOK_URL_POLICY_RELAXED = 'true';
    process.env.NODE_ENV = 'development';
    const errors = await errorsFor({
      alertWebhookUrl: 'http://localhost:3000/webhooks/token-svc/01a2adf5-c379-77e5-afc2-940ee7236025/alert',
      billingWebhookUrl: 'http://127.0.0.1:3000/billing',
    });
    expect(errors.some((e) => e.property === 'alertWebhookUrl')).toBe(false);
    expect(errors.some((e) => e.property === 'billingWebhookUrl')).toBe(false);
  });

  it('still rejects non-http(s) schemes and invalid URLs when WEBHOOK_URL_POLICY_RELAXED=true', async () => {
    process.env.WEBHOOK_URL_POLICY_RELAXED = 'true';
    process.env.NODE_ENV = 'development';
    const ftpErrs = await errorsFor({ alertWebhookUrl: 'ftp://localhost:3000/hook' });
    expect(ftpErrs.some((e) => e.property === 'alertWebhookUrl')).toBe(true);
    const badErrs = await errorsFor({ billingWebhookUrl: 'not-a-url' });
    expect(badErrs.some((e) => e.property === 'billingWebhookUrl')).toBe(true);
  });

  it('still rejects localhost http URLs when WEBHOOK_URL_POLICY_RELAXED=true in production', async () => {
    process.env.WEBHOOK_URL_POLICY_RELAXED = 'true';
    process.env.NODE_ENV = 'production';
    const errors = await errorsFor({ alertWebhookUrl: 'http://localhost:3000/webhooks/token-svc/org/alert' });
    expect(errors.some((e) => e.property === 'alertWebhookUrl')).toBe(true);
  });

  it('rejects localhost http URLs when WEBHOOK_URL_POLICY_RELAXED is unset', async () => {
    delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    process.env.NODE_ENV = 'development';
    const errors = await errorsFor({ alertWebhookUrl: 'http://localhost:3000/webhooks/token-svc/org/alert' });
    expect(errors.some((e) => e.property === 'alertWebhookUrl')).toBe(true);
  });
});

describe('UpdateWebhooksDto and the MCP tool — WEBHOOK_ALLOWED_HOSTS', () => {
  const before = { hosts: process.env.WEBHOOK_ALLOWED_HOSTS, env: process.env.NODE_ENV };
  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    process.env.WEBHOOK_ALLOWED_HOSTS = 'app:3000,10.0.0.5';
  });
  afterEach(() => {
    for (const [name, value] of [['WEBHOOK_ALLOWED_HOSTS', before.hosts], ['NODE_ENV', before.env]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const ORG = '01900000-0000-7000-8000-000000000301';
  const accepted = async (field: 'alertWebhookUrl' | 'billingWebhookUrl', url: string) => {
    const byRoute = (await errorsFor({ [field]: url })).length === 0;
    expect(UpdateOrgWebhooksSchema.safeParse({ orgId: ORG, [field]: url }).success).toBe(byRoute);
    return byRoute;
  };

  it.each(['http://app:3000/hook', 'https://app:3000/hook', 'http://10.0.0.5/hook', 'https://hook.example.com/x'])('accepts %s in production', async (url) => {
    expect(await accepted('alertWebhookUrl', url)).toBe(true);
    expect(await accepted('billingWebhookUrl', url)).toBe(true);
  });

  it.each([
    'http://app:3001/hook', 'http://app/hook', 'http://10.0.0.6/hook', 'https://10.0.0.6/hook', 'http://hook.example.com/x', 'http://u:p@app:3000/', 'ftp://app:3000/',
    'http://169.254.169.254/latest', 'https://localhost/', 'app:3000', ' http://app:3000/',
  ])('refuses %s', async (url) => {
    expect(await accepted('alertWebhookUrl', url)).toBe(false);
    expect(await accepted('billingWebhookUrl', url)).toBe(false);
  });

  it('accepts no private host without a list, and says how to allow one', async () => {
    delete process.env.WEBHOOK_ALLOWED_HOSTS;
    const [error] = await errorsFor({ alertWebhookUrl: 'http://app:3000/hook' });
    expect(Object.values(error.constraints!)).toEqual([expect.stringContaining('WEBHOOK_ALLOWED_HOSTS')]);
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
