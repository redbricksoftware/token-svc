import { Column, CreateDateColumn, Entity, JoinColumn, OneToOne, PrimaryColumn, type Relation } from 'typeorm';
import { Organization } from '../organizations/entities/organization.entity.js';

@Entity({ name: 'org_encryption_keys' })
export class OrgEncryptionKey {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @OneToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'key_version', type: 'integer', default: 1 })
  keyVersion!: number;

  @Column({ name: 'wrapped_dek', type: 'bytea' })
  wrappedDek!: Buffer;

  @Column({ name: 'kek_id', type: 'text' })
  kekId!: string;

  @Column({ name: 'status', type: 'text', default: 'active' })
  status!: 'active' | 'rotated' | 'shredded';

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'rotated_at', type: 'timestamptz', nullable: true })
  rotatedAt!: Date | null;
}
