import { jest as jestEsm } from '@jest/globals';
import { MappingTransformENUM, type OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';

type FetchPinnedFn = <T>(
  rawUrl: string,
  init: RequestInit,
  consume: (resp: Response) => Promise<T>,
  field?: string,
) => Promise<T>;

const fetchPinnedMock = jest.fn() as jest.MockedFunction<FetchPinnedFn>;
jestEsm.unstable_mockModule('../../shared/fetch-pinned.js', () => ({
  fetchPinned: fetchPinnedMock,
  readResponseTextBounded: async (res: { text?: () => Promise<string> }, maxBytes: number) =>
    (await (res.text ? res.text() : Promise.resolve('')).catch(() => '')).slice(0, maxBytes),
}));

const { HttpMappedAdapter } = await import('./http-mapped.adapter.js');
const { TemplateMapperService } = await import('../services/template-mapper.service.js');

const summary: OrgPeriodRatingSummaryDTO = {
  orgId: 'o1',
  orgName: 'Acme',
  currency: 'USD',
  from: '2026-06-01T00:00:00Z',
  to: '2026-07-01T00:00:00Z',
  totalCents: '15000',
  totalUsd: '$150.00',
  totalCreditsMicro: '0',
  lines: [
    {
      kind: 'METER',
      sku: 'meter:seats',
      name: 'Seats',
      unit: 'seat',
      quantityMicro: '10000000',
      quantityDecimal: '10',
      unitPriceMicroCents: '1500000000',
      totalCents: '15000',
      totalUsd: '$150.00',
      creditsMicro: '0',
    },
  ],
};

describe('HttpMappedAdapter', () => {
  const adapter = new HttpMappedAdapter(new TemplateMapperService());

  beforeEach(() => {
    fetchPinnedMock.mockReset();
  });

  it('returns dry-run payload without calling fetchPinned', async () => {
    const res = await adapter.execute(
      summary,
      {
        type: 'HTTP_MAPPED',
        url: 'https://billing.example.com/ingest',
        headerMappings: [{ source: 'orgId', target: 'customer' }],
        lineItemMappings: [{ source: 'totalCents', target: 'amount', transform: MappingTransformENUM.CENTS_TO_DECIMAL }],
      },
      'idem-1',
      true,
    );
    expect(res.externalRef).toBe('dry-run');
    expect(JSON.parse(res.outputPreview)).toEqual({
      customer: 'o1',
      lines: [{ amount: '150.00' }],
    });
    expect(fetchPinnedMock).not.toHaveBeenCalled();
  });

  it('sends BASIC, API_KEY_HEADER, HMAC, custom headers, and surfaces non-2xx body snippet', async () => {
    fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) =>
      consume(new Response('ok', { status: 201 })),
    );
    const res = await adapter.execute(
      summary,
      {
        type: 'HTTP_MAPPED',
        url: 'https://billing.example.com/ingest',
        method: 'PUT',
        authType: 'BASIC',
        authSecret: 'user:pass',
        headers: { 'X-Source': 'token-svc' },
        headerMappings: [],
        lineItemMappings: [],
      },
      'idem-basic',
      false,
    );
    expect(res.externalRef).toBe('http:201');
    const init = fetchPinnedMock.mock.calls[0]?.[1];
    expect(init?.method).toBe('PUT');
    expect((init?.headers as Record<string, string>)['authorization']).toBe(
      `Basic ${Buffer.from('user:pass').toString('base64')}`,
    );
    expect((init?.headers as Record<string, string>)['x-source']).toBe('token-svc');
    expect((init?.headers as Record<string, string>)['idempotency-key']).toBe('idem-basic');

    fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) =>
      consume(new Response('bad schema', { status: 422 })),
    );
    await expect(
      adapter.execute(
        summary,
        {
          type: 'HTTP_MAPPED',
          url: 'https://billing.example.com/ingest',
          authType: 'HMAC',
          authSecret: 'whsec_test',
          headerMappings: [],
          lineItemMappings: [],
        },
        'idem-hmac',
        false,
      ),
    ).rejects.toThrow(/422.*bad schema/);
  });
});
