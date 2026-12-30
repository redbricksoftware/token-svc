import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { Llm } from '../catalog/entities/llm.entity.js';
import { ModelPrice } from '../catalog/entities/model-price.entity.js';
import { Model } from '../catalog/entities/model.entity.js';
import { CatalogService } from '../catalog/services/catalog.service.js';
import { CostService } from '../usage/services/cost.service.js';
import { SpeechAndEmbeddingPrices1700000000016 } from './1700000000016-speech-and-embedding-prices.js';
import { GeminiFlashPrice20271700000000017 } from './1700000000017-gemini-flash-price-2027.js';

jest.setTimeout(180_000);

const NO_TOKENS = { inputTokens: 0n, outputTokens: 0n, cacheWriteTokens: 0n, cacheReadTokens: 0n };

describe('prices of the seeded catalog (int)', () => {
  let ds: DataSource;
  const catalog = () => new CatalogService(ds.getRepository(Llm), ds.getRepository(Model), ds.getRepository(ModelPrice), ds);
  const migrate = (m: { up: typeof SpeechAndEmbeddingPrices1700000000016.prototype.up; down: typeof SpeechAndEmbeddingPrices1700000000016.prototype.down }, way: 'up' | 'down') => ds.transaction((em) => m[way](em.queryRunner!));
  const modelId = async (slug: string) => (await ds.query<Array<{ id: string }>>(`SELECT id FROM models WHERE slug = $1`, [slug]))[0].id;

  beforeEach(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: databaseUrl, entities: [Llm, Model, ModelPrice] });
    await ds.initialize();
  });
  afterEach(() => ds?.destroy());

  describe('speech and embeddings', () => {
    /** In cents: what the vendor lists for a million tokens, an hour of audio or a million characters. */
    it.each([
      ['openai', 'text-embedding-3-small', { inputTokens: 1_000_000n }, 2],
      ['openai', 'text-embedding-3-large', { inputTokens: 1_000_000n }, 13],
      ['openai', 'text-embedding-ada-002', { inputTokens: 1_000_000n }, 10],
      ['cohere', 'embed-english-v3.0', { inputTokens: 1_000_000n }, 10],
      ['cohere', 'embed-multilingual-v3.0', { inputTokens: 1_000_000n }, 10],
      ['cohere', 'embed-english-light-v3.0', { inputTokens: 1_000_000n }, 10],
      ['ollama', 'nomic-embed-text', { inputTokens: 1_000_000n }, 0],
      ['openai', 'whisper-1', { durationSec: 3600 }, 36],
      ['openai', 'gpt-4o-transcribe', { durationSec: 3600 }, 36],
      ['openai', 'gpt-4o-mini-transcribe', { durationSec: 3600 }, 18],
      ['deepgram', 'nova-3', { durationSec: 3600 }, 25.8],
      ['deepgram', 'nova-2', { durationSec: 3600 }, 25.8],
      ['deepgram', 'whisper', { durationSec: 3600 }, 28.8],
      ['openai', 'tts-1', { characterCount: 1_000_000n }, 1500],
      ['openai', 'tts-1-hd', { characterCount: 1_000_000n }, 3000],
      ['elevenlabs', 'eleven_multilingual_v2', { characterCount: 1_000_000n }, 8000],
      ['elevenlabs', 'eleven_turbo_v2', { characterCount: 1_000_000n }, 4000],
    ])('%s %s costs what the vendor lists', async (llm, slug, use, cents) => {
      const { price } = await catalog().resolvePriceAt(llm, slug, new Date());
      const { inputTokens = 0n, ...units } = use as { inputTokens?: bigint; durationSec?: number; characterCount?: bigint };
      expect(Number(new CostService().microCents(price, { ...NO_TOKENS, inputTokens }, units)) / 1_000_000).toBeCloseTo(cents, 2);
    });

    it('can be taken back and put on again, and keeps a price that is already there', async () => {
      const m = new SpeechAndEmbeddingPrices1700000000016();
      await migrate(m, 'down');
      await expect(catalog().resolvePriceAt('deepgram', 'nova-3', new Date())).rejects.toThrow("Unknown LLM 'deepgram'");
      const c = catalog();
      await c.createLlm('deepgram', 'House Deepgram');
      const { id } = await c.createModel('deepgram', 'nova-3', 'House Nova');
      await c.setCurrentPrice(id, { input: 0n, output: 0n, cw: 0n, cr: 0n, audioSec: 1n });
      await migrate(m, 'up');
      expect((await catalog().resolvePriceAt('deepgram', 'nova-3', new Date())).price.audioSecondMicroCents).toBe(1n);
      expect((await catalog().resolvePriceAt('openai', 'tts-1', new Date())).price.charMicroCents).toBe(1500n);
      await migrate(m, 'down');
      expect((await catalog().resolvePriceAt('deepgram', 'nova-3', new Date())).price.audioSecondMicroCents).toBe(1n);
      await expect(catalog().resolvePriceAt('openai', 'tts-1', new Date())).rejects.toThrow('Unknown model');
    });
  });

  describe('Gemini 3.8 Flash', () => {
    const ratesAt = async (at: string): Promise<number[]> => {
      const { price } = await catalog().resolvePriceAt('google', 'gemini-3.8-flash', new Date(at));
      return [price.inputMicroCentsPerToken, price.outputMicroCentsPerToken, price.cacheReadMicroCentsPerToken].map(Number);
    };

    it('costs twice as much from 2027-01-01', async () => {
      expect(await ratesAt('2026-12-31T23:59:59.999Z')).toEqual([75, 375, 8]);
      expect(await ratesAt('2027-01-01T00:00:00Z')).toEqual([150, 750, 15]);
    });

    it('can be taken back and put on again', async () => {
      const m = new GeminiFlashPrice20271700000000017();
      await migrate(m, 'down');
      expect(await ratesAt('2027-06-01T00:00:00Z')).toEqual([75, 375, 8]);
      await migrate(m, 'up');
      expect(await ratesAt('2027-06-01T00:00:00Z')).toEqual([150, 750, 15]);
    });

    it('keeps the price that an admin has set', async () => {
      const m = new GeminiFlashPrice20271700000000017();
      await migrate(m, 'down');
      await catalog().setCurrentPrice(await modelId('gemini-3.8-flash'), { input: 99n, output: 999n, cw: 0n, cr: 9n });
      await migrate(m, 'up');
      expect(await ratesAt('2028-01-01T00:00:00Z')).toEqual([99, 999, 9]);
    });
  });

  describe('a price that begins later', () => {
    const DAY = 86_400_000;
    let id: string;
    beforeEach(async () => {
      id = await modelId('gemini-4-neon');
      const from = new Date(Date.now() + DAY);
      await ds.query(`UPDATE model_prices SET effective_to = $2 WHERE model_id = $1`, [id, from]);
      await ds.query(`INSERT INTO model_prices (model_id, input_micro_cents_per_token, output_micro_cents_per_token, effective_from) VALUES ($1, 7000, 7000, $2)`, [id, from]);
    });
    const listed = async () => (await catalog().listModelsByLlmSlug('google')).items.find((m) => m.id === id)?.currentPrice?.inputMicroCentsPerToken;

    it('is not listed as the current one', async () => {
      expect(await listed()).toBe(300n);
    });

    it('gives way to a price that an admin sets now', async () => {
      await catalog().setCurrentPrice(id, { input: 5n, output: 5n, cw: 0n, cr: 0n });
      expect(await listed()).toBe(5n);
      for (const at of [Date.now() + 1000, Date.now() + 2 * DAY]) {
        expect((await catalog().resolvePriceAt('google', 'gemini-4-neon', new Date(at))).price.inputMicroCentsPerToken).toBe(5n);
      }
      const prices = await catalog().listPriceHistory(id);
      expect(prices.items.every((p) => p.effectiveTo === null || p.effectiveTo >= p.effectiveFrom)).toBe(true);
      const [set, before] = [5n, 300n].map((input) => prices.items.find((p) => p.inputMicroCentsPerToken === input)!);
      expect(before.effectiveTo).toEqual(set.effectiveFrom); // no gap and no overlap
    });
  });
});
