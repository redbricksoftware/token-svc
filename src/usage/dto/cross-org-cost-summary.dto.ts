import { ApiProperty } from '@nestjs/swagger';
import type { CrossOrgCostSummaryDTO, CrossOrgCostSummaryRowDTO } from '@redbricksoftware/token-svc-sdk/types';

export class CrossOrgCostSummaryRowDto implements CrossOrgCostSummaryRowDTO {
  @ApiProperty({ format: 'uuid' }) orgId!: string;
  @ApiProperty({ description: 'Sum of the known costs' }) cost24hCents!: string;
  @ApiProperty({ description: 'Sum of the known costs' }) cost7dCents!: string;
  @ApiProperty() events24h!: string;
  @ApiProperty() events7d!: string;

  @ApiProperty({ description: 'Events whose cost is unknown; cost24hCents does not include them' })
  unknownCostEvents24h!: string;

  @ApiProperty({ description: 'Events whose cost is unknown; cost7dCents does not include them' })
  unknownCostEvents7d!: string;

  @ApiProperty({ format: 'date-time', description: 'The last event in the 7 days' })
  lastEventAt!: string;
}

export class CrossOrgCostSummaryDto implements CrossOrgCostSummaryDTO {
  @ApiProperty({ type: [CrossOrgCostSummaryRowDto] }) items!: CrossOrgCostSummaryRowDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
  @ApiProperty({ format: 'date-time' }) asOf!: string;
}
