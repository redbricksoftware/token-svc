import { BadRequestException } from '@nestjs/common';
import { MappingTransformENUM, type OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { TemplateMapperService } from './template-mapper.service.js';

describe('TemplateMapperService', () => {
  const mapper = new TemplateMapperService();
  const summary: OrgPeriodRatingSummaryDTO = {
    orgId: 'org-1',
    orgName: 'Acme Corp',
    currency: 'USD',
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-07-01T00:00:00.000Z',
    totalCents: '66200',
    totalUsd: '$662.00',
    totalCreditsMicro: '1200000',
    lines: [
      {
        kind: 'METER',
        sku: 'meter:seats',
        name: '=EvilFormula',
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

  it('renders custom CSV with delimiter, transforms, and OWASP formula escaping', () => {
    const csv = mapper.renderCustomCsv(summary, {
      type: 'CSV_TEMPLATE',
      delimiter: ';',
      columns: [
        { header: 'SKU', source: 'sku', transform: MappingTransformENUM.UPPERCASE },
        { header: 'Desc', source: 'name' },
        { header: 'Amount', source: 'totalCents', transform: MappingTransformENUM.CENTS_TO_DECIMAL },
      ],
    });
    expect(csv).toBe("SKU;Desc;Amount\nMETER:SEATS;'=EvilFormula;150.00");
  });

  it('renders nested mapped JSON payload declaratively', () => {
    const payload = mapper.renderMappedPayload(summary, {
      type: 'HTTP_MAPPED',
      url: 'https://billing.example.com/ingest',
      lineItemsKey: 'invoice.items',
      headerMappings: [
        { source: 'orgId', target: 'customer.id' },
        { source: 'totalCents', target: 'invoice.total', transform: MappingTransformENUM.CENTS_TO_DECIMAL },
      ],
      lineItemMappings: [
        { source: 'sku', target: 'code' },
        { source: 'quantityMicro', target: 'qty', transform: MappingTransformENUM.MICRO_TO_DECIMAL },
      ],
    });
    expect(payload).toEqual({
      customer: { id: 'org-1' },
      invoice: {
        total: '662.00',
        items: [{ code: 'meter:seats', qty: '10' }],
      },
    });
  });

  it('rejects prototype-pollution segments in header and line-item target paths', () => {
    for (const target of ['__proto__.polluted', 'constructor.prototype.polluted', 'prototype.polluted', 'a.__proto__.b']) {
      expect(() =>
        mapper.renderMappedPayload(summary, {
          type: 'HTTP_MAPPED',
          url: 'https://billing.example.com/ingest',
          headerMappings: [{ source: 'orgId', target }],
          lineItemMappings: [],
        }),
      ).toThrow(BadRequestException);
    }
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});
