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

    await expect(
      svc.createTarget({
        name: 'Bad',
        type: BillingTargetTypeENUM.STRIPE,
        config: { type: 'CSV_TEMPLATE', columns: [] },
      }),
    ).rejects.toThrow(BadRequestException);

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

  it('covers DTO mappers, CRUD, encryption, preview, adapter failures, listSubmissions, getSubmissionCsv, and replaySubmission', async () => {
    const now = new Date('2026-06-15T00:00:00.000Z');
    const csvTarget: BillingTarget = {
      id: 't-csv',
      orgId: 'o1',
      name: 'CSV',
      type: BillingTargetTypeENUM.CSV_TEMPLATE,
      cadence: BillingTargetCadenceENUM.MONTHLY,
      isActive: true,
      config: { type: 'CSV_TEMPLATE', columns: [{ header: 'SKU', source: 'sku' }] },
      configEnc: Buffer.from('enc'),
      createdAt: now,
      updatedAt: now,
    };
    const httpTarget: BillingTarget = {
      ...csvTarget,
      id: 't-http',
      orgId: null,
      type: BillingTargetTypeENUM.HTTP_MAPPED,
      config: { type: 'HTTP_MAPPED', url: 'https://x.test', headerMappings: [], lineItemMappings: [] },
      configEnc: Buffer.from('enc-global'),
    };
    const stripeTarget: BillingTarget = {
      ...csvTarget,
      id: 't-stripe',
      type: BillingTargetTypeENUM.STRIPE,
      config: { type: 'STRIPE', mode: 'BOTH', stripeCustomerId: 'cus_1' },
      configEnc: null,
    };
    const qb = {
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([
        { id: 's1', createdAt: now },
        { id: 's2', createdAt: now },
      ]),
    };
    const targetsRepo = {
      find: jest.fn().mockResolvedValue([csvTarget]),
      findOneBy: jest.fn(async ({ id }: { id: string }) =>
        id === 't-csv' ? csvTarget : id === 't-http' ? httpTarget : id === 't-stripe' ? stripeTarget : null,
      ),
      create: jest.fn((v: Partial<BillingTarget>) => ({ id: 't-new', createdAt: now, updatedAt: now, ...v }) as BillingTarget),
      save: jest.fn(async (v: BillingTarget) => v),
      delete: jest.fn().mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 }),
    };
    const submissionsRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: Partial<BillingSubmission>) => ({ id: 'sub-new', createdAt: now, ...v }) as BillingSubmission),
      save: jest.fn(async (v: BillingSubmission) => v),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const summary = {
      orgId: 'o1',
      orgName: 'Acme',
      currency: 'USD',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
      totalCents: '100',
      totalUsd: '$1.00',
      totalCreditsMicro: '0',
      lines: [],
    };
    const agg = { buildOrgPeriodSummary: jest.fn().mockResolvedValue(summary) };
    const httpAdapter = { execute: jest.fn().mockRejectedValue(new Error('http 500')) };
    const stripeAdapter = {
      execute: jest.fn().mockResolvedValue({ contentType: 'application/json', outputPreview: '{}', externalRef: 'inv_1' }),
    };
    const tenantCrypto = {
      encryptForOrg: jest.fn().mockResolvedValue(Buffer.from('enc-org')),
      encryptGlobal: jest.fn().mockResolvedValue(Buffer.from('enc-g')),
      decryptForOrg: jest.fn().mockResolvedValue(JSON.stringify(csvTarget.config)),
      decryptGlobal: jest.fn().mockResolvedValue(JSON.stringify(httpTarget.config)),
    };
    const mapper = new TemplateMapperService();
    const { toBillingTargetDTO, toBillingSubmissionDTO } = await import('./billing-targets.service.js');
    const svc = new BillingTargetsService(
      targetsRepo as unknown as Repository<BillingTarget>,
      submissionsRepo as unknown as Repository<BillingSubmission>,
      agg as unknown as MeterAggregationService,
      new CsvTemplateAdapter(mapper),
      httpAdapter as unknown as HttpMappedAdapter,
      stripeAdapter as unknown as StripeSubmissionAdapter,
      tenantCrypto as never,
    );

    expect(toBillingTargetDTO(csvTarget).id).toBe('t-csv');
    expect(
      toBillingSubmissionDTO({
        id: 's1',
        targetId: 't-csv',
        orgId: 'o1',
        periodStart: now,
        periodEnd: now,
        status: BillingSubmissionStatusENUM.SUBMITTED,
        attempts: 1,
        externalRef: 'ext',
        totalCents: 100n,
        lineCount: 1,
        outputPreview: 'csv',
        lastError: null,
        submittedAt: now,
        createdAt: now,
      } as BillingSubmission).submittedAt,
    ).toBe(now.toISOString());

    expect(await svc.listTargets('o1')).toHaveLength(1);
    expect(await svc.listTargets()).toHaveLength(1);
    expect(await svc.listActiveTargets()).toHaveLength(1);
    await expect(svc.getTargetById('missing')).rejects.toThrow('not found');

    const created = await svc.createTarget({
      name: 'Global HTTP',
      type: BillingTargetTypeENUM.HTTP_MAPPED,
      config: { type: 'HTTP_MAPPED', url: 'https://x.test', headerMappings: [], lineItemMappings: [] },
    });
    expect(created.configEnc).toEqual(Buffer.from('enc-g'));

    const updated = await svc.updateTarget('t-csv', { name: 'Renamed', cadence: BillingTargetCadenceENUM.WEEKLY, isActive: false });
    expect(updated.name).toBe('Renamed');

    await svc.deleteTarget('t-csv');
    await expect(svc.deleteTarget('missing')).rejects.toThrow('not found');

    const prev = await svc.preview('t-csv', { orgId: 'o1', from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' });
    expect(prev.targetId).toBe('t-csv');

    // Adapter failure records FAILED submission
    const failedSub = await svc.submit('t-http', { orgId: 'o1', from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' });
    expect(failedSub.status).toBe(BillingSubmissionStatusENUM.FAILED);
    expect(failedSub.lastError).toBe('http 500');

    // Stripe adapter succeeds
    const stripeSub = await svc.submit('t-stripe', { orgId: 'o1', from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z', idempotencyKey: 'k-stripe' });
    expect(stripeSub.status).toBe(BillingSubmissionStatusENUM.SUBMITTED);

    // listSubmissions filters & cursor validation
    const page = await svc.listSubmissions({ targetId: 't-csv', orgId: 'o1', status: BillingSubmissionStatusENUM.SUBMITTED, limit: 1, cursor: `${now.toISOString()}|s0` });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe(`${now.toISOString()}|s1`);
    await expect(svc.listSubmissions({ cursor: 'bad' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listSubmissions({ cursor: 'not-date|id' })).rejects.toBeInstanceOf(BadRequestException);

    // getSubmissionCsv
    submissionsRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(svc.getSubmissionCsv('missing')).rejects.toThrow('not found');
    submissionsRepo.findOneBy.mockResolvedValueOnce({ id: 's1', outputPreview: 'header\nrow' });
    expect(await svc.getSubmissionCsv('s1')).toBe('header\nrow');
    submissionsRepo.findOneBy.mockResolvedValueOnce({ id: 's2', outputPreview: null, targetId: 't-stripe', orgId: 'o1', periodStart: now, periodEnd: now });
    expect(await svc.getSubmissionCsv('s2')).toBe('');
    submissionsRepo.findOneBy.mockResolvedValueOnce({ id: 's3', outputPreview: null, targetId: 't-csv', orgId: 'o1', periodStart: now, periodEnd: now });
    expect(await svc.getSubmissionCsv('s3')).toBe('SKU');

    // replaySubmission
    submissionsRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(svc.replaySubmission('missing')).rejects.toThrow('not found');
    submissionsRepo.findOneBy
      .mockResolvedValueOnce({ id: 's4', targetId: 't-stripe', orgId: 'o1', periodStart: now, periodEnd: now })
      .mockResolvedValueOnce(null);
    const replayed = await svc.replaySubmission('s4');
    expect(replayed.status).toBe(BillingSubmissionStatusENUM.SUBMITTED);
  });
});
