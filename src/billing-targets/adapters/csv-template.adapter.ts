import { Injectable } from '@nestjs/common';
import type { CsvTargetConfigDTO, OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { TemplateMapperService } from '../services/template-mapper.service.js';

export interface AdapterSubmissionResult {
  externalRef: string;
  contentType: string;
  outputPreview: string;
}

@Injectable()
export class CsvTemplateAdapter {
  constructor(private readonly mapper: TemplateMapperService) {}

  execute(summary: OrgPeriodRatingSummaryDTO, config: CsvTargetConfigDTO): AdapterSubmissionResult {
    const csv = this.mapper.renderCustomCsv(summary, config);
    return {
      externalRef: 'csv',
      contentType: 'text/csv; charset=utf-8',
      outputPreview: csv,
    };
  }
}
