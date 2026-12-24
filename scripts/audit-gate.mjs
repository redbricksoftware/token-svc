#!/usr/bin/env node
// CI-agnostic prod-dependency audit gate. Fails on any HIGH/CRITICAL advisory
// in the production dependency tree EXCEPT those explicitly allowlisted below.
//
// Run: node scripts/audit-gate.mjs   (or `npm run audit:gate`)
//
// Allowlist entries are accepted-risk residuals. Each MUST carry a reason and an
// owner-reviewed expiry intent. Re-evaluate whenever the upstream fix lands.
//
// Mirrors svc/scripts/audit-gate.mjs (same tool, no token-svc-specific logic
// needed yet — the allowlist starts empty since token-svc carries none of
// svc's accepted advisories, e.g. it has no @databricks/sql/thrift dependency).

import { execSync } from 'node:child_process';

/** GHSA advisory IDs we have explicitly accepted (see docs/security-audit). */
const ALLOWLIST = new Set([]);

const SEVERITIES = new Set(['high', 'critical']);

let raw;
try {
  raw = execSync('npm audit --omit=dev --json', { encoding: 'utf8' });
} catch (e) {
  // npm audit exits non-zero when vulnerabilities exist; stdout still holds JSON.
  raw = e.stdout?.toString() ?? '';
}

let report;
try {
  report = JSON.parse(raw);
} catch {
  console.error('audit-gate: could not parse `npm audit --json` output');
  process.exit(2);
}

// Without a network or a registry npm prints a report too, with `error` and no list. That is no PASS.
const vulns = report?.vulnerabilities;
if (report?.error || typeof vulns !== 'object' || vulns === null) {
  console.error(`audit-gate: npm audit failed, so nothing is known: ${report?.message || JSON.stringify(report?.error ?? report)}`);
  process.exit(2);
}
const ghsaOf = (url) => (typeof url === 'string' ? url.split('/').pop() : undefined);

const blocking = [];
for (const [name, info] of Object.entries(vulns)) {
  if (!SEVERITIES.has(info.severity)) continue;
  const ids = (info.via ?? [])
    .filter((v) => typeof v === 'object' && v.url)
    .map((v) => ghsaOf(v.url));
  // A package is allowlisted only if EVERY one of its direct advisory IDs is
  // allowlisted. An advisory with no GHSA id (pure transitive `->dep`) is not
  // itself blocking — it is covered when we reach the named source package.
  const directIds = ids.filter(Boolean);
  if (directIds.length > 0 && directIds.every((id) => ALLOWLIST.has(id))) continue;
  if (directIds.length === 0) continue; // transitive-only edge; source pkg handled separately
  blocking.push({ name, severity: info.severity, ids: directIds });
}

if (blocking.length === 0) {
  console.log('audit-gate: PASS — no un-allowlisted high/critical prod advisories');
  process.exit(0);
}

console.error('audit-gate: FAIL — un-allowlisted high/critical prod advisories:');
for (const b of blocking) {
  console.error(`  [${b.severity.toUpperCase()}] ${b.name}  (${b.ids.join(', ')})`);
}
process.exit(1);
