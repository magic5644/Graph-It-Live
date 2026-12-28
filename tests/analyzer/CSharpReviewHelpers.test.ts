import { describe, expect, it } from "vitest";
import {
  CSharpReviewState, csharpTestCandidates, gitFailureReason, globalImportArgs, grepArgs, isAbort, isCSharpTestPath, listNames, namesType, searchName, seesNamespace, shown, typeWord,
} from "@/analyzer/utils/csharpReview";

describe("isCSharpTestPath (R13)", () => {
  it.each([
    "src/UserServiceTests.cs", "src/UserServiceTest.cs", "Test.cs", "tests/Foo.UnitTests/Bar.cs", "src/App.Tests/Sub/Bar.cs", "App.IntegrationTests/A.cs", "x/App.Test/A.cs",
  ])("is a test: %s", (file) => expect(isCSharpTestPath(file)).toBe(true));

  it.each([
    "src/Contest.cs", "src/Latest.cs", "src/userservicetests.cs", "src/Tests.txt", "src/App/Service.cs", "src/MyTests/Service.cs", "src/Attests.cs",
  ])("is not a test: %s", (file) => expect(isCSharpTestPath(file)).toBe(false));
});

describe("csharpTestCandidates", () => {
  it("looks beside the file and in the sibling test projects, at most 12 probes", () => {
    const candidates = csharpTestCandidates("Orders/Sub/Svc.cs");
    expect(candidates).toEqual(expect.arrayContaining(["Orders/Sub/SvcTests.cs", "Orders/Sub/SvcTest.cs", "Orders.Tests/Sub/SvcTests.cs", "tests/Orders.UnitTests/Sub/SvcTests.cs"]));
    expect(candidates.length).toBeLessThanOrEqual(12);
  });

  it("strips the src segment, as the CleanArchitecture layout needs", () => {
    expect(csharpTestCandidates("src/Domain/Entities/Todo.cs")).toContain("tests/Domain.UnitTests/Entities/TodoTests.cs");
    expect(csharpTestCandidates("src/Domain/Entities/Todo.cs")).toContain("tests/Domain.Tests/Entities/TodoTests.cs");
  });

  it("has only the files beside a file at the root", () => {
    expect(csharpTestCandidates("Svc.cs")).toEqual(["SvcTests.cs", "SvcTest.cs"]);
  });

  it("every candidate is a test path itself", () => {
    for (const candidate of csharpTestCandidates("src/App/Dir/Svc.cs")) expect(isCSharpTestPath(candidate)).toBe(true);
  });
});

describe("searchName (R6)", () => {
  it.each([
    ["App.Models.User", "User", false],
    ["App.@class", "class", true],
    ["App.Caf\\u00e9", "Café", true],
    ["App.Us​er", "User", true],
    ["App.Outer.Inner", "Inner", false],
    ["Global", "Global", false],
  ])("%s -> %s (changed %s)", (display, name, changed) => expect(searchName(display)).toEqual({ name, changed }));
});

describe("namesType / typeWord", () => {
  it("matches a whole identifier only, non-ASCII neighbours included", () => {
    expect(namesType("class A { User u; }", "User")).toBe(true);
    expect(namesType("class A { UserService u; }", "User")).toBe(false);
    expect(namesType("class A { MyUser u; }", "User")).toBe(false);
    expect(namesType("class A { User2 u; }", "User")).toBe(false);
    expect(namesType("class A { éUser u; }", "User")).toBe(false);
    expect(namesType("var x = new Café();", "Café")).toBe(true);
    expect(namesType("var x = new Cafés();", "Café")).toBe(false);
    expect(namesType("$User", "User")).toBe(false);
  });

  it("escapes regex characters of a name", () => {
    expect(typeWord("A.B").test("A.B")).toBe(true);
    expect(typeWord("A.B").test("AxB")).toBe(false);
  });
});

describe("grepArgs (S5)", () => {
  it("is a word search of fixed strings over .cs files, names passed through -e, no shell", () => {
    expect(grepArgs(["A", "B"], "HEAD")).toEqual(["grep", "-l", "-z", "-I", "-F", "-w", "--no-full-name", "--untracked", "-e", "A", "-e", "B", "--", "*.cs"]);
    expect(grepArgs(["A"], "feature")).toEqual(["grep", "-l", "-z", "-I", "-F", "-w", "--no-full-name", "-e", "A", "feature", "--", "*.cs"]);
  });

  it("passes a name that looks like an option after -e", () => {
    const args = grepArgs(["-n"], "HEAD");
    expect(args[args.indexOf("-e") + 1]).toBe("-n");
  });
});

describe("gitFailureReason (R12)", () => {
  it("gives fixed words, never the message", () => {
    expect(gitFailureReason(Object.assign(new Error("fatal: /abs/path"), { code: 128 }))).toBe("git grep failed (exit 128)");
    expect(gitFailureReason(Object.assign(new Error("x"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))).toBe("output over 4 MiB");
    expect(gitFailureReason(Object.assign(new Error("spawn /abs/git ENOENT"), { code: "ENOENT" }))).toBe("git unavailable");
    expect(gitFailureReason("nothing")).toBe("git unavailable");
  });
});

describe("display helpers", () => {
  it("lists at most the shown names, sorted, and counts the rest", () => {
    expect(listNames(["c", "a", "b"])).toBe("a, b, c");
    expect(listNames(Array.from({ length: 25 }, (_unused, index) => `f${String(index).padStart(2, "0")}`))).toMatch(/f19 and 5 more$/);
  });

  it("caps a name at 512 characters and shows it without control characters", () => {
    expect(shown("a".repeat(600))).toHaveLength(512);
    expect(shown("a\u202Eb")).not.toContain("\u202E");
  });

  it("knows an abort", () => {
    expect(isAbort(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
    expect(isAbort({ code: "ABORT_ERR" })).toBe(true);
    expect(isAbort(new Error("x"))).toBe(false);
    expect(isAbort(undefined)).toBe(false);
  });
});

describe("CSharpReviewState", () => {
  it("aggregates one line per kind, in a fixed order, with the first three files", () => {
    const state = new CSharpReviewState();
    for (const file of ["d.cs", "a.cs", "c.cs", "b.cs"]) state.addNote("partial types", file);
    state.addNote("#if regions", "z.cs");
    state.addNote("partial types", "a.cs");
    expect(state.limitations()).toEqual(["1 file(s): #if regions (first 3: z.cs)", "4 file(s): partial types (first 3: a.cs, b.cs, c.cs and 1 more)"]);
  });

  it("reports the deadline, unreadable and over-budget files, each once", () => {
    const state = new CSharpReviewState();
    state.notCompared.push("late.cs");
    state.addUnreadable("big.cs");
    state.addUnreadable("big.cs");
    state.addOverBudget("huge.cs");
    expect(state.isOverBudget("huge.cs")).toBe(true);
    expect(state.isOverBudget("big.cs")).toBe(false);
    expect(state.limitations()).toEqual([
      "C# comparison deadline reached (30 s): 1 file(s) not compared: late.cs",
      "1 C# consumer file(s) unreadable (over 2 MiB, binary or a symbolic link), kept unverified: big.cs",
      "1 consumer file(s) over the 32 MiB text budget of one review, kept unverified: huge.cs",
    ]);
  });

  it("has nothing to say when nothing happened", () => {
    expect(new CSharpReviewState().limitations()).toEqual([]);
  });
});

describe("seesNamespace", () => {
  const use = "class U { User u; }";
  it.each([
    ["using App.Models;", "using"], ["namespace App.Models.Sub;", "child namespace"], ["namespace App { class Q { Models.User u; } }", "partial qualification"],
    ["using M = App.Models;", "alias"], ["using App.@Models;", "verbatim identifier"], ["using App.Mod\u200Bels;", "format character"],
    ["using App.\\u004Dodels;", "escape"],
  ])("sees it through %s (%s)", (head) => expect(seesNamespace(`${head}\n${use}`, "App.Models", [])).toBe(true));

  it("does not see it from another namespace, nor through a longer identifier", () => {
    expect(seesNamespace(`namespace Acme;\n${use}`, "App.Models", [])).toBe(false);
    expect(seesNamespace(`using App.ModelsX;\n${use}`, "App.Models", [])).toBe(false);
  });

  it("sees it when a project-wide import names it or holds an escape", () => {
    expect(seesNamespace(use, "App.Models", ["global using App.Models;"])).toBe(true);
    expect(seesNamespace(use, "App.Models", ['  <Using Include="App.Models" />'])).toBe(true);
    expect(seesNamespace(use, "App.Models", ["global using App.\\u004Dodels;"])).toBe(true);
    expect(seesNamespace(use, "App.Models", ["global using Other;"])).toBe(false);
  });

  it("counts anything unknown as visible: unread file, failed import search, global namespace, implicit usings, escaped namespace", () => {
    expect(seesNamespace(null, "App.Models", [])).toBe(true);
    expect(seesNamespace(use, "App.Models", null)).toBe(true);
    expect(seesNamespace(use, "", [])).toBe(true);
    expect(seesNamespace(use, "System.Text", [])).toBe(true);
    expect(seesNamespace(use, "Microsoft.Extensions", [])).toBe(true);
    expect(seesNamespace(use, "App.@Models", [])).toBe(true);
  });

  it("searches project-wide imports in sources and MSBuild files, at a commit or in the working tree", () => {
    expect(globalImportArgs("main")).toEqual(["grep", "-h", "-I", "-E", "-e", "global[[:space:]]+using", "-e", "<Using([[:space:]]|/|>|$)", "main", "--", "*.cs", "*.csproj", "*.props", "*.targets"]);
    expect(globalImportArgs("HEAD")).toContain("--untracked");
    expect(globalImportArgs("HEAD")).not.toContain("HEAD");
  });
});
