import * as core from '@actions/core';
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { parseScanArgs } from './scan-args.js';
import { toSarif } from './sarif.js';
import {
  type Finding,
  formatFinding,
  isBlocking,
  renderFindingsSummaryMarkdown,
  scanDirectory,
  scanGitHistory,
} from './scanner.js';

/**
 * Standalone runner for the malware scanner.
 *
 *   npm run scan -- [root] [--history[=<range>]] [--sarif <file>]
 *
 * CI runs it on every pull request (`npm run scan`). `--history` also scans
 * every line ever added in git history (default: all refs), so a secret that
 * was later deleted is still reported. `--sarif <file>` writes the findings
 * as SARIF 2.1.0 for GitHub code scanning. Exits 1 when any high or critical
 * finding is present; low/medium findings are annotations only. When running
 * in GitHub Actions, a markdown table of findings is also written to the job
 * summary (`core.summary`) so reviewers see them on the run page.
 */
const args = parseScanArgs(process.argv.slice(2), process.cwd());
const findings: Finding[] = scanDirectory(args.root);
if (args.history) {
  findings.push(...scanGitHistory(args.root, args.range ? { range: args.range } : {}));
}
const blocking = findings.filter(isBlocking);

for (const finding of findings) {
  const level = isBlocking(finding) ? 'error' : 'warning';
  console.log(
    `::${level} file=${finding.file},line=${finding.line},title=${finding.rule}::${formatFinding(finding)}`,
  );
}

if (args.sarif) {
  writeFileSync(args.sarif, `${JSON.stringify(toSarif(findings), null, 2)}\n`);
  console.log(`wrote SARIF to ${args.sarif}`);
}

if (process.env.GITHUB_STEP_SUMMARY) {
  await core.summary.addRaw(renderFindingsSummaryMarkdown(findings), true).write();
}

const scope = args.history ? `${args.root} (working tree + git history)` : args.root;
if (blocking.length > 0) {
  console.error(`malware scan failed: ${blocking.length} high/critical finding(s) in ${scope}`);
  process.exitCode = 1;
} else {
  console.log(`malware scan OK: ${findings.length} low/medium finding(s) in ${scope}`);
}
