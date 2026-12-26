import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';

@Entity({ name: 'organizations' })
export class Organization {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ name: 'email_recipients', type: 'text', array: true, default: () => "'{}'" }) emailRecipients!: string[];
  @Column({ name: 'alert_webhook_url', type: 'text', nullable: true }) alertWebhookUrl!: string | null;
  @Column({ name: 'alert_webhook_secret', type: 'text', nullable: true }) alertWebhookSecret!: string | null;
  @Column({ name: 'alert_webhook_secret_enc', type: 'bytea', nullable: true }) alertWebhookSecretEnc!: Buffer | null;
  @Column({ name: 'alert_event_filter', type: 'text', array: true, nullable: true }) alertEventFilter!: string[] | null;
  @Column({ name: 'billing_webhook_url', type: 'text', nullable: true }) billingWebhookUrl!: string | null;
  @Column({ name: 'billing_webhook_secret', type: 'text', nullable: true }) billingWebhookSecret!: string | null;
  @Column({ name: 'billing_webhook_secret_enc', type: 'bytea', nullable: true }) billingWebhookSecretEnc!: Buffer | null;
  @Column({ name: 'billing_export_day_of_month', type: 'int', default: 1 }) billingExportDayOfMonth!: number;
  @Column({ type: 'text', default: 'USD' }) currency!: string;
  @Column({ name: 'is_active', type: 'boolean', default: true }) isActive!: boolean;

  // N-level hierarchy & ERP/finance billing ownership
  @Column({ name: 'parent_org_id', type: 'uuid', nullable: true }) parentOrgId!: string | null;
  @Column({ name: 'root_org_id', type: 'uuid' }) rootOrgId!: string;
  @Column({ name: 'depth', type: 'integer', default: 0 }) depth!: number;
  @Column({
    name: 'billing_mode',
    type: 'enum',
    enum: OrgBillingModeENUM,
    enumName: 'org_billing_mode',
    default: OrgBillingModeENUM.INDEPENDENT,
  })
  billingMode!: OrgBillingModeENUM;
  @Column({ name: 'billing_org_id', type: 'uuid' }) billingOrgId!: string;
  @Column({
    name: 'credit_pool_mode',
    type: 'enum',
    enum: OrgCreditPoolModeENUM,
    enumName: 'org_credit_pool_mode',
    default: OrgCreditPoolModeENUM.ISOLATED,
  })
  creditPoolMode!: OrgCreditPoolModeENUM;
  @Column({ name: 'credit_pool_org_id', type: 'uuid' }) creditPoolOrgId!: string;
  @Column({ name: 'erp_entity_code', type: 'text', nullable: true }) erpEntityCode!: string | null;
  @Column({ name: 'cost_center_code', type: 'text', nullable: true }) costCenterCode!: string | null;
  @Column({ name: 'external_billing_id', type: 'text', nullable: true }) externalBillingId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
