import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class CreateModelDto {
  @ApiProperty() @IsString() @MaxLength(100) llmSlug!: string;
  @ApiProperty() @IsString() @MaxLength(200) slug!: string;
  @ApiProperty() @IsString() @MaxLength(200) displayName!: string;

  @ApiPropertyOptional({ description: 'Defaults to 0 (conservative) when omitted.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  maxContextTokens?: number;

  @ApiPropertyOptional({ description: 'Defaults to false (conservative) when omitted.' })
  @IsOptional()
  @IsBoolean()
  supportsToolCalling?: boolean;

  @ApiPropertyOptional({ description: 'Defaults to false (conservative) when omitted.' })
  @IsOptional()
  @IsBoolean()
  supportsStructuredOutput?: boolean;

  @ApiPropertyOptional({ description: 'Defaults to false (conservative) when omitted.' })
  @IsOptional()
  @IsBoolean()
  supportsStreaming?: boolean;

  @ApiPropertyOptional({ description: 'Defaults to false (conservative) when omitted.' })
  @IsOptional()
  @IsBoolean()
  supportsVision?: boolean;
}
