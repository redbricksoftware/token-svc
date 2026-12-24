import type { OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { TemplateMapperService } from '../services/template-mapper.service.js';
import { CsvTemplateAdapter } from './csv-template.adapter.js';

describe('CsvTemplateAdapter', () => {
  it('renders custom CSV and returns text/csv content type', () => {
    const adapter = new CsvTemplateAdapter(new TemplateMapperService());
    const summary: OrgPeriodRatingSummaryDTO = {
      orgId: 'o1',
      orgName: 'Acme',
      currency: 'USD',
      from: '2026-06-01T00:00:00Z',
      to: '2026-07-01T00:00:00Z',
      totalCents: '500',
      totalUsd: '$5.00',
      totalCreditsMicro: '0',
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
    const res = adapter.execute(summary, {
      type: 'CSV_TEMPLATE',
      columns: [
        { header: 'SKU', source: 'sku' },
        { header: 'Qty', source: 'quantityDecimal' },
      ],
    });
    expect(res.externalRef).toBe('csv');
    expect(res.contentType).toContain('text/csv');
    expect(res.outputPreview).toBe('SKU,Qty\nmeter:outcomes,0.1');
  });
});
