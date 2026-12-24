export interface BillingWebhookBreakdownItem {
  llm: string;
  model: string;
  inputTokens: string;
  outputTokens: string;
  cacheWriteTokens: string;
  cacheReadTokens: string;
  /** What is known. */
  costCents: string;
  /** How many events of this line have an unknown cost, if any: their model has no price. (D100) */
  unknownCostEventCount?: string;
}

/** Usage that is not to be paid here, for information: in no total and in no breakdown. (D101) */
export interface BillingWebhookNotBilled {
  /** `credits`: it was charged in credits. `own_key`: the vendor bills it to the org. `waived`: it is free. */
  kind: 'credits' | 'own_key' | 'waived';
  /** What is known. */
  costCents: string;
  eventCount: string;
  /** Those with an unknown cost, if any. */
  unknownCostEventCount?: string;
}

/** Usage of an earlier month, recorded after the export of that month. (D97) */
export interface BillingWebhookLateUsage {
  /** YYYY-MM, the month it belongs to. */
  month: string;
  totalCents: string;
  eventCount: string;
  breakdownByModel: BillingWebhookBreakdownItem[];
  notBilled?: BillingWebhookNotBilled[];
}

export interface BillingWebhookPayload {
  orgId: string;
  currency: string;
  period: { start: string; end: string };
  /** To pay: of `breakdownByModel` and of `lateUsage`. */
  totalCents: string;
  eventCount: string;
  /** Of the period. */
  breakdownByModel: BillingWebhookBreakdownItem[];
  /** One line for each earlier month, only if there is one. */
  lateUsage?: BillingWebhookLateUsage[];
  /** Of the period, only if there is any. */
  notBilled?: BillingWebhookNotBilled[];
  lineItemsUrl: string;
}
