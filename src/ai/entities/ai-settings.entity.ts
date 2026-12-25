import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export const AI_SETTINGS_SINGLETON_ID = 1;

@Entity({ name: 'ai_settings' })
export class AiSettings {
  @PrimaryColumn({ type: 'smallint', default: AI_SETTINGS_SINGLETON_ID })
  id!: number;

  @Column({ type: 'boolean', default: false })
  enabled!: boolean;

  @Column({ type: 'varchar', length: 32, nullable: true })
  provider!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  model!: string | null;

  @Column({ name: 'api_key_enc', type: 'text', nullable: true })
  apiKeyEnc!: string | null;

  @Column({ name: 'base_url', type: 'text', nullable: true })
  baseUrl!: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
