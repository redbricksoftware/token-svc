import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class ReparentOrgDto {
  @ApiProperty({ required: false, nullable: true, description: 'New parent organization UUID, or null to promote to root.' })
  @IsOptional()
  @IsUUID()
  parentOrgId!: string | null;
}
