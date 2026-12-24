import { MigrationInterface, QueryRunner } from 'typeorm';

interface SeedModel {
  llm: 'anthropic' | 'openai' | 'google';
  slug: string;
  name: string;
  contextTokens: number;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

const LLMS = [
  { slug: 'anthropic', displayName: 'Anthropic' },
  { slug: 'openai', displayName: 'OpenAI' },
  { slug: 'google', displayName: 'Google' },
  { slug: 'ollama', displayName: 'Ollama' },
] as const;

const MODELS: readonly SeedModel[] = [
  { llm: 'anthropic', slug: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextTokens: 1_000_000, input: 800, output: 4000, cacheWrite: 1000, cacheRead: 20 },
  { llm: 'anthropic', slug: 'claude-opus-5-6', name: 'Claude Opus 5.6', contextTokens: 1_000_000, input: 400, output: 2000, cacheWrite: 500, cacheRead: 20 },
  { llm: 'anthropic', slug: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', contextTokens: 1_000_000, input: 200, output: 1000, cacheWrite: 250, cacheRead: 10 },
  { llm: 'anthropic', slug: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextTokens: 1_000_000, input: 10, output: 50, cacheWrite: 13, cacheRead: 1 },
  { llm: 'openai', slug: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextTokens: 1_050_000, input: 800, output: 4000, cacheWrite: 1000, cacheRead: 40 },
  { llm: 'openai', slug: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextTokens: 1_050_000, input: 200, output: 1000, cacheWrite: 250, cacheRead: 10 },
  { llm: 'openai', slug: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextTokens: 1_050_000, input: 100, output: 500, cacheWrite: 125, cacheRead: 5 },
  { llm: 'openai', slug: 'gpt-6-luna', name: 'GPT-6 Luna', contextTokens: 1_050_000, input: 10, output: 50, cacheWrite: 13, cacheRead: 1 },
  { llm: 'google', slug: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextTokens: 0, input: 125, output: 1000, cacheWrite: 0, cacheRead: 31 },
  { llm: 'google', slug: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', contextTokens: 0, input: 75, output: 375, cacheWrite: 0, cacheRead: 8 },
  { llm: 'google', slug: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', contextTokens: 0, input: 30, output: 250, cacheWrite: 0, cacheRead: 3 },
  { llm: 'google', slug: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', contextTokens: 0, input: 150, output: 750, cacheWrite: 0, cacheRead: 8 },
  { llm: 'google', slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', contextTokens: 0, input: 400, output: 2000, cacheWrite: 0, cacheRead: 20 },
  { llm: 'google', slug: 'gemini-4-neon', name: 'Gemini 4 Neon', contextTokens: 0, input: 300, output: 1500, cacheWrite: 0, cacheRead: 15 },
  { llm: 'google', slug: 'gemini-helium', name: 'Gemini Helium', contextTokens: 0, input: 150, output: 750, cacheWrite: 0, cacheRead: 8 },
];

/**
 * Seeds the default LLM providers, current model catalog, capabilities, and
 * initial pricing rows (micro-cents per token = USD per Mtok × 100).
 * Idempotent: safe to re-run against an already-populated catalog.
 */
export class SeedCatalog1700000000001 implements MigrationInterface {
  name = 'SeedCatalog1700000000001';

  public async up(q: QueryRunner): Promise<void> {
    for (const llm of LLMS) {
      await q.query(
        `INSERT INTO "llms" ("slug", "display_name") VALUES ($1, $2) ON CONFLICT ("slug") DO NOTHING`,
        [llm.slug, llm.displayName],
      );
    }

    for (const m of MODELS) {
      const capable = m.contextTokens > 0;
      await q.query(
        `INSERT INTO "models"
           ("llm_id", "slug", "display_name", "max_context_tokens",
            "supports_tool_calling", "supports_structured_output", "supports_streaming", "supports_vision")
         SELECT "id", $2, $3, $4, $5, $5, $5, $5 FROM "llms" WHERE "slug" = $1
         ON CONFLICT ("llm_id", "slug") DO NOTHING`,
        [m.llm, m.slug, m.name, m.contextTokens, capable],
      );
      await q.query(
        `INSERT INTO "model_prices"
           ("model_id", "input_micro_cents_per_token", "output_micro_cents_per_token",
            "cache_write_micro_cents_per_token", "cache_read_micro_cents_per_token",
            "audio_second_micro_cents", "char_micro_cents", "effective_from", "effective_to")
         SELECT m."id", $3, $4, $5, $6, 0, 0, '2026-01-01T00:00:00Z'::timestamptz, NULL
           FROM "models" m JOIN "llms" l ON l."id" = m."llm_id"
          WHERE l."slug" = $1 AND m."slug" = $2
            AND NOT EXISTS (SELECT 1 FROM "model_prices" p WHERE p."model_id" = m."id" AND p."effective_to" IS NULL)`,
        [m.llm, m.slug, m.input, m.output, m.cacheWrite, m.cacheRead],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const m of MODELS) {
      await q.query(
        `DELETE FROM "model_prices" WHERE "model_id" IN (
           SELECT m."id" FROM "models" m JOIN "llms" l ON l."id" = m."llm_id"
            WHERE l."slug" = $1 AND m."slug" = $2
         )`,
        [m.llm, m.slug],
      );
      await q.query(
        `DELETE FROM "models" WHERE "slug" = $2 AND "llm_id" IN (SELECT "id" FROM "llms" WHERE "slug" = $1)`,
        [m.llm, m.slug],
      );
    }
    for (const llm of LLMS) {
      await q.query(`DELETE FROM "llms" WHERE "slug" = $1`, [llm.slug]);
    }
  }
}
