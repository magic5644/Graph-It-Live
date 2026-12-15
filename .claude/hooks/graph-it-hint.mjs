#!/usr/bin/env node
// PreToolUse hook: reminds the agent to use graph-it instead of raw searches.
// Fires at most once per session, only for code paths or search commands,
// and only when the shared index (.graph-it/cache) is missing or stale.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Keep in sync with SUPPORTED_FILE_EXTENSIONS in src/shared/constants.ts (drift test).
export const CODE_EXTENSIONS = [
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".gql", ".graphql",
  ".py", ".pyi", ".rs", ".toml", ".cs", ".csproj", ".go", ".java",
];

const CODE_PATTERN = new RegExp(
  String.raw`[.{,](${CODE_EXTENSIONS.map((e) => e.slice(1)).join("|")})\b`,
  "i",
);
const SEARCH_PATTERN = /(^|[\s|;&(])(grep|rg|ripgrep|find|fd|ack|ag)\s/;

export const HINT =
  "Graph-It-Live: the index is stale; the next graph-it command refreshes it (no `graph-it scan` needed). Prefer `graph-it query` or " +
  "`graph-it tool <name>` over broad raw-file searches for architecture or relationship questions.";

/** True when the tool call reads code files or runs a raw search command. */
export function isRelevant(input) {
  const tool = input.tool_input ?? {};
  if (input.tool_name === "Bash") return SEARCH_PATTERN.test(String(tool.command ?? ""));
  const target = [tool.file_path, tool.pattern, tool.path].filter(Boolean).join(" ");
  return CODE_PATTERN.test(target.replaceAll("\\", "/"));
}

/** Index is stale when missing, older than HEAD, or older than a changed code file. */
export function isIndexStale(root) {
  let savedAt;
  try {
    savedAt = fs.statSync(path.join(root, ".graph-it", "cache", "meta.json")).mtimeMs;
  } catch {
    return true;
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); // NOSONAR: S4036, git from the developer's PATH, by design of a local hook
  try {
    if (Number(git("log", "-1", "--format=%ct").trim()) * 1000 > savedAt) return true;
    // -z: NUL-separated "XY path" entries.
    return git("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all")
      .split("\0")
      .map((entry) => entry.slice(3))
      .filter((file) => CODE_PATTERN.test(file))
      .some((file) => {
        try {
          return fs.statSync(path.join(root, file)).mtimeMs > savedAt;
        } catch {
          return true; // deleted code file
        }
      });
  } catch {
    return false; // not a git repo: only a missing index counts as stale
  }
}

function markerPath(sessionId) {
  return path.join(os.tmpdir(), `graph-it-hint-${String(sessionId ?? "default").replaceAll(/[^\w-]/g, "_")}`);
}

/** Returns the hook output, or undefined when nothing should be injected. */
export function run(input, root) {
  if (!isRelevant(input)) return undefined;
  const marker = markerPath(input.session_id);
  if (fs.existsSync(marker) || !isIndexStale(root)) return undefined;
  fs.writeFileSync(marker, "");
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: HINT } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const output = run(input, process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    // A hint must never block a tool call.
  }
}
