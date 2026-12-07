import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Spider } from "@/analyzer/Spider";

/** Shared setup of the #886 C# suites: fixture copies in temp folders, edge snapshots, a Git repo from two trees. */
export const CSHARP_FIXTURES = path.resolve(__dirname, "fixtures/csharp-types");
export const fixturePath = (name: string): string => path.join(CSHARP_FIXTURES, name);

const folders: string[] = [];

/** A real-path temp folder, removed by `removeCopies()`. */
export function tempFolder(prefix = "graph-it-cs-"): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  folders.push(folder);
  return folder;
}

/** A temp copy of `csharp-types/<name>` (or of one of its sub-folders), with a `.csproj` so the CLI accepts it as a project. */
export function copyFixture(name: string, subFolder = ""): string {
  const root = tempFolder();
  fs.cpSync(path.join(fixturePath(name), subFolder), root, { recursive: true });
  if (!fs.readdirSync(root).some((file) => file.endsWith(".csproj"))) fs.writeFileSync(path.join(root, "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
  return root;
}

export function removeCopies(): void {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export const writeFiles = (root: string, files: Record<string, string>): void => {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
};

const byName = (a: string, b: string) => a.localeCompare(b);
export const csFiles = (root: string): string[] => fs.readdirSync(root, { recursive: true }).map((file) => String(file).replaceAll("\\", "/")).filter((file) => file.endsWith(".cs")).sort(byName);

/** `source -> target [module]` for every dependency of every `.cs` file of the workspace, workspace-relative, sorted. */
export async function forwardEdges(spider: Spider, root: string): Promise<string[]> {
  const perFile = await Promise.all(csFiles(root).map(async (file) => {
    // A skipped (binary) file has no analysis: it has no edges.
    const deps = await spider.analyze(path.join(root, file)).catch(() => []);
    return deps.map((dep) => `${file} -> ${path.relative(root, dep.path).replaceAll("\\", "/")} [${dep.module}]`);
  }));
  return perFile.flat().sort(byName);
}

/** Reverse edges of every `.cs` file: target -> sorted referencing files. */
export async function reverseEdges(spider: Spider, root: string): Promise<Record<string, string[]>> {
  const entries = await Promise.all(csFiles(root).map(async (file): Promise<[string, string[]]> => {
    const refs = await spider.findReferencingFiles(path.join(root, file));
    return [file, refs.map((dep) => path.relative(root, dep.path).replaceAll("\\", "/")).sort(byName)];
  }));
  return Object.fromEntries(entries);
}

export type FileEvent = ["create" | "change" | "delete", string];

/** Delivers watcher events one after the other, as the watcher does: the order of events is the point of the cases using it. */
export async function deliver(spider: Spider, root: string, events: FileEvent[]): Promise<void> {
  for (const [kind, file] of events) {
    if (kind === "delete") spider.handleFileDeleted(path.join(root, file));
    await spider.reanalyzeDependentsOf(path.join(root, file), kind); // NOSONAR: sequential on purpose
  }
}

/**
 * What a cold Spider on the files as they are now gives: the invariant every incremental case compares against.
 * Read from a copy in another folder, so no parser or declaration index of the live workspace is reused.
 */
export async function coldEdges(root: string): Promise<{ forward: string[]; reverse: Record<string, string[]> }> {
  const copy = tempFolder("graph-it-cs-cold-");
  fs.cpSync(root, copy, { recursive: true, filter: (source) => !source.includes(`${path.sep}.graph-it`) });
  const spider = new Spider({ rootDir: copy, extensionPath: process.cwd(), enableReverseIndex: true });
  try {
    await spider.buildFullIndex();
    return { forward: await forwardEdges(spider, copy), reverse: await reverseEdges(spider, copy) };
  } finally {
    await spider.dispose();
  }
}

const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" }); // NOSONAR: git from PATH, as the other tests that build a repository

/** A Git repo whose `main` holds the files of `base` and whose `feature` branch (checked out) holds those of `head`. */
export function repositoryOfTrees(base: string, head: string): string {
  const root = tempFolder("graph-it-cs-git-");
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  fs.cpSync(base, root, { recursive: true });
  git(root, "add", "-A");
  git(root, "commit", "-m", "base");
  git(root, "checkout", "-b", "feature");
  for (const entry of fs.readdirSync(root)) if (entry !== ".git") fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  fs.cpSync(head, root, { recursive: true });
  git(root, "add", "-A");
  git(root, "commit", "-m", "head");
  return root;
}
