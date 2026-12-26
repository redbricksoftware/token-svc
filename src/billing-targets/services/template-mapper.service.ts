import { BadRequestException, Injectable } from '@nestjs/common';
import {
  MappingTransformENUM,
  type CsvTargetConfigDTO,
  type HttpMappedTargetConfigDTO,
  type OrgPeriodRatingSummaryDTO,
  type RatedLineItemDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { csvEscapeWithDelimiter } from '../../shared/csv.helpers.js';

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getPath(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (FORBIDDEN_PATH_KEYS.has(p)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  for (const key of parts) {
    if (!key || FORBIDDEN_PATH_KEYS.has(key)) {
      throw new BadRequestException(`Invalid mapping path segment: ${key || '<empty>'}`);
    }
  }
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const existing = Object.prototype.hasOwnProperty.call(cur, key) ? cur[key] : undefined;
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      cur = existing as Record<string, unknown>;
    } else {
      const next: Record<string, unknown> = {};
      cur[key] = next;
      cur = next;
    }
  }
  cur[parts[parts.length - 1]!] = value;
}

function centsToDecimal(raw: unknown): string {
  const cents = BigInt(String(raw ?? '0'));
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function microToDecimal(raw: unknown): string {
  const micro = BigInt(String(raw ?? '0'));
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const whole = abs / 1_000_000n;
  const frac = abs % 1_000_000n;
  if (frac === 0n) return `${neg ? '-' : ''}${whole}`;
  return `${neg ? '-' : ''}${whole}.${frac.toString().padStart(6, '0').replace(/0+$/, '')}`;
}

export function applyMappingTransform(value: unknown, transform: MappingTransformENUM = MappingTransformENUM.IDENTITY): unknown {
  if (value === undefined || value === null) return value ?? '';
  switch (transform) {
    case MappingTransformENUM.IDENTITY:
      return value;
    case MappingTransformENUM.CENTS_TO_DECIMAL:
      return centsToDecimal(value);
    case MappingTransformENUM.CENTS_TO_USD:
      return `$${centsToDecimal(value)}`;
    case MappingTransformENUM.ISO_DATE:
      return new Date(String(value)).toISOString();
    case MappingTransformENUM.ISO_DATE_ONLY:
      return String(value).slice(0, 10);
    case MappingTransformENUM.UPPERCASE:
      return String(value).toUpperCase();
    case MappingTransformENUM.LOWERCASE:
      return String(value).toLowerCase();
    case MappingTransformENUM.MICRO_TO_DECIMAL:
      return microToDecimal(value);
    case MappingTransformENUM.STRING:
      return String(value);
    case MappingTransformENUM.NUMBER: {
      const n = Number(value);
      return Number.isFinite(n) ? n : 0;
    }
  }
}

function resolveLineContext(summary: OrgPeriodRatingSummaryDTO, line: RatedLineItemDTO): Record<string, unknown> {
  return {
    orgId: summary.orgId,
    orgName: summary.orgName,
    currency: summary.currency,
    from: summary.from,
    to: summary.to,
    summaryTotalCents: summary.totalCents,
    summaryTotalUsd: summary.totalUsd,
    subtotalGrossCents: summary.subtotalGrossCents ?? summary.totalCents,
    subtotalGrossUsd: summary.subtotalGrossUsd ?? summary.totalUsd,
    totalDiscountCents: summary.totalDiscountCents ?? '0',
    totalDiscountUsd: summary.totalDiscountUsd ?? '0.00',
    line,
    ...line,
  };
}

@Injectable()
export class TemplateMapperService {
  renderCustomCsv(summary: OrgPeriodRatingSummaryDTO, config: CsvTargetConfigDTO): string {
    const delimiter = config.delimiter && config.delimiter.length > 0 ? config.delimiter : ',';
    const includeHeader = config.includeHeader !== false;
    const rows: string[] = [];

    if (includeHeader) {
      rows.push(config.columns.map((c) => csvEscapeWithDelimiter(c.header, delimiter)).join(delimiter));
    }

    for (const line of summary.lines) {
      const ctx = resolveLineContext(summary, line);
      const cells = config.columns.map((col) => {
        const raw = getPath(ctx, col.source);
        const transformed = applyMappingTransform(raw, col.transform);
        return csvEscapeWithDelimiter(transformed, delimiter);
      });
      rows.push(cells.join(delimiter));
    }
    return rows.join('\n');
  }

  renderMappedPayload(summary: OrgPeriodRatingSummaryDTO, config: HttpMappedTargetConfigDTO): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const headerCtx = summary as unknown as Record<string, unknown>;
    for (const m of config.headerMappings) {
      const raw = getPath(headerCtx, m.source);
      setPath(out, m.target, applyMappingTransform(raw, m.transform));
    }

    const lineItemsKey = config.lineItemsKey?.trim() || 'lines';
    const mappedLines = summary.lines.map((line) => {
      const ctx = resolveLineContext(summary, line);
      const item: Record<string, unknown> = {};
      for (const m of config.lineItemMappings) {
        const raw = getPath(ctx, m.source);
        setPath(item, m.target, applyMappingTransform(raw, m.transform));
      }
      return item;
    });
    setPath(out, lineItemsKey, mappedLines);
    return out;
  }
}
