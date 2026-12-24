import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';
export class IssueKeyDto {
  @ApiProperty() @IsString() @MaxLength(200) name!: string;
}
