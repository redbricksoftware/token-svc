import { Body, Controller, HttpException, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { BatchUsageItemResultDTO, BatchUsageResponseDTO } from '@redbricksoftware/token-svc-sdk/types';
import { CurrentOrg } from '../../auth/decorators/current-org.decorator.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { centsToUsdString } from '../../shared/money.helpers.js';
import { getAllPeriodStarts, PeriodType } from '../../shared/period.helpers.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { PostUsageBatchDto } from '../dto/post-usage-batch.dto.js';
import { PostUsageDto } from '../dto/post-usage.dto.js';
import { UsageService } from '../services/usage.service.js';

@ApiTags('usage')
@ApiSecurity('orgKey')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/usage')
export class UsageController {
  constructor(private readonly usage: UsageService) {}

  @Post()
  @ApiOperation({ summary: 'Record a usage event' })
  @ApiResponse({
    status: 201,
    description:
      "`creditHoldStatus` reports what became of a named `creditReservationId`: 'consumed' on the ordinary net-out, 'noop' for an unknown/already-settled handle, and 'expired' (TOK-BUG-012) when the reaper had already reclaimed the hold — that last one means the capacity was freed and may have been re-reserved, so re-gate rather than treat the charge as admitted. Null when no hold was named, on an idempotent replay, or when metering is off.",
  })
  async post(@CurrentOrg() orgId: string, @Body() dto: PostUsageDto) {
    // TOK-BUG-039/038: the reservation handle is a recording INSTRUCTION, not
    // part of the event, so it is split off here rather than reaching the
    // usage_events row.
    const { creditReservationId, ...event$ } = dto;
    const { event, rollups, replayed, skipped, creditHoldStatus } = await this.usage.record(orgId, event$, undefined, { creditReservationId });
    if (!event) {
      return { id: null, replayed, skipped: skipped ?? false, costCents: '0', costUsd: '$0.00', balances: zeroBalances(), creditHoldStatus: creditHoldStatus ?? null };
    }
    return {
      id: event.id,
      replayed,
      // Null is unknown: the model has no price in the catalog. (D100)
      costCents: event.costCents?.toString() ?? null,
      costUsd: event.costCents === null ? null : centsToUsdString(event.costCents),
      balances: pickBalances(rollups, event.occurredAt),
      // Roulette 1-1: `?? null` rather than a conditional spread — same
      // shape-honesty rule as zeroBalances(), so a consumer never reads
      // undefined off a key JSON silently dropped.
      creditHoldStatus: creditHoldStatus ?? null,
    };
  }

  @Post('batch')
  @ApiOperation({ summary: 'Record a batch of up to 100 usage events with per-item success/error results.' })
  @ApiResponse({ status: 201 })
  async postBatch(@CurrentOrg() orgId: string, @Body() dto: PostUsageBatchDto): Promise<BatchUsageResponseDTO> {
    const results: BatchUsageItemResultDTO[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    for (let index = 0; index < dto.events.length; index++) {
      const item = dto.events[index];
      try {
        const data = await this.post(orgId, item);
        results.push({ index, ok: true, data: data as Extract<BatchUsageItemResultDTO, { ok: true }>['data'] });
        succeededCount++;
      } catch (err) {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        const resp = err instanceof HttpException ? err.getResponse() : null;
        const message =
          typeof resp === 'string'
            ? resp
            : typeof resp === 'object' && resp !== null && 'message' in resp
              ? Array.isArray((resp as { message: unknown }).message)
                ? (resp as { message: string[] }).message.join('; ')
                : String((resp as { message: unknown }).message)
              : err instanceof Error
                ? err.message
                : 'Internal server error';
        const code =
          typeof resp === 'object' && resp !== null && 'code' in resp && typeof (resp as { code: unknown }).code === 'string'
            ? (resp as { code: string }).code
            : `HTTP_${status}`;
        results.push({ index, ok: false, status, code, message });
        failedCount++;
      }
    }
    return { succeededCount, failedCount, results };
  }
}

// Explicit zeroed balance record for the skipped/no-op path. Returning a fully
// populated record (rather than `{} as Record<...>`) keeps the response shape
// honest so a consumer iterating the period keys never reads undefined
// (token-svc-07-F6).
function zeroBalances(): Record<PeriodType, string> {
  const out = {} as Record<PeriodType, string>;
  for (const p of ['day', 'week', 'month', 'year'] as PeriodType[]) {
    out[p] = '0';
  }
  return out;
}

function pickBalances(rollups: UsageRollup[], occurredAt: Date): Record<PeriodType, string> {
  const periods = getAllPeriodStarts(occurredAt);
  // Belt-and-suspenders: only use llm rows even if the caller passes a broader slice.
  // The service already scopes to source_type='llm', but this guard prevents a future
  // broadened fetch from silently reintroducing the zero-cost connector_api collision.
  const lookup = new Map(rollups.filter((r) => r.sourceType === 'llm').map((r) => [`${r.periodType}:${new Date(r.periodStart).toISOString()}`, r]));
  const out = {} as Record<PeriodType, string>;
  for (const p of ['day', 'week', 'month', 'year'] as PeriodType[]) {
    const r = lookup.get(`${p}:${periods[p].toISOString()}`);
    out[p] = (r?.totalCostCents ?? 0n).toString();
  }
  return out;
}
