import type { OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { StripeSubmissionAdapter } from './stripe-submission.adapter.js';

describe('StripeSubmissionAdapter', () => {
  const adapter = new StripeSubmissionAdapter();
  const summary: OrgPeriodRatingSummaryDTO = {
    orgId: 'org-1',
    orgName: 'Acme',
    currency: 'USD',
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-07-01T00:00:00.000Z',
    totalCents: '65000',
    totalUsd: '$650.00',
    totalCreditsMicro: '0',
    lines: [
      {
        kind: 'METER',
        sku: 'meter:seats',
        name: 'Active Seats',
        unit: 'seat',
        quantityMicro: '10000000',
        quantityDecimal: '10',
        unitPriceMicroCents: '1500000000',
        totalCents: '15000',
        totalUsd: '$150.00',
        creditsMicro: '0',
      },
      {
        kind: 'BASE_FEE',
        sku: 'platform-base',
        name: 'Platform Fee',
        unit: 'fee',
        quantityMicro: '1000000',
        quantityDecimal: '1',
        unitPriceMicroCents: '50000000000',
        totalCents: '50000',
        totalUsd: '$500.00',
        creditsMicro: '0',
      },
    ],
  };

  it('produces dry-run meter_events and invoiceitems payloads without network calls', async () => {
    const res = await adapter.execute(
      summary,
      {
        type: 'STRIPE',
        mode: 'BOTH',
        stripeCustomerId: 'cus_test_123',
        meterEventMap: { seats: 'active_seats' },
      },
      'sub-1',
      true,
    );
    expect(res.externalRef).toBe('stripe:dry-run');
    const planned = JSON.parse(res.outputPreview) as Array<{ url: string; idempotencyKey: string; form: Record<string, string> }>;
    expect(planned).toHaveLength(3);
    expect(planned[0]).toMatchObject({
      url: 'https://api.stripe.com/v1/billing/meter_events',
      idempotencyKey: 'sub-1:meter:active_seats',
      form: {
        event_name: 'active_seats',
        'payload[stripe_customer_id]': 'cus_test_123',
        'payload[value]': '10',
      },
    });
    expect(planned[2]).toMatchObject({
      url: 'https://api.stripe.com/v1/invoiceitems',
      idempotencyKey: 'sub-1:item:platform-base',
      form: {
        customer: 'cus_test_123',
        amount: '50000',
        currency: 'usd',
      },
    });
  });

  it('rejects missing stripeCustomerId', async () => {
    await expect(
      adapter.execute(summary, { type: 'STRIPE', mode: 'INVOICE_ITEMS', stripeCustomerId: '' }, 'sub-1', true),
    ).rejects.toThrow('stripeCustomerId');
  });

  it('preserves fractional outcome quantities (e.g. 0.1) verbatim and supports valueScale for integer meters', async () => {
    const fractionalSummary: OrgPeriodRatingSummaryDTO = {
      ...summary,
      lines: [
        {
          kind: 'METER',
          sku: 'meter:outcomes',
          name: 'Outcomes',
          unit: 'outcome',
          quantityMicro: '100000',
          quantityDecimal: '0.1',
          unitPriceMicroCents: '5000000000',
          totalCents: '500',
          totalUsd: '$5.00',
          creditsMicro: '0',
        },
      ],
    };

    const raw = await adapter.execute(
      fractionalSummary,
      { type: 'STRIPE', mode: 'METER_EVENTS', stripeCustomerId: 'cus_1' },
      'sub-frac',
      true,
    );
    const rawPlanned = JSON.parse(raw.outputPreview) as Array<{ form: Record<string, string> }>;
    expect(rawPlanned[0]?.form['payload[value]']).toBe('0.1');

    const scaled = await adapter.execute(
      fractionalSummary,
      { type: 'STRIPE', mode: 'METER_EVENTS', stripeCustomerId: 'cus_1', valueScale: 10 },
      'sub-scaled',
      true,
    );
    const scaledPlanned = JSON.parse(scaled.outputPreview) as Array<{ form: Record<string, string> }>;
    expect(scaledPlanned[0]?.form['payload[value]']).toBe('1');
  });

  it('supports NET_LINES annotations and SEPARATE_DISCOUNT_ITEMS negative invoice items', async () => {
    const discSummary: OrgPeriodRatingSummaryDTO = {
      ...summary,
      subtotalGrossCents: '10000',
      totalDiscountCents: '2000',
      totalCents: '8000',
      totalUsd: '$80.00',
      discountBreakdown: [
        {
          orgDiscountId: 'od-1',
          code: 'PARTNER_20',
          name: 'Partner 20%',
          discountType: 'PERCENTAGE' as never,
          scopeType: 'METER' as never,
          totalDiscountCents: '2000',
          totalDiscountUsd: '20.00',
        },
      ],
      lines: [
        {
          kind: 'METER',
          sku: 'meter:api-calls',
          name: 'API Calls',
          unit: 'call',
          quantityMicro: '1000000',
          quantityDecimal: '1',
          unitPriceMicroCents: '10000000000',
          grossCents: '10000',
          discountCents: '2000',
          totalCents: '8000',
          totalUsd: '80.00',
          creditsMicro: '0',
          appliedDiscounts: [
            {
              orgDiscountId: 'od-1',
              code: 'PARTNER_20',
              name: 'Partner 20%',
              discountType: 'PERCENTAGE' as never,
              scopeType: 'METER' as never,
              amountCents: '2000',
              amountUsd: '20.00',
            },
          ],
        },
      ],
    };

    const net = await adapter.execute(
      discSummary,
      { type: 'STRIPE', mode: 'INVOICE_ITEMS', stripeCustomerId: 'cus_1', discountPresentation: 'NET_LINES' },
      'sub-net',
      true,
    );
    const netPlanned = JSON.parse(net.outputPreview) as Array<{ form: Record<string, string> }>;
    expect(netPlanned).toHaveLength(1);
    expect(netPlanned[0]?.form.amount).toBe('8000');
    expect(netPlanned[0]?.form.description).toContain('Partner 20%');

    const sep = await adapter.execute(
      discSummary,
      { type: 'STRIPE', mode: 'INVOICE_ITEMS', stripeCustomerId: 'cus_1', discountPresentation: 'SEPARATE_DISCOUNT_ITEMS' },
      'sub-sep',
      true,
    );
    const sepPlanned = JSON.parse(sep.outputPreview) as Array<{ form: Record<string, string> }>;
    expect(sepPlanned).toHaveLength(2);
    expect(sepPlanned[0]?.form.amount).toBe('10000');
    expect(sepPlanned[1]?.form.amount).toBe('-2000');
    expect(sepPlanned[1]?.form.description).toContain('Discount: Partner 20%');
  });
});
