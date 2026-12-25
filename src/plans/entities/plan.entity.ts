import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type {
  EntitlementValue,
  PlanCreditPolicyDefaultsDTO,
  PlanFeeDefaultDTO,
  PlanMeterCapDefaultDTO,
} from '@redbricksoftware/token-svc-sdk/types';

@Entity({ name: 'plans' })
export class Plan {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'slug', type: 'varchar', length: 64, unique: true })
  slug!: string;

  @Column({ name: 'name', type: 'varchar', length: 160 })
  name!: string;

  @Column({ name: 'description', type: 'text', nullable: true })
  description!: string | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ name: 'credit_policy_defaults', type: 'jsonb', nullable: true })
  creditPolicyDefaults!: PlanCreditPolicyDefaultsDTO | null;

  @Column({ name: 'fee_defaults', type: 'jsonb', default: () => "'[]'::jsonb" })
  feeDefaults!: PlanFeeDefaultDTO[];

  @Column({ name: 'meter_cap_defaults', type: 'jsonb', default: () => "'[]'::jsonb" })
  meterCapDefaults!: PlanMeterCapDefaultDTO[];

  @Column({ name: 'entitlements', type: 'jsonb', default: () => "'{}'::jsonb" })
  entitlements!: Record<string, EntitlementValue>;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
