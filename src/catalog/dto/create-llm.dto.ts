import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

export class CreateLlmDto {
  @ApiProperty() @IsString() @MaxLength(100) slug!: string;
  @ApiProperty() @IsString() @MaxLength(200) displayName!: string;
}
