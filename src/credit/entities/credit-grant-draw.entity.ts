import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

/** Credits one period close took from one grant. On a negative ADJUSTMENT: how much of the clawback was applied. */
@Entity({ name: 'credit_grant_draws' })
@Index('credit_grant_draw_close_grant_uq', ['closeId', 'grantId'], { unique: true })
@Index('credit_grant_draw_grant_idx', ['grantId'])
@Index('credit_grant_draws_org_grant_idx', ['orgId', 'grantId'])
export class CreditGrantDraw {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  @Column({ name: 'close_id', type: 'uuid' }) closeId!: string;
  @Column({ name: 'grant_id', type: 'uuid' }) grantId!: string;
  @Column({ name: 'credits', type: 'bigint', transformer: bigintTransformer }) credits!: bigint;
}
