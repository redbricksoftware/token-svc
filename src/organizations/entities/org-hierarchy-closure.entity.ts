import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity({ name: 'org_hierarchy_closures' })
@Index('org_hierarchy_closures_desc_idx', ['descendantOrgId', 'ancestorOrgId'])
export class OrgHierarchyClosure {
  @PrimaryColumn({ name: 'ancestor_org_id', type: 'uuid' })
  ancestorOrgId!: string;

  @PrimaryColumn({ name: 'descendant_org_id', type: 'uuid' })
  descendantOrgId!: string;

  @Column({ name: 'depth', type: 'integer' })
  depth!: number;
}
