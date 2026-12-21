import type * as vscode from 'vscode';
import { shown } from '../../analyzer/architecture/dotnetXml';
import type { ProjectProblemsReport } from './GraphViewService';

export const SHOW_ALL_PROBLEMS = 'Show all problems';
/** Problems written to the channel per toast; the rest is one `+N more` line (#960 A10). */
export const MAX_CHANNEL_PROBLEMS = 25;
const MAX_LINE = 400;

export interface ProjectProblemsNotifierDeps {
  channel: { warn(line: string): void; show(): void };
  showWarning: typeof vscode.window.showWarningMessage;
}

export interface ProjectProblemsToast {
  message: string;
  buttons: string[];
  channelLines: string[];
  picked: boolean;
}

/** Raises the project-problems toast and writes the full list to the output channel when the toast is raised. */
export function createProjectProblemsNotifier(deps: ProjectProblemsNotifierDeps) {
  let last: ProjectProblemsToast | undefined;
  // Each cap slices before the escaping, so an escaped control character is never cut in half.
  const line = (text: string): string => shown(text, MAX_LINE);

  return {
    notify(message: string, report: ProjectProblemsReport): void {
      const count = report.problems.length;
      const counted = count === 1 ? '1 problem' : `${count} problems`;
      const lines = [`[Graph-It-Live] ${counted} in the project links of ${report.file}:`];
      for (const problem of report.problems.slice(0, MAX_CHANNEL_PROBLEMS)) lines.push(`  - ${line(problem)}`);
      if (count > MAX_CHANNEL_PROBLEMS) lines.push(`  - +${count - MAX_CHANNEL_PROBLEMS} more`);
      const [command, ...rest] = report.cli.split('\n');
      lines.push(`  CLI (needs the graph-it CLI on PATH, run from the workspace root): ${command}`, ...rest.map((extra) => `  ${line(extra)}`));
      for (const entry of lines) deps.channel.warn(entry);
      const toast: ProjectProblemsToast = { message, buttons: [SHOW_ALL_PROBLEMS], channelLines: lines, picked: false };
      last = toast;
      void Promise.resolve(deps.showWarning(message, SHOW_ALL_PROBLEMS)).then((picked) => {
        if (picked !== SHOW_ALL_PROBLEMS) return;
        deps.channel.show();
        toast.picked = true;
      });
    },
    get last(): ProjectProblemsToast | undefined {
      return last;
    },
    /** E2E: does what a click on the button does (a native toast cannot be clicked from a test); false when no toast was raised. */
    pick(): Promise<boolean> {
      if (!last) return Promise.resolve(false);
      deps.channel.show();
      last.picked = true;
      return Promise.resolve(true);
    },
  };
}
