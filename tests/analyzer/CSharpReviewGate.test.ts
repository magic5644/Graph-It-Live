import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as parser from "@/analyzer/languages/csharpSignatureParser";
import { hasSignatureAnalysis, ReviewGateAnalyzer, type ReviewGateResult } from "@/analyzer/ReviewGateAnalyzer";
import { SignatureAnalyzer } from "@/analyzer/SignatureAnalyzer";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { git, provider, repo, review, symbolNamed, USER_SERVICE, write } from "./csharpReviewHarness";

vi.mock("@/analyzer/languages/csharpSignatureParser", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/analyzer/languages/csharpSignatureParser")>();
  return { ...original, initCSharpSignatures: vi.fn(original.initCSharpSignatures) };
});

afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 60_000;
const RENAMED = USER_SERVICE.replace("AddUser", "AddMember");
/** The review yields to the event loop (`setTimeout(0)`, which lets timers run too) between two files: each yield costs 20 s of the clock, so the third file is past the 30 s deadline. */
function slowClock(): void {
  let now = 1_000_000;
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    if (delay === 0) now += 20_000;
    return realSetTimeout(callback, delay);
  }) as unknown as typeof setTimeout);
}
const limitationsOf = (result: ReviewGateResult, text: string): string[] => result.limitations.filter((line) => line.includes(text));
const OBJECT_WITH_USER = (file: string) => `namespace App;\npublic class ${file}\n{\n  private readonly App.Services.UserService _service = new App.Services.UserService();\n  public void Run() { _service.AddUser("x"); }\n}\n`;

describe("review of C# files (#920)", { timeout: TIMEOUT }, () => {
  it("lists .cs in the languages whose signatures the review compares, not .csproj", () => {
    expect(hasSignatureAnalysis("src/A.cs")).toBe(true);
    expect(hasSignatureAnalysis("src/A.CS")).toBe(true);
    expect(hasSignatureAnalysis("src/A.csproj")).toBe(false);
  });

  describe("grammar init", () => {
    it("loads the grammar once for a diff holding .cs files, and not at all for a TypeScript-only diff", async () => {
      const init = vi.mocked(parser.initCSharpSignatures);
      init.mockClear();
      await review(repo({ "src/a.ts": "export function f(a: number) { return a; }\n" }, { "src/a.ts": "export function f(a: number, b: number) { return a; }\n" }), provider("/x"));
      expect(init).not.toHaveBeenCalled();
      await review(repo({ "A.cs": USER_SERVICE, "B.cs": USER_SERVICE }, { "A.cs": RENAMED, "B.cs": RENAMED }), provider("/x"));
      expect(init).toHaveBeenCalledTimes(1);
      expect(init).toHaveBeenCalledWith(process.cwd());
    });

    it("reports one limitation and no symbol for a .cs file when the grammar cannot load, then retries on the next review", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const init = vi.mocked(parser.initCSharpSignatures);
      init.mockRejectedValueOnce(new Error(parser.INIT_FAILED));
      const failed = await review(root, provider(root));
      expect(failed.symbols).toEqual([]);
      expect(failed.isPartial).toBe(true);
      expect(failed.limitations.filter((line) => line.startsWith("C# signature comparison unavailable:"))).toEqual([`C# signature comparison unavailable: ${parser.INIT_FAILED}`]);
      const retried = await review(root, provider(root));
      expect(retried.symbols.map((symbol) => symbol.name)).toContain("App.Services.UserService.AddUser");
      expect(limitationsOf(retried, "C# signature comparison unavailable")).toEqual([]);
    });

    it("says so, without loading anything, when the host gave no extension path", async () => {
      const init = vi.mocked(parser.initCSharpSignatures);
      init.mockClear();
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const result = await review(root, provider(root), { extensionPath: null });
      expect(init).not.toHaveBeenCalled();
      expect(result.symbols).toEqual([]);
      expect(result.limitations[0]).toMatch(/^C# signature comparison unavailable: .*no extension path/);
      expect(result.limitations.join("\n")).not.toContain(root);
    });

    it("does not store a comparison in the signature cache when the grammar failed to load", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const cache = new Map();
      vi.mocked(parser.initCSharpSignatures).mockRejectedValueOnce(new Error(parser.INIT_FAILED));
      await new ReviewGateAnalyzer(root, provider(root), cache, process.cwd()).analyze({ baseRef: "main" });
      expect(cache.size).toBe(0);
      await new ReviewGateAnalyzer(root, provider(root), cache, process.cwd()).analyze({ baseRef: "main" });
      expect(cache.size).toBe(1);
    });
  });

  describe("consumers of a changed member of an existing type", () => {
    const files = { "A.cs": USER_SERVICE, "Use.cs": OBJECT_WITH_USER("Use"), "Other.cs": "namespace App;\npublic class Other { App.Services.UserService s; }\n" };

    it("lists the consumers of the declaring type for a renamed method: breaking, unverified, not low, partial, never zero", async () => {
      const root = repo(files, { "A.cs": RENAMED });
      const dependents = provider(root, { UserService: ["Use.cs", "Other.cs"] });
      const result = await review(root, dependents);
      const symbol = symbolNamed(result, "App.Services.UserService.AddUser");
      expect(symbol?.breakingChanges[0]).toMatchObject({ type: "member-removed", severity: "error" });
      // The graph names the container `UserService`: no namespace. A member is walked through its type, never by itself.
      expect(dependents.lookups).toContain("UserService");
      expect(dependents.lookups).not.toContain("UserService.AddUser");
      // Many C# members bind without their name: the consumers of the type are kept, not narrowed by text.
      expect(symbol?.consumers.unverified).toEqual(["Other.cs", "Use.cs"]);
      expect(["high", "critical"]).toContain(symbol?.risk);
      expect(symbol?.evidence.some((item) => item.kind === "partial")).toBe(true);
    });

    it("puts a consumer the diff already edits in `updated`", async () => {
      const root = repo(files, { "A.cs": RENAMED, "Use.cs": OBJECT_WITH_USER("Use").replace("AddUser", "AddMember") });
      const result = await review(root, provider(root, { UserService: ["Use.cs"] }));
      expect(symbolNamed(result, "App.Services.UserService.AddUser")?.consumers).toMatchObject({ updated: ["Use.cs"], unverified: [] });
    });

    it("scores a removed member like the TypeScript equivalent with the same factors (one consumer, no test)", async () => {
      const cs = repo({ "A.cs": USER_SERVICE, "Use.cs": OBJECT_WITH_USER("Use") }, { "A.cs": RENAMED });
      const csResult = await review(cs, provider(cs, { UserService: ["Use.cs"] }));
      const ts = repo(
        { "a.ts": "export class UserService { addUser(n: string): void { } }\n", "use.ts": "import { UserService } from './a';\nnew UserService().addUser('x');\n" },
        { "a.ts": "export class UserService { addMember(n: string): void { } }\n" },
      );
      const tsResult = await review(ts, provider(ts, { UserService: ["use.ts"] }));
      const csSymbol = symbolNamed(csResult, "App.Services.UserService.AddUser");
      const tsSymbol = symbolNamed(tsResult, "UserService.addUser");
      expect(csSymbol?.breakingChanges[0]?.severity).toBe("error");
      expect(tsSymbol?.breakingChanges[0]?.severity).toBe("error");
      expect(csSymbol?.scoreFactors).toEqual(tsSymbol?.scoreFactors);
      expect(csSymbol?.score).toBe(tsSymbol?.score);
    });

    it("scores a member made static as an error with its consumers listed", async () => {
      const root = repo({ "A.cs": USER_SERVICE, "Use.cs": OBJECT_WITH_USER("Use") }, { "A.cs": USER_SERVICE.replace("public int Count", "public static int Count") });
      const symbol = symbolNamed(await review(root, provider(root, { UserService: ["Use.cs"] })), "App.Services.UserService.Count");
      expect(symbol?.breakingChanges[0]).toMatchObject({ type: "modifier-changed", severity: "error" });
      expect(symbol?.consumers.unverified).toEqual(["Use.cs"]);
      expect(symbol?.risk).not.toBe("low");
    });

    // GATE-6 decision (option B): an instance member is reached through its type, so no user of the type means no caller (TS parity).
    it("reads confirmed zero for an instance member when no file uses its type", async () => {
      const root = repo(files, { "A.cs": RENAMED });
      const result = await review(root, provider(root, {}));
      const symbol = symbolNamed(result, "App.Services.UserService.AddUser");
      expect(symbol?.consumers).toEqual({ updated: [], covered: [], unverified: [] });
      expect(symbol?.risk).toBe("low");
      expect(symbol?.evidence.some((item) => item.kind === "partial")).toBe(false);
    });

    it("stays partial for a static member of a non-static type, which `using static` calls without naming the type", async () => {
      const root = repo(
        { "U.cs": "namespace App;\npublic class Util { public static int F(int a) => a; public int G() => 1; }\n" },
        { "U.cs": "namespace App;\npublic class Util { public static int F(int a, int b) => a; public int G() => 1; }\n" },
      );
      const symbol = symbolNamed(await review(root, provider(root, {})), "App.Util.F");
      expect(symbol?.risk).not.toBe("low");
      expect(symbol?.evidence.find((item) => item.kind === "partial")?.detail).toMatch(/^No indexed file uses the containing type/);
    });

    it("walks the type once for a member, whether or not a provider also returns consumers of the member itself", async () => {
      const root = repo(files, { "A.cs": RENAMED });
      const dependents = provider(root, { "UserService.AddUser": ["Other.cs"], UserService: ["Use.cs"] });
      const symbol = symbolNamed(await review(root, dependents), "App.Services.UserService.AddUser");
      expect(dependents.lookups).toContain("UserService");
      expect(dependents.lookups).not.toContain("UserService.AddUser");
      expect(symbol?.consumers.unverified).toEqual(["Use.cs"]);
    });

    describe.each([
      ["an extension method removed", "public static class Ext { public static int Twice(this int x) => x * 2; }", "public static class Ext { }", "Ext.Twice"],
      ["an extension method gaining a parameter", "public static class Ext { public static int Twice(this int x) => x * 2; }", "public static class Ext { public static int Twice(this int x, int by) => x * by; }", "Ext.Twice"],
      ["a member used through `using static`", "public static class Maths { public static int Sq(int x) => x * x; }", "public static class Maths { public static int Sq(int x, int by) => x * by; }", "Maths.Sq"],
      ["a constructor", "public class Box { public Box() { } }", "public class Box { public Box(int size) { } }", "Box..ctor"],
    ])("%s, the index not seeing its consumers", (_name, before, after, member) => {
      it("is partial and not low, never an unflagged zero", async () => {
        const root = repo({ "E.cs": `namespace App;\n${before}\n` }, { "E.cs": `namespace App;\n${after}\n` });
        const result = await review(root, provider(root));
        const symbol = symbolNamed(result, `App.${member}`);
        expect(symbol?.breakingChanges.some((change) => change.severity === "error")).toBe(true);
        expect(symbol?.risk).not.toBe("low");
        expect(symbol?.evidence.some((item) => item.kind === "partial")).toBe(true);
      });
    });
  });

  describe.each<[string, string, string]>([
    ["an operator", "public class V { public static V operator +(V a, V b) => a; }", "public class V { }"],
    ["a constructor", "public class V { public V(int a) { } }", "public class V { public V(int a, int b) { } }"],
    ["an indexer", "public class V { public int this[int i] => i; }", "public class V { public int this[string i] => 1; }"],
    ["Deconstruct", "public class V { public void Deconstruct(out int a) { a = 1; } }", "public class V { }"],
    ["a collection-initializer Add", "public class V { public void Add(int a) { } }", "public class V { public void Add(int a, int b) { } }"],
    ["GetEnumerator (foreach)", "public class V { public System.Collections.IEnumerator GetEnumerator() => null; }", "public class V { }"],
    ["GetAwaiter (await)", "public class V { public int GetAwaiter() => 1; }", "public class V { }"],
    ["Dispose (using)", "public class V { public void Dispose() { } }", "public class V { }"],
    ["Select (query syntax)", "public class V { public V Select(System.Func<int, int> f) => this; }", "public class V { }"],
  ])("a break of %s that no consumer writes by name", (_name, before, after) => {
    it("keeps the consumers of the type, does not narrow them by name, and is not low", async () => {
      const root = repo({ "V.cs": `namespace App;\n${before}\n`, "Use.cs": "namespace App;\npublic class Use { V v; }\n" }, { "V.cs": `namespace App;\n${after}\n` });
      const result = await review(root, provider(root, { V: ["Use.cs"] }));
      expect(result.symbols.length).toBeGreaterThan(0);
      const breaking = result.symbols.filter((symbol) => symbol.breakingChanges.some((change) => change.severity === "error"));
      expect(breaking.length).toBeGreaterThan(0);
      for (const symbol of breaking) {
        expect(symbol.consumers.unverified).toEqual(["Use.cs"]);
        expect(symbol.risk).not.toBe("low");
      }
    });
  });

  it("keeps a consumer that calls with named arguments and says why call sites are not narrowed", async () => {
    const root = repo(
      { "S.cs": "namespace App;\npublic class S { public void Run(int first, int last = 1) { } }\n", "U.cs": "namespace App;\npublic class U { S s; void M() { s.Run(1, last: 5); } }\n" },
      { "S.cs": "namespace App;\npublic class S { public void Run(int first) { } }\n" },
    );
    const result = await review(root, provider(root, { S: ["U.cs"] }));
    expect(symbolNamed(result, "App.S.Run")?.consumers.unverified).toEqual(["U.cs"]);
    expect(result.limitations).toContain("S.cs: call sites are not narrowed for C#: named and optional arguments, target-typed new(), and : base( / : this( constructor calls are not followed; consumers are listed by type use");
  });

  describe("hub types", () => {
    it("completes with a limitation and a partial impact when the dependents lookup hits the referrer limit", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const dependents = { getSymbolDependents: vi.fn(async () => { throw new SpiderError("too many", SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED); }) };
      const result = await review(root, dependents);
      const symbol = symbolNamed(result, "App.Services.UserService.AddUser");
      expect(symbol).toBeDefined();
      // Error-level break (50) + partial impact (10) + no test (10): at least high, never the "confirmed zero" floor.
      expect(["high", "critical"]).toContain(symbol?.risk);
      expect(symbol?.scoreFactors.partialImpact).toBe(10);
      expect(result.limitations.some((line) => line.startsWith("A.cs: consumers of 'UserService") && line.includes("(ANALYSIS_LIMIT_EXCEEDED); use find_referencing_files"))).toBe(true);
      expect(result.isPartial).toBe(true);
    });

    it("uses a fixed reason for any other failure and never echoes its message", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const result = await review(root, { getSymbolDependents: async () => { throw new Error(`secret ${root}`); } });
      expect(result.limitations.some((line) => line.includes("(dependents lookup failed)"))).toBe(true);
      expect(result.limitations.join("\n")).not.toContain("secret");
    });

    it("lets an abort through: a stopped review is not a partial one", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
      await expect(review(root, { getSymbolDependents: async () => { throw abort; } })).rejects.toThrow("aborted");
    });
  });

  describe("removed types and deleted files", () => {
    const USER = "namespace App.Models;\npublic class User { public int Id; }\n";
    const CONSUMER = "using App.Models;\nnamespace App;\npublic class Svc { User u; }\n";

    it("finds the consumers of a removed type by text, excludes its own file, and lists them as may-reference", async () => {
      const root = repo({ "Models/User.cs": USER, "Svc.cs": CONSUMER, "Other.cs": "namespace App;\npublic class Other { int Users; }\n" }, { "Models/User.cs": "namespace App.Models;\npublic class Person { }\n" });
      const result = await review(root, provider(root));
      const symbol = symbolNamed(result, "App.Models.User");
      expect(symbol?.breakingChanges[0].severity).toBe("error");
      expect(symbol?.consumers.unverified).toEqual(["Svc.cs"]);
      expect(symbol?.risk).not.toBe("low");
      expect(result.limitations).toContain("Models/User.cs: consumers of removed 'App.Models.User' found by text search; global using aliases, \\uXXXX escapes, UTF-16 files and .razor/.cshtml/.xaml files not followed");
    });

    it("drops a file that names the type but cannot see its namespace, keeps every way of seeing it", async () => {
      const other = (head: string) => `${head}public static class Use { static object o = new User(); }\n`;
      const root = repo({
        "Models/User.cs": USER,
        "Elsewhere.cs": other("namespace Acme;\npublic class User { }\n"),
        "Qualified.cs": other("namespace Acme;\nclass Q { App.Models.User u; }\n"),
        "Child.cs": other("namespace App.Models.Sub;\n"),
        "Alias.cs": other("using U = App.Models;\nnamespace Acme;\n"),
        "Verbatim.cs": other("using App.@Models;\nnamespace Acme;\n"),
        "Escaped.cs": other("using App.\\u004Dodels;\nnamespace Acme;\n"),
      }, { "Models/User.cs": "namespace App.Models;\npublic class Person { }\n" });
      const symbol = symbolNamed(await review(root, provider(root)), "App.Models.User");
      expect(symbol?.consumers.unverified).toEqual(["Alias.cs", "Child.cs", "Escaped.cs", "Qualified.cs", "Verbatim.cs"]);
    });

    it("keeps every file when a project-wide import may bring the namespace in, or when that search fails", async () => {
      const files = { "Models/User.cs": USER, "Elsewhere.cs": "namespace Acme;\nclass E { User u; }\n" };
      const head = { "Models/User.cs": "namespace App.Models;\npublic class Person { }\n" };
      for (const extra of [{ "GlobalUsings.cs": "global using App.Models;\n" }, { "Acme.csproj": "<Project><ItemGroup>\n  <Using Include=\"App.Models\" />\n</ItemGroup></Project>\n" }]) {
        const root = repo({ ...files, ...extra }, head);
        expect(symbolNamed(await review(root, provider(root)), "App.Models.User")?.consumers.unverified).toEqual(["Elsewhere.cs"]);
      }
      const root = repo(files, head);
      const analyzer = new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd());
      const original = (analyzer as unknown as { runGit(args: string[], max?: number): Promise<unknown> }).runGit.bind(analyzer);
      vi.spyOn(analyzer as unknown as { runGit(args: string[], max?: number): Promise<unknown> }, "runGit").mockImplementation(async (args, max) => {
        if (args[0] === "grep" && args.includes("-E")) throw Object.assign(new Error("fatal"), { code: 128 });
        return original(args, max);
      });
      expect(symbolNamed(await analyzer.analyze({ baseRef: "main" }), "App.Models.User")?.consumers.unverified).toEqual(["Elsewhere.cs"]);
    });

    it("reads a clean search as confirmed zero (TypeScript parity), with the same fixed limitation", async () => {
      const root = repo({ "Models/User.cs": USER }, { "Models/User.cs": "namespace App.Models;\npublic class Person { }\n" });
      const result = await review(root, provider(root));
      const symbol = symbolNamed(result, "App.Models.User");
      expect(symbol?.consumers).toEqual({ updated: [], covered: [], unverified: [] });
      expect(symbol?.evidence.some((item) => item.kind === "partial")).toBe(false);
      expect(result.limitations.some((line) => line.includes("found by text search"))).toBe(true);
    });

    it("lists the consumers of a deleted .cs file from the head text, and runs one search for all its types", async () => {
      const root = repo({ "Models/User.cs": `${USER}public class Role { }\n`, "Svc.cs": CONSUMER }, { "Models/User.cs": null });
      const analyzer = new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd());
      const grep = vi.spyOn(analyzer as unknown as { runGit(args: string[]): Promise<unknown> }, "runGit");
      const result = await analyzer.analyze({ baseRef: "main" });
      expect(symbolNamed(result, "App.Models.User")?.consumers.unverified).toEqual(["Svc.cs"]);
      expect(symbolNamed(result, "App.Models.Role")?.consumers.unverified).toEqual([]);
      const searches = grep.mock.calls.filter(([args]) => args[0] === "grep" && args.includes("-F"));
      expect(searches).toHaveLength(1);
      const [args] = searches[0];
      expect(args).toEqual(expect.arrayContaining(["-I", "-F", "-w", "--no-full-name", "--untracked", "-e", "User", "-e", "Role", "--", "*.cs"]));
    });

    it("keeps the removal and says the consumers could not be listed when git grep fails, with a fixed reason", async () => {
      const root = repo({ "Models/User.cs": USER, "Svc.cs": CONSUMER }, { "Models/User.cs": null });
      const analyzer = new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd());
      const original = (analyzer as unknown as { runGit(args: string[], max?: number): Promise<unknown> }).runGit.bind(analyzer);
      vi.spyOn(analyzer as unknown as { runGit(args: string[], max?: number): Promise<unknown> }, "runGit").mockImplementation(async (args, max) => {
        if (args[0] === "grep") throw Object.assign(new Error(`fatal in ${root}`), { code: 128 });
        return original(args, max);
      });
      const result = await analyzer.analyze({ baseRef: "main" });
      const symbol = symbolNamed(result, "App.Models.User");
      expect(symbol?.breakingChanges[0].severity).toBe("error");
      expect(symbol?.evidence.some((item) => item.kind === "partial")).toBe(true);
      expect(result.limitations).toContain("Models/User.cs: consumers of removed 'App.Models.User' could not all be listed (git grep failed (exit 128))");
      expect(result.limitations.join("\n")).not.toContain("fatal");
    });

    it("says output over 4 MiB, never an empty list, when the search overflows its buffer", async () => {
      const root = repo({ "Models/User.cs": USER }, { "Models/User.cs": null });
      const analyzer = new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd());
      const runGit = (analyzer as unknown as { runGit(args: string[], max?: number): Promise<unknown> });
      const original = runGit.runGit.bind(analyzer);
      vi.spyOn(runGit, "runGit").mockImplementation(async (args, max) => {
        if (args[0] === "grep") throw Object.assign(new Error("maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
        return original(args, max);
      });
      const result = await analyzer.analyze({ baseRef: "main" });
      expect(result.limitations).toContain("Models/User.cs: consumers of removed 'App.Models.User' could not all be listed (output over 4 MiB)");
      expect(symbolNamed(result, "App.Models.User")?.evidence.some((item) => item.kind === "partial")).toBe(true);
    });

    it("keeps the removal and a limitation when another changed file declares the same full name (a possible move)", async () => {
      const root = repo({ "Models/User.cs": USER, "Svc.cs": CONSUMER }, { "Models/User.cs": null, "People/User.cs": USER });
      const result = await review(root, provider(root));
      const symbol = symbolNamed(result, "App.Models.User");
      expect(symbol?.breakingChanges[0].severity).toBe("error");
      expect(result.limitations).toContain("Models/User.cs: 'App.Models.User' also declared in People/User.cs; if it moved, nothing breaks, verify by hand");
    });

    it("searches a type written `@User` as `User`, keeps its consumers and marks the impact partial", async () => {
      const root = repo({ "U.cs": "namespace App;\npublic class @User { }\n", "Svc.cs": "namespace App;\npublic class Svc { User u; }\n" }, { "U.cs": "namespace App;\npublic class Person { }\n" });
      const result = await review(root, provider(root));
      const symbol = symbolNamed(result, "App.@User");
      expect(symbol?.consumers.unverified).toEqual(["Svc.cs"]);
      expect(symbol?.evidence.some((item) => item.kind === "partial")).toBe(true);
      expect(result.limitations.some((line) => line.includes("an @ prefix or an escape"))).toBe(true);
    });

    it("finds the consumers of a removed nested generic type by its simple name", async () => {
      const root = repo({ "O.cs": "namespace App;\npublic class Outer { public class Inner<T> { } }\n", "Svc.cs": "namespace App;\npublic class Svc { Outer.Inner<int> i; }\n" }, { "O.cs": "namespace App;\npublic class Outer { }\n" });
      const result = await review(root, provider(root));
      expect(symbolNamed(result, "App.Outer.Inner")?.consumers.unverified).toEqual(["Svc.cs"]);
    });

    it("does not take a longer identifier for the type (word match)", async () => {
      const root = repo({ "U.cs": USER, "Svc.cs": "using App.Models;\nnamespace App;\npublic class Svc { UserService s; int User2; }\n" }, { "U.cs": null });
      expect(symbolNamed(await review(root, provider(root)), "App.Models.User")?.consumers.unverified).toEqual([]);
    });

    it("reads at most 200 of the files naming the type, the first 200 in sorted order, and says how many", async () => {
      const consumers = Object.fromEntries(Array.from({ length: 250 }, (_unused, index) => [`C${String(index).padStart(3, "0")}.cs`, "using App.Models;\nnamespace App;\npublic class C { User u; }\n"]));
      const root = repo({ "Models/User.cs": USER, ...consumers }, { "Models/User.cs": null });
      const result = await review(root, provider(root));
      const symbol = symbolNamed(result, "App.Models.User");
      expect(symbol?.consumers.unverified).toHaveLength(200);
      expect(symbol?.consumers.unverified.at(-1)).toBe("C199.cs");
      expect(result.limitations).toContain("consumers of removed C# types: 200 of 250 files read");
      expect(result.limitations.some((line) => line.includes("(more than 200 files)"))).toBe(true);
    });

    it("searches 200 removed types at most per review: one search, one limitation, the others partial and never zero", async () => {
      const types = Array.from({ length: 300 }, (_unused, index) => `public class T${String(index).padStart(3, "0")} { }`).join("\n");
      const root = repo({ "Big.cs": `namespace App;\n${types}\n` }, { "Big.cs": null });
      const analyzer = new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd());
      const spy = vi.spyOn(analyzer as unknown as { runGit(args: string[], max?: number): Promise<unknown> }, "runGit");
      const result = await analyzer.analyze({ baseRef: "main" });
      expect(spy.mock.calls.filter(([args]) => args[0] === "grep" && args.includes("-F"))).toHaveLength(1);
      expect(result.limitations).toContain("more than 200 removed C# types: only the first 200 were searched for consumers");
      expect(result.symbols).toHaveLength(300);
      const unsearched = symbolNamed(result, "App.T299");
      expect(unsearched?.evidence.some((item) => item.kind === "partial")).toBe(true);
    });
  });

  describe("what a result says about its limits", () => {
    it("moves the three file-level notes to one aggregated line per kind and keeps no symbol for a note-only comparison", async () => {
      const base = "namespace App;\npublic partial class P { }\npublic class Q { }\n";
      const root = repo({ "P.cs": base, "R.cs": base.replace("Q", "Q2") }, { "P.cs": `${base}// edited\n`, "R.cs": `${base.replace("Q", "Q2")}// edited\n` });
      const result = await review(root, provider(root));
      expect(result.symbols).toEqual([]);
      expect(result.limitations).toContain("2 file(s): partial types may have parts in other files, not compared (first 3: P.cs, R.cs)");
      expect(result.isPartial).toBe(true);
    });

    it("reports the #if regions of an unchanged-API file once, as one aggregated line", async () => {
      const code = "namespace App;\npublic class A {\n#if DEBUG\n  public int X;\n#endif\n}\n";
      const root = repo({ "A.cs": code, "B.cs": code }, { "A.cs": `${code}// edited\n`, "B.cs": `${code}// edited\n` });
      const result = await review(root, provider(root));
      expect(result.symbols).toEqual([]);
      expect(limitationsOf(result, "#if regions")).toEqual(["2 file(s): #if regions, only the code active without symbols compared (first 3: A.cs, B.cs)"]);
    });

    it("reports a syntax error outside the public surface as one aggregated line", async () => {
      const code = "namespace App;\npublic class A { public void M() { int x = ; } }\n";
      const root = repo({ "A.cs": code }, { "A.cs": `${code}// edited\n` });
      const result = await review(root, provider(root));
      expect(limitationsOf(result, "syntax errors")).toEqual(["1 file(s): syntax errors outside the public surface, only declarations compared (first 3: A.cs)"]);
    });

    it("keeps a member moved between two parts of one partial type from reading as a removal, with the partial note", async () => {
      const root = repo({ "A.cs": "namespace App;\npublic partial class P { public void M() { } }\n", "B.cs": "namespace App;\npublic partial class P { }\n" }, { "A.cs": "namespace App;\npublic partial class P { }\n", "B.cs": "namespace App;\npublic partial class P { public void M() { } }\n" });
      const result = await review(root, provider(root));
      expect(result.limitations.some((line) => line.includes("partial types may have parts in other files"))).toBe(true);
      expect(result.isPartial).toBe(true);
    });

    it("keeps a 5,000-value enum from flooding the limitations", async () => {
      const values = (extra: string) => Array.from({ length: 5000 }, (_unused, index) => `V${index}`).join(", ") + extra;
      const root = repo({ "E.cs": `namespace App;\npublic enum E { ${values("")} }\n` }, { "E.cs": `namespace App;\npublic enum E { ${values(", Extra")} }\n` });
      const result = await review(root, provider(root));
      expect(result.limitations.length).toBeLessThan(5);
    });

    it("says nothing and finds no symbol for a comment appended to every file (old = new)", async () => {
      const files = Object.fromEntries(Array.from({ length: 5 }, (_unused, index) => [`F${index}.cs`, `namespace App;\npublic class F${index} { public int X; }\n`]));
      const root = repo(files, Object.fromEntries(Object.entries(files).map(([file, content]) => [file, `${content}// edited\n`])));
      const result = await review(root, provider(root));
      expect(result.symbols).toEqual([]);
      expect(result.limitations).toEqual([]);
      expect(result.risk).toBe("low");
    });
  });

  describe("name mapping", () => {
    it("reports a changed symbol the symbol graph cannot name as partial, never as zero", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      vi.spyOn(SignatureAnalyzer.prototype, "analyzeBreakingChanges").mockReturnValue([{
        symbolName: "No.Such.Type.Member", hasBreakingChanges: true, nonBreakingChanges: [],
        breakingChanges: [{ type: "member-removed", symbolName: "No.Such.Type.Member", description: "Member removed", severity: "error" }],
      }]);
      const result = await review(root, provider(root));
      expect(result.symbols[0].evidence.some((item) => item.kind === "partial")).toBe(true);
      expect(result.symbols[0].scoreFactors.partialImpact).toBe(10);
      expect(result.limitations).toContain("A.cs: 1 changed symbol(s) not named by the symbol graph (first: 'No.Such.Type.Member'); their consumers may be incomplete");
    });

    it("walks a nested type's member from its own graph name, not from the text before the first dot", async () => {
      const root = repo({ "O.cs": "namespace App;\npublic class Outer { public class Inner { public void Go() { } } }\n" }, { "O.cs": "namespace App;\npublic class Outer { public class Inner { } }\n" });
      const dependents = provider(root, { "Outer.Inner": ["X.cs"] });
      const result = await review(root, dependents);
      expect(dependents.lookups).toContain("Outer.Inner");
      expect(dependents.lookups).not.toContain("Outer.Inner.Go");
      expect(symbolNamed(result, "App.Outer.Inner.Go")?.consumers.unverified).toEqual(["X.cs"]);
    });
  });

  describe("tests of a C# file", () => {
    it("lists the conventional test files next to it and in the sibling test project", async () => {
      const root = repo({ "src/App/Svc.cs": USER_SERVICE, "tests/App.UnitTests/SvcTests.cs": "namespace App;\npublic class SvcTests { }\n", "src/App/SvcTest.cs": "namespace App;\npublic class SvcTest { }\n" }, { "src/App/Svc.cs": RENAMED });
      const result = await review(root, provider(root));
      expect(symbolNamed(result, "App.Services.UserService.AddUser")?.testCandidates).toEqual(["src/App/SvcTest.cs", "tests/App.UnitTests/SvcTests.cs"]);
    });

    it("counts a test file that depends on the type as coverage, not a Contest.cs", async () => {
      const root = repo({ "A.cs": USER_SERVICE }, { "A.cs": RENAMED });
      const covered = await review(root, provider(root, { UserService: ["Tests/UserServiceTests.cs"] }));
      expect(symbolNamed(covered, "App.Services.UserService.AddUser")?.scoreFactors.breakingChanges).toBe(25);
      const notTest = await review(root, provider(root, { UserService: ["Contest.cs"] }));
      expect(symbolNamed(notTest, "App.Services.UserService.AddUser")?.scoreFactors.breakingChanges).toBe(50);
    });

    it("flags a consumer with a switch expression when an enum gains a member", async () => {
      const root = repo(
        { "C.cs": "namespace App;\npublic enum Color { Red, Green }\n", "U.cs": "namespace App;\npublic class U { int F(Color c) => c switch { Color.Red => 1, _ => 2 }; }\n" },
        { "C.cs": "namespace App;\npublic enum Color { Red, Green, Blue }\n" },
      );
      const result = await review(root, provider(root, { Color: ["U.cs"] }));
      expect(symbolNamed(result, "App.Color.Blue")?.exhaustiveConsumers).toEqual(["U.cs"]);
    });
  });

  describe("bounds", () => {
    it("compares at most maxFiles changed .cs files and says so", async () => {
      const files = Object.fromEntries(Array.from({ length: 6 }, (_unused, index) => [`F${index}.cs`, USER_SERVICE.replace("UserService", `S${index}`)]));
      const root = repo(files, Object.fromEntries(Object.entries(files).map(([file, content]) => [file, content.replace("AddUser", "AddMember")])));
      const result = await review(root, provider(root), { maxFiles: 4 });
      expect(result.changedFiles).toHaveLength(4);
      expect(new Set(result.symbols.map((symbol) => symbol.filePath))).toEqual(new Set(["F0.cs", "F1.cs", "F2.cs", "F3.cs"]));
      expect(result.limitations).toContain("Analysis limited to 4 changed files.");
    });

    it("refuses a file nested past the cap with the 919 message, workspace-relative, and compares the others", async () => {
      const nested = (depth: number) => `namespace App;\n${"public class A { ".repeat(depth)}${" }".repeat(depth)}\n`;
      const root = repo({ "Deep.cs": nested(2), "B.cs": USER_SERVICE }, { "Deep.cs": nested(140), "B.cs": RENAMED });
      const result = await review(root, provider(root));
      expect(result.limitations.some((line) => line.startsWith("Signature evidence unavailable for Deep.cs:"))).toBe(true);
      expect(result.limitations.join("\n")).not.toContain(root);
      expect(symbolNamed(result, "App.Services.UserService.AddUser")).toBeDefined();
    });

    it("leaves the files past the 30 s compare deadline uncompared, in sorted order, with one limitation", async () => {
      const files = Object.fromEntries(Array.from({ length: 4 }, (_unused, index) => [`F${index}.cs`, USER_SERVICE.replace("UserService", `S${index}`)]));
      const root = repo(files, Object.fromEntries(Object.entries(files).map(([file, content]) => [file, content.replace("AddUser", "AddMember")])));
      slowClock();
      const result = await review(root, provider(root));
      vi.restoreAllMocks();
      expect(result.limitations.some((line) => line.startsWith("C# comparison deadline reached (30 s):") && line.includes("F3.cs"))).toBe(true);
      expect(new Set(result.symbols.map((symbol) => symbol.filePath))).toEqual(new Set(["F0.cs", "F1.cs"]));
      expect(result.limitations.find((line) => line.startsWith("C# comparison deadline reached"))).toContain("F2.cs, F3.cs");
      expect(result.isPartial).toBe(true);
    });

    it("keeps a consumer over 2 MiB unverified, never read and never listed as safe", async () => {
      const big = `namespace App;\npublic class Big { UserService s; }\n${"// x\n".repeat(450_000)}`;
      const root = repo({ "A.cs": USER_SERVICE, "Big.cs": big }, { "A.cs": RENAMED });
      expect(fs.statSync(path.join(root, "Big.cs")).size).toBeGreaterThan(2 * 1024 * 1024);
      const result = await review(root, provider(root, { UserService: ["Big.cs"] }));
      expect(symbolNamed(result, "App.Services.UserService.AddUser")?.consumers.unverified).toEqual(["Big.cs"]);
    });

    it("keeps a removed type's consumer over 2 MiB, whose text search cannot read it", async () => {
      const big = `namespace App;\npublic class Big { User s; }\n${"// x\n".repeat(450_000)}`;
      const root = repo({ "U.cs": "namespace App;\npublic class User { }\n", "Big.cs": big }, { "U.cs": null });
      const result = await review(root, provider(root));
      expect(symbolNamed(result, "App.User")?.consumers.unverified).toEqual(["Big.cs"]);
      expect(result.limitations).toContain("1 C# consumer file(s) unreadable (over 2 MiB, binary or a symbolic link), kept unverified: Big.cs");
    });
  });

  describe("Branch Watch's signature cache", () => {
    it("holds only the files compared before the deadline, never the ones it left out", async () => {
      const files = Object.fromEntries(Array.from({ length: 4 }, (_unused, index) => [`F${index}.cs`, USER_SERVICE.replace("UserService", `S${index}`)]));
      const root = repo(files, Object.fromEntries(Object.entries(files).map(([file, content]) => [file, content.replace("AddUser", "AddMember")])));
      const cache = new Map();
      slowClock();
      const result = await new ReviewGateAnalyzer(root, provider(root), cache, process.cwd()).analyze({ baseRef: "main" });
      vi.restoreAllMocks();
      const compared = new Set(result.symbols.map((symbol) => symbol.filePath));
      expect(compared.size).toBe(2);
      expect(cache.size).toBe(2);
    });
  });

  it("detects a head file edited after the base commit, whichever the layout (working tree and committed head)", async () => {
    const root = repo({ "A.cs": USER_SERVICE }, {});
    git(root, "checkout", "-b", "feature");
    write(root, { "A.cs": RENAMED });
    git(root, "commit", "-am", "rename");
    const result = await new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd()).analyze({ baseRef: "main", headRef: "feature" });
    expect(result.symbols.map((symbol) => symbol.name)).toContain("App.Services.UserService.AddUser");
  });
});
