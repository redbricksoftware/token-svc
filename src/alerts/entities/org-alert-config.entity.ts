import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, JoinColumn, type Relation } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';

@Entity({ name: 'org_alert_configs' })
export class OrgAlertConfig {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'alert_webhook_url', type: 'varchar', length: 2048, nullable: true })
  alertWebhookUrl!: string | null;

  @Column({ name: 'alert_webhook_secret', type: 'varchar', length: 256, nullable: true })
  alertWebhookSecret!: string | null;

  @Column({ name: 'alert_email_recipients', type: 'text', array: true, default: () => "'{}'" })
  alertEmailRecipients!: string[];

  @Column({ name: 'enabled', type: 'boolean', default: true })
  enabled!: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
