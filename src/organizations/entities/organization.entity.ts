import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity({ name: 'organizations' })
export class Organization {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ name: 'email_recipients', type: 'text', array: true, default: () => "'{}'" }) emailRecipients!: string[];
  @Column({ name: 'alert_webhook_url', type: 'text', nullable: true }) alertWebhookUrl!: string | null;
  @Column({ name: 'alert_webhook_secret', type: 'text', nullable: true }) alertWebhookSecret!: string | null;
  @Column({ name: 'alert_event_filter', type: 'text', array: true, nullable: true }) alertEventFilter!: string[] | null;
  @Column({ name: 'billing_webhook_url', type: 'text', nullable: true }) billingWebhookUrl!: string | null;
  @Column({ name: 'billing_webhook_secret', type: 'text', nullable: true }) billingWebhookSecret!: string | null;
  @Column({ name: 'billing_export_day_of_month', type: 'int', default: 1 }) billingExportDayOfMonth!: number;
  @Column({ type: 'text', default: 'USD' }) currency!: string;
  @Column({ name: 'is_active', type: 'boolean', default: true }) isActive!: boolean;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
