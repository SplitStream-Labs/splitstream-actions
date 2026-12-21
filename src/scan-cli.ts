import * as core from '@actions/core';
import process from 'node:process';
import { formatFinding, isBlocking, renderFindingsSummaryMarkdown, scanDirectory } from './scanner.js';
import { applyScanIgnores, describeScanIgnores, loadScanIgnoreConfig } from './scan-ignore.js';

/**
 * Standalone runner for the malware scanner.
 *
 * CI runs it on every pull request (`npm run scan`). Git history is scanned as
 * often as the working tree, so a high/critical finding must be fixed in the
 * commit, not skipped locally. Exits 1 when any high or critical finding is
 * present; low/medium findings are annotations only. When running in GitHub
 * Actions, a markdown table of findings is also written to the job summary
 * (`core.summary`) so reviewers see them on the run page.
 */
const root = process.argv[2] ?? process.cwd();
// Reviewed false positives live in .github/splitstream-scan-ignore.yml; each
// entry needs a reason and an expiry date, and expired entries stop applying.
const ignoreResult = applyScanIgnores(scanDirectory(root), loadScanIgnoreConfig(root));
const { info: ignoreInfo, warnings: ignoreWarnings } = describeScanIgnores(ignoreResult);
for (const line of ignoreInfo) console.log(line);
for (const line of ignoreWarnings) console.log(`::warning title=scan-ignore::${line}`);
const findings = ignoreResult.findings;
const blocking = findings.filter(isBlocking);

for (const finding of findings) {
  const level = isBlocking(finding) ? 'error' : 'warning';
  console.log(
    `::${level} file=${finding.file},line=${finding.line},title=${finding.rule}::${formatFinding(finding)}`,
  );
}

if (process.env.GITHUB_STEP_SUMMARY) {
  await core.summary.addRaw(renderFindingsSummaryMarkdown(findings), true).write();
}

if (blocking.length > 0) {
  console.error(`malware scan failed: ${blocking.length} high/critical finding(s) in ${root}`);
  process.exitCode = 1;
} else {
  console.log(`malware scan OK: ${findings.length} low/medium finding(s) in ${root}`);
}
