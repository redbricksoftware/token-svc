import { OrgAlertConfig } from './org-alert-config.entity.js';

describe('OrgAlertConfig', () => {
  it('instantiates with expected defaults', () => {
    const cfg = new OrgAlertConfig();
    cfg.orgId = '550e8400-e29b-41d4-a716-446655440000';
    cfg.alertWebhookUrl = 'https://hooks.example.com/alert';
    cfg.alertWebhookSecret = 'whsec_test123';
    cfg.alertEmailRecipients = ['admin@example.com'];
    cfg.enabled = true;
    expect(cfg.orgId).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(cfg.alertWebhookUrl).toBe('https://hooks.example.com/alert');
    expect(cfg.alertEmailRecipients).toEqual(['admin@example.com']);
    expect(cfg.enabled).toBe(true);
  });

  it('entity defaults (enabled, emailRecipients) are DB-side — in-memory instance leaves them undefined', () => {
    const cfg = new OrgAlertConfig();
    cfg.orgId = '550e8400-e29b-41d4-a716-446655440000';
    expect(cfg.enabled).toBeUndefined();
    expect(cfg.alertEmailRecipients).toBeUndefined();
  });
});
