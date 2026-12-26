import { AsyncLocalStorage } from 'node:async_hooks';

export type RlsPrincipal =
  | { scope: 'none' }
  | { scope: 'org'; orgId: string }
  | { scope: 'org_subtree'; orgId: string }
  | { scope: 'admin' };

const UNAUTHENTICATED: RlsPrincipal = Object.freeze({ scope: 'none' });

const storage = new AsyncLocalStorage<RlsPrincipal>();

export class RlsContextMismatchError extends Error {
  readonly bound: RlsPrincipal;
  readonly attempted: RlsPrincipal;

  constructor(bound: RlsPrincipal, attempted: RlsPrincipal) {
    super(
      `RLS context mismatch inside active transaction: bound=${formatPrincipal(bound)}, attempted=${formatPrincipal(attempted)}`,
    );
    this.name = 'RlsContextMismatchError';
    this.bound = bound;
    this.attempted = attempted;
  }
}

export function formatPrincipal(p: RlsPrincipal): string {
  if (p.scope === 'org' || p.scope === 'org_subtree') {
    return `${p.scope}:${p.orgId}`;
  }
  return p.scope;
}

export function principalsEqual(a: RlsPrincipal, b: RlsPrincipal): boolean {
  if (a.scope !== b.scope) return false;
  if (a.scope === 'org' || a.scope === 'org_subtree') {
    return a.orgId.toLowerCase() === (b as { orgId: string }).orgId.toLowerCase();
  }
  return true;
}

export function getRlsPrincipal(): RlsPrincipal {
  return storage.getStore() ?? UNAUTHENTICATED;
}

export function runWithRlsPrincipal<T>(principal: RlsPrincipal, fn: () => T): T {
  return storage.run(principal, fn);
}

export function runWithOrg<T>(orgId: string, fn: () => T): T {
  return storage.run({ scope: 'org', orgId }, fn);
}

export function runWithOrgSubtree<T>(orgId: string, fn: () => T): T {
  return storage.run({ scope: 'org_subtree', orgId }, fn);
}

export function runAsAdmin<T>(fn: () => T): T {
  return storage.run({ scope: 'admin' }, fn);
}

export function runUnauthenticated<T>(fn: () => T): T {
  return storage.run(UNAUTHENTICATED, fn);
}

export function rlsGucValues(principal: RlsPrincipal): [scope: string, orgId: string] {
  switch (principal.scope) {
    case 'admin':
      return ['admin', ''];
    case 'org':
      return ['org', principal.orgId];
    case 'org_subtree':
      return ['org_subtree', principal.orgId];
    case 'none':
      return ['', ''];
  }
}
