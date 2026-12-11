import path from "node:path";
import type { Node, Parser } from "web-tree-sitter";
import type { NameUses, SymbolDependency, SymbolInfo } from "../types";
import { extractCSharpSymbols } from "./csharpSymbols";
import { extractGoSymbols } from "./goSymbols";
import { extractJavaSymbols } from "./javaSymbols";
import { WasmParserFactory } from "./WasmParserFactory";

export type NameUseLanguage = "go" | "java" | "csharp";

type Extracted = { symbols: SymbolInfo[]; nameUses: NameUses; overflow?: number };

const GRAMMARS: Record<NameUseLanguage, { grammar: string; extract: (root: Node, filePath: string, rootDir?: string) => Extracted }> = {
  go: { grammar: "go", extract: extractGoSymbols },
  java: { grammar: "java", extract: extractJavaSymbols },
  csharp: { grammar: "c_sharp", extract: (root, filePath, rootDir) => extractCSharpSymbols(root, filePath, { rootDir }) },
};

/**
 * Exports and written names of Go, Java and C# files for the dead-code scan (ADR-699), on the tree-sitter WASM grammars the
 * import parsers already load. Runs in the AST worker. No cross-file dependency: the scan reads uses by name.
 */
export class NameUseSymbolAnalyzer {
  private parser: Parser | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(
    private readonly language: NameUseLanguage,
    private readonly extensionPath: string,
    /** Workspace root: a C# limit error names the file relative to it. */
    private readonly rootDir?: string,
  ) {}

  async ensureInitialized(): Promise<void> {
    if (this.parser) return;
    this.initPromise ??= (async () => {
      try {
        const factory = WasmParserFactory.getInstance();
        await factory.init(path.join(this.extensionPath, "dist", "wasm", "tree-sitter.wasm"));
        const { grammar } = GRAMMARS[this.language];
        this.parser = await factory.getParser(grammar, path.join(this.extensionPath, "dist", "wasm", `tree-sitter-${grammar}.wasm`));
      } catch (error) {
        this.initPromise = null;
        throw new Error(`Failed to initialize ${this.language} WASM parser for symbol analysis: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    })();
    await this.initPromise;
  }

  /** Call `ensureInitialized()` first. A syntax error is parsed tolerantly: the declarations around it are kept. */
  analyzeFileContent(filePath: string, content: string): { symbols: SymbolInfo[]; dependencies: SymbolDependency[]; nameUses: NameUses; overflow?: number } {
    if (!this.parser) throw new Error(`${this.language} parser not initialized: call ensureInitialized() first`);
    const tree = this.parser.parse(content);
    if (!tree) throw new Error(`Failed to parse ${this.language} file: ${filePath}`);
    try {
      return { ...GRAMMARS[this.language].extract(tree.rootNode, filePath, this.rootDir), dependencies: [] };
    } finally {
      tree.delete();
    }
  }
}
