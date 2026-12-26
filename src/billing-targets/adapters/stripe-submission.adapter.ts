import { Injectable } from '@nestjs/common';
import type { OrgPeriodRatingSummaryDTO, StripeTargetConfigDTO } from '@redbricksoftware/token-svc-sdk/types';
import { roundDiv } from '../../credit/shared/credit.helpers.js';
import { fetchPinned, readResponseTextBounded } from '../../shared/fetch-pinned.js';
import type { AdapterSubmissionResult } from './csv-template.adapter.js';

const STRIPE_METER_EVENTS_URL = 'https://api.stripe.com/v1/billing/meter_events';
const STRIPE_INVOICE_ITEMS_URL = 'https://api.stripe.com/v1/invoiceitems';
const MAX_ERR_BODY = 512;

@Injectable()
export class StripeSubmissionAdapter {
  async execute(
    summary: OrgPeriodRatingSummaryDTO,
    config: StripeTargetConfigDTO,
    idempotencyBase: string,
    dryRun = false,
  ): Promise<AdapterSubmissionResult> {
    if (!config.stripeCustomerId?.trim()) {
      throw new Error('Stripe target requires stripeCustomerId');
    }
    const apiKey = config.apiKey?.trim() || process.env.STRIPE_SECRET_KEY?.trim();
    if (!dryRun && !apiKey) {
      throw new Error('Stripe target requires apiKey or STRIPE_SECRET_KEY env var');
    }

    const plannedRequests: Array<{ url: string; idempotencyKey: string; form: Record<string, string> }> = [];
    const sendMeters = config.mode === 'METER_EVENTS' || config.mode === 'BOTH';
    const sendInvoiceItems = config.mode === 'INVOICE_ITEMS' || config.mode === 'BOTH';
    const scale = config.valueScale && Number.isFinite(config.valueScale) && config.valueScale > 1 ? Math.round(config.valueScale) : null;

    if (sendMeters) {
      for (const line of summary.lines) {
        if (line.kind === 'BASE_FEE' || line.kind === 'FLAT_FEE') continue;
        const qtyMicro = BigInt(line.quantityMicro);
        if (qtyMicro <= 0n) continue;
        const meterKey = line.sku.startsWith('meter:') ? line.sku.slice(6) : line.sku;
        const eventName = config.meterEventMap?.[meterKey] ?? config.meterEventMap?.[line.sku] ?? meterKey;
        // Preserve fractional decimal quantities (e.g. "0.1" outcomes or "1.5" hours) verbatim
        // unless an explicit valueScale multiplier is configured for integer-only Stripe meters.
        const value = scale !== null ? roundDiv(qtyMicro * BigInt(scale), 1_000_000n).toString() : line.quantityDecimal;
        if (value === '0') continue;
        plannedRequests.push({
          url: STRIPE_METER_EVENTS_URL,
          idempotencyKey: `${idempotencyBase}:meter:${eventName}`,
          form: {
            event_name: eventName,
            identifier: `${idempotencyBase}:meter:${eventName}`,
            'payload[stripe_customer_id]': config.stripeCustomerId,
            'payload[value]': value,
          },
        });
      }
    }

    if (sendInvoiceItems) {
      const separateDiscounts = config.discountPresentation === 'SEPARATE_DISCOUNT_ITEMS';
      for (const line of summary.lines) {
        if (line.kind === 'DISCOUNT') continue;
        const cents = separateDiscounts ? BigInt(line.grossCents ?? line.totalCents) : BigInt(line.totalCents);
        if (cents <= 0n) continue;
        const discNames =
          !separateDiscounts && line.appliedDiscounts?.length
            ? ` [Discounts: ${line.appliedDiscounts.map((d) => d.name).join(', ')}]`
            : '';
        plannedRequests.push({
          url: STRIPE_INVOICE_ITEMS_URL,
          idempotencyKey: `${idempotencyBase}:item:${line.sku}`,
          form: {
            customer: config.stripeCustomerId,
            amount: cents.toString(),
            currency: summary.currency.toLowerCase(),
            description: `${line.name} (${summary.from.slice(0, 10)} to ${summary.to.slice(0, 10)})${discNames}`,
          },
        });
      }
      if (separateDiscounts && summary.discountBreakdown?.length) {
        for (const d of summary.discountBreakdown) {
          const discCents = BigInt(d.totalDiscountCents);
          if (discCents <= 0n) continue;
          plannedRequests.push({
            url: STRIPE_INVOICE_ITEMS_URL,
            idempotencyKey: `${idempotencyBase}:discount:${d.orgDiscountId}`,
            form: {
              customer: config.stripeCustomerId,
              amount: (-discCents).toString(),
              currency: summary.currency.toLowerCase(),
              description: `Discount: ${d.name} (${summary.from.slice(0, 10)} to ${summary.to.slice(0, 10)})`,
            },
          });
        }
      }
    }

    const preview = JSON.stringify(plannedRequests, null, 2);
    if (dryRun) {
      return {
        externalRef: 'stripe:dry-run',
        contentType: 'application/json',
        outputPreview: preview,
      };
    }

    const refs: string[] = [];
    for (const req of plannedRequests) {
      const body = new URLSearchParams(req.form).toString();
      const { status, errorBody } = await fetchPinned(
        req.url,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/x-www-form-urlencoded',
            'idempotency-key': req.idempotencyKey,
          },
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
        throw new Error(`Stripe API returned status ${status} for ${req.url}${detail}`);
      }
      refs.push(req.idempotencyKey);
    }

    return {
      externalRef: `stripe:${refs.length}`,
      contentType: 'application/json',
      outputPreview: preview,
    };
  }
}
