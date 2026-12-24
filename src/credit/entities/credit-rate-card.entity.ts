import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, Unique, VersionColumn } from 'typeorm';
import { CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';

@Entity({ name: 'credit_rate_cards' })
@Unique('credit_rate_cards_slug_version_uq', ['slug', 'version'])
@Index('credit_rate_cards_model_status_idx', ['llmSlug', 'modelSlug', 'status'])
export class CreditRateCard {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'slug', type: 'varchar', length: 64 })
  slug!: string;

  @Column({ name: 'version', type: 'varchar', length: 16 })
  version!: string;

  @Column({
    name: 'status',
    type: 'enum',
    enum: CreditRateCardStatusENUM,
    enumName: 'credit_rate_card_status',
    default: CreditRateCardStatusENUM.DRAFT,
  })
  status!: CreditRateCardStatusENUM;

  @Column({ name: 'llm_slug', type: 'varchar', length: 64 })
  llmSlug!: string;

  @Column({ name: 'model_slug', type: 'varchar', length: 128 })
  modelSlug!: string;

  @Column({ name: 'in_per_credit', type: 'integer' })
  inPerCredit!: number;

  @Column({ name: 'out_per_credit', type: 'integer' })
  outPerCredit!: number;

  @Column({ name: 'cache_read_per_credit', type: 'integer' })
  cacheReadPerCredit!: number;

  @Column({ name: 'cache_write_per_credit', type: 'integer' })
  cacheWritePerCredit!: number;

  @Column({ name: 'margin_target_bps', type: 'integer', default: 15000 })
  marginTargetBps!: number;

  @Column({ name: 'margin_floor_bps', type: 'integer', default: 12000 })
  marginFloorBps!: number;

  @Column({ name: 'computed_blended_margin_bps', type: 'integer', nullable: true })
  computedBlendedMarginBps!: number | null;

  @Column({ name: 'model_price_id_at_publish', type: 'uuid', nullable: true })
  modelPriceIdAtPublish!: string | null;

  @Column({ name: 'rate_change_note', type: 'text', nullable: true })
  rateChangeNote!: string | null;

  @Column({ name: 'published_at', type: 'timestamptz', nullable: true })
  publishedAt!: Date | null;

  @Column({ name: 'published_by', type: 'varchar', length: 200, nullable: true })
  publishedBy!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @VersionColumn({ name: 'revision', type: 'integer', default: 1 })
  revision!: number;
}
