import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { normalizePath } from "@/shared/path";
import { parseWith } from "./decoratorHarness";

const DECORATED = `
import { Injectable, Get } from "./lib";
function helper() { return 1; }
@Injectable({ scope: helper() })
export class Service {
  @Get("/users") list() { return helper(); }
  @Get() static load(x = helper()) { return this.list?.(); }
}
`;

/** One extension root per query variant: the shipped query, and the same query without the decorator pattern. */
async function extensionRoot(withDecoratorPattern: boolean): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gil-decorator-capture-")));
  await fs.mkdir(path.join(root, "dist/wasm"), { recursive: true });
  await fs.mkdir(path.join(root, "dist/queries"), { recursive: true });
  await fs.copyFile("node_modules/web-tree-sitter/web-tree-sitter.wasm", path.join(root, "dist/wasm/tree-sitter.wasm"));
  for (const grammar of ["typescript", "tsx"]) {
    await fs.copyFile(`node_modules/tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`, path.join(root, `dist/wasm/tree-sitter-${grammar}.wasm`));
  }
  const query = await fs.readFile("resources/queries/typescript.scm", "utf8");
  const edited = withDecoratorPattern ? query : query.replace("(decorator) @decorator", "");
  await fs.writeFile(path.join(root, "dist/queries/typescript.scm"), edited);
  await fs.copyFile("resources/queries/tsx.scm", path.join(root, "dist/queries/tsx.scm"));
  return root;
}

describe("decorator capture in the shared TS/JS query", () => {
  const roots: string[] = [];
  let withPattern: GraphExtractor;
  let withoutPattern: GraphExtractor;

  beforeAll(async () => {
    const [a, b] = await Promise.all([extensionRoot(true), extensionRoot(false)]);
    roots.push(a, b);
    withPattern = new GraphExtractor({ extensionPath: a, workspaceRoot: a });
    withoutPattern = new GraphExtractor({ extensionPath: b, workspaceRoot: b });
  });

  afterAll(async () => {
    withPattern.dispose();
    withoutPattern.dispose();
    await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("ships the decorator pattern in typescript.scm", async () => {
    const shipped = await fs.readFile("resources/queries/typescript.scm", "utf8");

    expect(shipped).toContain("(decorator) @decorator");
  });

  it.each([
    ["typescript", "a.ts"],
    ["typescript", "a.mts"],
    ["typescript", "a.cts"],
    ["javascript", "a.js"],
    ["javascript", "a.mjs"],
    ["javascript", "a.cjs"],
    ["typescript", "a.tsx"],
    ["javascript", "a.jsx"],
  ] as const)("leaves call graph nodes and edges unchanged for %s %s", async (lang, name) => {
    const file = normalizePath(path.join(roots[0], name));
    const control = normalizePath(path.join(roots[1], name));
    const result = await withPattern.extractSource(file, lang, DECORATED);
    const expected = await withoutPattern.extractSource(control, lang, DECORATED);
    const relative = (value: string, root: string) => value.replaceAll(normalizePath(root), "<root>");

    expect(JSON.parse(relative(JSON.stringify({ nodes: result.nodes, edges: result.edges }), roots[0])))
      .toEqual(JSON.parse(relative(JSON.stringify({ nodes: expected.nodes, edges: expected.edges }), roots[1])));
    expect(result.nodes.length).toBeGreaterThan(0);
    expect(result.edges.length).toBeGreaterThan(0);
  });

  it.each(["typescript", "tsx"] as const)("compiles the edited query for the %s grammar and captures @decorator", async (grammar) => {
    const count = await parseWith("@A class X { @B() m() {} }", grammar, (_tree, decorators) => decorators.length);

    expect(count).toBe(2);
  });

  it("returns decorator rows with identities for a TS/JS file", async () => {
    const file = normalizePath(path.join(roots[0], "service.ts"));
    const result = await withPattern.extractSource(file, "typescript", DECORATED);

    expect(result.decorators?.parseError).toBeNull();
    expect(result.decorators?.applications.map((row) => [row.target, row.declaration, row.spelled, row.identity.kind, row.identity.reason])).toEqual([
      ["class", "Service", "Injectable", "unresolved", 'module "./lib" not found'],
      ["method", "list", "Get", "unresolved", 'module "./lib" not found'],
      ["method", "load", "Get", "unresolved", 'module "./lib" not found'],
    ]);
  });

  it("returns every class and method, decorated or not, and none for a declaration file (#868)", async () => {
    const source = "export class Plain { run() {} }\n";
    const plain = await withPattern.extractSource(normalizePath(path.join(roots[0], "plain.ts")), "typescript", source);
    const declarations = await withPattern.extractSource(normalizePath(path.join(roots[0], "types.d.ts")), "typescript", source);

    expect(plain.decorators?.members.map((row) => `${row.kind}:${row.name}`)).toEqual(["class:Plain", "method:run"]);
    expect(declarations.decorators?.members).toEqual([]);
  });

  it("returns null decorators for a language or file kind without them", async () => {
    const graphql = await withPattern.extractSource(normalizePath(path.join(roots[0], "a.graphql")), "graphql", "type Query { a: Int }");
    const vue = await withPattern.extractSource(normalizePath(path.join(roots[0], "a.vue")), "typescript", '<script lang="ts">\n@D() class A {}\n</script>');

    expect(graphql.decorators).toBeNull();
    expect(vue.decorators).toBeNull();
  });

  it("keeps nodes and edges and reports why decorators are incomplete", async () => {
    const large = await withPattern.extractSource(normalizePath(path.join(roots[0], "large.ts")), "typescript", `${DECORATED}\n// ${"x".repeat(2 * 1024 * 1024)}`);
    const broken = await withPattern.extractSource(normalizePath(path.join(roots[0], "broken.ts")), "typescript", "@D() class A {}\nconst = ;");

    expect(large.decorators).toEqual({ applications: [], members: [], parseError: "file larger than 2 MB; decorators not extracted" });
    expect(large.nodes.length).toBeGreaterThan(0);
    expect(broken.decorators?.parseError).toBe("syntax error at line 2");
    expect(broken.decorators?.applications).toHaveLength(1);
  });

  it("says so when the grammar has no query", async () => {
    const root = await extensionRoot(true);
    roots.push(root);
    await fs.writeFile(path.join(root, "dist/queries/typescript.scm"), "");
    const empty = new GraphExtractor({ extensionPath: root, workspaceRoot: root });
    try {
      const result = await empty.extractSource(normalizePath(path.join(root, "a.ts")), "typescript", DECORATED);

      expect(result).toEqual({ nodes: [], edges: [], decorators: { applications: [], members: [], parseError: "no query for grammar typescript" } });
    } finally {
      empty.dispose();
    }
  });
});
