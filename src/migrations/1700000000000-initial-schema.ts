import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1700000000000 implements MigrationInterface {
  name = 'InitialSchema1700000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto"`);

    await q.query(`CREATE TYPE "api_key_scope" AS ENUM ('org', 'admin')`);
    await q.query(`CREATE TYPE "period_type" AS ENUM ('day', 'week', 'month', 'year')`);
    await q.query(`CREATE TYPE "threshold_kind" AS ENUM ('warning', 'cutoff')`);
    await q.query(`CREATE TYPE "alert_delivery_status" AS ENUM ('delivered', 'failed', 'skipped')`);
    await q.query(`CREATE TYPE "export_status" AS ENUM ('pending', 'delivered', 'failed')`);
    await q.query(`CREATE TYPE "billing_mode" AS ENUM ('PREPAID', 'POSTPAID')`);
    await q.query(`CREATE TYPE "credit_billing_period" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUALLY')`);
    await q.query(`CREATE TYPE "credit_grant_source" AS ENUM ('PLAN_ALLOTMENT', 'TOP_UP', 'PROMO', 'ADJUSTMENT', 'ROLLOVER')`);
    await q.query(`CREATE TYPE "credit_overage_status" AS ENUM ('PENDING', 'INVOICED', 'WAIVED', 'FAILED')`);
    await q.query(`CREATE TYPE "credit_reservation_status" AS ENUM ('held', 'released', 'consumed', 'expired')`);

    await q.query(`
      CREATE TABLE "organizations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "name" text NOT NULL,
        "email_recipients" text[] NOT NULL DEFAULT '{}',
        "alert_webhook_url" text,
        "alert_webhook_secret" text,
        "billing_webhook_url" text,
        "billing_webhook_secret" text,
        "billing_export_day_of_month" integer NOT NULL DEFAULT 1,
        "currency" text NOT NULL DEFAULT 'USD',
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);

    await q.query(`
      CREATE TABLE "api_keys" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid REFERENCES "organizations"("id") ON DELETE CASCADE,
        "name" text NOT NULL,
        "key_prefix" text NOT NULL,
        "key_hash" text NOT NULL,
        "key_digest" text,
        "scope" "api_key_scope" NOT NULL,
        "last_used_at" timestamptz,
        "revoked_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);
    await q.query(`CREATE INDEX "api_keys_prefix_idx" ON "api_keys" ("key_prefix") WHERE revoked_at IS NULL`);
    await q.query(`CREATE UNIQUE INDEX "api_keys_digest_uq" ON "api_keys" ("key_digest") WHERE revoked_at IS NULL`);
    await q.query(`CREATE UNIQUE INDEX "api_keys_admin_bootstrap_uq" ON "api_keys" ("name") WHERE scope = 'admin' AND revoked_at IS NULL`);

    await q.query(`
      CREATE TABLE "llms" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" text NOT NULL UNIQUE,
        "display_name" text NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);

    await q.query(`
      CREATE TABLE "models" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "llm_id" uuid NOT NULL REFERENCES "llms"("id") ON DELETE RESTRICT,
        "slug" text NOT NULL,
        "display_name" text NOT NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "retired_at" timestamptz,
        "max_context_tokens" integer NOT NULL DEFAULT 0,
        "supports_tool_calling" boolean NOT NULL DEFAULT false,
        "supports_structured_output" boolean NOT NULL DEFAULT false,
        "supports_streaming" boolean NOT NULL DEFAULT false,
        "supports_vision" boolean NOT NULL DEFAULT false,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        UNIQUE ("llm_id", "slug")
      )
    `);

    await q.query(`
      CREATE TABLE "model_prices" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "model_id" uuid NOT NULL REFERENCES "models"("id") ON DELETE RESTRICT,
        "input_micro_cents_per_token" bigint NOT NULL,
        "output_micro_cents_per_token" bigint NOT NULL,
        "cache_write_micro_cents_per_token" bigint NOT NULL DEFAULT 0,
        "cache_read_micro_cents_per_token" bigint NOT NULL DEFAULT 0,
        "audio_second_micro_cents" bigint NOT NULL DEFAULT 0,
        "char_micro_cents" bigint NOT NULL DEFAULT 0,
        "effective_from" timestamptz NOT NULL,
        "effective_to" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "model_prices_one_current_per_model" ON "model_prices" ("model_id") WHERE effective_to IS NULL`);
    await q.query(`CREATE INDEX "model_prices_model_eff_idx" ON "model_prices" ("model_id", "effective_from" DESC)`);

    await q.query(`
      CREATE TABLE "billing_export_runs" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_start" timestamptz NOT NULL,
        "period_end" timestamptz NOT NULL,
        "total_cost_cents" bigint NOT NULL,
        "event_count" bigint NOT NULL,
        "status" "export_status" NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "last_error" text,
        "delivered_at" timestamptz,
        "payload_hash" text NOT NULL,
        "built_hash" text,
        "breakdown_json" jsonb,
        "late_json" jsonb,
        "not_billed_json" jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "billing_export_runs_org_period_idx" ON "billing_export_runs" ("org_id", "period_start")`);

    await q.query(`
      CREATE TABLE "usage_events" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
        "occurred_at" timestamptz NOT NULL,
        "admitted_at" timestamptz,
        "name" text NOT NULL,
        "description" text,
        "model_id" uuid REFERENCES "models"("id"),
        "uncatalogued_llm" text,
        "uncatalogued_model" text,
        "model_price_id" uuid REFERENCES "model_prices"("id"),
        "input_tokens" bigint NOT NULL DEFAULT 0,
        "output_tokens" bigint NOT NULL DEFAULT 0,
        "cache_write_tokens" bigint NOT NULL DEFAULT 0,
        "cache_read_tokens" bigint NOT NULL DEFAULT 0,
        "cost_cents" bigint,
        "cost_micro_cents" bigint,
        "idempotency_key" text,
        "metadata" jsonb,
        "credits_charged_micro" bigint NOT NULL DEFAULT 0,
        "billable" boolean NOT NULL DEFAULT true,
        "waived_reason" varchar(32),
        "billing_export_run_id" uuid REFERENCES "billing_export_runs"("id"),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "usage_events_names_model" CHECK ((model_id IS NULL) = (uncatalogued_llm IS NOT NULL) AND (model_id IS NULL) = (uncatalogued_model IS NOT NULL)),
        CONSTRAINT "usage_events_cost_has_price" CHECK ((cost_cents IS NULL) = (model_price_id IS NULL))
      )
    `);
    await q.query(`CREATE INDEX "usage_events_org_time_idx" ON "usage_events" ("org_id", "occurred_at")`);
    await q.query(`CREATE INDEX "usage_events_time_org_idx" ON "usage_events" ("occurred_at", "org_id")`);
    await q.query(`CREATE UNIQUE INDEX "usage_events_idem_idx" ON "usage_events" ("org_id", "idempotency_key") WHERE idempotency_key IS NOT NULL`);
    await q.query(`CREATE INDEX "usage_events_export_run_idx" ON "usage_events" ("billing_export_run_id") WHERE billing_export_run_id IS NOT NULL`);
    await q.query(`CREATE INDEX "usage_events_not_exported_idx" ON "usage_events" ("org_id", "occurred_at") WHERE billing_export_run_id IS NULL`);

    await q.query(`
      CREATE TABLE "usage_rollups" (
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_type" "period_type" NOT NULL,
        "period_start" timestamptz NOT NULL,
        "source_type" varchar(20) NOT NULL DEFAULT 'llm',
        "total_cost_cents" bigint NOT NULL DEFAULT 0,
        "event_count" bigint NOT NULL DEFAULT 0,
        "credits_charged_micro" bigint NOT NULL DEFAULT 0,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("org_id", "period_type", "period_start", "source_type")
      )
    `);

    await q.query(`
      CREATE TABLE "org_alert_configs" (
        "org_id" uuid PRIMARY KEY REFERENCES "organizations"("id") ON DELETE CASCADE,
        "alert_webhook_url" varchar(2048),
        "alert_webhook_secret" varchar(256),
        "alert_email_recipients" text[] NOT NULL DEFAULT '{}',
        "enabled" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);

    await q.query(`
      CREATE TABLE "alert_state" (
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_type" "period_type" NOT NULL,
        "period_start" timestamptz NOT NULL,
        "threshold_kind" "threshold_kind" NOT NULL,
        "fired_at" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("org_id", "period_type", "period_start", "threshold_kind")
      )
    `);

    await q.query(`
      CREATE TABLE "alert_delivery_log" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_type" "period_type" NOT NULL,
        "period_start" timestamptz NOT NULL,
        "threshold_kind" "threshold_kind" NOT NULL,
        "status" "alert_delivery_status" NOT NULL,
        "webhook_status_code" integer,
        "email_sent" boolean NOT NULL DEFAULT false,
        "attempts" integer NOT NULL DEFAULT 0,
        "last_error" text,
        "finished_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX "alert_delivery_log_org_time_idx" ON "alert_delivery_log" ("org_id", "finished_at")`);

    await q.query(`
      CREATE TABLE "credit_alert_state" (
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_key" varchar(32) NOT NULL,
        "threshold_kind" varchar(32) NOT NULL,
        "fired_at" timestamptz NOT NULL DEFAULT now(),
        "delivered_at" timestamptz,
        "webhook_delivered_at" timestamptz,
        "spent_credits" bigint,
        "allotment_credits" bigint,
        PRIMARY KEY ("org_id", "period_key", "threshold_kind")
      )
    `);

    await q.query(`
      CREATE TABLE "credit_pricing" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "credit_value_micro_cents" bigint NOT NULL,
        "effective_from" timestamptz NOT NULL,
        "created_by" varchar(200),
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX "credit_pricing_effective_idx" ON "credit_pricing" ("effective_from")`);

    await q.query(`
      CREATE TABLE "org_credit_policy" (
        "org_id" uuid PRIMARY KEY REFERENCES "organizations"("id") ON DELETE CASCADE,
        "billing_mode" "billing_mode" NOT NULL DEFAULT 'PREPAID',
        "billing_period" "credit_billing_period" NOT NULL DEFAULT 'MONTHLY',
        "allotment_credits" bigint NOT NULL DEFAULT 0,
        "overage_cap_credits" bigint,
        "rollover_percent" integer NOT NULL DEFAULT 0,
        "threshold_percents" integer[] NOT NULL DEFAULT '{80,95}',
        "negotiated_overage_rate_micro_cents" bigint,
        "daily_cutoff_credits" bigint,
        "weekly_cutoff_credits" bigint,
        "daily_warning_credits" bigint,
        "weekly_warning_credits" bigint,
        "billing_terms_set_at" timestamptz,
        "metering" varchar(16) NOT NULL DEFAULT 'NONE',
        "prior_terms" jsonb,
        "prior_terms_until" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);

    await q.query(`
      CREATE TABLE "credit_grants" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "source" "credit_grant_source" NOT NULL,
        "amount_credits" bigint NOT NULL,
        "granted_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
        "expires_at" timestamptz,
        "period_key" varchar(64),
        "metadata" jsonb NOT NULL DEFAULT '{}',
        "idempotency_key" varchar(200),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "credit_grant_amount_sign" CHECK (
          (source = 'ADJUSTMENT' AND amount_credits <> 0) OR (source <> 'ADJUSTMENT' AND amount_credits >= 0)
        )
      )
    `);
    await q.query(`CREATE INDEX "credit_grant_org_idx" ON "credit_grants" ("org_id")`);
    await q.query(`CREATE INDEX "credit_grant_org_expiry_idx" ON "credit_grants" ("org_id", "expires_at")`);
    await q.query(`CREATE UNIQUE INDEX "credit_grant_idem_idx" ON "credit_grants" ("org_id", "idempotency_key") WHERE idempotency_key IS NOT NULL`);

    await q.query(`
      CREATE TABLE "credit_period_closes" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_key" varchar(32) NOT NULL,
        "period_start" timestamptz NOT NULL,
        "period_end" timestamptz NOT NULL,
        "billing_mode" "billing_mode" NOT NULL,
        "allotment_credits" bigint NOT NULL DEFAULT 0,
        "spent_micro" bigint NOT NULL DEFAULT 0,
        "uncovered_credits" bigint NOT NULL DEFAULT 0,
        "overage_credits" bigint NOT NULL DEFAULT 0,
        "rollover_credits" bigint NOT NULL DEFAULT 0,
        "closed_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "credit_period_close_org_period_uq" ON "credit_period_closes" ("org_id", "period_key")`);

    await q.query(`
      CREATE TABLE "credit_grant_draws" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "close_id" uuid NOT NULL REFERENCES "credit_period_closes"("id") ON DELETE CASCADE,
        "grant_id" uuid NOT NULL REFERENCES "credit_grants"("id") ON DELETE CASCADE,
        "credits" bigint NOT NULL
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "credit_grant_draw_close_grant_uq" ON "credit_grant_draws" ("close_id", "grant_id")`);
    await q.query(`CREATE INDEX "credit_grant_draw_grant_idx" ON "credit_grant_draws" ("grant_id")`);

    await q.query(`
      CREATE TABLE "credit_limit_changes" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "changed_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
        "was_paid" boolean,
        "was_billing_mode" "billing_mode",
        "was_overage_cap_credits" bigint,
        "was_overage_rate_micro_cents" bigint
      )
    `);
    await q.query(`CREATE INDEX "credit_limit_change_org_idx" ON "credit_limit_changes" ("org_id", "changed_at")`);

    await q.query(`
      CREATE TABLE "credit_metering_changes" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "metered" boolean NOT NULL,
        "reason" text NOT NULL,
        "changed_by" varchar(64) NOT NULL,
        "changed_at" timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    await q.query(`CREATE INDEX "credit_metering_change_org_idx" ON "credit_metering_changes" ("org_id", "changed_at")`);

    await q.query(`
      CREATE TABLE "credit_overage" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_key" varchar(32) NOT NULL,
        "period_start" timestamptz NOT NULL,
        "period_end" timestamptz NOT NULL,
        "overage_credits" bigint NOT NULL,
        "billing_mode" "billing_mode" NOT NULL,
        "status" "credit_overage_status" NOT NULL DEFAULT 'PENDING',
        "stripe_invoice_line_ref" varchar(200),
        "stripe_subscription_id" varchar(200),
        "close_id" uuid REFERENCES "credit_period_closes"("id") ON DELETE SET NULL,
        "rate_micro_cents" bigint,
        "stripe_attempted_at" timestamptz,
        "computed_at" timestamptz NOT NULL DEFAULT now(),
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "credit_overage_org_period_uq" ON "credit_overage" ("org_id", "period_key") WHERE close_id IS NOT NULL`);
    await q.query(`CREATE INDEX "credit_overage_status_idx" ON "credit_overage" ("status")`);

    await q.query(`
      CREATE TABLE "credit_reservations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "amount_credits_micro" bigint NOT NULL,
        "status" "credit_reservation_status" NOT NULL DEFAULT 'held',
        "idempotency_key" varchar(200),
        "period_start" timestamptz NOT NULL,
        "period_end" timestamptz NOT NULL,
        "expires_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "org_credit_policy_velocity_caps_non_negative" CHECK (
          (daily_cutoff_credits IS NULL OR daily_cutoff_credits >= 0) AND
          (weekly_cutoff_credits IS NULL OR weekly_cutoff_credits >= 0) AND
          (daily_warning_credits IS NULL OR daily_warning_credits >= 0) AND
          (weekly_warning_credits IS NULL OR weekly_warning_credits >= 0)
        ),
        CONSTRAINT "org_credit_policy_prior_terms_ck" CHECK ((prior_terms IS NULL) = (prior_terms_until IS NULL))
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "credit_reservations_idem_idx" ON "credit_reservations" ("org_id", "idempotency_key") WHERE idempotency_key IS NOT NULL`);
    await q.query(`CREATE INDEX "credit_reservations_org_status_period_idx" ON "credit_reservations" ("org_id", "status", "period_start")`);
    await q.query(`CREATE INDEX "credit_reservations_status_expires_idx" ON "credit_reservations" ("status", "expires_at")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "credit_reservations"`);
    await q.query(`DROP TABLE IF EXISTS "credit_overage"`);
    await q.query(`DROP TABLE IF EXISTS "credit_metering_changes"`);
    await q.query(`DROP TABLE IF EXISTS "credit_limit_changes"`);
    await q.query(`DROP TABLE IF EXISTS "credit_grant_draws"`);
    await q.query(`DROP TABLE IF EXISTS "credit_period_closes"`);
    await q.query(`DROP TABLE IF EXISTS "credit_grants"`);
    await q.query(`DROP TABLE IF EXISTS "org_credit_policy"`);
    await q.query(`DROP TABLE IF EXISTS "credit_pricing"`);
    await q.query(`DROP TABLE IF EXISTS "credit_alert_state"`);
    await q.query(`DROP TABLE IF EXISTS "alert_delivery_log"`);
    await q.query(`DROP TABLE IF EXISTS "alert_state"`);
    await q.query(`DROP TABLE IF EXISTS "org_alert_configs"`);
    await q.query(`DROP TABLE IF EXISTS "usage_rollups"`);
    await q.query(`DROP TABLE IF EXISTS "usage_events"`);
    await q.query(`DROP TABLE IF EXISTS "billing_export_runs"`);
    await q.query(`DROP TABLE IF EXISTS "model_prices"`);
    await q.query(`DROP TABLE IF EXISTS "models"`);
    await q.query(`DROP TABLE IF EXISTS "llms"`);
    await q.query(`DROP TABLE IF EXISTS "api_keys"`);
    await q.query(`DROP TABLE IF EXISTS "organizations"`);

    await q.query(`DROP TYPE IF EXISTS "credit_reservation_status"`);
    await q.query(`DROP TYPE IF EXISTS "credit_overage_status"`);
    await q.query(`DROP TYPE IF EXISTS "credit_grant_source"`);
    await q.query(`DROP TYPE IF EXISTS "credit_billing_period"`);
    await q.query(`DROP TYPE IF EXISTS "billing_mode"`);
    await q.query(`DROP TYPE IF EXISTS "export_status"`);
    await q.query(`DROP TYPE IF EXISTS "alert_delivery_status"`);
    await q.query(`DROP TYPE IF EXISTS "threshold_kind"`);
    await q.query(`DROP TYPE IF EXISTS "period_type"`);
    await q.query(`DROP TYPE IF EXISTS "api_key_scope"`);
  }
}
