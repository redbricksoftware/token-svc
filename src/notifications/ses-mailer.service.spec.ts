/**
 * Unit tests for SesMailerService (TOK-BUG-006). Port of svc's
 * sesMailer.service.spec.ts's mocking approach, trimmed for token-svc's
 * simpler (no-template) MailService contract.
 *
 * ESM note: `jest.mock()` does not intercept static ESM imports. We use
 * `jest.unstable_mockModule` + dynamic `import()` — the `jest` global comes
 * from the test-support/jest-esm-globals shim.
 */
import { jest as jestEsm } from '@jest/globals';

const sendMock = jest.fn();
const sesClientCtorMock = jest.fn();
const SendEmailCommandMock = jest.fn().mockImplementation((input: unknown) => ({ __command: 'SendEmailCommand', input }));

jestEsm.unstable_mockModule('@aws-sdk/client-ses', () => ({
  SESClient: jest.fn().mockImplementation((config: unknown) => {
    sesClientCtorMock(config);
    return { send: sendMock };
  }),
  SendEmailCommand: SendEmailCommandMock,
}));

const { SesMailerService } = await import('./ses-mailer.service.js');

const ENV_KEYS = ['AWS_REGION', 'MAIL_FROM_ADDRESS'] as const;

function withEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
}

/** The `SendEmailCommandInput` passed to the most recent `new SendEmailCommand(...)` call. */
function lastCommandInput(): unknown {
  const calls = SendEmailCommandMock.mock.calls as unknown[][];
  return calls[calls.length - 1][0];
}

describe('SesMailerService', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('throws when AWS_REGION is unset', () => {
      withEnv({ MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
      expect(() => new SesMailerService()).toThrow(/AWS_REGION/);
      expect(sesClientCtorMock).not.toHaveBeenCalled();
    });

    it('throws when MAIL_FROM_ADDRESS is unset', () => {
      withEnv({ AWS_REGION: 'us-east-1' });
      expect(() => new SesMailerService()).toThrow(/MAIL_FROM_ADDRESS/);
    });

    it('constructs SESClient from the region only — no explicit credentials (default AWS provider chain / IAM role)', () => {
      withEnv({ AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
      new SesMailerService();
      expect(sesClientCtorMock).toHaveBeenCalledWith({ region: 'us-east-1' });
      const ctorCalls = sesClientCtorMock.mock.calls as unknown[][];
      const config = ctorCalls[0][0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('credentials');
    });
  });

  describe('send', () => {
    beforeEach(() => {
      withEnv({ AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' });
    });

    it('issues exactly one SendEmailCommand with the CRLF-stripped subject', async () => {
      const svc = new SesMailerService();
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.send({ to: 'user@example.com', subject: 'Reset\r\nBcc: attacker@evil.com', body: 'Click here to reset.' });

      expect(SendEmailCommandMock).toHaveBeenCalledTimes(1);
      expect(sendMock).toHaveBeenCalledTimes(1);
      const input = lastCommandInput() as { Message: { Subject: { Data: string } } };
      expect(input.Message.Subject.Data).toBe('Reset Bcc: attacker@evil.com');
    });

    it('sends the plain body as a single Text part (no Html) — token-svc has no template layer', async () => {
      const svc = new SesMailerService();
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.send({ to: 'user@example.com', subject: 'Subject', body: 'line one\n\nline two' });

      const input = lastCommandInput() as { Message: { Body: Record<string, unknown> } };
      expect(input.Message.Body).toEqual({ Text: { Data: 'line one\n\nline two', Charset: 'UTF-8' } });
    });

    it('sets Source from MAIL_FROM_ADDRESS and Destination from the CRLF-stripped `to`', async () => {
      const svc = new SesMailerService();
      sendMock.mockResolvedValueOnce({ MessageId: 'abc123' });

      await svc.send({ to: 'user@example.com\r\nBcc: x@evil.com', subject: 'Subject', body: 'Body' });

      const input = lastCommandInput() as { Source: string; Destination: { ToAddresses: string[] } };
      expect(input.Source).toBe('noreply@kineticflux.com');
      expect(input.Destination.ToAddresses).toEqual(['user@example.com Bcc: x@evil.com']);
    });

    it('rethrows when SES send() rejects', async () => {
      const svc = new SesMailerService();
      sendMock.mockRejectedValueOnce(new Error('ses unavailable'));

      await expect(svc.send({ to: 'user@example.com', subject: 'Subject', body: 'Body' })).rejects.toThrow('ses unavailable');
    });
  });
});
