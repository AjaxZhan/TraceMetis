export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

const HELP = `TraceMetis — make sense of every agent run.

Usage: tracemetis [--help | --version]

This development scaffold provides package boundaries and plugin contracts.
Analysis, watching, model calls and HTML export are not implemented yet.
`;

/** The composition root will be connected here once a pipeline is implemented. */
export function runCli(args: readonly string[], version: string, output: CliOutput): number {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) {
    output.stdout(HELP);
    return 0;
  }
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) {
    output.stdout(`${version}\n`);
    return 0;
  }
  output.stderr(
    'TraceMetis: analysis commands are not implemented in this scaffold. Use --help.\n',
  );
  return 2;
}
