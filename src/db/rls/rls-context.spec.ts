import { describe, expect, it } from '@jest/globals';
import {
  getRlsPrincipal,
  principalsEqual,
  RlsContextMismatchError,
  rlsGucValues,
  runAsAdmin,
  runUnauthenticated,
  runWithOrg,
  runWithOrgSubtree,
} from './rls-context.js';

describe('rls-context', () => {
  it('defaults to fail-closed unauthenticated principal', () => {
    expect(getRlsPrincipal()).toEqual({ scope: 'none' });
    expect(rlsGucValues({ scope: 'none' })).toEqual(['', '']);
  });

  it('isolates nested org, subtree, admin, and unauthenticated scopes across async boundaries', async () => {
    const outer = await runWithOrg('org-a', async () => {
      await Promise.resolve();
      const first = getRlsPrincipal();
      const inner = await runWithOrgSubtree('org-parent', async () => {
        await Promise.resolve();
        return getRlsPrincipal();
      });
      const admin = await runAsAdmin(async () => {
        await Promise.resolve();
        return getRlsPrincipal();
      });
      const anon = runUnauthenticated(() => getRlsPrincipal());
      const after = getRlsPrincipal();
      return { first, inner, admin, anon, after };
    });

    expect(outer.first).toEqual({ scope: 'org', orgId: 'org-a' });
    expect(outer.inner).toEqual({ scope: 'org_subtree', orgId: 'org-parent' });
    expect(outer.admin).toEqual({ scope: 'admin' });
    expect(outer.anon).toEqual({ scope: 'none' });
    expect(outer.after).toEqual({ scope: 'org', orgId: 'org-a' });
    expect(getRlsPrincipal()).toEqual({ scope: 'none' });
  });

  it('compares principals case-insensitively on orgId and formats mismatch errors clearly', () => {
    expect(principalsEqual({ scope: 'org', orgId: 'ABC' }, { scope: 'org', orgId: 'abc' })).toBe(true);
    expect(principalsEqual({ scope: 'org', orgId: 'a' }, { scope: 'org_subtree', orgId: 'a' })).toBe(false);
    const err = new RlsContextMismatchError({ scope: 'org', orgId: 'org-a' }, { scope: 'org', orgId: 'org-b' });
    expect(err.message).toContain('org:org-a');
    expect(err.message).toContain('org:org-b');
  });
});
