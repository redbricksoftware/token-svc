import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn, type Relation } from 'typeorm';
import { MeterCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

@Entity({ name: 'org_meter_caps' })
@Index('org_meter_caps_org_meter_idx', ['orgId', 'meterSlug'])
export class OrgMeterCap {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'meter_slug', type: 'varchar', length: 64 })
  meterSlug!: string;

  @Column({ name: 'window', type: 'enum', enum: MeterCapWindowENUM, enumName: 'meter_cap_window' })
  window!: MeterCapWindowENUM;

  @Column({ name: 'dimension_key', type: 'varchar', length: 128, nullable: true })
  dimensionKey!: string | null;

  @Column({ name: 'dimension_value', type: 'varchar', length: 200, nullable: true })
  dimensionValue!: string | null;

  @Column({ name: 'soft_cap_micro', type: 'bigint', nullable: true, transformer: bigintTransformer })
  softCapMicro!: bigint | null;

  @Column({ name: 'hard_cap_micro', type: 'bigint', nullable: true, transformer: bigintTransformer })
  hardCapMicro!: bigint | null;

  @Column({ name: 'threshold_percents', type: 'int', array: true, default: () => "'{}'" })
  thresholdPercents!: number[];

  @Column({ name: 'enforce_hard_cap', type: 'boolean', default: false })
  enforceHardCap!: boolean;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
