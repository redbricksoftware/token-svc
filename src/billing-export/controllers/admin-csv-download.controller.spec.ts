import { ConflictException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { Response } from 'express';
import { Repository } from 'typeorm';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { CsvStreamService } from '../services/csv-stream.service.js';
import { SignedUrlService } from '../services/signed-url.service.js';
import { AdminCsvDownloadController } from './admin-csv-download.controller.js';

const ORG = '00000000-0000-0000-0000-0000000000a1';
const RUN = '00000000-0000-0000-0000-0000000000e1';

function makeRun(status: BillingExportRun['status'], payloadHash = 'hash'): BillingExportRun {
  return {
    id: RUN,
    orgId: ORG,
    status,
    payloadHash,
    periodStart: new Date('2026-04-01T00:00:00.000Z'),
    periodEnd: new Date('2026-05-01T00:00:00.000Z'),
    totalCostCents: 12345n,
  } as BillingExportRun;
}

function makeRes(): { res: Response; write: jest.Mock; end: jest.Mock } {
  const write = jest.fn().mockReturnValue(true);
  const end = jest.fn();
  const res = {
    setHeader: jest.fn(),
    write,
    once: jest.fn(),
    end,
  } as unknown as Response;
  return { res, write, end };
}

describe('AdminCsvDownloadController', () => {
  let runRepo: { findOne: jest.Mock };
  let csv: { runLines: jest.Mock; assertConsistentWithFrozenTotal: jest.Mock };
  let signedUrl: { verify: jest.Mock; sign: jest.Mock };
  let controller: AdminCsvDownloadController;

  beforeEach(() => {
    runRepo = { findOne: jest.fn() };
    csv = { runLines: jest.fn(), assertConsistentWithFrozenTotal: jest.fn().mockResolvedValue(undefined) };
    signedUrl = { verify: jest.fn().mockResolvedValue(undefined), sign: jest.fn().mockReturnValue('signed.jwt.token') };
    controller = new AdminCsvDownloadController(runRepo as unknown as Repository<BillingExportRun>, csv as unknown as CsvStreamService, signedUrl as unknown as SignedUrlService, { verify: jest.fn() } as never);
  });

  describe('download', () => {
    it('rejects when sig is missing', async () => {
      await expect(controller.download(ORG, RUN, undefined, makeRes().res)).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('throws Conflict (409) for a run whose figures are not there yet instead of streaming', async () => {
      runRepo.findOne.mockResolvedValue(makeRun('pending', ''));
      await expect(controller.download(ORG, RUN, 'sig', makeRes().res)).rejects.toBeInstanceOf(ConflictException);
      expect(csv.runLines).not.toHaveBeenCalled();
    });

    it('streams CSV for a delivered run', async () => {
      runRepo.findOne.mockResolvedValue(makeRun('delivered'));
      // eslint-disable-next-line @typescript-eslint/require-await
      csv.runLines.mockImplementation(async function* () {
        yield 'a,b,c\n';
      });
      const { res, write, end } = makeRes();
      await controller.download(ORG, RUN, 'sig', res);
      expect(write).toHaveBeenCalledWith('a,b,c\n');
      expect(end).toHaveBeenCalled();
    });

    // TOK-BUG-001: the CSV's live line-item sum must be checked against the
    // total frozen at export-build time before a single byte streams.
    it('checks the live sum against the frozen total before streaming', async () => {
      const run = makeRun('delivered');
      runRepo.findOne.mockResolvedValue(run);
      // eslint-disable-next-line @typescript-eslint/require-await
      csv.runLines.mockImplementation(async function* () {
        yield 'a,b,c\n';
      });
      await controller.download(ORG, RUN, 'sig', makeRes().res);
      expect(csv.assertConsistentWithFrozenTotal).toHaveBeenCalledWith(run);
    });

    it('refuses to stream when the live sum has drifted from the frozen total', async () => {
      runRepo.findOne.mockResolvedValue(makeRun('delivered'));
      csv.assertConsistentWithFrozenTotal.mockRejectedValue(new ConflictException('drift'));
      await expect(controller.download(ORG, RUN, 'sig', makeRes().res)).rejects.toBeInstanceOf(ConflictException);
      expect(csv.runLines).not.toHaveBeenCalled();
    });

    // TOKSVC-PERF-003/004 backpressure/disconnect-race behavior (and its
    // idle-progress-timeout residual fix) now live in streamCsvLines, shared
    // with AdminUsageCsvController — see shared/csv-http-stream.spec.ts for
    // that generic coverage instead of duplicating it per-controller here.
  });

  describe('resign', () => {
    it('returns a signed, verifiable download URL for a delivered run', async () => {
      runRepo.findOne.mockResolvedValue(makeRun('delivered'));
      const { url } = await controller.resign(ORG, RUN);
      expect(signedUrl.sign).toHaveBeenCalledWith({ exportRunId: RUN, orgId: ORG });
      expect(url).toContain(`/v1/admin/organizations/${ORG}/exports/${RUN}.csv?sig=`);
      expect(url).toContain('signed.jwt.token');
    });

    it('throws NotFound when the run does not exist', async () => {
      runRepo.findOne.mockResolvedValue(null);
      await expect(controller.resign(ORG, RUN)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws Conflict for a run whose figures are not there yet', async () => {
      runRepo.findOne.mockResolvedValue(makeRun('pending', ''));
      await expect(controller.resign(ORG, RUN)).rejects.toBeInstanceOf(ConflictException);
    });

    it('signs a built run whose delivery is not confirmed yet', async () => {
      runRepo.findOne.mockResolvedValue(makeRun('pending'));
      expect((await controller.resign(ORG, RUN)).url).toContain('sig=signed.jwt.token');
    });
  });
});
