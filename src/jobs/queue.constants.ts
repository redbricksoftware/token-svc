export const QUEUE_NAME = 'token-svc-jobs';

export const JOB_NAMES = {
  EVALUATE_THRESHOLDS: 'evaluate-thresholds',
  DELIVER_ALERT: 'deliver-alert',
  DELIVER_BILLING: 'deliver-billing',
  EVALUATE_CREDIT_THRESHOLDS: 'evaluate-credit-thresholds',
  DELIVER_CREDIT_ALERT: 'deliver-credit-alert',
} as const;
