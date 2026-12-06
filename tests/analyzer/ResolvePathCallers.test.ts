import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * `resolvePath()` returns one file, so a file-edge call site that uses it drops the other parts of a C# `partial` type (#886, ADR-886 D4).
 * Every call goes through `resolveTargets()`, except the callers listed here.
 */
const SRC = path.resolve(__dirname, "../../src");

/** Enclosing function name of every `.resolvePath(` call of a source text. */
export function resolvePathCallers(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const nameOf = (node: ts.Node): string => {
    for (let up: ts.Node | undefined = node; up; up = up.parent) {
      if ((ts.isFunctionDeclaration(up) || ts.isMethodDeclaration(up)) && up.name) return up.name.getText(source);
      if (ts.isVariableDeclaration(up) && up.initializer && (ts.isArrowFunction(up.initializer) || ts.isFunctionExpression(up.initializer))) return up.name.getText(source);
    }
    return "<module>";
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "resolvePath") {
      found.push(nameOf(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** `file#function` for every caller that is not allowed. */
function offenders(files: Array<{ file: string; text: string }>): string[] {
  const allowed = (relative: string, fn: string): boolean => {
    if (relative.startsWith("analyzer/languages/") || relative === "analyzer/utils/PathResolver.ts") return true;
    if (relative === "analyzer/utils/resolveFileImports.ts") return fn === "resolveTargets";
    // Symbol-graph resolution through resolveTargets is allowed too; resolveModuleSpecifierNow serves Python and Rust only.
    return relative === "analyzer/spider/SpiderSymbolService.ts" && fn === "resolveModuleSpecifierNow";
  };
  return files.flatMap(({ file, text }) => {
    const relative = path.relative(SRC, file).replaceAll("\\", "/");
    return resolvePathCallers(file, text).filter((fn) => !allowed(relative, fn)).map((fn) => `${relative}#${fn}`);
  });
}

describe("resolvePath callers", () => {
  it("are only the language analyzers, PathResolver, resolveTargets and resolveModuleSpecifierNow", () => {
    const files = sourceFiles(SRC).map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
    expect(offenders(files)).toEqual([]);
  });

  it("fails on a planted caller outside the allowed functions", () => {
    const planted = { file: path.join(SRC, "analyzer/Planted.ts"), text: "export function edges(a: { resolvePath(f: string, s: string): unknown }) { return a.resolvePath('x', 'y'); }" };
    expect(offenders([planted])).toEqual(["analyzer/Planted.ts#edges"]);
  });
});
