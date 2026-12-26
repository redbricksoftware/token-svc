import { BadRequestException, Controller, NotFoundException, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { ManualRerunDto } from '../dto/manual-rerun.dto.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { BillingExportService } from '../services/billing-export.service.js';
import { isOldRun } from '../utils/run-contents.js';

/**
 * Serialize a BillingExportRun for the wire (bigints → strings, dates → ISO).
 */
export function serializeRun(run: BillingExportRun) {
  // Sent again by the version before, it has neither, and its total has all usage of its month. (`adoptOldRuns`)
  const [lateUsage, notBilled] = isOldRun(run) ? [[], null] : [run.lateJson ?? [], run.notBilledJson];
  const toPay = [...(run.breakdownJson ?? []), ...lateUsage.flatMap((l) => l.breakdownByModel)];
  return {
    id: run.id,
    orgId: run.orgId,
    periodStart: run.periodStart.toISOString(),
    periodEnd: run.periodEnd.toISOString(),
    totalCostCents: run.totalCostCents.toString(),
    eventCount: run.eventCount.toString(),
    /** In the total. (D97) */
    lateUsage,
    /** Not in the total; null for an export of before, whose total has it. (D101) */
    notBilled,
    /** Events to pay whose cost is not in the total, because their model has no price. */
    unknownCostEventCount: toPay.reduce((sum, r) => sum + BigInt(r.unknownCostEventCount ?? 0), 0n).toString(),
    status: run.status,
    attempts: run.attempts,
    lastError: run.lastError,
    deliveredAt: run.deliveredAt ? run.deliveredAt.toISOString() : null,
    payloadHash: run.payloadHash,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}

@ApiTags('admin · billing-export')
@ApiSecurity('adminKey')
@SkipThrottle({ org: true })
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('billing:submit')
@Controller('v1/admin/organizations')
export class AdminBillingExportController {
  constructor(
    private readonly billingExport: BillingExportService,
    @InjectRepository(BillingExportRun) private readonly runRepo: Repository<BillingExportRun>,
  ) {}

  @Post(':id/billing-export/run')
  @ApiOperation({ summary: 'Manually trigger or re-run a monthly billing export' })
  async run(@Param('id', new ParseUUIDPipe()) orgId: string, @Query() query: ManualRerunDto) {
    // Parse YYYY-MM into the first day of that month UTC.
    const [yearStr, monthStr] = query.period.split('-');
    const year = Number(yearStr);
    const periodStart = new Date(Date.UTC(year, Number(monthStr) - 1, 1));

    // BILL-9 (defence-in-depth): reject implausible years even if the DTO regex
    // somehow lets one through (e.g. a 4-digit year < 2000). JS Date.UTC() with a
    // two-digit year silently maps 0–99 → 1900–1999.
    if (year < 2000) {
      throw new BadRequestException(`Implausible period year ${year}. Only years 2000 and later are accepted.`);
    }

    // BILL-9: reject periods whose start >= current month start (incomplete month).
    const currentMonthStart = this.billingExport.currentMonthStart();
    if (periodStart >= currentMonthStart) {
      throw new BadRequestException(`Cannot export an incomplete month. period '${query.period}' starts at or after the current month ` + `(${currentMonthStart.toISOString().slice(0, 7)}). Only past months are allowed.`);
    }

    const runId = await this.billingExport.enqueueRerun(orgId, periodStart);
    const run = await this.runRepo.findOne({ where: { id: runId } });
    if (!run) {
      // Should be impossible — enqueueRerun just upserted this row.
      throw new NotFoundException(`Billing export run ${runId} not found after upsert`);
    }
    return serializeRun(run);
  }
}
