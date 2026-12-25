import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import {
  MeterRateCardStatusENUM,
  PricingModelENUM,
  type PricingTierDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Meter } from './meter.entity.js';

@Entity({ name: 'meter_rate_cards' })
export class MeterRateCard {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'meter_id', type: 'uuid' })
  meterId!: string;

  @ManyToOne(() => Meter, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'meter_id' })
  meter?: Relation<Meter>;

  @Column({ name: 'org_id', type: 'uuid', nullable: true })
  orgId!: string | null;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization> | null;

  @Column({ name: 'version', type: 'varchar', length: 32 })
  version!: string;

  @Column({
    name: 'status',
    type: 'enum',
    enum: MeterRateCardStatusENUM,
    enumName: 'meter_rate_card_status',
    default: MeterRateCardStatusENUM.DRAFT,
  })
  status!: MeterRateCardStatusENUM;

  @Column({ name: 'pricing_model', type: 'enum', enum: PricingModelENUM, enumName: 'pricing_model_type' })
  pricingModel!: PricingModelENUM;

  @Column({ name: 'currency', type: 'varchar', length: 8, default: 'USD' })
  currency!: string;

  @Column({ name: 'unit_price_micro_cents', type: 'bigint', default: '0', transformer: bigintTransformer })
  unitPriceMicroCents: bigint = 0n;

  @Column({ name: 'package_size_micro', type: 'bigint', nullable: true, transformer: bigintTransformer })
  packageSizeMicro!: bigint | null;

  @Column({ name: 'included_quantity_micro', type: 'bigint', default: '0', transformer: bigintTransformer })
  includedQuantityMicro: bigint = 0n;

  @Column({ name: 'minimum_charge_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  minimumChargeCents!: bigint | null;

  @Column({ name: 'maximum_charge_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  maximumChargeCents!: bigint | null;

  @Column({ name: 'tiers', type: 'jsonb', nullable: true })
  tiers!: PricingTierDTO[] | null;

  @Column({ name: 'effective_from', type: 'timestamptz', default: () => 'now()' })
  effectiveFrom!: Date;

  @Column({ name: 'published_at', type: 'timestamptz', nullable: true })
  publishedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
