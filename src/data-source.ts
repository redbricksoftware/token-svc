import 'reflect-metadata';
import { config as loadEnv } from 'dotenv';
import { DataSource } from 'typeorm';
import { parsePositiveIntEnv } from './shared/env-int.helper.js';
import { AlertDeliveryLog } from './alerts/entities/alert-delivery-log.entity.js';
import { AlertState } from './alerts/entities/alert-state.entity.js';
import { CreditAlertState } from './alerts/entities/credit-alert-state.entity.js';
import { MeterAlertState } from './alerts/entities/meter-alert-state.entity.js';
import { OrgAlertConfig } from './alerts/entities/org-alert-config.entity.js';
import { WebhookDelivery } from './alerts/entities/webhook-delivery.entity.js';
import { ApiKey } from './auth/entities/api-key.entity.js';
import { BillingExportRun } from './billing-export/entities/billing-export-run.entity.js';
import { CreditOverage } from './credit-policy/entities/credit-overage.entity.js';
import { CreditPricing } from './credit/entities/credit-pricing.entity.js';
import { CreditRateCard } from './credit/entities/credit-rate-card.entity.js';
import { Meter } from './meters/entities/meter.entity.js';
import { MeterEvent } from './meters/entities/meter-event.entity.js';
import { MeterRateCard } from './meters/entities/meter-rate-card.entity.js';
import { OrgFeeSchedule } from './meters/entities/org-fee-schedule.entity.js';
import { OrgMeterCap } from './meters/entities/org-meter-cap.entity.js';
import { Plan } from './plans/entities/plan.entity.js';
import { OrgPlanAssignment } from './plans/entities/org-plan-assignment.entity.js';
import { FeatureDefinition } from './plans/entities/feature-definition.entity.js';
import { DiscountTemplate } from './discounts/entities/discount-template.entity.js';
import { OrgDiscount } from './discounts/entities/org-discount.entity.js';
import { OrgDiscountApplication } from './discounts/entities/org-discount-application.entity.js';
import { BillingTarget } from './billing-targets/entities/billing-target.entity.js';
import { BillingSubmission } from './billing-targets/entities/billing-submission.entity.js';
import { CreditGrantDraw } from './credit/entities/credit-grant-draw.entity.js';
import { CreditLimitChange } from './credit/entities/credit-limit-change.entity.js';
import { CreditMeteringChange } from './credit/entities/credit-metering-change.entity.js';
import { CreditPeriodClose } from './credit/entities/credit-period-close.entity.js';
import { CreditGrant } from './credit/entities/credit-grant.entity.js';
import { CreditReservation } from './credit/entities/credit-reservation.entity.js';
import { Llm } from './catalog/entities/llm.entity.js';
import { Model } from './catalog/entities/model.entity.js';
import { ModelPrice } from './catalog/entities/model-price.entity.js';
import { OrgCreditPolicy } from './organizations/entities/org-credit-policy.entity.js';
import { OrgHierarchyClosure } from './organizations/entities/org-hierarchy-closure.entity.js';
import { Organization } from './organizations/entities/organization.entity.js';
import { OrgEncryptionKey } from './crypto/org-encryption-key.entity.js';
import { UsageEvent } from './usage/entities/usage-event.entity.js';
import { UsageRollup } from './usage/entities/usage-rollup.entity.js';
import { AiSettings } from './ai/entities/ai-settings.entity.js';
import { MIGRATIONS } from './migrations/index.js';

loadEnv();

export const ENTITIES = [
  AlertDeliveryLog,
  AlertState,
  OrgAlertConfig,
  ApiKey,
  BillingExportRun,
  CreditAlertState,
  MeterAlertState,
  WebhookDelivery,
  CreditOverage,
  CreditPricing,
  CreditRateCard,
  Meter,
  MeterEvent,
  MeterRateCard,
  OrgFeeSchedule,
  OrgMeterCap,
  Plan,
  OrgPlanAssignment,
  FeatureDefinition,
  DiscountTemplate,
  OrgDiscount,
  OrgDiscountApplication,
  BillingTarget,
  BillingSubmission,
  CreditGrant,
  CreditGrantDraw,
  CreditLimitChange,
  CreditMeteringChange,
  CreditPeriodClose,
  CreditReservation,
  Llm,
  Model,
  ModelPrice,
  OrgCreditPolicy,
  OrgHierarchyClosure,
  OrgEncryptionKey,
  Organization,
  UsageEvent,
  UsageRollup,
  AiSettings,
];

export const DB_STATEMENT_TIMEOUT_MS = parsePositiveIntEnv('DB_STATEMENT_TIMEOUT_MS', 30_000);
export const DB_CONNECT_TIMEOUT_MS = parsePositiveIntEnv('DB_CONNECT_TIMEOUT_MS', 10_000);

export const AppDataSource = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
  entities: ENTITIES,
  migrations: MIGRATIONS,
  synchronize: false,
  logging: false,
  ssl:
    process.env.DATABASE_SSL === 'true'
      ? {
          rejectUnauthorized: process.env.DATABASE_CA_CERT != null,
          ca: process.env.DATABASE_CA_CERT ? Buffer.from(process.env.DATABASE_CA_CERT, 'base64').toString('utf8') : undefined,
        }
      : false,
  extra: {
    min: 2,
    max: 10,
    connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
    options: '-c lock_timeout=5s -c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3',
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  },
  migrationsTransactionMode: 'each',
});
