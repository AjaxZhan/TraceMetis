export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

const HELP = `TraceMetis — make sense of every agent run.

Usage: tracemetis [--help | --version]
       tracemetis config [--global] <key> [<value>]
       tracemetis config --help
       tracemetis trajectory <claude-code|codex> <file.jsonl> [--work_dir <directory>]

       tracemetis analyze-goals <claude-code|codex> <trace.jsonl> --out <session.goals.json>
         --standards_dir <repo> [--label_model <model>] [--review_model <model>] [--engine cli|anyagent] [--rounds 3] [--watch | --finish] [--material <path>]
         [--labeler claude|codex|pi|cursor] [--reviewer claude|codex|pi|cursor] [--run_dir <directory>] [--resume]
         [--service <name>] [--services <file>] [--label_service <name>] [--review_service <name>]
       tracemetis goals <actions.jsonl> --candidate <snapshot.json> --out <session.goals.json>
       tracemetis export-html <session.goals.json> --actions <session.actions.jsonl> --out <session.html>
         [--events <events.jsonl>] [--presentation <presentation.json>] [--title <title>]
       tracemetis generate-presentation <session.goals.json> --actions <actions.jsonl>
         --out <presentation.json> --html <session.html> --run_dir <directory>
         [--model <model>] [--client claude|codex|pi|cursor] [--events <events.jsonl>] [--material <file>] [--resume]

Analyze trajectories in incremental batches. Use --finish when the run has ended,
--watch for continuous reads, and --resume --run_dir <directory> to continue.
The trajectory command extracts actions and resumes automatically after an append.
The work directory defaults to ~/.tracemetis. Override with TRACEMETIS_WORK_DIR
or --work_dir (takes precedence).
`;

export function runCli(
  args: readonly string[],
  version: string,
  output: CliOutput,
): number | Promise<number> {
  if (args[0] === 'generate-presentation') {
    return import('./presentation.js').then(({ runPresentation }) =>
      runPresentation(args.slice(1), output),
    );
  }
  if (args[0] === 'export-html') {
    return import('./export-html.js').then(({ runExportHtml }) =>
      runExportHtml(args.slice(1), output),
    );
  }
  if (args[0] === 'config') {
    return import('./config.js').then(({ runConfig }) => runConfig(args.slice(1), output));
  }
  if (args[0] === 'analyze-goals') {
    return import('./analyze.js').then(({ runGoalAnalysis }) =>
      runGoalAnalysis(args.slice(1), output),
    );
  }
  if (args[0] === 'goals') {
    return import('./goals.js').then(({ runGoals }) => runGoals(args.slice(1), output));
  }
  if (args[0] === 'trajectory') {
    return import('./trajectory.js').then(({ runTrajectory }) =>
      runTrajectory(args.slice(1), output),
    );
  }
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) {
    output.stdout(HELP);
    return 0;
  }
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) {
    output.stdout(`${version}\n`);
    return 0;
  }
  output.stderr('TraceMetis: unknown command. Use --help.\n');
  return 2;
}
