import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export enum FeatureValueTypeENUM {
  BOOLEAN = 'boolean',
  NUMBER = 'number',
  STRING = 'string',
  SINGLE_SELECT = 'single_select',
  MULTI_SELECT = 'multi_select',
}

export type FeatureEntitlementValue = boolean | number | string | string[];

@Entity({ name: 'feature_definitions' })
export class FeatureDefinition {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'key', type: 'varchar', length: 64, unique: true })
  key!: string;

  @Column({ name: 'name', type: 'varchar', length: 160 })
  name!: string;

  @Column({ name: 'description', type: 'text', nullable: true })
  description!: string | null;

  @Column({ name: 'value_type', type: 'varchar', length: 32 })
  valueType!: FeatureValueTypeENUM;

  @Column({ name: 'options', type: 'jsonb', default: () => "'[]'::jsonb" })
  options!: string[];

  @Column({ name: 'default_value', type: 'jsonb', nullable: true })
  defaultValue!: FeatureEntitlementValue | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
