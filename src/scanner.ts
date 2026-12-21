import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Malware protection scanner.
 *
 * Static, dependency-free scan of repository files for common malicious
 * patterns: leaked credentials, obfuscated code execution, download-and-run
 * shell payloads, reverse shells, cryptominers, remote code loading, and
 * Unicode bidi-control characters used to hide code. Findings carry a
 * severity; callers decide the policy (the Action fails on high/critical).
 */

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export interface Finding {
  file: string;
  line: number;
  rule: string;
  severity: Severity;
  message: string;
  snippet: string;
}

export interface ScanRule {
  id: string;
  severity: Severity;
  message: string;
  pattern: RegExp;
}

export interface ScanOptions {
  /** Extra path substrings (relative, '/'-normalized) to skip. */
  ignore?: string[];
  /** Maximum file size to read, in bytes. Default 2 MiB. */
  maxFileBytes?: number;
  /**
   * Maximum line length (chars) fed to the regex rules. Longer lines are
   * matched only up to this bound and reported with a `scan-limit` finding,
   * so pathological inputs cannot make matching unbounded. Default 10,000.
   */
  maxLineLength?: number;
  /**
   * Per-file time budget in milliseconds, checked between lines. When it is
   * exceeded the rest of the file is skipped and reported with a
   * `scan-timeout` finding. JavaScript regexes cannot be interrupted
   * mid-match, so this bounds total work per file rather than any single
   * match; the line-length cap bounds each match's input. Default 1,000.
   */
  maxScanMsPerFile?: number;
  /** Clock override for tests. Defaults to Date.now. */
  now?: () => number;
}

const DEFAULT_IGNORE = [
  '.git/',
  'node_modules/',
  'dist/',
  'target/',
  'src/scanner.ts',
  'test/scanner.test.ts',
  'test/fixtures/',
];

export const SCAN_RULES: ScanRule[] = [
  {
    id: 'private-key',
    severity: 'critical',
    message: 'Embedded private key block',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    id: 'stellar-secret-key',
    severity: 'critical',
    message: 'Hardcoded Stellar secret key (S... strkey)',
    pattern: /\bS[A-Z2-7]{55}\b/,
  },
  {
    id: 'github-token',
    severity: 'high',
    message: 'Hardcoded GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    id: 'aws-access-key',
    severity: 'high',
    message: 'Hardcoded AWS access key id',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    id: 'slack-token',
    severity: 'high',
    message: 'Hardcoded Slack token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    id: 'obfuscated-eval',
    severity: 'high',
    message: 'eval() over decoded or unescaped input',
    pattern: /\beval\s*\(\s*(?:atob|Buffer\.from|unescape|decodeURIComponent)\b/,
  },
  {
    id: 'new-function',
    severity: 'medium',
    message: 'Dynamic code construction with new Function()',
    pattern: /\bnew\s+Function\s*\(/,
  },
  {
    id: 'download-and-run',
    severity: 'critical',
    message: 'Downloaded content piped directly to a shell',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/,
  },
  {
    id: 'base64-to-shell',
    severity: 'high',
    message: 'Base64-decoded payload piped to a shell',
    pattern: /\bbase64\s+(?:-d|--decode)[^\n|]*\|\s*(?:sh|bash|zsh)\b/,
  },
  {
    id: 'reverse-shell',
    severity: 'critical',
    message: 'Reverse shell indicator',
    pattern: /\/dev\/tcp\/|\bnc\s+-e\s+|\bbash\s+-i\s+>&/,
  },
  {
    id: 'crypto-miner',
    severity: 'high',
    message: 'Cryptominer indicator',
    pattern: /stratum\+tcp:\/\/|\bxmrig\b|\bcoinhive\b|\bcryptonight\b/i,
  },
  {
    id: 'remote-require',
    severity: 'high',
    message: 'Code loaded at runtime from a remote URL',
    pattern: /\b(?:require|import)\s*\(\s*['"]https?:\/\//,
  },
  {
    id: 'bidi-control',
    severity: 'medium',
    message: 'Unicode bidirectional control character can hide code',
    pattern: /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/,
  },
  {
    id: 'hardcoded-secret',
    severity: 'medium',
    message: 'Hardcoded secret-looking assignment',
    pattern: /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*['"][^'"]{8,}['"]/i,
  },
];

function snippetOf(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
}

/**
 * Scans one text payload and returns every rule match.
 *
 * Matching is bounded (see ScanOptions): each line is truncated to
 * `maxLineLength` before the rules run, and a per-file deadline is checked
 * between lines. Hitting either bound produces a low-severity finding
 * (`scan-limit` / `scan-timeout`) so unscanned content is reported, never
 * silently treated as clean.
 */
export function scanText(file: string, content: string, options: ScanOptions = {}): Finding[] {
  const maxLineLength = options.maxLineLength ?? 10_000;
  const maxScanMs = options.maxScanMsPerFile ?? 1_000;
  const now = options.now ?? Date.now;
  const deadline = now() + maxScanMs;
  const findings: Finding[] = [];
  const lines = content.split(/\r?\n/);
  const scanned: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.length === 0) continue;
    if (now() > deadline) {
      findings.push({
        file,
        line: i + 1,
        rule: 'scan-timeout',
        severity: 'low',
        message: `Per-file scan budget of ${maxScanMs}ms exceeded; remaining lines not scanned`,
        snippet: snippetOf(rawLine),
      });
      break;
    }
    let line = rawLine;
    if (rawLine.length > maxLineLength) {
      line = rawLine.slice(0, maxLineLength);
      findings.push({
        file,
        line: i + 1,
        rule: 'scan-limit',
        severity: 'low',
        message: `Line exceeds ${maxLineLength} chars; only the first ${maxLineLength} were scanned`,
        snippet: snippetOf(rawLine),
      });
    }
    scanned.push({ line: i + 1, text: line });
    for (const rule of SCAN_RULES) {
      rule.pattern.lastIndex = 0;
      if (!rule.pattern.test(line)) continue;
      findings.push({
        file,
        line: i + 1,
        rule: rule.id,
        severity: rule.severity,
        message: rule.message,
        snippet: snippetOf(line),
      });
    }
  }
  if (isCompositeActionFile(file)) {
    findings.push(...scanCompositeActionDownloads(file, scanned));
  }
  return findings.sort((a, b) => a.line - b.line);
}

// --- composite actions: download a script, then run it -------------------

/** Matches `action.yml` / `action.yaml` anywhere under `.github/actions/`. */
const COMPOSITE_ACTION_PATH = /(?:^|\/)\.github\/actions\/(?:[^/]+\/)*action\.ya?ml$/;

/** True when `file` (repo-relative, '/'-separated) is a local composite action. */
export function isCompositeActionFile(file: string): boolean {
  return COMPOSITE_ACTION_PATH.test(file.split('\\').join('/'));
}

const DOWNLOAD_COMMAND = /(?:^|[\s;&|(`])(?:curl|wget|Invoke-WebRequest|iwr|Start-BitsTransfer)(?=\s)/i;
const OUTPUT_FLAG =
  /\s(?:-[A-Za-z]*o|--output|-O|--output-document|-OutFile|-Destination)(?:=|\s+)["']?([^\s"';&|)]+)/;
const URL_IN_TEXT = /https?:\/\/[^\s"'|;&)]+/;
const INTERPRETERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'source', '.', 'python', 'python3', 'node', 'perl', 'ruby',
  'pwsh', 'powershell', 'iex',
]);

function baseName(path: string): string {
  const clean = path.replace(/["']/g, '').replace(/[?#].*$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

/** File name a download command writes to, or null when it streams to stdout. */
function downloadTarget(segment: string): string | null {
  const out = OUTPUT_FLAG.exec(segment);
  if (out) {
    const target = out[1]!;
    if (target === '-' || target.startsWith('-')) return null;
    return baseName(target);
  }
  // `wget URL` and `curl -O URL` save under the URL's own file name.
  const isWget = /(?:^|\s)wget\s/i.test(segment);
  const remoteName = /\s(?:-O|--remote-name)(?=\s)/.test(segment);
  if (!isWget && !remoteName) return null;
  const url = URL_IN_TEXT.exec(segment);
  if (!url) return null;
  const name = baseName(url[0]);
  return name === '' ? null : name;
}

/** True when a command segment executes (or marks executable) `target`. */
function executes(segment: string, target: string): boolean {
  const tokens = segment
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^["'(]+|["')]+$/g, ''))
    .filter((t) => t !== '');
  while (tokens[0] === 'sudo' || tokens[0] === 'run:' || tokens[0] === '-' || /^[A-Z_][A-Z0-9_]*=/.test(tokens[0] ?? '')) {
    tokens.shift();
  }
  const [head, ...rest] = tokens;
  if (head === undefined) return false;
  const matchesTarget = (token: string): boolean => baseName(token) === target;
  // ./install.sh, $RUNNER_TEMP/install.sh, /tmp/install.sh
  if (head.includes('/') && matchesTarget(head)) return true;
  if (INTERPRETERS.has(head.toLowerCase())) {
    return rest.some((t) => !t.startsWith('-') && matchesTarget(t));
  }
  if (head === 'chmod') {
    return rest.some((t) => (/x/.test(t) || /^[0-7]*[1357][0-7]*$/.test(t)) && !matchesTarget(t)) && rest.some(matchesTarget);
  }
  return false;
}

/**
 * Flags a local composite action (`.github/actions/<name>/action.yml`) that
 * downloads a file and later executes it — the two-step form of
 * `curl … | bash` (`curl -o x.sh URL && bash x.sh`, `wget URL; ./x.sh`,
 * `chmod +x x.sh`). The finding is reported on the executing line.
 */
export function scanCompositeActionDownloads(
  file: string,
  lines: Array<{ line: number; text: string }>,
): Finding[] {
  const findings: Finding[] = [];
  const downloaded = new Set<string>();
  for (const { line, text } of lines) {
    const segments = text.split(/&&|\|\||;|\|/);
    for (const segment of segments) {
      if (DOWNLOAD_COMMAND.test(segment)) {
        const target = downloadTarget(segment);
        if (target) downloaded.add(target);
        continue;
      }
      const hit = [...downloaded].find((target) => executes(segment, target));
      if (hit === undefined) continue;
      findings.push({
        file,
        line,
        rule: 'composite-download-exec',
        severity: 'critical',
        message: `Composite action executes downloaded script '${hit}'`,
        snippet: snippetOf(text),
      });
      break;
    }
  }
  return findings;
}

function isIgnored(relPath: string, ignores: string[]): boolean {
  const normalized = relPath.split('\\').join('/');
  return ignores.some((entry) => normalized === entry || normalized.startsWith(entry) || normalized.includes(entry));
}

/**
 * Recursively scans a directory tree for malware indicators.
 * Skips binaries, symlinks, and ignored paths. Never follows symlinks.
 */
export function scanDirectory(rootDir: string, options: ScanOptions = {}): Finding[] {
  const ignores = [...DEFAULT_IGNORE, ...(options.ignore ?? [])];
  const maxBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
  const findings: Finding[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(rootDir, full);
      if (isIgnored(rel, ignores)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = lstatSync(full);
      if (stat.size > maxBytes) continue;
      const content = readFileSync(full, 'utf8');
      if (content.includes('\u0000')) continue; // binary
      findings.push(...scanText(rel.split('\\').join('/'), content, options));
    }
  };

  walk(rootDir);
  return findings;
}

export function isBlocking(finding: Finding): boolean {
  return finding.severity === 'high' || finding.severity === 'critical';
}

export function formatFinding(finding: Finding): string {
  return `${finding.file}:${finding.line} [${finding.severity}] ${finding.rule}: ${finding.message}`;
}

/** Escapes a value for safe inclusion in a markdown table cell. */
function escapeTableCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Renders findings as a short markdown table for the Action job summary
 * (`core.summary`), so reviewers see them on the run page. Rows are capped;
 * any overflow is reported as a count, never silently dropped.
 */
export function renderFindingsSummaryMarkdown(findings: Finding[], maxRows = 50): string {
  const lines: string[] = ['## Malware scan findings', ''];
  if (findings.length === 0) {
    lines.push('No findings.');
    return lines.join('\n');
  }
  const blocking = findings.filter(isBlocking).length;
  lines.push(
    `${findings.length} finding(s), ${blocking} blocking (high/critical).`,
    '',
    '| File | Line | Severity | Rule | Message |',
    '| --- | ---: | --- | --- | --- |',
  );
  for (const finding of findings.slice(0, maxRows)) {
    lines.push(
      `| ${escapeTableCell(finding.file)} | ${finding.line} | ${finding.severity} | ` +
        `${escapeTableCell(finding.rule)} | ${escapeTableCell(finding.message)} |`,
    );
  }
  if (findings.length > maxRows) {
    lines.push('', `…and ${findings.length - maxRows} more finding(s) not shown.`);
  }
  return lines.join('\n');
}
