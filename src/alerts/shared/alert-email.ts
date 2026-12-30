import type { MailService } from '../../notifications/mail.service.js';

/**
 * Mails everybody who does not have the alert yet, also after one of them failed, and returns
 * the last failure. Who got it is kept after each mail, so a retry mails only the others.
 */
export async function mailOutstanding(
  mail: MailService,
  recipients: readonly string[],
  emailedTo: readonly string[],
  message: { subject: string; body: string },
  keep: (emailedTo: string[]) => Promise<unknown>,
  onFailure: (reason: string) => void,
): Promise<Error | null> {
  const done = [...emailedTo];
  let failure: Error | null = null;
  for (const to of recipients) {
    if (done.includes(to)) continue;
    try {
      await mail.send({ to, ...message });
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      onFailure(failure.message);
      continue;
    }
    done.push(to);
    await keep([...done]);
  }
  return failure;
}
