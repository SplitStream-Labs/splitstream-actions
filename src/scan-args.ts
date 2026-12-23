/** Output format for `src/scan-cli.ts`: annotations (text) or a JSON report. */
export type ScanOutputFormat = 'text' | 'json';

/** Command-line arguments for `src/scan-cli.ts`. */
export interface CliArgs {
  root: string;
  history: boolean;
  range?: string;
  sarif?: string;
  /** `json` prints the JSON report on stdout instead of annotations. Default text. */
  format?: ScanOutputFormat;
  /** When set, the JSON report is also written to this path. */
  output?: string;
}

/**
 * Parses the scan CLI arguments: an optional root directory (default `cwd`),
 * `--history[=<range>]`, `--sarif <file>`, `--format text|json` and
 * `--output <path>` (each value flag also as `--flag=value`). Unknown flags,
 * unsupported formats, missing values and a second root are errors.
 */
export function parseScanArgs(argv: string[], cwd: string): CliArgs {
  const args: CliArgs = { root: cwd, history: false };
  let rootSet = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--history') args.history = true;
    else if (arg.startsWith('--history=')) {
      args.history = true;
      args.range = arg.slice('--history='.length);
    } else if (arg === '--sarif') {
      const next = argv[++i];
      if (!next) throw new Error('--sarif requires a file path');
      args.sarif = next;
    } else if (arg.startsWith('--sarif=')) args.sarif = arg.slice('--sarif='.length);
    else if (arg === '--format' || arg.startsWith('--format=') || arg === '--output' || arg.startsWith('--output=')) {
      const [flag, inline] = arg.split(/=(.*)/s, 2) as [string, string?];
      const value = inline ?? argv[++i];
      if (value === undefined || value === '') throw new Error(`${flag} requires a value`);
      if (flag === '--format') {
        if (value !== 'text' && value !== 'json') {
          throw new Error(`unsupported --format "${value}" (expected text or json)`);
        }
        args.format = value;
      } else {
        args.output = value;
      }
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (!rootSet) {
      args.root = arg;
      rootSet = true;
    } else throw new Error(`unexpected argument ${arg}`);
  }
  return args;
}
