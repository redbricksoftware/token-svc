import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { OrgDiscount } from './org-discount.entity.js';

@Entity({ name: 'org_discount_applications' })
@Index('org_discount_apps_unique_idx', ['orgDiscountId', 'periodStart', 'periodEnd', 'targetSku'], { unique: true })
@Index('org_discount_apps_org_idx', ['orgId', 'periodStart'])
export class OrgDiscountApplication {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'org_discount_id', type: 'uuid' })
  orgDiscountId!: string;

  @ManyToOne(() => OrgDiscount, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_discount_id' })
  orgDiscount?: Relation<OrgDiscount>;

  @Column({ name: 'period_start', type: 'timestamptz' })
  periodStart!: Date;

  @Column({ name: 'period_end', type: 'timestamptz' })
  periodEnd!: Date;

  @Column({ name: 'target_sku', type: 'varchar', length: 128 })
  targetSku!: string;

  @Column({ name: 'gross_cents', type: 'bigint', transformer: bigintTransformer })
  grossCents!: bigint;

  @Column({ name: 'discount_cents', type: 'bigint', transformer: bigintTransformer })
  discountCents!: bigint;

  @Column({ name: 'net_cents', type: 'bigint', transformer: bigintTransformer })
  netCents!: bigint;

  @Column({ name: 'submission_id', type: 'uuid', nullable: true })
  submissionId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
