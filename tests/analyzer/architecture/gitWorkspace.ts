import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { treeAnalyzer, type ArchitectureReviewHost } from "@/analyzer/architecture/architectureReview";
import { BranchWatchAnalyzer } from "@/analyzer/BranchWatchAnalyzer";

const workspaces: string[] = [];

export function git(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" }); // NOSONAR S4036 test fixture: git from the developer's PATH
}

/** Writes each file; null deletes it, and the folders it leaves empty, as Git does. */
export function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    if (content === null) {
      fs.rmSync(target);
      for (let folder = path.dirname(target); fs.readdirSync(folder).length === 0; folder = path.dirname(folder)) fs.rmdirSync(folder);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

/** Makes `root` a Git workspace whose base commit (main) holds its files; `removeGitWorkspaces` deletes it. */
export function commitGitWorkspace(root: string): string {
  workspaces.push(root);
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  return root;
}

export function createGitWorkspace(files: Record<string, string>): string {
  // realpath: the macOS tmpdir is a symlink (/var → /private/var), which the workspace checks resolve.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "architecture-review-")));
  writeFiles(root, files);
  return commitGitWorkspace(root);
}

/** The host `readReviewTrees` gets from a real workspace, without the list of changes: every base file is parsed. */
export function reviewHost(root: string, extensionPath?: string): ArchitectureReviewHost {
  const branch = new BranchWatchAnalyzer(root);
  return {
    workspaceRoot: root,
    extensionPath,
    analyzeFile: treeAnalyzer(root, extensionPath),
    withRefTree: (ref, read) => branch.withRefTree(ref, read),
    mergeBase: (base, head) => branch.mergeBase(base, head),
    renames: (from, to) => branch.renames(from, to),
  };
}

export function removeGitWorkspaces(): void {
  // Retries: on Windows, a folder Git just used can briefly fail with EBUSY.
  for (const root of workspaces.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
