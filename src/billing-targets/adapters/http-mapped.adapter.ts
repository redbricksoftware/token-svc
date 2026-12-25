import { Injectable } from '@nestjs/common';
import type { HttpMappedTargetConfigDTO, OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { fetchPinned, readResponseTextBounded } from '../../shared/fetch-pinned.js';
import { signedWebhookHeaders } from '../../shared/signed-webhook-headers.helper.js';
import { TemplateMapperService } from '../services/template-mapper.service.js';
import type { AdapterSubmissionResult } from './csv-template.adapter.js';

const MAX_ERR_BODY = 512;

@Injectable()
export class HttpMappedAdapter {
  constructor(private readonly mapper: TemplateMapperService) {}

  async execute(
    summary: OrgPeriodRatingSummaryDTO,
    config: HttpMappedTargetConfigDTO,
    idempotencyKey: string,
    dryRun = false,
  ): Promise<AdapterSubmissionResult> {
    const payload = this.mapper.renderMappedPayload(summary, config);
    const body = JSON.stringify(payload);
    if (dryRun) {
      return {
        externalRef: 'dry-run',
        contentType: 'application/json',
        outputPreview: body,
      };
    }

    const headers: Record<string, string> = {};
    if (config.headers) {
      for (const [k, v] of Object.entries(config.headers)) {
        headers[k.toLowerCase()] = v;
      }
    }
    headers['content-type'] = 'application/json';
    headers['idempotency-key'] = idempotencyKey;

    const authType = config.authType ?? 'NONE';
    if (authType === 'BEARER' && config.authSecret) {
      headers['authorization'] = `Bearer ${config.authSecret}`;
    } else if (authType === 'BASIC' && config.authSecret) {
      const encoded = config.authSecret.includes(':')
        ? Buffer.from(config.authSecret, 'utf8').toString('base64')
        : config.authSecret;
      headers['authorization'] = `Basic ${encoded}`;
    } else if (authType === 'API_KEY_HEADER' && config.authSecret) {
      headers[(config.authHeaderName?.trim() || 'x-api-key').toLowerCase()] = config.authSecret;
    } else if (authType === 'HMAC' && config.authSecret) {
      Object.assign(headers, signedWebhookHeaders(body, config.authSecret, idempotencyKey));
    }

    const { status, errorBody } = await fetchPinned(
      config.url,
      {
        method: config.method ?? 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(15_000),
      },
      async (resp) => ({
        status: resp.status,
        errorBody: resp.status < 200 || resp.status >= 300 ? await readResponseTextBounded(resp, MAX_ERR_BODY) : '',
      }),
    );
    if (status < 200 || status >= 300) {
      const detail = errorBody ? `: ${errorBody}` : '';
      throw new Error(`HTTP target returned status ${status}${detail}`);
    }

    return {
      externalRef: `http:${status}`,
      contentType: 'application/json',
      outputPreview: body,
    };
  }
}
