/**
 * Strip CR/LF from an org-controlled string before composing mail subject/body.
 * Defence-in-depth against SMTP/SES header injection (ARJ-8): an adversarial
 * org name containing \r\n could otherwise inject extra headers into the SMTP
 * envelope. A valid org.name should never contain CR/LF, but we sanitise here
 * so every mail-composition path is safe regardless of upstream validation
 * gaps. Shared by AlertDeliveryService and BillingDeliveryService
 * (TOKSVC-QUAL-007 — previously only the alert path sanitised org.name).
 */
export function safeOrgName(name: string): string {
  return name.replace(/[\r\n]+/g, ' ');
}

/**
 * Strip CR/LF from a single-line mail field (subject, recipient address)
 * before it is placed into an SES `SendEmailCommand` input. Same defence as
 * `safeOrgName` above, generalised to any field — ported (in the opposite
 * direction) from svc's `mail/safe-mail-text.helper.ts::stripCrLf`, which
 * itself was ported FROM this file's `safeOrgName`. TOK-BUG-006's
 * `SesMailerService` applies this to `to`/`subject` as defense-in-depth on
 * top of callers that already sanitise org-controlled fields (e.g.
 * `safeOrgName`) upstream.
 */
export function stripCrLf(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}
