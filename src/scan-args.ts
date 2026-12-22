/** Command-line arguments for `src/scan-cli.ts`. */
export interface CliArgs {
  root: string;
  history: boolean;
  range?: string;
  sarif?: string;
}

export function parseScanArgs(argv: string[], cwd: string): CliArgs {
  const args: CliArgs = { root: cwd, history: false };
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
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else args.root = arg;
  }
  return args;
}
