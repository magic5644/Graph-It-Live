import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { parseFullName, sitesOfSpecifier } from "@/analyzer/languages/csharpTypeIndex";
import { detectCycles } from "@/shared/cycleUtils";
import { resolveFileImports } from "@/analyzer/utils/resolveFileImports";
import { normalizePath } from "@/shared/path";

/** C# edges by declared type (#886), on the real tree-sitter grammar and the fixtures of tests/analyzer/fixtures/csharp-types. */
const FIXTURES = path.resolve(__dirname, "../fixtures/csharp-types");

interface Edges {
  /** `Target.cs[module@line]` in source order */
  edges: string[];
  unresolved: string[];
}

function filesOf(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesOf(full);
    return entry.name.toLowerCase().endsWith(".cs") ? [full] : [];
  });
}

/** The edges of every file of a fixture, by the file's path relative to the fixture. */
async function graphOf(root: string): Promise<Record<string, Edges>> {
  const parser = new CSharpParser(root, process.cwd());
  const graph: Record<string, Edges> = {};
  for (const file of filesOf(root).sort((a, b) => a.localeCompare(b))) {
    // One parser instance, file after file, like the Spider's cold scan.
    const deps = await parser.parseImports(file); // NOSONAR S9382: sequential on purpose (one parser)
    const resolved = await resolveFileImports(parser, file, deps, () => true); // NOSONAR S9382: same reason
    graph[path.relative(root, file).replaceAll("\\", "/")] = {
      edges: resolved.dependencies.map((d) => `${path.relative(root, d.path).replaceAll("\\", "/")}[${d.module}@${d.line}]`),
      unresolved: resolved.unresolvedImports,
    };
  }
  return graph;
}

const fixture = (name: string) => graphOf(path.join(FIXTURES, name));
const edgesOf = (graph: Record<string, Edges>, file: string) => graph[file].edges;

describe("C# type index: declared target (S1)", { timeout: 30_000 }, () => {
  it("AC1.1 points to the declaring file, not the first file of the folder", async () => {
    const graph = await fixture("declared-target");
    expect(edgesOf(graph, "Controllers/UserController.cs")).toEqual(["Models/User.cs[MyApp.Models.User@7]"]);
  });

  it("AC1.4 gives no self edge for a file declaring and using its own types", async () => {
    const graph = await fixture("declared-target");
    expect(edgesOf(graph, "Models/User.cs")).toEqual([]);
    expect(graph["Models/User.cs"].unresolved).toEqual([]);
  });

  it("AC1.2 gives one edge per part of a partial type", async () => {
    const graph = await fixture("partial");
    expect(edgesOf(graph, "Use.cs")).toEqual(["Order.Part1.cs[Shop.Order@3]", "Order.Part2.cs[Shop.Order@3]"]);
  });

  it("AC1.3 ignores where a file sits in the folder tree", async () => {
    const graph = await fixture("folder-agnostic");
    expect(edgesOf(graph, "Use.cs")).toEqual(["x/Alpha.cs[One.Alpha@7]", "y/Beta.cs[Two.Beta@8]", "z/Gamma.cs[Three.Gamma@9]"]);
  });

  it("AC1.5 reaches every declaration kind, and a nested type through its outer type", async () => {
    const graph = await fixture("decl-kinds");
    expect(edgesOf(graph, "Consumer.cs").map((edge) => edge.split("[")[0])).toEqual([
      "Cls.cs", "Del.cs", "Enm.cs", "Ifc.cs", "Rec.cs", "RecStruct.cs", "Str.cs", "Outer.cs",
    ]);
  });

  it("AC1.6 never targets a file-scoped type from another file, and binds it to its own file", async () => {
    const graph = await fixture("decl-kinds");
    expect(edgesOf(graph, "F2.cs")).toEqual([]);
    expect(graph["F2.cs"].unresolved).toEqual([]);
    expect(edgesOf(graph, "F1.cs")).toEqual([]);
  });

  it("AC1.7 reads a top-level-statements file and an empty file without error", async () => {
    const graph = await fixture("decl-kinds");
    expect(graph["Top.cs"]).toEqual({ edges: [], unresolved: [] });
    expect(graph["Empty.cs"]).toEqual({ edges: [], unresolved: [] });
  });
});

describe("C# type index: namespaces (S2, S3)", { timeout: 30_000 }, () => {
  it("AC2.1 binds a type of the same namespace with no using", async () => {
    expect(edgesOf(await fixture("same-namespace"), "X.cs")).toEqual(["Y.cs[A.B.Y@1]"]);
  });

  it("AC2.2 and AC2.3 bind a parent namespace type, never a sibling namespace type", async () => {
    const graph = await fixture("parent-namespace");
    expect(edgesOf(graph, "Deep.cs")).toEqual(["Z.cs[A.Z@1]"]);
    expect(graph["Sibling.cs"]).toEqual({ edges: [], unresolved: [] });
  });

  it("AC2.4 binds a using written in a namespace body at that level only (and AC2.6: the parent namespace is looked up from that level)", async () => {
    const graph = await fixture("using-in-namespace");
    expect(edgesOf(graph, "Dotted.cs")).toEqual(["Par.cs[A.Par@4]", "Q.cs[X.Y.Q@4]"]);
  });

  it("AC2.5 gives block-nested and dotted namespaces the same edges", async () => {
    const graph = await fixture("using-in-namespace");
    const names = (file: string) => edgesOf(graph, file).map((edge) => edge.split("@")[0]);
    expect(names("Nested.cs")).toEqual(names("Dotted.cs"));
  });

  it("AC3.1 and AC3.2 read block, file-scoped and several namespaces per file", async () => {
    const graph = await fixture("namespace-forms");
    expect(edgesOf(graph, "UseA.cs")).toEqual(["Block.cs[A.B1@1]", "Scoped.cs[A.B2@1]"]);
    expect(edgesOf(graph, "UseCD.cs")).toEqual(["Two.cs[C.T1@3]"]);
    expect(edgesOf(graph, "Wrong.cs")).toEqual([]);
  });

  it("AC3.3 sees a global-namespace type from every file", async () => {
    expect(edgesOf(await fixture("global-namespace"), "Visible.cs")).toEqual(["GlobalOnly.cs[GlobalOnly@1]"]);
  });

  it("AC3.4 resolves a namesake as Roslyn does: declared types before the level's usings", async () => {
    const graph = await fixture("global-namespace");
    expect(edgesOf(graph, "Consumer1.cs")).toEqual(["Global.cs[Dup@3]"]);
    expect(edgesOf(graph, "Consumer2.cs")).toEqual(["Lib/NsDup.cs[Lib.Dup@4]"]);
    expect(graph["Consumer1.cs"].unresolved).toEqual([]);
  });

  it("reads directive levels: nested, dotted and file-scoped namespaces", async () => {
    const graph = await fixture("directive-levels");
    // A using of `Dl.A` is in effect for its nested `B` and for `A` itself.
    expect(edgesOf(graph, "Nested.cs")).toEqual(["Lib.cs[Dl.Lib.Xl@4]", "Lib2.cs[Dl.Lib.Yl@5]"]);
    // A using of the dotted `Dl.D.E` does not reach the parent `Dl.D` written next to it.
    expect(edgesOf(graph, "Dotted.cs")).toEqual(["Lib.cs[Dl.Lib.Xl@4]"]);
    expect(edgesOf(graph, "FsBefore.cs")).toEqual(["Lib.cs[Dl.Lib.Xl@5]"]);
    expect(edgesOf(graph, "FsAfter.cs")).toEqual(["Lib.cs[Dl.Lib.Xl@5]"]);
    expect(edgesOf(graph, "FsNoUsing.cs")).toEqual([]);
  });

  it("binds a directive with the outer levels' directives in effect, its own level's ignored", async () => {
    expect(edgesOf(await fixture("directive-context"), "Use.cs")).toEqual(["User.cs[MyApp.Models.User@5]"]);
  });
});

describe("C# type index: using, global using, static, alias (S4)", { timeout: 30_000 }, () => {
  it("AC4.1, AC4.6 and AC4.7 follow a using only for the types it brings in", async () => {
    const graph = await fixture("using");
    expect(edgesOf(graph, "UseOk.cs")).toEqual(["Models.cs[M.User@3]"]);
    expect(graph["Unused.cs"]).toEqual({ edges: [], unresolved: [] });
    expect(graph["Missing.cs"]).toEqual({ edges: [], unresolved: [] });
  });

  it("AC4.2 applies a global using, alias and static to every file of the workspace", async () => {
    const graph = await fixture("global-using");
    expect(edgesOf(graph, "UseNs.cs")).toEqual(["Models.cs[M.User@1]"]);
    expect(edgesOf(graph, "UseAlias.cs")).toEqual(["T.cs[N.T@1]"]);
    expect(edgesOf(graph, "UseNested.cs")).toEqual(["U.cs[S.U.Nested@1]"]);
    expect(edgesOf(graph, "UseNothing.cs")).toEqual([]);
    // The directive lines name their types: the edges belong to the file declaring them.
    expect(edgesOf(graph, "Globals.cs")).toEqual(["T.cs[N.T@2]", "U.cs[S.U@3]"]);
  });

  it("AC4.3 gives an edge at the using static line and reaches its nested types", async () => {
    expect(edgesOf(await fixture("using-static"), "Use.cs")).toEqual(["U.cs[A.U@1]"]);
  });

  it("AC4.4 reads a namespace alias, and a missing one silently", async () => {
    expect(await fixture("alias-namespace")).toMatchObject({ "Use.cs": { edges: ["User.cs[A.B.User@4]"], unresolved: [] } });
  });

  it("AC4.5 gives an edge at the alias line even with no later use, and no second edge", async () => {
    const graph = await fixture("alias-type");
    expect(edgesOf(graph, "NoUse.cs")).toEqual(["User.cs[A.B.User@1]"]);
    expect(edgesOf(graph, "LaterUse.cs")).toEqual(["User.cs[A.B.User@1]"]);
  });

  it("AC4.8 binds the type argument of a constructed alias; List stays external", async () => {
    const graph = await fixture("alias-generic");
    expect(edgesOf(graph, "Use.cs")).toEqual(["User.cs[M.User@2]"]);
    // Inside a namespace the alias target sees the outer using.
    expect(edgesOf(graph, "Scoped.cs")).toEqual(["User.cs[M.User@5]"]);
  });

  it("AC4.9 gives no edge for an extension call alone, one for the type named", async () => {
    const graph = await fixture("ext-methods");
    expect(graph["Only.cs"]).toEqual({ edges: [], unresolved: [] });
    expect(edgesOf(graph, "Direct.cs")).toEqual(["Ext.cs[A.Ext.Ext@3]"]);
    expect(edgesOf(graph, "Static.cs")).toEqual(["Ext.cs[A.Ext.Ext@1]"]);
  });
});

describe("C# type index: nested types and generics (S5)", { timeout: 30_000 }, () => {
  it("AC5.1 reaches the outer type and the part declaring the nested one", async () => {
    expect(edgesOf(await fixture("nested"), "Use.cs")).toEqual(["OuterA.cs[A.Outer@1]", "OuterB.cs[A.Outer@1]"]);
  });

  it("AC5.2 and AC5.3 bind type arguments and constraints, never a type parameter", async () => {
    const graph = await fixture("generics");
    expect(edgesOf(graph, "UseGeneric.cs")).toEqual(["GRepo.cs[A.Repo<T>@5]", "User.cs[A.User@5]"]);
    // `T` and `U` are type parameters even though a workspace type is named `T`.
    expect(edgesOf(graph, "TypeParams.cs")).toEqual(["User.cs[A.User@3]"]);
  });

  it("AC5.4 picks the declaration of the written arity", async () => {
    expect(edgesOf(await fixture("generics"), "UsePlain.cs")).toEqual(["PRepo.cs[A.Repo@1]"]);
  });

  it("AC5.5 gives no edge for a bare name of a generic-only type, one for typeof(Repo<>)", async () => {
    expect(edgesOf(await fixture("generics"), "UseOnlyG.cs")).toEqual(["OnlyG.cs[A.OnlyG<T>@6]", "Pair.cs[A.Pair<TFirst,TSecond>@7]"]);
  });

  it("parses full names with arity keys", () => {
    expect(parseFullName("MyApp.Repo<T>")).toEqual({ scope: "MyApp", key: "Repo`1" });
    expect(parseFullName("MyApp.Map<TKey,TValue>")).toEqual({ scope: "MyApp", key: "Map`2" });
    expect(parseFullName("MyApp.Map<TKey,List<A,B>>")).toEqual({ scope: "MyApp", key: "Map`2" });
    expect(parseFullName("MyApp.Box<Map<A,B>>")).toEqual({ scope: "MyApp", key: "Box`1" });
    expect(parseFullName("MyApp.Outer<T>.Inner<U>")).toEqual({ scope: "MyApp.Outer`1", key: "Inner`1" });
    expect(parseFullName("User")).toEqual({ scope: "", key: "User" });
  });

  it("parses no full name for an ambiguous or empty specifier", () => {
    expect(parseFullName("A.User | B.User")).toBeNull();
    expect(parseFullName("")).toBeNull();
    expect(parseFullName("A..B")).toBeNull();
  });
});

describe("C# type index: kinds of use (S6)", { timeout: 30_000 }, () => {
  it("AC6.1 reads [Foo] and [FooAttribute] as the attribute class", async () => {
    const graph = await fixture("attribute");
    expect(edgesOf(graph, "UseFoo.cs")).toEqual(["FooAttribute.cs[At.FooAttribute@1]"]);
    expect(edgesOf(graph, "UseFooLong.cs")).toEqual(["FooAttribute.cs[At.FooAttribute@1]"]);
  });

  it("AC6.1 prefers the attribute class when both Bar and BarAttribute are declared", async () => {
    expect(edgesOf(await fixture("attribute"), "Use.cs")).toEqual(["FooAttribute.cs[At.FooAttribute@3]", "BarAttribute.cs[At.BarAttribute@5]"]);
  });

  it("AC6.1 reports two attribute classes of one name as ambiguous", async () => {
    expect(await fixture("attribute")).toMatchObject({ "UseBaz.cs": { edges: [], unresolved: ["B1.BazAttribute | B2.BazAttribute"] } });
  });

  it("pins the documented limit: a non-attribute namesake at an inner level wins over an outer attribute class", async () => {
    expect(edgesOf(await fixture("attribute-levels"), "Use.cs")).toEqual(["Qux.cs[Outer.Inner.Qux@1]"]);
  });

  it("AC6.2 and AC6.4 read every node form of a use (new, target-typed new, parameter, return, field, property, local), one edge per declaring file at its first use", async () => {
    const graph = await fixture("expressions");
    const lines = Object.fromEntries(edgesOf(graph, "Expr.cs").map((edge) => {
      const [target, rest] = edge.split("[");
      return [target.replaceAll(".cs", ""), Number(rest.split("@")[1].replaceAll("]", ""))];
    }));
    expect(lines).toEqual({
      Typeof: 5, Nameof: 6, IsType: 9, IsNot: 10, IsDecl: 11, CaseDecl: 12, AsType: 13, CastType: 14, DefaultType: 15, CatchType: 16,
      ForeachType: 17, OutType: 18, TupleType: 19, ArrayType: 20, NewArray: 21, NullableType: 22, LambdaParam: 23, NewObj: 24,
      TargetNew: 25, StaticAccess: 26, FieldType: 29, PropType: 30, EventType: 31, ThisReceiver: 32, DelegateRet: 33,
      OperatorType: 33, DelegateParam: 34, RecordParam: 36,
    });
  });

  it("AC6.3 reads base types", async () => {
    expect(edgesOf(await fixture("base-types"), "Derived.cs")).toEqual(["Base.cs[B.Base@1]", "IFoo.cs[B.IFoo@1]"]);
  });

  it("AC6.5 reads a static member access as a use of its type", async () => {
    const graph = await fixture("expressions");
    expect(edgesOf(graph, "Expr.cs")).toContain("StaticAccess.cs[E.StaticAccess@26]");
  });
});

describe("C# type index: comments, strings, collisions (S7)", { timeout: 30_000 }, () => {
  it("AC7.1 counts no name written in comments, strings, inactive code or directives", async () => {
    expect(await fixture("comments-strings")).toMatchObject({ "Quiet.cs": { edges: [], unresolved: [] } });
  });

  it("AC7.2 counts a type inside an interpolation hole, verbatim or not", async () => {
    expect(edgesOf(await fixture("comments-strings"), "Interp.cs")).toEqual(["Hole.cs[C.Hole@5]", "Plain.cs[C.Plain@6]"]);
  });

  it("AC7.3 binds a field type, not a local, a property or this.Member of the same name", async () => {
    const graph = await fixture("name-collision");
    expect(edgesOf(graph, "Field.cs")).toEqual(["User.cs[NC.User@5]"]);
    expect(edgesOf(graph, "Property.cs")).toEqual([]);
    expect(edgesOf(graph, "Local.cs")).toEqual([]);
  });

  it("AC7.3 gives one edge for Color Color", async () => {
    expect(edgesOf(await fixture("name-collision"), "ColorColor.cs")).toEqual(["User.cs[NC.Color@5]"]);
  });

  it("pins the documented limit: a member of a part in another file does not hide the type", async () => {
    expect(edgesOf(await fixture("name-collision"), "Part1.cs")).toEqual(["User.cs[NC.Gadget@1]"]);
  });

  it("AC7.4 and AC9.6 count only the active branch and never reports a duplicate across branches", async () => {
    const graph = await fixture("if-else-duplicate");
    expect(graph["Use.cs"]).toEqual({ edges: ["Dup.cs[D.X@5]"], unresolved: [] });
  });
});

describe("C# type index: namesakes (S8)", { timeout: 30_000 }, () => {
  it("AC8.1 prefers the enclosing namespace over a file-level using", async () => {
    expect(edgesOf(await fixture("namesake-order"), "Use81.cs")).toEqual(["N1.cs[A.Models.U1@3]"]);
  });

  it("AC8.2 prefers a parent namespace type over a file-level using", async () => {
    expect(edgesOf(await fixture("namesake-order"), "Use82.cs")).toEqual(["P2.cs[A82.U2@3]"]);
  });

  it("AC8.3 makes a using namespace type and a using static nested type of one name ambiguous", async () => {
    const graph = await fixture("namesake-order");
    expect(graph["Use83.cs"].unresolved).toEqual(["N83.U3 | Q83.Holder.U3"]);
    expect(edgesOf(graph, "Use83.cs")).toEqual(["T3.cs[Q83.Holder@2]"]);
    expect((await fixture("ambiguous-static-nested"))["Use.cs"].unresolved).toEqual(["N.U | Q.Holder.U"]);
  });

  it("AC8.4 lets a using at the file's level win over a parent type", async () => {
    expect(edgesOf(await fixture("namesake-order"), "Use84.cs")).toEqual(["Other4.cs[Other84.U4@4]"]);
  });

  it("AC8.5 binds qualified names by their own lookup", async () => {
    expect(edgesOf(await fixture("namesake-order"), "Use85.cs")).toEqual(["Q2.cs[A85.Models.U5@5]", "Q1.cs[A85.Other.U5@6]"]);
  });
});

describe("C# type index: ambiguous, external, framework names (S9 to S12)", { timeout: 30_000 }, () => {
  it("AC9.1 and AC9.5 emit no edge for an ambiguous name and record its candidates joined by a pipe", async () => {
    const graph = await fixture("ambiguous");
    expect(graph["Use.cs"]).toEqual({ edges: [], unresolved: ["A.User | B.User"] });
  });

  it("AC9.2 and AC9.3 treat one name declared in two non-partial files as ambiguous", async () => {
    expect(await fixture("ambiguous")).toMatchObject({ "UseD.cs": { edges: [], unresolved: ["D.Dup"] } });
  });

  it("AC9.4 lets an alias disambiguate", async () => {
    expect(edgesOf(await fixture("ambiguous"), "Fixed.cs")).toEqual(["A/User.cs[A.User@3]"]);
  });

  it("AC9.5 answers ambiguityOf from the specifier and the index, parsing nothing", async () => {
    const root = path.join(FIXTURES, "ambiguous");
    const parser = new CSharpParser(root, process.cwd());
    const spy = Object.assign(parser, { parseImports: () => Promise.reject(new Error("must not parse")) });
    const normalized = (names: string[]) => names.map((file) => path.relative(root, file).replaceAll("\\", "/"));
    expect(normalized((await spy.ambiguityOf("x.cs", "A.User | B.User")) ?? [])).toEqual(["A/User.cs", "B/User.cs"]);
    expect(normalized((await spy.ambiguityOf("x.cs", "D.Dup")) ?? [])).toEqual(["D1.cs", "D2.cs"]);
    expect(await spy.ambiguityOf("x.cs", "A.User")).toBeNull();
    expect(await spy.localTargetOf()).toBeNull();
  });

  it("AC10.1 and AC10.2 stay silent about names no workspace file declares", async () => {
    expect(await fixture("external")).toEqual({ "Ext.cs": { edges: [], unresolved: [] } });
  });

  it("AC11.2 and AC11.3 follow namespaces named like frameworks, and ignore a using nobody declares", async () => {
    const graph = await fixture("framework-prefix");
    expect(edgesOf(graph, "Use.cs")).toHaveLength(10);
    expect(graph["Use.cs"].unresolved).toEqual([]);
  });

  it("AC12.1 keeps the module and line of the first use when one file declares several types", async () => {
    expect(edgesOf(await fixture("edge-label"), "Use.cs")).toEqual(["Two.cs[EL.T2@5]"]);
  });
});

describe("C# type index: cycles, encodings, resolution (S13, S21)", { timeout: 30_000 }, () => {
  it("AC21.4 reports mutual use of two files as a cycle", async () => {
    const graph = await fixture("cycle");
    const edges = Object.entries(graph).flatMap(([file, { edges: targets }]) =>
      targets.map((target) => ({ source: file, target: target.split("[")[0] })));
    expect(detectCycles(edges)).toEqual(new Set(["A.cs", "B.cs"]));
  });

  describe("on files written for the test", () => {
    let root = "";
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (name: string, content: string | Buffer) => {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    };
    const temp = () => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-types-")));
    };

    it("AC6.6 takes the line of the lowest (line, column) use, a using alias line included", async () => {
      temp();
      write("User.cs", "namespace A { public class User { } }\n");
      write("Use.cs", "using System;\nusing System.Text;\nusing U = A.User;\n\npublic class Use\n{\n    void M() { }\n    A.User late;\n    User later;\n}\n");
      expect(edgesOf(await graphOf(root), "Use.cs")).toEqual(["User.cs[A.User@3]"]);
    });

    it("AC2.6 lets a using in the namespace body win over the same name declared in the parent namespace", async () => {
      temp();
      write("ParentPar.cs", "namespace A { public class Par { } }\n");
      write("UsingPar.cs", "namespace X.Y { public class Par { } }\n");
      write("Use.cs", "namespace A.B\n{\n    using X.Y;\n    public class C { Par p; }\n}\n");
      expect(edgesOf(await graphOf(root), "Use.cs")).toEqual(["UsingPar.cs[X.Y.Par@4]"]);
    });

    it("AC13.3 gives the same edges and lines for CRLF with a BOM as for LF without", async () => {
      temp();
      const user = "namespace M\n{\n    public class User { }\n}\n";
      const use = "using M;\n\npublic class Use\n{\n    User u;\n}\n";
      write("User.cs", user);
      write("Use.cs", use);
      const lf = await graphOf(root);
      write("User.cs", Buffer.from(`﻿${user.replaceAll("\n", "\r\n")}`));
      write("Use.cs", Buffer.from(`﻿${use.replaceAll("\n", "\r\n")}`));
      const crlf = await graphOf(root);
      expect(edgesOf(crlf, "Use.cs")).toEqual(["User.cs[M.User@5]"]);
      expect(crlf).toEqual(lf);
    });

    it("binds a use nested 5000 levels deep without overflowing the stack", async () => {
      temp();
      write("User.cs", "public class User { }\n");
      write("Deep.cs", `public class Deep { object o = ${"(".repeat(5000)}new User()${")".repeat(5000)}; }\n`);
      expect(edgesOf(await graphOf(root), "Deep.cs").map((edge) => edge.split("[")[0])).toEqual(["User.cs"]);
    });

    it("resolves a specifier through the index: all parts of a partial, none for a duplicate", async () => {
      temp();
      write("A.cs", "namespace N { public partial class P { } }\n");
      write("B.cs", "namespace N { public partial class P { } }\n");
      write("C.cs", "namespace N { public class D { } }\n");
      write("E.cs", "namespace N { public class D { } }\n");
      const parser = new CSharpParser(root, process.cwd());
      const fromRoot = (files: string[]) => files.map((file) => path.relative(root, file));
      expect(fromRoot(await parser.resolvePaths("x.cs", "N.P"))).toEqual(["A.cs", "B.cs"]);
      expect(await parser.resolvePaths("x.cs", "N.D")).toEqual([]);
      expect(await parser.resolvePaths("x.cs", "N.Missing")).toEqual([]);
      expect(await parser.resolvePaths("x.cs", "A.U | B.U")).toEqual([]);
      expect(normalizePath((await parser.resolvePath("x.cs", "N.P")) ?? "")).toBe(normalizePath(path.join(root, "A.cs")));
      expect(sitesOfSpecifier((parser as unknown as { index: Parameters<typeof sitesOfSpecifier>[0] }).index, "N.P")).toHaveLength(2);
    });

    it("keeps a type declared in a .csproj-adjacent or non-.cs file out of the index", async () => {
      temp();
      write("App.csproj", "<Project />\n");
      write("Use.cs", "public class Use { Missing m; }\n");
      const parser = new CSharpParser(root, process.cwd());
      expect(await parser.parseImports(path.join(root, "App.csproj"))).toEqual([]);
      expect(await parser.parseImports(path.join(root, "Use.cs"))).toEqual([]);
    });
  });
});
