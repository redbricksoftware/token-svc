import type { MeterCapWindowENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { PeriodType } from '../shared/period.helpers.js';

export type CreditAlertNotificationType =
  | 'CREDIT_THRESHOLD'
  | 'CREDIT_EXHAUSTED'
  | 'CREDIT_OVERAGE_STARTED'
  | 'CREDIT_OVERAGE_CAP'
  | 'CREDIT_OVERAGE_CLOSED'
  | 'CREDIT_VELOCITY_WARNING'
  | 'CREDIT_VELOCITY_CUTOFF';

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

export interface EvaluateMeterThresholdsJob {
  orgId: string;
  meterSlug: string;
  occurredAt?: string;
  dimensions?: Record<string, unknown>;
}

export interface DeliverMeterAlertJob {
  orgId: string;
  capId: string;
  meterSlug: string;
  window: MeterCapWindowENUM;
  windowKey: string;
  thresholdKind: string;
  eventType:
    | WebhookEventTypeENUM.METER_THRESHOLD_REACHED
    | WebhookEventTypeENUM.METER_SOFT_CAP_REACHED
    | WebhookEventTypeENUM.METER_HARD_CAP_REACHED;
  dimensionKey: string | null;
  dimensionValue: string | null;
  usedMicro: string;
  limitMicro: string;
  percent?: number;
}
