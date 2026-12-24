import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Runs scripts/audit-gate.mjs with an `npm` that prints this report. */
function gate(report: string, npmExit: number): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'audit-gate-'));
  try {
    writeFileSync(join(dir, 'report'), report);
    writeFileSync(join(dir, 'npm'), `#!/bin/sh\ncat "${dir}/report"\nexit ${npmExit}\n`);
    chmodSync(join(dir, 'npm'), 0o755);
    const run = spawnSync(process.execPath, [resolve('scripts/audit-gate.mjs')], { encoding: 'utf8', env: { PATH: `${dir}:/bin:/usr/bin` } });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

describe('audit-gate (token-svc-016-01)', () => {
  const vulnerability = { severity: 'high', via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' }] };

  it('fails when the audit itself failed', () => {
    // What npm 11 prints when it cannot reach the registry.
    const { status, output } = gate(JSON.stringify({ message: 'request to https://registry.invalid failed', error: { summary: '', detail: '' } }), 1);
    expect(status).toBe(2);
    expect(output).toContain('request to https://registry.invalid failed');
  });

  it.each(['', '{}', 'null', '[]', JSON.stringify({ vulnerabilities: null })])('fails on a report without a list of vulnerabilities: %s', (report) => {
    expect(gate(report, 0).status).toBe(2);
  });

  it('passes on a clean report, and blocks a high advisory', () => {
    expect(gate(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), 0).status).toBe(0);
    expect(gate(JSON.stringify({ auditReportVersion: 2, vulnerabilities: { x: vulnerability } }), 1).status).toBe(1);
  });
});
