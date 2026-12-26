import { BadRequestException } from '@nestjs/common';
import {
  BillingSubmissionStatusENUM,
  BillingTargetCadenceENUM,
  BillingTargetTypeENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import { CsvTemplateAdapter } from '../adapters/csv-template.adapter.js';
import { HttpMappedAdapter } from '../adapters/http-mapped.adapter.js';
import { StripeSubmissionAdapter } from '../adapters/stripe-submission.adapter.js';
import type { BillingSubmission } from '../entities/billing-submission.entity.js';
import type { BillingTarget } from '../entities/billing-target.entity.js';
import { BillingTargetsService, redactTargetConfig } from './billing-targets.service.js';
import { TemplateMapperService } from './template-mapper.service.js';

describe('BillingTargetsService', () => {
  it('redacts secrets in target configs', () => {
    expect(
      redactTargetConfig({
        type: 'HTTP_MAPPED',
        url: 'https://x.test',
        authType: 'BEARER',
        authSecret: 'super-secret',
        headerMappings: [],
        lineItemMappings: [],
      }),
    ).toEqual({
      type: 'HTTP_MAPPED',
      url: 'https://x.test',
      authType: 'BEARER',
      authSecretConfigured: true,
      headerMappings: [],
      lineItemMappings: [],
    });

    expect(
      redactTargetConfig({
        type: 'STRIPE',
        mode: 'BOTH',
        apiKey: 'sk_live_secret',
        stripeCustomerId: 'cus_1',
      }),
    ).toEqual({
      type: 'STRIPE',
      mode: 'BOTH',
      apiKeyConfigured: true,
      stripeCustomerId: 'cus_1',
    });
  });

  it('submits CSV_TEMPLATE target and persists SUBMITTED submission', async () => {
    const target: BillingTarget = {
      id: 't1',
      orgId: 'o1',
      name: 'Monthly CSV',
      type: BillingTargetTypeENUM.CSV_TEMPLATE,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      config: { type: 'CSV_TEMPLATE', columns: [{ header: 'SKU', source: 'sku' }] },
      configEnc: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const targetsRepo = { findOneBy: jest.fn().mockResolvedValue(target) };
    const submissionsRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: Partial<BillingSubmission>) => v as BillingSubmission),
      save: jest.fn(async (v: BillingSubmission) => ({ ...v, id: 'sub-1' })),
    };
    const agg = {
      buildOrgPeriodSummary: jest.fn().mockResolvedValue({
        orgId: 'o1',
        orgName: 'Acme',
        currency: 'USD',
        from: '2026-06-01T00:00:00.000Z',
        to: '2026-07-01T00:00:00.000Z',
        totalCents: '100',
        totalUsd: '$1.00',
        totalCreditsMicro: '0',
        lines: [{ kind: 'FLAT_FEE', sku: 'fee:1', name: 'Fee', unit: 'fee', quantityMicro: '1000000', quantityDecimal: '1', unitPriceMicroCents: '100000000', totalCents: '100', totalUsd: '$1.00', creditsMicro: '0' }],
      }),
    };
    const mapper = new TemplateMapperService();
    const svc = new BillingTargetsService(
      targetsRepo as unknown as Repository<BillingTarget>,
      submissionsRepo as unknown as Repository<BillingSubmission>,
      agg as unknown as MeterAggregationService,
      new CsvTemplateAdapter(mapper),
      new HttpMappedAdapter(mapper),
      new StripeSubmissionAdapter(),
    );

    const sub = await svc.submit('t1', {
      orgId: 'o1',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
    });
    expect(sub.status).toBe(BillingSubmissionStatusENUM.SUBMITTED);
    expect(sub.outputPreview).toBe('SKU\nfee:1');
    expect(sub.attempts).toBe(1);
  });

  it('replays an already SUBMITTED record immediately when caller idempotencyKey matches', async () => {
    const target: BillingTarget = {
      id: 't1',
      orgId: 'o1',
      name: 'Monthly CSV',
      type: BillingTargetTypeENUM.CSV_TEMPLATE,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      config: { type: 'CSV_TEMPLATE', columns: [{ header: 'SKU', source: 'sku' }] },
      configEnc: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const existing = {
      id: 'sub-existing',
      targetId: 't1',
      orgId: 'o1',
      idempotencyKey: 'idem-123',
      status: BillingSubmissionStatusENUM.SUBMITTED,
      attempts: 1,
    } as BillingSubmission;
    const targetsRepo = { findOneBy: jest.fn().mockResolvedValue(target) };
    const submissionsRepo = {
      findOneBy: jest.fn().mockResolvedValueOnce(existing),
      create: jest.fn(),
      save: jest.fn(),
    };
    const agg = { buildOrgPeriodSummary: jest.fn() };
    const mapper = new TemplateMapperService();
    const svc = new BillingTargetsService(
      targetsRepo as unknown as Repository<BillingTarget>,
      submissionsRepo as unknown as Repository<BillingSubmission>,
      agg as unknown as MeterAggregationService,
      new CsvTemplateAdapter(mapper),
      new HttpMappedAdapter(mapper),
      new StripeSubmissionAdapter(),
    );

    const replayed = await svc.submit('t1', {
      orgId: 'o1',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
      idempotencyKey: 'idem-123',
    });
    expect(replayed).toBe(existing);
    expect(submissionsRepo.findOneBy).toHaveBeenCalledWith({ targetId: 't1', idempotencyKey: 'idem-123' });
    expect(agg.buildOrgPeriodSummary).not.toHaveBeenCalled();
    expect(submissionsRepo.save).not.toHaveBeenCalled();
  });

  it('rejects mismatched config.type on createTarget and updateTarget', async () => {
    const existing: BillingTarget = {
      id: 't-http',
      orgId: 'o1',
      name: 'HTTP',
      type: BillingTargetTypeENUM.HTTP_MAPPED,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      configEnc: null,
      config: {
        type: 'HTTP_MAPPED',
        url: 'https://x.test',
        authSecret: 'keep-me',
        headerMappings: [],
        lineItemMappings: [],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const targetsRepo = {
      findOneBy: jest.fn().mockResolvedValue(existing),
      create: jest.fn((v: Partial<BillingTarget>) => v as BillingTarget),
      save: jest.fn(async (v: BillingTarget) => v),
    };
    const mapper = new TemplateMapperService();
    const svc = new BillingTargetsService(
      targetsRepo as unknown as Repository<BillingTarget>,
      {} as Repository<BillingSubmission>,
      {} as MeterAggregationService,
      new CsvTemplateAdapter(mapper),
      new HttpMappedAdapter(mapper),
      new StripeSubmissionAdapter(),
    );

    expect(() =>
      svc.createTarget({
        name: 'Bad',
        type: BillingTargetTypeENUM.STRIPE,
        config: { type: 'CSV_TEMPLATE', columns: [] },
      }),
    ).toThrow(BadRequestException);

    await expect(
      svc.updateTarget('t-http', {
        config: { type: 'STRIPE', mode: 'BOTH', stripeCustomerId: 'cus_1' },
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('preserves stored secrets and strips transient *Configured flags on updateTarget', async () => {
    const httpTarget: BillingTarget = {
      id: 't-http',
      orgId: 'o1',
      name: 'HTTP',
      type: BillingTargetTypeENUM.HTTP_MAPPED,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      configEnc: null,
      config: {
        type: 'HTTP_MAPPED',
        url: 'https://x.test',
        authType: 'BEARER',
        authSecret: 'keep-http-secret',
        headerMappings: [],
        lineItemMappings: [],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const stripeTarget: BillingTarget = {
      id: 't-stripe',
      orgId: 'o1',
      name: 'Stripe',
      type: BillingTargetTypeENUM.STRIPE,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      configEnc: null,
      config: {
        type: 'STRIPE',
        mode: 'BOTH',
        apiKey: 'sk_live_keep',
        stripeCustomerId: 'cus_1',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const targetsRepo = {
      findOneBy: jest.fn(async ({ id }: { id: string }) => (id === 't-http' ? { ...httpTarget } : { ...stripeTarget })),
      save: jest.fn(async (v: BillingTarget) => v),
    };
    const mapper = new TemplateMapperService();
    const svc = new BillingTargetsService(
      targetsRepo as unknown as Repository<BillingTarget>,
      {} as Repository<BillingSubmission>,
      {} as MeterAggregationService,
      new CsvTemplateAdapter(mapper),
      new HttpMappedAdapter(mapper),
      new StripeSubmissionAdapter(),
    );

    const updatedHttp = await svc.updateTarget('t-http', {
      config: {
        type: 'HTTP_MAPPED',
        url: 'https://new.test',
        authType: 'BEARER',
        authSecretConfigured: true,
        headerMappings: [],
        lineItemMappings: [],
      },
    });
    expect(updatedHttp.config).toEqual({
      type: 'HTTP_MAPPED',
      url: 'https://new.test',
      authType: 'BEARER',
      authSecret: 'keep-http-secret',
      headerMappings: [],
      lineItemMappings: [],
    });
    expect('authSecretConfigured' in updatedHttp.config).toBe(false);

    const updatedStripe = await svc.updateTarget('t-stripe', {
      config: {
        type: 'STRIPE',
        mode: 'METER_EVENTS',
        apiKeyConfigured: true,
        stripeCustomerId: 'cus_2',
      },
    });
    expect(updatedStripe.config).toEqual({
      type: 'STRIPE',
      mode: 'METER_EVENTS',
      apiKey: 'sk_live_keep',
      stripeCustomerId: 'cus_2',
    });
    expect('apiKeyConfigured' in updatedStripe.config).toBe(false);
  });
});
