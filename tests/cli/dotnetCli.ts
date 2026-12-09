/** Harness of the .NET CLI e2e tests: the built CLI on temporary workspaces, neutral names only. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach } from "vitest";
import { writeWorkspace } from "./architectureUnitsFixture";

export const DIST_ENTRY = path.resolve(__dirname, "../../dist/graph-it.js");

export const cli = (root: string, ...args: string[]) => {
  const result = spawnSync(process.execPath, [DIST_ENTRY, "-w", root, ...args], { encoding: "utf-8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.replaceAll("\r", "\n") };
};

/** Registers the cleanup of every workspace it makes; call once per test file. */
export function workspaceFactory(prefix: string): (files: Record<string, string>) => string {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });
  return (files) => {
    const root = writeWorkspace(prefix, files);
    roots.push(root);
    return root;
  };
}

const projectReference = (ref: string) => `<ProjectReference Include="${ref}" />`;

export const csproj = (...refs: string[]) =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map(projectReference).join("")}</ItemGroup></Project>\n`;
