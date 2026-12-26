import { jest } from '@jest/globals';
import type { OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';

const mockFetchPinned = jest.fn<
  (
    url: string,
    init: RequestInit,
    consume: (res: { status: number; text: () => Promise<string> }) => Promise<{ status: number; errorBody: string }>,
  ) => Promise<{ status: number; errorBody: string }>
>();

jest.unstable_mockModule('../../shared/fetch-pinned.js', () => ({
  fetchPinned: mockFetchPinned,
  readResponseTextBounded: async (res: { text: () => Promise<string> }, maxBytes: number) =>
    (await res.text()).slice(0, maxBytes),
}));

const { StripeSubmissionAdapter } = await import('./stripe-submission.adapter.js');

describe('StripeSubmissionAdapter (live submission mocked)', () => {
  const adapter = new StripeSubmissionAdapter();
  const origEnv = process.env;
  const summary: OrgPeriodRatingSummaryDTO = {
    orgId: 'org-1',
    orgName: 'Acme',
    currency: 'USD',
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-07-01T00:00:00.000Z',
    totalCents: '500',
    totalUsd: '$5.00',
    totalCreditsMicro: '0',
    lines: [
      {
        kind: 'METER',
        sku: 'meter:seats',
        name: 'Seats',
        unit: 'seat',
        quantityMicro: '2000000',
        quantityDecimal: '2',
        unitPriceMicroCents: '250000000',
        totalCents: '500',
        totalUsd: '$5.00',
        creditsMicro: '0',
      },
    ],
  };

  beforeEach(() => {
    process.env = { ...origEnv };
    delete process.env.STRIPE_SECRET_KEY;
    mockFetchPinned.mockReset();
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('requires apiKey or STRIPE_SECRET_KEY for non-dryRun submissions', async () => {
    await expect(
      adapter.execute(summary, { type: 'STRIPE', mode: 'METER_EVENTS', stripeCustomerId: 'cus_1' }, 'id-1', false),
    ).rejects.toThrow('apiKey or STRIPE_SECRET_KEY');
  });

  it('posts planned requests on 2xx and throws detailed error on non-2xx', async () => {
    mockFetchPinned.mockImplementationOnce(async (_url, _init, consume) =>
      consume({ status: 200, text: async () => '' }),
    );
    const res = await adapter.execute(
      summary,
      { type: 'STRIPE', mode: 'METER_EVENTS', stripeCustomerId: 'cus_1', apiKey: 'sk_test_123' },
      'id-2',
      false,
    );
    expect(res.externalRef).toBe('stripe:1');

    mockFetchPinned.mockImplementationOnce(async (_url, _init, consume) =>
      consume({ status: 400, text: async () => 'invalid customer' }),
    );
    await expect(
      adapter.execute(
        summary,
        { type: 'STRIPE', mode: 'INVOICE_ITEMS', stripeCustomerId: 'cus_bad', apiKey: 'sk_test_123' },
        'id-3',
        false,
      ),
    ).rejects.toThrow('Stripe API returned status 400');
  });
});
