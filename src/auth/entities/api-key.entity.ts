import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn, type Relation } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';

@Entity({ name: 'api_keys' })
@Index('api_keys_prefix_idx', ['keyPrefix'], { where: 'revoked_at IS NULL' })
@Index('api_keys_digest_uq', ['keyDigest'], { unique: true, where: 'revoked_at IS NULL' })
export class ApiKey {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid', nullable: true }) orgId!: string | null;
  // TOKSVC-ARCH-008: matches the migration's `ON DELETE CASCADE` FK. Nullable
  // — admin-scoped keys carry orgId: null by design.
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization> | null;
  @Column({ type: 'text' }) name!: string;
  @Column({ name: 'key_prefix', type: 'text' }) keyPrefix!: string;
  @Column({ name: 'key_hash', type: 'text' }) keyHash!: string;
  /** SHA-256 of the key; null for a key from before that has not been used since. */
  @Column({ name: 'key_digest', type: 'text', nullable: true }) keyDigest!: string | null;
  @Column({ type: 'enum', enum: ['org', 'admin'], enumName: 'api_key_scope' }) scope!: 'org' | 'admin';
  @Column({
    name: 'key_class',
    type: 'enum',
    enum: ['org_runtime', 'org_admin', 'platform_ops'],
    enumName: 'api_key_class',
    default: 'org_runtime',
  })
  keyClass!: 'org_runtime' | 'org_admin' | 'platform_ops';
  @Column({
    name: 'scope_mode',
    type: 'enum',
    enum: ['single_org', 'org_subtree', 'platform'],
    enumName: 'api_key_scope_mode',
    default: 'single_org',
  })
  scopeMode!: 'single_org' | 'org_subtree' | 'platform';
  @Column({ name: 'permissions', type: 'text', array: true, default: () => "'{}'" })
  permissions!: string[];
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;
  @Column({ name: 'mcp_role', type: 'varchar', length: 32, nullable: true }) mcpRole?: 'org_viewer' | 'viewer' | 'operator' | 'billing_admin' | null;
  @Column({ name: 'mcp_scopes', type: 'text', array: true, nullable: true }) mcpScopes?: string[] | null;
  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true }) lastUsedAt!: Date | null;
  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true }) revokedAt!: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
