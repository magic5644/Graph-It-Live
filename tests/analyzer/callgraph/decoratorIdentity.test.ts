import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractDecoratorApplications } from "@/analyzer/callgraph/decoratorApplications";
import type { DecoratorIdentity } from "@/analyzer/callgraph/decoratorTypes";
import { resolveDecoratorIdentities } from "@/analyzer/callgraph/importBindings";
import { PathResolver } from "@/analyzer/utils/PathResolver";
import { normalizePath } from "@/shared/path";
import { parseWith } from "./decoratorHarness";

const FILES: Record<string, string> = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"], "@gone/*": ["src/gone/*"], "@sibling/*": ["../sibling/*"] } } }),
  "src/auth.ts": "export function Auth() { return () => {}; }\nexport function Other() {}",
  "src/a/auth.ts": "export function Auth() {}",
  "src/b/auth.ts": "export function Auth() {}",
  "src/lib/roles.ts": "export function Roles() {}",
  "src/default-named.ts": "export default function Auth() {}",
  "src/default-anonymous.ts": "export default function () {}",
  "src/default-only.ts": "export default class Auth {}",
  "src/index.ts": 'export { Auth } from "./auth";\nexport * from "./lib/roles";',
  "src/deep.ts": 'export { Auth } from "./index";',
  "src/loop-a.ts": 'export { Auth } from "./loop-b";',
  "src/loop-b.ts": 'export { Auth } from "./loop-a";',
  "src/missing.ts": 'export { Auth } from "./not-there";',
  "src/no-export.ts": 'export { Auth } from "./lib/roles";',
  "src/to-package.ts": 'export { Auth } from "some-package";',
  "src/to-ignored.ts": 'export { Auth } from "./dist/auth";',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`src/stars/dead${String(index).padStart(2, "0")}.ts`, `export function Dead${index}() {}`])),
  "src/stars/index.ts": `${Array.from({ length: 12 }, (_, index) => `export * from "./dead${String(index).padStart(2, "0")}";`).join("\n")}\nexport * from "./nested/index";`,
  "src/stars/nested/index.ts": 'export * from "./real";',
  "src/stars/nested/real.ts": "export function Starred() {}",
  "src/dist/auth.ts": "export function Auth() {}",
};

describe("resolveDecoratorIdentities (A2)", () => {
  let root: string;
  let workspace: string;

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gil-decorator-identity-")));
    workspace = path.join(root, "ws");
    await fs.mkdir(path.join(root, "sibling"), { recursive: true });
    await fs.writeFile(path.join(root, "sibling", "deco.ts"), "export function Sib() {}");
    for (const [name, content] of Object.entries(FILES)) {
      await fs.mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
      await fs.writeFile(path.join(workspace, name), content);
    }
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const abs = (relative: string) => normalizePath(path.join(workspace, relative));

  async function identities(source: string, file = "src/use.ts", reads: Map<string, Promise<string | null>> = new Map()): Promise<DecoratorIdentity[]> {
    const filePath = abs(file);
    await fs.writeFile(filePath, source);
    const context = { filePath, resolver: new PathResolver(undefined, true, workspace), reads, workspaceRoot: normalizePath(workspace) };
    const extraction = await parseWith(source, "typescript", async (tree, nodes) => {
      const result = extractDecoratorApplications(tree.rootNode, source, nodes, []);
      await resolveDecoratorIdentities(tree.rootNode, result, context);
      return result;
    });
    return extraction.decorators.applications.map((row) => row.identity);
  }

  it("follows an aliased named import to its module (A2.1)", async () => {
    const [identity] = await identities('import { Auth as A } from "./auth";\n@A() class X {}');

    expect(identity).toMatchObject({ kind: "imported", name: "Auth", module: abs("src/auth.ts"), importedFrom: abs("src/auth.ts"), specifier: "./auth", moduleIsPackage: false, via: [], reason: null });
  });

  it("resolves a tsconfig alias to the workspace file and a package to its specifier (A2.1)", async () => {
    const [alias, pkg] = await identities('import { Roles } from "@lib/roles";\nimport { Injectable } from "@nestjs/common";\n@Roles() class X {}\n@Injectable() class Y {}');

    expect(alias).toMatchObject({ kind: "imported", name: "Roles", module: abs("src/lib/roles.ts"), moduleIsPackage: false });
    expect(pkg).toMatchObject({ kind: "imported", name: "Injectable", module: "@nestjs/common", moduleIsPackage: true, importedFrom: "@nestjs/common", specifier: "@nestjs/common" });
  });

  it("keeps a module outside the workspace as its specifier only", async () => {
    const [identity] = await identities('import { Sib } from "@sibling/deco";\n@Sib() class X {}');

    expect(identity).toMatchObject({ kind: "imported", module: "@sibling/deco", moduleIsPackage: true, importedFrom: "@sibling/deco" });
    expect(JSON.stringify(identity)).not.toContain(normalizePath(root));
  });

  it("reads a namespace member like a named import (A2.2)", async () => {
    const [identity] = await identities('import * as ns from "./auth";\n@ns.Auth() class X {}');

    expect(identity).toMatchObject({ kind: "imported", name: "Auth", module: abs("src/auth.ts") });
  });

  it("names a default import by its declared name, or default when anonymous (A2.3)", async () => {
    const [named, anonymous] = await identities('import Auth from "./default-named";\nimport Anon from "./default-anonymous";\n@Auth() class X {}\n@Anon() class Y {}');

    expect(named).toMatchObject({ kind: "imported", name: "Auth", module: abs("src/default-named.ts") });
    expect(anonymous).toMatchObject({ kind: "imported", name: "default", module: abs("src/default-anonymous.ts") });
  });

  it("keeps two namesakes from different modules apart (A2.4)", async () => {
    const [a] = await identities('import { Auth } from "./a/auth";\n@Auth() class X {}', "src/use-a.ts");
    const [b] = await identities('import { Auth } from "./b/auth";\n@Auth() class X {}', "src/use-b.ts");

    expect(a.module).toBe(abs("src/a/auth.ts"));
    expect(b.module).toBe(abs("src/b/auth.ts"));
  });

  it("reads a same-file declaration or an inner binding as local (A2.5)", async () => {
    const result = await identities([
      'import { Auth } from "./auth";',
      "function Local() {}",
      "enum E { A }",
      "namespace N { export const D = () => {}; }",
      "@Local() class X {}",
      "@N.D() class Y {}",
      "function wrap(Auth: any) { @Auth() class Z {} return Z; }",
      "@Auth() class W {}",
    ].join("\n"));

    expect(result.map((entry) => [entry.kind, entry.name, entry.module])).toEqual([
      ["local", "Local", abs("src/use.ts")],
      ["local", "D", abs("src/use.ts")],
      ["local", "Auth", abs("src/use.ts")],
      ["imported", "Auth", abs("src/auth.ts")],
    ]);
  });

  it("reads an unbound name as global and a missing module as unresolved (A2.6)", async () => {
    const result = await identities('import { Gone } from "./gone";\nimport { Away } from "@gone/away";\n@Foo() class X {}\n@Reflect.metadata("k", 1) class Y {}\n@Gone() class Z {}\n@Away() class W {}\n@a.b.c class V {}');

    expect(result.map((entry) => [entry.kind, entry.name, entry.reason])).toEqual([
      ["global", "Foo", null],
      ["global", "Reflect.metadata", null],
      ["unresolved", "Gone", 'module "./gone" not found'],
      ["unresolved", "Away", 'module "@gone/away" not found'],
      ["unresolved", "a.b.c", "decorator expression is not a name"],
    ]);
    expect(result[2].specifier).toBe("./gone");
  });

  it("follows a barrel to the declaration and lists the barrels read (A2.7)", async () => {
    const [direct, chained, star] = await identities('import { Auth } from "./index";\nimport { Auth as Deep } from "./deep";\nimport { Roles } from "./index";\n@Auth() class X {}\n@Deep() class Y {}\n@Roles() class Z {}');

    expect(direct).toMatchObject({ kind: "imported", name: "Auth", module: abs("src/auth.ts"), importedFrom: abs("src/index.ts"), via: [abs("src/index.ts")] });
    expect(chained).toMatchObject({ module: abs("src/auth.ts"), via: [abs("src/deep.ts"), abs("src/index.ts")] });
    expect(star).toMatchObject({ module: abs("src/lib/roles.ts"), via: [abs("src/index.ts")] });
  });

  it.each([
    ["./loop-a", 're-export chain loops at "src/loop-a.ts"', "src/loop-a.ts"],
    ["./missing", '"src/missing.ts" does not export "Auth"', "src/missing.ts"],
    ["./no-export", '"src/lib/roles.ts" does not export "Auth"', "src/lib/roles.ts"],
    ["./to-package", 're-export chain leaves the workspace at "some-package"', "src/to-package.ts"],
    ["./to-ignored", 're-export chain enters ignored directory "src/dist"', "src/to-ignored.ts"],
  ])("keeps the imported module with a reason when the chain from %s stops (A2.6, A2.7)", async (specifier, reason, module) => {
    const [identity] = await identities(`import { Auth } from "${specifier}";\n@Auth() class X {}`);

    expect(identity).toMatchObject({ kind: "imported", name: "Auth", module: abs(module), reason });
  });

  it("shares one pass between files without mixing their folders or specifiers", async () => {
    const reads = new Map<string, Promise<string | null>>();
    const [a] = await identities('import { Auth } from "./auth";\n@Auth() class X {}', "src/a/use.ts", reads);
    const [b] = await identities('import { Auth } from "./auth";\n@Auth() class X {}', "src/b/use.ts", reads);
    const [viaBarrel] = await identities('import { Auth } from "../index";\n@Auth() class X {}', "src/a/use2.ts", reads);
    const [again] = await identities('import { Auth } from "../index";\n@Auth() class X {}', "src/b/use2.ts", reads);

    expect([a.module, b.module]).toEqual([abs("src/a/auth.ts"), abs("src/b/auth.ts")]);
    expect(viaBarrel).toMatchObject({ module: abs("src/auth.ts"), specifier: "../index", via: [abs("src/index.ts")] });
    expect(again).toEqual(viaBarrel);
  });

  it("finds an inner binding of a decorator nested in a block", async () => {
    const [identity] = await identities('import { Auth } from "./auth";\nif (flag) { const Auth = () => () => {}; @Auth() class X {} }');

    expect(identity).toMatchObject({ kind: "local", name: "Auth" });
  });

  it("lists only the barrels that passed the name on, past many dead-end star exports", async () => {
    const [identity] = await identities('import { Starred } from "./stars";\n@Starred() class X {}');

    expect(identity).toMatchObject({ kind: "imported", module: abs("src/stars/nested/real.ts"), via: [abs("src/stars/index.ts"), abs("src/stars/nested/index.ts")] });
  });

  it("explains a name exported only as the default export", async () => {
    const [identity] = await identities('import { Auth } from "./default-only";\n@Auth() class X {}');

    expect(identity).toMatchObject({ kind: "imported", module: abs("src/default-only.ts"), reason: '"src/default-only.ts" exports "Auth" only as its default export' });
  });

  it("caps rows when destructuring is deeper than the binding guard", async () => {
    const pattern = `${"{ a: ".repeat(80)}x${" }".repeat(80)}`;
    const filePath = abs("src/deep-binding.ts");
    const source = `const ${pattern} = obj;\n@D() class X {}`;
    const context = { filePath, resolver: new PathResolver(undefined, true, workspace), reads: new Map(), workspaceRoot: normalizePath(workspace) };
    const result = await parseWith(source, "typescript", async (tree, nodes) => {
      const extraction = extractDecoratorApplications(tree.rootNode, source, nodes, []);
      await resolveDecoratorIdentities(tree.rootNode, extraction, context);
      return extraction;
    });

    expect(result.decorators.applications[0]).toMatchObject({ capped: true, identity: { kind: "global", name: "D" } });
  });
});
