import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, OneToMany, PrimaryGeneratedColumn, Unique, UpdateDateColumn, type Relation } from 'typeorm';
import { Llm } from './llm.entity.js';
import { ModelPrice } from './model-price.entity.js';

@Entity({ name: 'models' })
@Unique(['llmId', 'slug'])
export class Model {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'llm_id', type: 'uuid' }) llmId!: string;
  @ManyToOne(() => Llm, (l) => l.models)
  @JoinColumn({ name: 'llm_id' })
  llm?: Relation<Llm>;
  @Column({ type: 'text' }) slug!: string;
  @Column({ name: 'display_name', type: 'text' }) displayName!: string;
  @Column({ name: 'is_active', type: 'boolean', default: true }) isActive!: boolean;
  @Column({ name: 'retired_at', type: 'timestamptz', nullable: true }) retiredAt!: Date | null;
  @Column({ name: 'max_context_tokens', type: 'integer', default: 0 }) maxContextTokens!: number;
  @Column({ name: 'supports_tool_calling', type: 'boolean', default: false }) supportsToolCalling!: boolean;
  @Column({ name: 'supports_structured_output', type: 'boolean', default: false }) supportsStructuredOutput!: boolean;
  @Column({ name: 'supports_streaming', type: 'boolean', default: false }) supportsStreaming!: boolean;
  @Column({ name: 'supports_vision', type: 'boolean', default: false }) supportsVision!: boolean;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;

  @OneToMany(() => ModelPrice, (p) => p.model) prices?: Relation<ModelPrice[]>;
}
