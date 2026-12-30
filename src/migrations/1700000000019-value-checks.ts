import { MigrationInterface, QueryRunner } from 'typeorm';

/** The services already refuse these values. The database now does too, whoever writes. */
const CHECKS: ReadonlyArray<[table: string, name: string, check: string]> = [
  ['credit_pricing', 'credit_pricing_positive', `"credit_value_micro_cents" > 0`],
  ['org_credit_policy', 'org_credit_policy_rollover_pct', `"rollover_percent" BETWEEN 0 AND 100`],
  ['org_credit_policy', 'org_credit_policy_allotment_nonneg', `"allotment_credits" >= 0`],
  ['org_credit_policy', 'org_credit_policy_overage_nonneg', `"overage_cap_credits" IS NULL OR "overage_cap_credits" >= 0`],
  ['org_credit_policy', 'org_credit_policy_metering_ck', `"metering" IN ('NONE', 'METERED', 'UNMETERED')`],
  ['api_keys', 'api_keys_org_scope_consistent', `("scope" = 'org') = ("org_id" IS NOT NULL)`],
  ['credit_grant_draws', 'credit_grant_draws_positive', `"credits" > 0`],
  ['credit_limit_changes', 'credit_limit_changes_ck', `("was_paid" IS NULL) <> ("was_billing_mode" IS NULL)`],
  [
    'model_prices',
    'model_prices_nonneg',
    `LEAST("input_micro_cents_per_token", "output_micro_cents_per_token", "cache_write_micro_cents_per_token", "cache_read_micro_cents_per_token", "audio_second_micro_cents", "char_micro_cents") >= 0`,
  ],
];

export class ValueChecks1700000000019 implements MigrationInterface {
  name = 'ValueChecks1700000000019';

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, name, check] of CHECKS) await q.query(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" CHECK (${check})`);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const [table, name] of CHECKS) await q.query(`ALTER TABLE "${table}" DROP CONSTRAINT "${name}"`);
  }
}
