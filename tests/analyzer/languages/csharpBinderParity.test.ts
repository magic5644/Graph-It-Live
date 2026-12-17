import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { forceLookupSide } from "@/analyzer/languages/csharpBinder";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "../csharpHarness";

/**
 * sec127 C4 parity: the key-first binder gives the same `bindUses` / `bindSymbolUses` output as the frame walk it replaced,
 * byte for byte, narrow (project scope) and wide, whichever side of the lookup runs. The golden holds one sha256 per file
 * and mode, written by the old binder (`UPDATE_BINDER_GOLDEN=1`).
 */
const FIXTURES = path.resolve(__dirname, "../fixtures");
const GOLDEN = path.join(FIXTURES, "csharp-binder-parity.golden.json");

const project = (references: string[] = []) =>
  `<Project Sdk="Microsoft.NET.Sdk">${references.length ? `<ItemGroup>${references.map((ref) => `<ProjectReference Include="${ref}" />`).join("")}</ItemGroup>` : ""}</Project>\n`;

/** One workspace per parity trap (attack-2 3c), plus shapes the fixtures lack. */
const TRAPS: Record<string, Record<string, string>> = {
  // 3c.1: a level's usings resolve against the levels outside it only (never its own half-built directives).
  "levels": {
    "Lib.cs": "namespace Outer { namespace Inner { public class U { } } public class V { public class VN { } } }\nnamespace Outer.Inner.Deep { public class W { } }\nnamespace Other { public class U { } public class X { } }\n",
    "Use.cs": "using Outer;\nusing O = Outer.Inner;\nnamespace App {\n  using Inner;\n  using static Outer.V;\n  using D = Inner.Deep;\n  using X2 = Other.X;\n  class C { U a; O.U b; D.W c; VN d; Other.U e; X2 f; global::Other.X g; O::U h; }\n}\n",
    "Inner.cs": "namespace App.Sub { using Inner; using Outer; class S { U a; V b; } }\n",
  },
  // 3c.3: namespace child, then declared, then alias, then imported, `pick` per step.
  "step-order": {
    "Models.cs": "namespace App.Models { public class M { } }\nnamespace Lib { public class Models { } public class Thing { } }\n",
    "Use.cs": "namespace App { using Lib; class C { Models.M x; Thing t; } }\n",
    "PQ.cs": "namespace P { public class T { } public class R<TX> { } }\nnamespace Q { public class T { } public class R { } }\n",
    "Alias.cs": "namespace App2 { using T = Q.T; using P; class C { T a; R<int> r; R b; } }\n",
    "Ambiguous.cs": "namespace App3 { using P; using Q; class C { T a; } }\n",
    "Declared.cs": "namespace App4 { using P; class T { } class C { T a; } }\n",
    "Attr.cs": "namespace At1 { public class FooAttribute : System.Attribute { } }\nnamespace At2 { public class Foo { } }\nnamespace App5 { using At1; using At2; [Foo] class C { Foo f; } }\n",
    "Local.cs": "namespace App6 { file class L { } class C { L l; } }\nnamespace App6 { using P; file class T { } class D { T t; } }\n",
    "Enclosing.cs": "namespace App7 { class Nested { } class Outer { class Nested { } class Inner { Nested n; Outer o; } } class Far { Nested n; } }\n",
    "Generic.cs": "namespace G { public class Repo<T> { public class Item { } } public class Repo { } }\nnamespace App8 { using G; class C { Repo<int> a; Repo b; Repo<int>.Item c; G.Repo<string> d; } }\n",
    "Global.cs": "global using Lib;\nglobal using static Outer2.Holder;\nglobal using GA = Q.T;\nnamespace Outer2 { public class Holder { public class Held { } } }\n",
    "UseGlobal.cs": "class Top { Thing t; Held h; GA g; }\nnamespace App9 { class C { Thing t; Held h; GA g; } }\n",
    "FileScoped.cs": "using P;\nnamespace App10.Deep;\nusing Q;\nclass C { R r; }\n",
    "Members.cs": "namespace App11 { using P; class C { int T; void M() { T = 1; var x = new R<int>(); System.Console.WriteLine(x); } } }\n",
  },
  // A homonym declared in 100 namespaces and imported once binds uniquely (never a false ambiguity).
  "homonym": {
    ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`H${i}.cs`, `namespace H${i} { public class Program { } }\n`])),
    "Use.cs": "using H7;\nclass C { Program p; H8.Program q; }\n",
  },
  // 3c.2 and 3c.4: narrow pass first, wide pass second (#898); a hit whose visible sites are empty is no hit.
  "projects": {
    "a/A.csproj": project(),
    "a/U.cs": "namespace Shared { public class U { } public class Only { } }\n",
    "b/B.csproj": project(),
    "b/U2.cs": "namespace Shared2 { public class U { } }\n",
    "b/Use.cs": "using Shared;\nusing Shared2;\nclass C { U u; Only o; }\n",
    "c/C.csproj": project(["../a/A.csproj"]),
    "c/Use.cs": "using Shared;\nusing Shared2;\nusing X = Shared.Only;\nclass C { U u; X o; }\n",
  },
};

function csFilesOf(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return csFilesOf(full);
    return entry.name.endsWith(".cs") ? [full] : [];
  });
}

/** Every folder of the fixtures holding a C# workspace: each `csharp-types/<name>`, `nameuse-csharp`. */
function fixtureRoots(): Array<[string, string]> {
  const types = path.join(FIXTURES, "csharp-types");
  return [
    ...fs.readdirSync(types).sort().map((name): [string, string] => [`csharp-types/${name}`, path.join(types, name)]),
    ["nameuse-csharp", path.join(FIXTURES, "nameuse-csharp")],
  ];
}

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** `bindUses` and `bindSymbolUses` of every file of `root`, one hash per file and mode. */
async function hashesOf(label: string, root: string, wide: boolean, into: Record<string, string>): Promise<void> {
  const parser = new CSharpParser(root, process.cwd());
  if (wide) (parser as unknown as { projects: { filterFor: () => null } }).projects.filterFor = () => null;
  for (const file of csFilesOf(root).sort((a, b) => (a < b ? -1 : Number(a > b)))) {
    const relative = normalizePath(path.relative(root, file));
    const deps = (await parser.parseImports(file)).map((d) => [d.module, d.line]); // NOSONAR S9382: sequential on purpose (one parser, cold-scan order)
    const uses = await parser.symbolUses(file).catch((error: unknown) => String(error)); // NOSONAR S9382: same reason
    into[`${label}/${relative}#${wide ? "wide" : "narrow"}`] = sha({ deps, uses });
  }
}

async function allHashes(): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  const roots: Array<[string, string]> = [...fixtureRoots()];
  for (const [name, files] of Object.entries(TRAPS)) {
    const root = tempFolder();
    writeFiles(root, files);
    roots.push([`trap/${name}`, root]);
  }
  for (const [label, root] of roots) {
    for (const wide of [false, true]) await hashesOf(label, root, wide, hashes); // NOSONAR S9382: sequential on purpose
  }
  return hashes;
}

describe("C# binder parity (sec127 C4)", { timeout: 180_000 }, () => {
  afterEach(() => {
    forceLookupSide(null);
    removeCopies();
  });

  it.skipIf(process.env.UPDATE_BINDER_GOLDEN !== "1")("writes the golden from the reference binder", async () => {
    fs.writeFileSync(GOLDEN, `${JSON.stringify(await allHashes(), null, 1)}\n`);
  });

  it.each([null, "scopes", "walk"] as const)("matches the golden, narrow and wide (side %s)", async (side) => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as Record<string, string>;
    forceLookupSide(side);
    const hashes = await allHashes();
    expect(Object.keys(hashes).length).toBeGreaterThan(500);
    expect(hashes).toEqual(golden);
  });
});
