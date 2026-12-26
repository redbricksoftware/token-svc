import { ConflictException, Injectable } from '@nestjs/common';
import { DataSource, type SelectQueryBuilder } from 'typeorm';
import { csvEscape } from '../../shared/csv.helpers.js';
import { adoptOldRuns, isOldRun, NOT_BILLED_KIND_SQL } from '../utils/run-contents.js';
import type { BillingExportRun } from '../entities/billing-export-run.entity.js';

const HEADER = 'id,occurred_at,name,description,llm_slug,model_slug,' + 'input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents';

const LLM_SLUG = 'COALESCE(llms.slug, ue.uncatalogued_llm)';
const MODEL_SLUG = 'COALESCE(models.slug, ue.uncatalogued_model)';

@Injectable()
export class CsvStreamService {
  constructor(private readonly ds: DataSource) {}

  async assertConsistentWithFrozenTotal(run: Pick<BillingExportRun, 'id' | 'orgId' | 'totalCostCents' | 'notBilledJson' | 'payloadHash' | 'builtHash'>): Promise<void> {
    const old = isOldRun(run);
    if (old) await this.ds.transaction((em) => adoptOldRuns(em, run.orgId));
    const rows: Array<{ total: string }> = await this.ds.query(
      `SELECT COALESCE(SUM(cost_cents), 0)::text AS total FROM usage_events ue WHERE billing_export_run_id = $1 AND ((${NOT_BILLED_KIND_SQL}) IS NULL OR $2)`,
      [run.id, old || run.notBilledJson === null],
    );
    const liveTotalCents = BigInt(rows[0]?.total ?? '0');
    if (liveTotalCents !== run.totalCostCents) {
      throw new ConflictException(`Billing CSV has drifted from the invoiced total (invoiced=${run.totalCostCents.toString()}¢, current=${liveTotalCents.toString()}¢) — usage_events of this export were modified after it was built.`);
    }
  }

  async *lines(orgId: string, periodStart: Date, periodEnd: Date): AsyncGenerator<string, void, void> {
    yield HEADER + '\n';
    yield* this.rows((qb) => qb.where('ue.org_id = :orgId', { orgId }).andWhere('ue.occurred_at >= :periodStart', { periodStart }).andWhere('ue.occurred_at < :periodEnd', { periodEnd }));
  }

  async *runLines(runId: string): AsyncGenerator<string, void, void> {
    yield `${HEADER},month,not_billed\n`;
    const notBilled = `CASE WHEN run.not_billed_json IS NOT NULL THEN ${NOT_BILLED_KIND_SQL} END AS not_billed`;
    yield* this.rows(
      (qb) => qb.addSelect(notBilled).innerJoin('billing_export_runs', 'run', 'run.id = ue.billing_export_run_id').where('run.id = :runId', { runId }),
      [monthOf, (row) => row.not_billed],
    );
  }

  private async *rows(
    of: (qb: SelectQueryBuilder<object>) => SelectQueryBuilder<object>,
    more: Array<(row: Record<string, unknown>) => unknown> = [],
  ): AsyncGenerator<string, void, void> {
    const useQueryRunner = typeof this.ds.createQueryRunner === 'function';
    const qr = useQueryRunner ? this.ds.createQueryRunner() : null;
    if (qr) {
      await qr.connect();
      await qr.startTransaction('READ COMMITTED');
    }

    let stream: AsyncIterable<unknown> | undefined;
    try {
      const qbBase = qr ? this.ds.createQueryBuilder(qr) : this.ds.createQueryBuilder();
      stream = await of(
        qbBase
          .select([
            'ue.id AS id',
            'ue.occurred_at AS occurred_at',
            'ue.name AS name',
            'ue.description AS description',
            `${LLM_SLUG} AS llm_slug`,
            `${MODEL_SLUG} AS model_slug`,
            'ue.input_tokens AS input_tokens',
            'ue.output_tokens AS output_tokens',
            'ue.cache_write_tokens AS cache_write_tokens',
            'ue.cache_read_tokens AS cache_read_tokens',
            'ue.cost_cents AS cost_cents',
          ])
          .from('usage_events', 'ue')
          .leftJoin('models', 'models', 'models.id = ue.model_id')
          .leftJoin('llms', 'llms', 'llms.id = models.llm_id'),
      )
        .orderBy('ue.occurred_at', 'ASC')
        .stream();

      for await (const row of stream) {
        yield csvLine(row as Record<string, unknown>, more) + '\n';
      }
      if (qr?.isTransactionActive) {
        await qr.commitTransaction();
      }
    } catch (err) {
      if (qr?.isTransactionActive) {
        try {
          await qr.rollbackTransaction();
        } catch {
          // Preserve original stream error.
        }
      }
      throw err;
    } finally {
      if (stream && typeof (stream as unknown as { destroy?: (err?: Error) => void }).destroy === 'function') {
        try {
          (stream as unknown as { destroy: () => void }).destroy();
        } catch {
          // Intentionally ignored — stream is already being torn down.
        }
      }
      if (qr) {
        await qr.release();
      }
    }
  }
}

const monthOf = (row: Record<string, unknown>): string => (row.occurred_at as Date).toISOString().slice(0, 7);

function csvLine(row: Record<string, unknown>, more: Array<(row: Record<string, unknown>) => unknown>): string {
  return [
    row.id,
    row.occurred_at instanceof Date ? row.occurred_at.toISOString() : row.occurred_at,
    row.name,
    row.description,
    row.llm_slug,
    row.model_slug,
    row.input_tokens,
    row.output_tokens,
    row.cache_write_tokens,
    row.cache_read_tokens,
    row.cost_cents ?? 'unknown',
    ...more.map((column) => column(row)),
  ]
    .map(csvEscape)
    .join(',');
}
