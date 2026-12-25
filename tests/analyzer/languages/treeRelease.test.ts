import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Parser, Tree } from "web-tree-sitter";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { GoParser } from "@/analyzer/languages/GoParser";
import { JavaParser } from "@/analyzer/languages/JavaParser";
import { NameUseSymbolAnalyzer } from "@/analyzer/languages/NameUseSymbolAnalyzer";
import { PythonParser } from "@/analyzer/languages/PythonParser";
import { PythonSymbolAnalyzer } from "@/analyzer/languages/PythonSymbolAnalyzer";
import { RustParser } from "@/analyzer/languages/RustParser";
import { RustSymbolAnalyzer } from "@/analyzer/languages/RustSymbolAnalyzer";
import type { SupportedLang } from "@/shared/callgraph-types";

const EXTENSION_PATH = process.cwd();
const NESTED = `${"(".repeat(20_000)}1${")".repeat(20_000)}`;

interface SymbolReader {
  ensureInitialized(): Promise<void>;
  analyzeFileContent(filePath: string, content: string): unknown;
  analyzeFileFromContent?(filePath: string, content: string): unknown;
}

interface LanguageRow {
  lang: SupportedLang;
  file: string;
  code: string;
  nested: string;
  /** Absent for TypeScript and JavaScript: their import and symbol readers never call tree-sitter. */
  Importer?: typeof PythonParser | typeof GoParser | typeof JavaParser | typeof CSharpParser | typeof RustParser;
  symbols?: (rootDir: string) => SymbolReader;
  /** The import reader freed by this fix: it must also reject a nested file and a missing tree. */
  fixed?: { language: string };
}

const ROWS: LanguageRow[] = [
  { lang: "python", file: "a.py", code: "import os\nfrom . import b\ndef f():\n    return os.getcwd()\n", nested: `x = ${NESTED}\n`, Importer: PythonParser, symbols: (root) => new PythonSymbolAnalyzer(root, EXTENSION_PATH), fixed: { language: "Python" } },
  { lang: "rust", file: "a.rs", code: "use crate::b;\nfn f() { b::g(); }\n", nested: `const X: i32 = ${NESTED};\n`, Importer: RustParser, symbols: (root) => new RustSymbolAnalyzer(root, EXTENSION_PATH), fixed: { language: "Rust" } },
  { lang: "go", file: "a.go", code: 'package a\nimport "fmt"\nfunc F() { fmt.Println() }\n', nested: `package a\nvar x = ${NESTED}\n`, Importer: GoParser, symbols: (root) => new NameUseSymbolAnalyzer("go", EXTENSION_PATH, root) },
  { lang: "java", file: "A.java", code: "import b.C;\nclass A { void f() { new C(); } }\n", nested: `class A { int x = ${NESTED}; }\n`, Importer: JavaParser, symbols: (root) => new NameUseSymbolAnalyzer("java", EXTENSION_PATH, root) },
  { lang: "csharp", file: "A.cs", code: "namespace N;\npublic class A { public B X; }\n", nested: `class A { int x = ${NESTED}; }\n`, Importer: CSharpParser, symbols: (root) => new NameUseSymbolAnalyzer("csharp", EXTENSION_PATH, root) },
  { lang: "typescript", file: "a.ts", code: "export function f() { g(); }\n", nested: `const x = ${NESTED};\n` },
  { lang: "javascript", file: "a.js", code: "export function f() { g(); }\n", nested: `const x = ${NESTED};\n` },
];

const liveTrees = new Set<Tree>();
let parseCount = 0;
let peakLiveTrees = 0;
let root = "";

function write(name: string, text: string): string {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A nested or broken file may be refused: only what stays in memory matters then. */
async function mayThrow(read: () => unknown): Promise<void> {
  try {
    await read();
  } catch {
    // Refusal is allowed here.
  }
}

function expectAllTreesFreed(): void {
  expect(parseCount).toBeGreaterThan(0);
  expect(liveTrees.size).toBe(0);
}

async function readImports(Importer: NonNullable<LanguageRow["Importer"]>, file: string): Promise<void> {
  const importer = new Importer(root, EXTENSION_PATH);
  try {
    await importer.parseImports(file);
  } finally {
    // C# keeps trees on purpose until asked to release them.
    if (importer instanceof CSharpParser) importer.releaseKeptTrees();
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-release-")));
  liveTrees.clear();
  parseCount = 0;
  peakLiveTrees = 0;
  const parse = Parser.prototype.parse;
  const free = Tree.prototype.delete;
  vi.spyOn(Parser.prototype, "parse").mockImplementation(function (this: Parser, ...args) {
    const tree = parse.apply(this, args);
    if (tree) {
      parseCount++;
      liveTrees.add(tree);
      peakLiveTrees = Math.max(peakLiveTrees, liveTrees.size);
    }
    return tree;
  });
  vi.spyOn(Tree.prototype, "delete").mockImplementation(function (this: Tree) {
    liveTrees.delete(this);
    free.call(this);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(ROWS.filter((row) => row.Importer))("$lang imports", ({ file, code, nested, Importer, fixed }) => {
  it("frees the tree of a valid file", async () => {
    await readImports(Importer!, write(file, code));
    expectAllTreesFreed();
  });

  it("frees the tree of a file with a syntax error", async () => {
    await mayThrow(() => readImports(Importer!, write(file, `${code}\n)(}{ @@ `)));
    expectAllTreesFreed();
  });

  it("frees the tree of a deeply nested file", async () => {
    const read = () => readImports(Importer!, write(file, nested));
    // The rejection proves the tree is freed when reading it throws.
    if (fixed) await expect(read()).rejects.toThrow();
    else await mayThrow(read);
    expectAllTreesFreed();
  });

  it.runIf(fixed)("reports a missing tree and frees nothing", async () => {
    const target = write(file, code);
    vi.mocked(Parser.prototype.parse).mockReturnValue(null);
    await expect(readImports(Importer!, target)).rejects.toThrow(`Failed to parse ${fixed?.language} file`);
    expect(Tree.prototype.delete).not.toHaveBeenCalled();
  });
});

describe.each(ROWS)("$lang call graph", ({ lang, file, code, nested }) => {
  async function extract(source: string): Promise<void> {
    const extractor = new GraphExtractor({ extensionPath: EXTENSION_PATH, workspaceRoot: root });
    try {
      await extractor.extractSource(path.join(root, file), lang, source);
    } finally {
      extractor.dispose();
    }
  }

  it("frees the tree of a valid file", async () => {
    await extract(code);
    expectAllTreesFreed();
  });

  it("frees the tree of a deeply nested file", async () => {
    await mayThrow(() => extract(nested));
    expectAllTreesFreed();
  });
});

describe.each(ROWS.filter((row) => row.symbols))("$lang symbol analysis", ({ file, code, nested, symbols }) => {
  async function analyzer(): Promise<SymbolReader> {
    const reader = symbols!(root);
    await reader.ensureInitialized();
    return reader;
  }

  it("frees the trees of a valid file", async () => {
    const reader = await analyzer();
    await reader.analyzeFileContent(path.join(root, file), code);
    await reader.analyzeFileFromContent?.(path.join(root, file), code);
    expectAllTreesFreed();
  });

  it("frees the trees of a deeply nested file", async () => {
    const reader = await analyzer();
    await mayThrow(() => reader.analyzeFileContent(path.join(root, file), nested));
    await mayThrow(() => reader.analyzeFileFromContent?.(path.join(root, file), nested));
    expectAllTreesFreed();
  });
});

describe("several Python files read at once", () => {
  it("holds at most one tree while submodules are looked up on disk", async () => {
    write(path.join("pkg", "sub.py"), "");
    const files = Array.from({ length: 8 }, (_, index) => write(`m${index}.py`, "from pkg import sub\n"));
    const importer = new PythonParser(root, EXTENSION_PATH);

    await Promise.all(files.map((file) => importer.parseImports(file)));

    expect(peakLiveTrees).toBe(1);
    expectAllTreesFreed();
  });
});
