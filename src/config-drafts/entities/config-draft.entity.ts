import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { ConfigDraftPayload } from '../dto/config-drafts.dto.js';

export enum ConfigDraftKindENUM {
  PLATFORM_SETUP = 'PLATFORM_SETUP',
  ORG_DEAL = 'ORG_DEAL',
}

export enum ConfigDraftStatusENUM {
  DRAFT = 'DRAFT',
  APPLIED = 'APPLIED',
  DISCARDED = 'DISCARDED',
}

@Entity('config_drafts')
@Index('config_drafts_status_updated_idx', ['status', 'updatedAt'])
export class ConfigDraft {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'enum', enum: ConfigDraftKindENUM, enumName: 'config_draft_kind' })
  kind!: ConfigDraftKindENUM;

  @Column({
    type: 'enum',
    enum: ConfigDraftStatusENUM,
    enumName: 'config_draft_status',
    default: ConfigDraftStatusENUM.DRAFT,
  })
  status!: ConfigDraftStatusENUM;

  @Column({ type: 'varchar', length: 200 })
  title!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ name: 'source_summary', type: 'text', nullable: true })
  sourceSummary!: string | null;

  @Column({ name: 'org_id', type: 'uuid', nullable: true })
  orgId!: string | null;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  payload!: ConfigDraftPayload;

  @Column({ name: 'applied_summary', type: 'jsonb', nullable: true })
  appliedSummary!: Record<string, unknown> | null;

  @Column({ name: 'created_by', type: 'varchar', length: 128, nullable: true })
  createdBy!: string | null;

  @Column({ name: 'updated_by', type: 'varchar', length: 128, nullable: true })
  updatedBy!: string | null;

  @Column({ name: 'applied_by', type: 'varchar', length: 128, nullable: true })
  appliedBy!: string | null;

  @Column({ name: 'applied_at', type: 'timestamptz', nullable: true })
  appliedAt!: Date | null;

  @Column({ name: 'discarded_at', type: 'timestamptz', nullable: true })
  discardedAt!: Date | null;

  @Column({ type: 'integer', default: 1 })
  revision!: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
