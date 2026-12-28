import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPythonSignatures, MAX_PYTHON_SOURCE_CHARS, PYTHON_INIT_FAILED, PYTHON_PARSE_TIME_LIMIT } from "@/analyzer/languages/pythonSignatureParser";
import { type ReviewGateResult, ReviewGateAnalyzer, renderReviewMarkdown } from "@/analyzer/ReviewGateAnalyzer";
import { SignatureAnalyzer } from "@/analyzer/SignatureAnalyzer";
import { Spider } from "@/analyzer/Spider";
import { NOTE_PREFIX } from "@/analyzer/utils/csharpSignatures";
import { PYTHON_INIT_LIMITATION } from "@/analyzer/utils/pythonReview";
import { WasmParserFactory } from "@/analyzer/languages/WasmParserFactory";
import { createSpiderDependentsProvider } from "@/mcp/tools/impact";
import * as path from "node:path";
import { provider, repo, review, symbolNamed } from "./csharpReviewHarness";

type Files = Record<string, string>;
const text = (...parts: string[]) => `${parts.join("\n")}\n`;

const spiders: Spider[] = [];
// Every review of this file loads the grammar itself, as a fresh process does.
beforeEach(() => resetPythonSignatures());
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
});

/** The review a user gets: real git diff, real index. */
async function indexedReview(base: Files, head: Record<string, string | null>): Promise<ReviewGateResult> {
  const root = repo(base, head);
  const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  spiders.push(spider);
  await spider.buildFullIndex();
  return review(root, createSpiderDependentsProvider(spider, root, process.cwd()));
}

const service = (method: string) => text("class Service:", `    ${method}`, "        return 1");
const unverified = (result: ReviewGateResult, name: string) => symbolNamed(result, name)?.consumers.unverified;

const unfound = (file: string) =>
  `${file}: no user was found for at least one removed or changed Python symbol, but a use through a package \`__init__.py\` or a module attribute (\`package.module.name\`) may be missed; check by hand`;

/** A breaking change must never read as a sure "nobody is affected". */
function expectNoSureZero(result: ReviewGateResult, name: string): void {
  const symbol = symbolNamed(result, name)!;
  expect(symbol.breakingChanges.some((change) => change.severity === "error")).toBe(true);
  expect(symbol.risk).not.toBe("low");
  expect(result.isPartial).toBe(true);
  expect(result.limitations).not.toEqual([]);
}

describe("review of Python methods (#984)", { timeout: 120_000 }, () => {
  it("reports a required parameter added to a method, with its caller", async () => {
    const result = await indexedReview(
      { "service.py": service("def init(self):"), "use.py": text("from service import Service", "", "def run():", "    s = Service()", "    return s.init()") },
      { "service.py": service("def init(self, force):") },
    );
    expect(symbolNamed(result, "Service.init")).toMatchObject({ score: 75, risk: "high", consumers: { unverified: ["use.py"] } });
    expect(symbolNamed(result, "Service.init")?.breakingChanges.map((change) => change.type)).toEqual(["parameter-added-required"]);
    expectNoSureZero(result, "Service.init");
  });

  const IMPORT = "from service import Service";
  const REQUIRED = ["def init(self):", "def init(self, force):"];
  const DEFAULTED = ["def init(self, a, b=1):", "def init(self, a):"];
  it.each<[string, string[], string, Files, string[]]>([
    ["a method named constructor", ["def constructor(self, a=0):", "def constructor(self):"], "Service.constructor", { "use.py": text(IMPORT, "Service().constructor(1)") }, ["use.py"]],
    ["a method named props", ["def props(self, a=0):", "def props(self):"], "Service.props", { "use.py": text(IMPORT, "Service().props(1)") }, ["use.py"]],
    ["an aliased class", ["def __init__(self, a=0):", "def __init__(self):"], "Service.__init__", { "use.py": text("from service import Service as T", "T(1)") }, ["use.py"]],
    ["a constructor call", ["def __init__(self, a=0):", "def __init__(self):"], "Service.__init__", { "none.py": text(IMPORT, "Service()"), "use.py": text(IMPORT, "Service(1)") }, ["use.py"]],
    ["a __new__ call", ["def __new__(cls, a=0):", "def __new__(cls):"], "Service.__new__", { "none.py": text(IMPORT, "Service()"), "use.py": text(IMPORT, "Service(1)") }, ["use.py"]],
    ["a class passed as a value", ["def __init__(self, a=0):", "def __init__(self):"], "Service.__init__", { "use.py": text(IMPORT, "list(map(Service, [1]))") }, ["use.py"]],
    ["a subclass calling super", ["def __init__(self, a=0):", "def __init__(self):"], "Service.__init__", { "use.py": text(IMPORT, "class Sub(Service):", "    pass", "Sub(1)") }, ["use.py"]],
    ["getattr with a literal", REQUIRED, "Service.init", { "use.py": text(IMPORT, 'getattr(Service(), "init")()') }, ["use.py"]],
    ["a full-width name", REQUIRED, "Service.init", { "use.py": text(IMPORT, "Service().\uFF49nit()") }, ["use.py"]],
    ["an unbound call", DEFAULTED, "Service.init", { "use.py": text(IMPORT, "Service.init(Service(), 1, 2)") }, ["use.py"]],
    ["a caller behind __init__.py", REQUIRED, "Service.init", { "pkg/__init__.py": text("from .impl import Impl"), "pkg/impl.py": "class Impl: pass\n", "use.py": text(IMPORT, "Service().init()") }, ["use.py"]],
    ["a keyword call", DEFAULTED, "Service.init", { "few.py": text(IMPORT, "Service().init(1)"), "use.py": text(IMPORT, "Service().init(a=1, b=2)") }, ["use.py"]],
    ["getattr with a variable", REQUIRED, "Service.init", { "use.py": text(IMPORT, "getattr(Service(), name)()") }, []],
    ["an importer that never names the method", REQUIRED, "Service.init", { "use.py": text(IMPORT, "s = Service()") }, []],
    ["a factory import", REQUIRED, "Service.init", { "use.py": text("from service import make", "make().init()") }, ["use.py"]],
  ])("never reports a sure zero for %s", async (_case, [before, after], name, users, expected) => {
    const make = text("", "def make():", "    return Service()");
    const result = await indexedReview({ "service.py": service(before) + make, ...users }, { "service.py": service(after) + make });
    expect(unverified(result, name)).toEqual(expected);
    expectNoSureZero(result, name);
  });

  it("finds a caller through a package __init__.py", async () => {
    const result = await indexedReview(
      { "pkg/__init__.py": text("from .service import Service"), "pkg/service.py": service("def init(self):"), "app.py": text("from pkg import Service", "Service().init()") },
      { "pkg/service.py": service("def init(self, force):") },
    );
    expect(unverified(result, "Service.init")).toEqual(["app.py"]);
    expectNoSureZero(result, "Service.init");
  });

  it("is sure of zero consumers only when no file imports the module", async () => {
    const result = await indexedReview({ "service.py": service("def init(self):"), "other.py": "x = 1\n" }, { "service.py": service("def init(self, force):") });
    expect(symbolNamed(result, "Service.init")?.consumers).toEqual({ updated: [], covered: [], unverified: [] });
    expect(result).toMatchObject({ isPartial: false, limitations: [] });
  });

  it.each([
    ["directly", {}, "from new import Service"],
    ["with a re-export left behind", { "old.py": "from new import Service\n" }, "from old import Service"],
  ])("lists the caller of a method that lost a parameter while its class moved %s", async (_case, left, statement) => {
    const result = await indexedReview(
      { "old.py": service("def init(self, a, b=1):"), "new.py": "x = 1\n", "use.py": text("from old import Service", "Service().init(1, 2)") },
      { "old.py": "y = 1\n", ...left, "new.py": service("def init(self, a):"), "use.py": text(statement, "Service().init(1, 2)", "z = 1") },
    );
    const moved = result.symbols.find((symbol) => symbol.breakingChanges.some((change) => change.symbolName === "Service.init"))!;
    expect([...moved.consumers.updated, ...moved.consumers.unverified]).toEqual(["use.py"]);
    expect(result.isPartial).toBe(true);
    expect(result.limitations).not.toEqual([]);
  });

  it("reports a deleted module whose definitions all sit in a try block, by its importers", async () => {
    const result = await indexedReview(
      { "service.py": text("try:", "    def load(): return 1", "except ImportError:", "    pass"), "use.py": text("from service import load", "load()") },
      { "service.py": null },
    );
    expect(unverified(result, "(module)")).toEqual(["use.py"]);
    expect(result.limitations.join("\n")).toContain(`service.py: ${NOTE_PREFIX}`);
  });

  it.each([
    ["f(b=2)", ["use.py"]], ["f(*xs)", ["use.py"]], ["f(**kw)", ["use.py"]], ["f(1, 2)", ["use.py"]], ["g = f", ["use.py"]],
    ["f(a, # 1, 2\n  )", []], ["f(1)", []], ["f('(,,')", []], ["f((1, 2))", []], ["f(1 == 2)", []],
  ])("keeps a function's caller only when `%s` may pass the removed parameter", async (call, expected) => {
    const result = await indexedReview(
      { "lib.py": text("def f(a, b=1):", "    return a"), "use.py": text("from lib import f", "", "def run(xs, kw, a):", `    return ${call.replace("g = f", "[f]")}`) },
      { "lib.py": text("def f(a):", "    return a") },
    );
    expect(unverified(result, "f")).toEqual(expected);
  });
});

describe("a Python file the review cannot read (#984)", { timeout: 120_000 }, () => {
  const METHOD = [service("def init(self):"), service("def init(self, force):")];
  const FUNCTION = [text("def init(a, b=1):", "    return a"), text("def init(a):", "    return a")];
  const caller = (call: string) => text("from service import Service, init", call);

  it.each<[string, string, string]>([
    ["a syntax error", "def (:", "syntax error"],
    ["more text than the size cap", `#${"x".repeat(MAX_PYTHON_SOURCE_CHARS)}`, "longer than"],
    ["a long run of combining marks", `a${"\u0301".repeat(40)} = 1`, "combining marks"],
  ])("lists a method's caller with %s, and says so", async (_case, line, why) => {
    const result = await indexedReview({ "service.py": METHOD[0], "use.py": caller(line) }, { "service.py": METHOD[1] });
    expect(unverified(result, "Service.init")).toEqual(["use.py"]);
    expectNoSureZero(result, "Service.init");
    expect(result.limitations.join("\n")).toMatch(new RegExp(`use\\.py: its calls could not all be read, because .*${why}`));
  });

  it.each(["def (:", `#${"x".repeat(MAX_PYTHON_SOURCE_CHARS)}`])("lists a function's importer it cannot read, case %#", async (line) => {
    const result = await indexedReview({ "service.py": FUNCTION[0], "use.py": caller(`init(1)\n${line}`) }, { "service.py": FUNCTION[1] });
    expect(unverified(result, "init")).toEqual(["use.py"]);
    expectNoSureZero(result, "init");
    expect(result.limitations.join("\n")).toContain("use.py: its calls could not all be read");
  });

  it("keeps an importer whose content is not given listed (row 48)", async () => {
    const root = repo({ "service.py": METHOD[0], "use.py": caller("x = 1") }, { "service.py": METHOD[1] });
    vi.spyOn(ReviewGateAnalyzer.prototype as never as { readConsumerContent: () => Promise<string | null> }, "readConsumerContent").mockResolvedValue(null);
    const result = await review(root, provider(root, { Service: ["use.py"] }));
    expect(unverified(result, "Service.init")).toEqual(["use.py"]);
    expectNoSureZero(result, "Service.init");
  });

  const typesOf = (result: ReviewGateResult) => result.symbols.flatMap((symbol) => symbol.breakingChanges).map((change) => change.type);
  const MOVED = text("class Service:", "    def init(self, a): pass");
  const PAD = `#${"x".repeat(MAX_PYTHON_SOURCE_CHARS)}`;
  const MARKS = `# a${"\u0301".repeat(40)}`;

  // Rows 56 and 57: a file that was not read is no proof of a move, so the review must match the one without that file.
  it.each<[string, Files, Record<string, string>, string]>([
    ["a changed file may hold the class", { "new.py": "# new\n" }, { "old.py": "y = 1\n", "new.py": text(MOVED, PAD) }, "may have moved there"],
    ["a changed file only names it in a comment", { "new.py": "# new\n" }, { "old.py": "y = 1\n", "new.py": text("# Service", MARKS) }, "may have moved there"],
    ["a named re-export", { "new.py": text(MOVED, PAD) }, { "old.py": "from new import Service\n" }, "could not be read"],
    ["an added star", { "new.py": text("x = 1", PAD) }, { "old.py": "from new import *\n" }, "could not be read"],
    ["an added star with marks", { "new.py": text("x = 1", MARKS) }, { "old.py": "from new import *\n" }, "could not be read"],
  ])("keeps a removal and its consumers when %s, unread", async (_case, base, head, said) => {
    const files = { "old.py": MOVED, "use.py": text("from old import Service", "Service().init(1)") };
    const plain = await indexedReview(files, { "old.py": "y = 1\n" });
    const result = await indexedReview({ ...files, ...base }, head);
    expect(typesOf(result)).toEqual(["member-removed"]);
    expect(symbolNamed(result, "Service")?.consumers).toEqual(symbolNamed(plain, "Service")?.consumers);
    expect(JSON.stringify(symbolNamed(result, "Service")?.consumers)).toContain("use.py");
    expect(result.score).toBeGreaterThanOrEqual(plain.score);
    expect(result.isPartial).toBe(true);
    expect(result.limitations.join("\n")).toContain(said);
  });

  it("keeps a removal nobody imports when an unread changed file names it (row 57)", async () => {
    const result = await indexedReview({ "old.py": MOVED, "new.py": "# new\n" }, { "old.py": "y = 1\n", "new.py": text("# Service", MARKS) });
    expect(typesOf(result)).toEqual(["member-removed"]);
    expect(result.limitations.join("\n")).toContain("may have moved there");
  });

  const LIB = "def f(a): pass\n";
  const USES = { "use.py": text("from lib import f", "f(1)"), "use2.py": text("from lib import f", "print(f(2))") };
  // Row 59: a line added to the changed file itself must not lower the answer.
  it.each<[string, string]>([["marks", MARKS], ["the size cap", PAD], ["a syntax error", "def (:"], ["syntax the grammar lacks", 'b = t"{f}"']])(
    "scores a removal and a new parameter as without %s",
    async (_case, unread) => {
      for (const head of ["def g(): pass\n", "def f(a, b): pass\n"]) {
        // eslint-disable-next-line no-await-in-loop -- two reviews of one temporary index each
        const [plain, result] = await Promise.all([head, `${head}${unread}\n`].map((content) => indexedReview({ "lib.py": LIB, ...USES }, { "lib.py": content })));
        expect(typesOf(result)).toEqual(typesOf(plain));
        expect([result.risk, result.score]).toEqual([plain.risk, plain.score]);
        expect([plain.isPartial, result.isPartial]).toEqual([false, true]);
      }
      const same = await indexedReview({ "lib.py": LIB, ...USES }, { "lib.py": `${LIB}${unread}\n` });
      expect([same.symbols, same.score, same.isPartial]).toEqual([[], 0, true]);
    },
  );

  // Row 61: Python refuses these files, the grammar does not.
  it.each<[string, string]>([
    ["after a statement", "x = 1\n    def f(a): pass\n"], ["on the first line", "    def f(a): pass\n"],
    ["at a level nothing opened", "if x:\n        y = 1\n    def f(a): pass\n"], ["under its decorator", "@d\n    def f(a): pass\n"],
  ])("reports a function that a wrong indentation takes away, %s", async (_case, head) => {
    const result = await indexedReview({ "lib.py": LIB, ...USES }, { "lib.py": head });
    expect(typesOf(result)).toEqual(["member-removed"]);
    expect([result.risk, result.score, result.isPartial]).toEqual(["critical", 80, true]);
  });

  // Row 60: names of an old version that was not read are not known to be new.
  it.each<[string, string]>([["marks", `def f(z, y): pass\n${MARKS}\n`], ["marks and a name the text scan misses", `def \\\n  f(z, y): pass\n${MARKS}\n`], ["a syntax error", "def f(z, y): pass\ndef (:\n"], ["an unread header", '@d(t"{q}")\ndef f(z, y): pass\n']])("does not take a function for moved into a file whose old version had %s", async (_case, old) => {
    const other = "def f(z, y): pass\n";
    const result = await indexedReview({ "lib.py": LIB, "gen.py": old, ...USES }, { "lib.py": "def g(): pass\n", "gen.py": other });
    expect(typesOf(result)).toEqual(["member-removed"]);
  });

  it("sees a move to a function whose header the parser could not read", async () => {
    const result = await indexedReview({ "lib.py": LIB, "gen.py": "# new\n" }, { "lib.py": "# new\n", "gen.py": `@d(t"{q}")\n${LIB}` });
    expect(typesOf(result)).toEqual(["symbol-moved"]);
  });

  it("does not take a new parameter for a move when its file was not read and another file gains the name", async () => {
    const result = await indexedReview({ "lib.py": LIB, "gen.py": "# new\n" }, { "lib.py": `def f(a, b): pass\n${MARKS}\n`, "gen.py": LIB });
    expect(typesOf(result)).toEqual(["parameter-added-required"]);
  });

  it("parses each changed file a bounded number of times, whatever the number of removals (row 58)", async () => {
    const parses = async (removals: number) => {
      const names = Array.from({ length: removals }, (_, i) => `f${i}`);
      const others = Array.from({ length: 20 }, (_, i) => `m${i}.py`);
      const body = `# ${names.join(" ")}\n`;
      const root = repo(
        { "old.py": names.map((name) => `def ${name}(a): pass\n`).join(""), ...Object.fromEntries(others.map((file) => [file, "x = 1\n"])) },
        { "old.py": "y = 1\n", ...Object.fromEntries(others.map((file, i) => [file, `${body}x = ${i + 2}\n${i % 2 ? `${MARKS}\n` : ""}`])) },
      );
      const parser = await WasmParserFactory.getInstance().getParser("python", process.cwd());
      const parse = vi.spyOn(parser, "parse");
      const read = vi.spyOn(SignatureAnalyzer.prototype, "pythonLimit");
      const result = await review(root, provider(root));
      expect(typesOf(result).filter((type) => type === "member-removed")).toHaveLength(removals);
      const calls = [parse.mock.calls.length, read.mock.calls.length];
      parse.mockRestore();
      read.mockRestore();
      return calls;
    };
    expect(await parses(20)).toEqual(await parses(2));
  });

  it.each<[string, Record<string, string>, string?]>([
    ["moved", { "old.py": "y = 1\n" }],
    ["moved behind a re-export", { "old.py": "from new import Service\n" }],
    ["removed in the same edit", { "old.py": "# cut here\n" }],
    ["removed beside a function that gains a parameter", { "old.py": "# cut here\ndef run(a, b): pass\n" }, "parameter-added-required"],
  ])("does not keep the answer for a class %s into a file cut by the time limit", async (_case, left, alsoReported = "member-removed") => {
    const root = repo(
      { "old.py": text("class Service:", "    def init(self, a): pass", "def run(a): pass"), "new.py": "x = 1\n" },
      { ...left, "new.py": `${MOVED}# cut here\n` },
    );
    const parser = await WasmParserFactory.getInstance().getParser("python", process.cwd());
    const parse = parser.parse.bind(parser);
    const cut = vi.spyOn(parser, "parse").mockImplementation((...args: Parameters<typeof parse>) => {
      if (!String(args[0]).includes("# cut here")) return parse(...args);
      vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + 1_000_000);
      (args[2]!.progressCallback as unknown as () => void)();
      return null;
    });
    const index = { ...provider(root), findReferencingFiles: () => Promise.resolve([]) };
    const gate = new ReviewGateAnalyzer(root, index, new Map(), process.cwd());
    const first = await gate.analyze({ baseRef: "main" });
    expect(first.limitations.join("\n")).toContain(PYTHON_PARSE_TIME_LIMIT);
    expect(typesOf(first)).toEqual(expect.arrayContaining(["member-removed", alsoReported]));
    cut.mockRestore();
    const second = await gate.analyze({ baseRef: "main" });
    expect(second.limitations.join("\n")).not.toContain(PYTHON_PARSE_TIME_LIMIT);
  });
});

describe("Python notes and failures in the review (#984)", { timeout: 120_000 }, () => {
  it("says once that the Python grammar is missing, and compares nothing", async () => {
    const root = repo({ "a.py": "def f(): pass\n", "b.py": "def g(): pass\n" }, { "a.py": "def f(x): pass\n", "b.py": "def g(x): pass\n" });
    vi.spyOn(WasmParserFactory.getInstance(), "getParser").mockRejectedValueOnce(new Error(`${root}/missing.wasm`));
    const failed = await review(root, provider(root));
    const unknownPath = await review(root, provider(root), { extensionPath: null });
    expect(failed.limitations).toEqual([`${PYTHON_INIT_LIMITATION}: ${PYTHON_INIT_FAILED}`]);
    expect(unknownPath.limitations).toEqual([expect.stringContaining(PYTHON_INIT_LIMITATION)]);
    expect([failed, unknownPath]).toEqual([expect.objectContaining({ symbols: [], isPartial: true }), expect.objectContaining({ symbols: [], isPartial: true })]);
    // The failure is not remembered: the next run compares.
    expect(symbolNamed(await review(root, provider(root)), "f")?.breakingChanges).toHaveLength(1);
  });

  it("does not keep a comparison cut by the time limit", async () => {
    const root = repo({ "a.py": "def f(): pass\n" }, { "a.py": "def f(x): pass\n" });
    const cut = `${NOTE_PREFIX}${PYTHON_PARSE_TIME_LIMIT}`;
    vi.spyOn(SignatureAnalyzer.prototype, "analyzeBreakingChanges").mockReturnValueOnce([{ symbolName: "a", breakingChanges: [], nonBreakingChanges: [cut] } as never]);
    const gate = new ReviewGateAnalyzer(root, provider(root), new Map(), process.cwd());
    expect((await gate.analyze({ baseRef: "main" })).limitations).toContain(`a.py: ${cut}`);
    const second = await gate.analyze({ baseRef: "main" });
    expect(symbolNamed(second, "f")?.breakingChanges).toHaveLength(1);
    expect(second.limitations).toEqual([unfound("a.py")]);
  });

  it("stays partial when the importers cannot be listed or read", async () => {
    const root = repo({ "service.py": service("def init(self):") }, { "service.py": service("def init(self, force):") });
    const index = { ...provider(root), findReferencingFiles: () => Promise.reject(new Error("/secret/path down")) };
    const result = await review(root, index);
    expectNoSureZero(result, "Service.init");
    expect(result.limitations.join("\n")).toContain("could not all be listed");
    expect(JSON.stringify(result)).not.toContain("/secret");
  });

  it("keeps source text out of the note and of the Markdown", async () => {
    const hostile = "x: 'a|b`c <b>bold</b> @user ](http://evil.test) \u202E\u200B' = 1";
    const before = text("class Service:", "    if True:", `        def init(self, ${hostile}): pass`);
    const result = await indexedReview({ "service.py": before }, { "service.py": before.replace("self,", "self, force,") });
    expect(result.limitations.join("\n")).toContain(`service.py: ${NOTE_PREFIX}`);
    const markdown = renderReviewMarkdown(result);
    for (const forbidden of ["evil.test", "<b>", "@user", "\u202E", "\u200B"]) expect(markdown).not.toContain(forbidden);
  });

  it("reads each importer once, whatever the number of changed methods", async () => {
    const methods = 1000;
    const importers = Array.from({ length: 100 }, (_, index) => `use${index}.py`);
    const source = (parameter: string) => text("class Service:", ...Array.from({ length: methods }, (_, index) => `    def m${index}(self${parameter}): pass`));
    const root = repo(
      { "service.py": source(""), ...Object.fromEntries(importers.map((file) => [file, text("from service import Service", "Service().m1()")])) },
      { "service.py": source(", force") },
    );
    const searches = vi.fn(() => Promise.resolve(importers.map((file) => ({ path: path.join(root, file) }))));
    const index = { ...provider(root), findReferencingFiles: searches };
    const scans = vi.spyOn(String.prototype, "normalize");
    const result = await review(root, index);
    const consumerScans = scans.mock.contexts.filter((value) => String(value).startsWith("from service import Service")).length;
    scans.mockRestore();
    expect(result.symbols.length).toBeGreaterThan(0);
    expect(consumerScans).toBeLessThanOrEqual(importers.length * 3);
    expect(symbolNamed(result, "Service.m1")?.consumers.unverified).toHaveLength(importers.length);
  });
});

describe("review of a Python symbol with no user found (#1002)", { timeout: 120_000 }, () => {
  const def = (...signatures: string[]) => text(...signatures.flatMap((signature) => [`def ${signature}:`, "    return 1"]));
  const LIB = { "pkg/__init__.py": "from .lib import f, g\n", "pkg/lib.py": def("f(a)", "g()") };
  const ATTRIBUTE = { "pkg/__init__.py": "from . import lib\n", "pkg/lib.py": def("f(a)", "g()"), "use.py": text("import pkg", "pkg.lib.f(1)") };
  const REMOVED = { "pkg/lib.py": def("g()") };

  it.each<[string, Files, Record<string, string>, number]>([
    ["a use through __init__.py", { ...LIB, "use.py": text("from pkg import f", "f(1)") }, { ...REMOVED, "pkg/__init__.py": "from .lib import g\n" }, 15],
    ["a use as pkg.lib.f", ATTRIBUTE, REMOVED, 15],
    ["a rename", ATTRIBUTE, { "pkg/lib.py": def("h(a)", "g()") }, 15],
    ["a required parameter added", ATTRIBUTE, { "pkg/lib.py": def("f(a, b)", "g()") }, 25],
    ["two removed symbols, once", ATTRIBUTE, { "pkg/lib.py": "x = 1\n" }, 15],
  ])("says to check by hand for %s", async (_case, base, head, score) => {
    const result = await indexedReview(base, head);
    expect(symbolNamed(result, "f")).toMatchObject({ score, consumers: { unverified: [] } });
    expect(result).toMatchObject({ isPartial: true, limitations: [unfound("pkg/lib.py")] });
  });

  it("says it once for a deleted module", async () => {
    const result = await indexedReview({ "lib.py": def("f()", "g()") }, { "lib.py": null });
    expect(result.limitations.filter((line) => line === unfound("lib.py"))).toHaveLength(1);
  });

  const USE = text("from lib import f", "f(1)");
  it.each<[string, Files, Record<string, string>]>([
    ["a user is found", { "lib.py": def("f(a)"), "use.py": USE }, { "lib.py": def("g()") }],
    ["a user is found and its call stays valid", { "lib.py": def("f(a, b=1)"), "use.py": USE }, { "lib.py": def("f(a)") }],
    ["a removed test function", { "tests/test_lib.py": def("test_f()", "test_g()") }, { "tests/test_lib.py": def("test_g()") }],
    ["a TypeScript file", { "lib.ts": "export function f(): void {}\n" }, { "lib.ts": "export function g(): void {}\n" }],
  ])("says nothing when %s", async (_case, base, head) => {
    const result = await indexedReview(base, head);
    expect(result.symbols.flatMap((symbol) => symbol.breakingChanges)).not.toEqual([]);
    expect(result.limitations.join("\n")).not.toContain("no user was found");
  });
});
