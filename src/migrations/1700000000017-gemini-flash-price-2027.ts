import { MigrationInterface, QueryRunner } from 'typeorm';

const FROM = '2027-01-01T00:00:00Z';
const MODEL = `(SELECT m."id" FROM "models" m JOIN "llms" l ON l."id" = m."llm_id" WHERE l."slug" = 'google' AND m."slug" = 'gemini-3.8-flash')`;

/**
 * Gemini 3.8 Flash costs $0.75 (input), $3.75 (output) and $0.075 (cached input) per 1M tokens
 * through 2026-12-31, and twice that from 2027-01-01.
 * https://ai.google.dev/gemini-api/docs/pricing and
 * https://cloud.google.com/vertex-ai/generative-ai/pricing (global), read on 2026-12-30.
 *
 * The pages name the day but no time zone. Here it begins at midnight UTC.
 *
 * Only behind the price of the seed: one that an admin has set stays.
 */
export class GeminiFlashPrice20271700000000017 implements MigrationInterface {
  name = 'GeminiFlashPrice20271700000000017';

  public async up(q: QueryRunner): Promise<void> {
    // The owner of the tables is bound by row level security too, unless it is a superuser.
    await q.query(`SELECT set_config('app.scope', 'admin', true)`);
    const seeded = (await q.query(
      `SELECT "id", "model_id" FROM "model_prices"
        WHERE "model_id" = ${MODEL} AND "effective_to" IS NULL AND "effective_from" = '2026-01-01T00:00:00Z'
          AND "input_micro_cents_per_token" = 75 AND "output_micro_cents_per_token" = 375 AND "cache_read_micro_cents_per_token" = 8`,
    )) as Array<{ id: string; model_id: string }>;
    if (seeded.length === 0) return;
    await q.query(`UPDATE "model_prices" SET "effective_to" = $2 WHERE "id" = $1`, [seeded[0].id, FROM]);
    await q.query(
      `INSERT INTO "model_prices" ("model_id", "input_micro_cents_per_token", "output_micro_cents_per_token", "cache_read_micro_cents_per_token", "effective_from")
       VALUES ($1, 150, 750, 15, $2)`,
      [seeded[0].model_id, FROM],
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    // The owner of the tables is bound by row level security too, unless it is a superuser.
    await q.query(`SELECT set_config('app.scope', 'admin', true)`);
    const removed = `"model_id" = ${MODEL} AND "effective_to" IS NULL AND "effective_from" = $1`;
    const [{ count }] = (await q.query(`SELECT COUNT(*)::int AS count FROM "model_prices" WHERE ${removed}`, [FROM])) as Array<{ count: number }>;
    if (count === 0) return;
    await q.query(`DELETE FROM "model_prices" WHERE ${removed}`, [FROM]);
    await q.query(`UPDATE "model_prices" SET "effective_to" = NULL WHERE "model_id" = ${MODEL} AND "effective_to" = $1`, [FROM]);
  }
}
