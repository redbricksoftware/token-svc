import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, ValidateNested } from 'class-validator';
import { PostAdminUsageDto } from './post-admin-usage.dto.js';
import { PostUsageDto } from './post-usage.dto.js';

export class PostUsageBatchDto {
  @ApiProperty({ type: [PostUsageDto], minItems: 1, maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PostUsageDto)
  events!: PostUsageDto[];
}

export class PostAdminUsageBatchDto {
  @ApiProperty({ type: [PostAdminUsageDto], minItems: 1, maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PostAdminUsageDto)
  events!: PostAdminUsageDto[];
}
