import { BREAKDOWN_SQL } from './breakdown-query.js';

describe('BREAKDOWN_SQL', () => {
  it('selects and groups by the unmasked catalog/uncatalogued slugs', () => {
    expect(BREAKDOWN_SQL).toContain('COALESCE(llms.slug, ue.uncatalogued_llm) AS llm_slug');
    expect(BREAKDOWN_SQL).toContain('COALESCE(models.slug, ue.uncatalogued_model) AS model_slug');
    expect(BREAKDOWN_SQL).toContain('ue.billing_org_id = $1');
    expect(BREAKDOWN_SQL).toContain('ue.occurred_at >= $2');
    expect(BREAKDOWN_SQL).toContain('ue.occurred_at < $3');
  });
});
