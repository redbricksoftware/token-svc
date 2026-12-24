import type { PeriodType } from '../../shared/period.helpers.js';

export interface AlertWebhookPayload {
  orgId: string;
  periodType: PeriodType;
  periodStart: string; // ISO
  periodEnd: string; // ISO; computed via endOfPeriodUTC
  thresholdKind: 'warning' | 'cutoff';
  currentCents: string;
  capCents: string;
  currency: string;
}
