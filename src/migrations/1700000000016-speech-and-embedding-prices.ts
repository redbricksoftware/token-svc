import { MigrationInterface, QueryRunner } from 'typeorm';

interface SeedModel {
  llm: 'openai' | 'cohere' | 'deepgram' | 'elevenlabs' | 'ollama';
  slug: string;
  name: string;
  /** Embeddings: per input token. */
  input?: number;
  /** Speech to text: per second of audio. */
  audioSecond?: number;
  /** Text to speech: per character. */
  char?: number;
}

const NEW_LLMS = [
  { slug: 'cohere', displayName: 'Cohere' },
  { slug: 'deepgram', displayName: 'Deepgram' },
  { slug: 'elevenlabs', displayName: 'ElevenLabs' },
] as const;

/**
 * List prices, pay as you go, read on 2026-12-30 on the pages of the vendors:
 *   OpenAI      https://developers.openai.com/api/docs/pricing
 *   Deepgram    https://deepgram.com/pricing (pre-recorded audio; streaming costs more)
 *   ElevenLabs  https://elevenlabs.io/pricing/api
 *
 * NOT CONFIRMED marks a price that the vendor's page did not show on that day. Check it before
 * you bill by it; POST /v1/admin/catalog/models/:id/prices replaces it.
 */
export const SPEECH_AND_EMBEDDING_MODELS: readonly SeedModel[] = [
  // $0.02, $0.13 and $0.10 per 1M tokens.
  { llm: 'openai', slug: 'text-embedding-3-small', name: 'Text Embedding 3 Small', input: 2 },
  { llm: 'openai', slug: 'text-embedding-3-large', name: 'Text Embedding 3 Large', input: 13 },
  { llm: 'openai', slug: 'text-embedding-ada-002', name: 'Text Embedding Ada 002', input: 10 },
  // $0.10 per 1M tokens. Cohere's pricing page no longer names these models. For the English one it is
  // Cohere's own listing on the AWS Marketplace (prodview-g6xxsylqroumm). NOT CONFIRMED for the other two.
  { llm: 'cohere', slug: 'embed-english-v3.0', name: 'Embed English v3.0', input: 10 },
  { llm: 'cohere', slug: 'embed-multilingual-v3.0', name: 'Embed Multilingual v3.0', input: 10 },
  { llm: 'cohere', slug: 'embed-english-light-v3.0', name: 'Embed English Light v3.0', input: 10 },
  // Run on your own machine.
  { llm: 'ollama', slug: 'nomic-embed-text', name: 'Nomic Embed Text' },
  { llm: 'ollama', slug: 'mxbai-embed-large', name: 'mxbai Embed Large' },
  { llm: 'ollama', slug: 'all-minilm', name: 'all-MiniLM' },

  // $0.006, $0.006 and $0.003 a minute. The last two are billed by tokens; these are OpenAI's estimates.
  { llm: 'openai', slug: 'whisper-1', name: 'Whisper v1', audioSecond: 10_000 },
  { llm: 'openai', slug: 'gpt-4o-transcribe', name: 'GPT-4o Transcribe', audioSecond: 10_000 },
  { llm: 'openai', slug: 'gpt-4o-mini-transcribe', name: 'GPT-4o Mini Transcribe', audioSecond: 5_000 },
  // $0.0043 a minute in one language. In several it is $0.0052, but a usage event does not say which.
  { llm: 'deepgram', slug: 'nova-3', name: 'Nova-3', audioSecond: 7_167 },
  // $0.0043 a minute, from Deepgram's comparison of Nova-2 and Nova-3 (prices of May 2025). The pricing
  // page says only that the prices of older models have not changed.
  { llm: 'deepgram', slug: 'nova-2', name: 'Nova-2', audioSecond: 7_167 },
  // $0.0048 a minute.
  { llm: 'deepgram', slug: 'whisper', name: 'Whisper (Deepgram)', audioSecond: 8_000 },

  // $15 and $30 per 1M characters.
  { llm: 'openai', slug: 'tts-1', name: 'TTS-1', char: 1_500 },
  { llm: 'openai', slug: 'tts-1-hd', name: 'TTS-1 HD', char: 3_000 },
  // $0.08 and $0.04 per 1,000 characters.
  { llm: 'elevenlabs', slug: 'eleven_multilingual_v2', name: 'Eleven Multilingual v2', char: 8_000 },
  { llm: 'elevenlabs', slug: 'eleven_turbo_v2', name: 'Eleven Turbo v2', char: 4_000 },
];

/**
 * Speech and embedding models. Without a price their usage was recorded with an unknown cost.
 *
 * Micro-cents per unit: USD per 1M tokens x 100, USD per second or character x 100,000,000.
 * They begin where the rest of the catalog begins, which is not the day the vendor set them.
 * A model that already has a price keeps it.
 */
export class SpeechAndEmbeddingPrices1700000000016 implements MigrationInterface {
  name = 'SpeechAndEmbeddingPrices1700000000016';

  public async up(q: QueryRunner): Promise<void> {
    // The owner of the tables is bound by row level security too, unless it is a superuser.
    await q.query(`SELECT set_config('app.scope', 'admin', true)`);
    for (const llm of NEW_LLMS) {
      await q.query(`INSERT INTO "llms" ("slug", "display_name") VALUES ($1, $2) ON CONFLICT ("slug") DO NOTHING`, [llm.slug, llm.displayName]);
    }
    for (const m of SPEECH_AND_EMBEDDING_MODELS) {
      await q.query(
        `INSERT INTO "models" ("llm_id", "slug", "display_name") SELECT "id", $2, $3 FROM "llms" WHERE "slug" = $1
         ON CONFLICT ("llm_id", "slug") DO NOTHING`,
        [m.llm, m.slug, m.name],
      );
      await q.query(
        `INSERT INTO "model_prices"
           ("model_id", "input_micro_cents_per_token", "output_micro_cents_per_token", "audio_second_micro_cents", "char_micro_cents", "effective_from")
         SELECT m."id", $3, 0, $4, $5, '2026-01-01T00:00:00Z'::timestamptz
           FROM "models" m JOIN "llms" l ON l."id" = m."llm_id"
          WHERE l."slug" = $1 AND m."slug" = $2
            AND NOT EXISTS (SELECT 1 FROM "model_prices" p WHERE p."model_id" = m."id")`,
        [m.llm, m.slug, m.input ?? 0, m.audioSecond ?? 0, m.char ?? 0],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    // The owner of the tables is bound by row level security too, unless it is a superuser.
    await q.query(`SELECT set_config('app.scope', 'admin', true)`);
    for (const m of SPEECH_AND_EMBEDDING_MODELS) {
      const model = `SELECT m."id" FROM "models" m JOIN "llms" l ON l."id" = m."llm_id" WHERE l."slug" = $1 AND m."slug" = $2`;
      await q.query(`DELETE FROM "model_prices" WHERE "model_id" IN (${model}) AND "effective_from" = '2026-01-01T00:00:00Z' AND "effective_to" IS NULL`, [m.llm, m.slug]);
      // A model that still has a price has one that an admin set. It stays, with its prices.
      await q.query(`DELETE FROM "models" d WHERE d."id" IN (${model}) AND d."display_name" = $3 AND NOT EXISTS (SELECT 1 FROM "model_prices" p WHERE p."model_id" = d."id")`, [m.llm, m.slug, m.name]);
    }
    for (const llm of NEW_LLMS) {
      await q.query(`DELETE FROM "llms" l WHERE l."slug" = $1 AND NOT EXISTS (SELECT 1 FROM "models" m WHERE m."llm_id" = l."id")`, [llm.slug]);
    }
  }
}
