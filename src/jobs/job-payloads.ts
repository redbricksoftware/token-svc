import type { PeriodType } from '../shared/period.helpers.js';

export type CreditAlertNotificationType = 'CREDIT_THRESHOLD' | 'CREDIT_EXHAUSTED' | 'CREDIT_OVERAGE_STARTED' | 'CREDIT_OVERAGE_CAP' | 'CREDIT_OVERAGE_CLOSED' | 'CREDIT_VELOCITY_WARNING';

export interface EvaluateThresholdsJob {
  orgId: string;
  occurredAt: string;
  costCents: string;
  periodStarts: Record<PeriodType, string>;
}

export interface DeliverAlertJob {
  orgId: string;
  periodType: PeriodType;
  periodStart: string;
  thresholdKind: 'warning' | 'cutoff';
  currentCents: string;
  capCents: string;
  currency: string;
}

export interface DeliverBillingJob {
  exportRunId: string;
  orgId: string;
  periodStart: string;
  periodEnd: string;
}

export interface EvaluateCreditThresholdsJob {
  orgId: string;
}

export interface DeliverCreditAlertJob {
  orgId: string;
  periodKey: string;
  thresholdKind: string;
  type: CreditAlertNotificationType;
  spentCredits: string;
  allotmentCredits: string;
  percent?: number;
}
