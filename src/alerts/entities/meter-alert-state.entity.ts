import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';
import { OrgMeterCap } from '../../meters/entities/org-meter-cap.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

@Entity({ name: 'meter_alert_state' })
export class MeterAlertState {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @PrimaryColumn({ name: 'cap_id', type: 'uuid' })
  capId!: string;

  @ManyToOne(() => OrgMeterCap, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'cap_id' })
  cap?: Relation<OrgMeterCap>;

  @PrimaryColumn({ name: 'window_key', type: 'varchar', length: 32 })
  windowKey!: string;

  @PrimaryColumn({ name: 'threshold_kind', type: 'varchar', length: 32 })
  thresholdKind!: string;

  @Column({ name: 'meter_slug', type: 'varchar', length: 64 })
  meterSlug!: string;

  @Column({ name: 'used_micro', type: 'bigint', transformer: bigintTransformer })
  usedMicro!: bigint;

  @Column({ name: 'limit_micro', type: 'bigint', transformer: bigintTransformer })
  limitMicro!: bigint;

  @Column({ name: 'fired_at', type: 'timestamptz', default: () => 'now()' })
  firedAt!: Date;

  @Column({ name: 'webhook_delivered_at', type: 'timestamptz', nullable: true })
  webhookDeliveredAt!: Date | null;

  @Column({ name: 'delivered_at', type: 'timestamptz', nullable: true })
  deliveredAt!: Date | null;

  /** Who has the email already. */
  @Column({ name: 'emailed_to', type: 'text', array: true, default: () => "'{}'" }) emailedTo!: string[];
  /** When a sweep last took it, as long as it is undelivered. */
  @Column({ name: 'swept_at', type: 'timestamptz', nullable: true }) sweptAt!: Date | null;
}
