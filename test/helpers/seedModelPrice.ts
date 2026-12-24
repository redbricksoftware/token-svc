/**
 * Inserts one llm + model + model_price row so that usage_events FK constraints
 * on model_id and model_price_id can be satisfied in e2e tests.
 *
 * Idempotent: uses ON CONFLICT DO NOTHING so re-runs don't fail.
 */
import type { DataSource } from 'typeorm';

export interface ModelPriceSeed {
  modelId: string;
  modelPriceId: string;
}

export async function seedModelPrice(ds: DataSource): Promise<ModelPriceSeed> {
  // Fixed UUIDs so the helper is stable across re-runs.
  const llmId = '00000000-0000-0000-0000-000000000001';
  const modelId = '00000000-0000-0000-0000-000000000002';
  const modelPriceId = '00000000-0000-0000-0000-000000000003';

  await ds.query(
    `INSERT INTO llms (id, slug, display_name, created_at, updated_at)
     VALUES ($1, 'test-llm', 'Test LLM', now(), now())
     ON CONFLICT (slug) DO NOTHING`,
    [llmId],
  );

  await ds.query(
    `INSERT INTO models (id, llm_id, slug, display_name, is_active, created_at, updated_at)
     VALUES ($1, $2, 'test-model', 'Test Model', true, now(), now())
     ON CONFLICT (llm_id, slug) DO NOTHING`,
    [modelId, llmId],
  );

  await ds.query(
    `INSERT INTO model_prices (id, model_id, input_micro_cents_per_token, output_micro_cents_per_token,
                               cache_write_micro_cents_per_token, cache_read_micro_cents_per_token,
                               effective_from, effective_to, created_at)
     VALUES ($1, $2, 300, 1500, 37, 30, '2020-01-01', null, now())
     ON CONFLICT DO NOTHING`,
    [modelPriceId, modelId],
  );

  return { modelId, modelPriceId };
}
