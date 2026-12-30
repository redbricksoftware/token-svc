import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import type { Organization } from '../../src/organizations/entities/organization.entity.js';

/** What a test may set, and its column. Whatever is left out gets the default of the database. */
const COLUMNS = {
  name: 'name',
  currency: 'currency',
  isActive: 'is_active',
  emailRecipients: 'email_recipients',
  billingWebhookUrl: 'billing_webhook_url',
  billingWebhookSecret: 'billing_webhook_secret',
  billingExportDayOfMonth: 'billing_export_day_of_month',
  createdAt: 'created_at',
} as const satisfies Partial<Record<keyof Organization, string>>;

export type SeedOrganization = Partial<Pick<Organization, keyof typeof COLUMNS>>;

/**
 * Inserts an organization without a parent, as OrgHierarchyService.createOrganization stores it:
 * it is its own root, billing organization and credit pool, and has its own row in the hierarchy closure.
 */
export async function seedOrganization(db: Pick<DataSource, 'query'>, overrides: SeedOrganization = {}): Promise<{ id: string }> {
  const id = randomUUID();
  const values: SeedOrganization = { name: 'Test Org', ...overrides };
  const keys = (Object.keys(COLUMNS) as Array<keyof typeof COLUMNS>).filter((key) => values[key] !== undefined);
  const columns = keys.map((key) => `, ${COLUMNS[key]}`).join('');
  const params = keys.map((_, i) => `, $${i + 2}`).join('');
  await db.query(`INSERT INTO organizations (id, root_org_id, billing_org_id, credit_pool_org_id${columns}) VALUES ($1, $1, $1, $1${params})`, [id, ...keys.map((key) => values[key])]);
  await db.query(`INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth) VALUES ($1, $1, 0)`, [id]);
  return { id };
}
