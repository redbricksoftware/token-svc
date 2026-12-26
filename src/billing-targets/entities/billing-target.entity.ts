import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn, type Relation } from 'typeorm';
import {
  BillingTargetCadenceENUM,
  BillingTargetTypeENUM,
  type BillingTargetConfigDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';

@Entity({ name: 'billing_targets' })
@Index('billing_targets_org_active_idx', ['orgId', 'isActive'])
export class BillingTarget {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'org_id', type: 'uuid', nullable: true })
  orgId!: string | null;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization> | null;

  @Column({ name: 'name', type: 'varchar', length: 200 })
  name!: string;

  @Column({ name: 'type', type: 'enum', enum: BillingTargetTypeENUM, enumName: 'billing_target_type' })
  type!: BillingTargetTypeENUM;

  @Column({
    name: 'cadence',
    type: 'enum',
    enum: BillingTargetCadenceENUM,
    enumName: 'billing_target_cadence',
    default: BillingTargetCadenceENUM.MANUAL,
  })
  cadence!: BillingTargetCadenceENUM;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ name: 'config', type: 'jsonb' })
  config!: BillingTargetConfigDTO;

  @Column({ name: 'config_enc', type: 'bytea', nullable: true })
  configEnc!: Buffer | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
