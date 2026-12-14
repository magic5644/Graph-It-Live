import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach } from "vitest";
import { ReviewGateAnalyzer, type ReviewGateResult, type SymbolDependentsProvider } from "@/analyzer/ReviewGateAnalyzer";
import { normalizePath } from "@/shared/path";

/** Git workspaces for the C# review (#920): `main` holds the base files, the working tree the head ones. */
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Git is found on the PATH, as in every other test of the review.
export const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" }); // NOSONAR

/** `null` as a head file deletes it. */
export function repo(base: Record<string, string>, head: Record<string, string | null> = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-review-")));
  folders.push(root);
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "config", "commit.gpgsign", "false");
  write(root, base);
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  write(root, head);
  git(root, "add", "-A");
  return root;
}

export function write(root: string, files: Record<string, string | null>): void {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    if (content === null) {
      fs.rmSync(target, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

/** A dependents provider: `consumers[symbol]` are the workspace-relative files that depend on the graph symbol `symbol`. */
export function provider(root: string, consumers: Record<string, string[]> = {}): SymbolDependentsProvider & { lookups: string[] } {
  const lookups: string[] = [];
  return {
    lookups,
    // Providers that say there is nothing to report, so a review carries no "provider is not configured" limitation.
    findFileCycles: () => Promise.resolve({ cycles: [], limitations: [] }),
    getSymbolGraph: () => Promise.resolve({ symbols: [], dependencies: [] }),
    findUnusedSymbols: () => Promise.resolve([]),
    getSymbolDependents: (_file: string, symbol: string) => {
      lookups.push(symbol);
      return Promise.resolve((consumers[symbol] ?? []).map((file) => ({ sourceSymbolId: `${normalizePath(root)}/${file}:Consumer` })));
    },
  };
}

export const review = (root: string, dependents?: SymbolDependentsProvider, options: { maxFiles?: number; extensionPath?: string | null } = {}): Promise<ReviewGateResult> =>
  new ReviewGateAnalyzer(root, dependents, undefined, options.extensionPath === null ? undefined : (options.extensionPath ?? process.cwd())).analyze({ baseRef: "main", maxFiles: options.maxFiles });

export const symbolNamed = (result: ReviewGateResult, name: string) => result.symbols.find((symbol) => symbol.name === name);

export const USER_SERVICE = "namespace App.Services;\npublic class UserService\n{\n  public void AddUser(string name) { }\n  public int Count() => 1;\n}\n";
