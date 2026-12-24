import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Model } from './model.entity.js';

@Entity({ name: 'model_prices' })
export class ModelPrice {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'model_id', type: 'uuid' }) modelId!: string;
  @ManyToOne(() => Model, (m) => m.prices)
  @JoinColumn({ name: 'model_id' })
  model?: Relation<Model>;

  @Column({ name: 'input_micro_cents_per_token', type: 'bigint', transformer: bigintTransformer }) inputMicroCentsPerToken!: bigint;
  @Column({ name: 'output_micro_cents_per_token', type: 'bigint', transformer: bigintTransformer }) outputMicroCentsPerToken!: bigint;
  @Column({ name: 'cache_write_micro_cents_per_token', type: 'bigint', default: '0', transformer: bigintTransformer }) cacheWriteMicroCentsPerToken!: bigint;
  @Column({ name: 'cache_read_micro_cents_per_token', type: 'bigint', default: '0', transformer: bigintTransformer }) cacheReadMicroCentsPerToken!: bigint;

  // Non-token billing units. Zero for ordinary per-token models. Populated for
  // speech-to-text (per audio-second) and text-to-speech (per character) models
  // whose runner components meter durationSec / characterCount instead of tokens.
  @Column({ name: 'audio_second_micro_cents', type: 'bigint', default: '0', transformer: bigintTransformer }) audioSecondMicroCents!: bigint;
  @Column({ name: 'char_micro_cents', type: 'bigint', default: '0', transformer: bigintTransformer }) charMicroCents!: bigint;

  @Column({ name: 'effective_from', type: 'timestamptz' }) effectiveFrom!: Date;
  @Column({ name: 'effective_to', type: 'timestamptz', nullable: true }) effectiveTo!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
