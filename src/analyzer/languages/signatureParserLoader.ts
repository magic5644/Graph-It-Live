import path from "node:path";
import type { Parser, Tree } from "web-tree-sitter";
import { visibleText } from "../utils/skippedFiles";
import { WasmParserFactory } from "./WasmParserFactory";

/** Where a parsed text comes from, for messages: never node text, never an absolute path. */
export interface ParseSource {
  side?: "old" | "new";
  filePath?: string;
  rootDir?: string;
}

export interface SignatureGrammar {
  /** Name of the language in messages. */
  label: string;
  /** Name of the grammar in `WasmParserFactory`. */
  language: string;
  /** File of the grammar in `dist/wasm`. */
  wasmFile: string;
  notInitialized: string;
  /** Fixed text: the factory messages embed the absolute wasm path, so they only travel as `cause`. */
  initFailed: string;
  maxParseMs: number;
  parseTimeError: (elapsedMs: number, source: ParseSource) => Error;
}

export interface SignatureParser {
  init(extensionPath: string): Promise<void>;
  parse(content: string, source?: ParseSource): Tree;
  reset(): void;
}

/** One parser per grammar and per process or worker: parsing is synchronous and never re-entrant across an `await`. */
export function createSignatureParser(grammar: SignatureGrammar): SignatureParser {
  let parser: Parser | null = null;
  let initPromise: Promise<void> | null = null;

  const load = async (extensionPath: string): Promise<void> => {
    try {
      const factory = WasmParserFactory.getInstance();
      await factory.init(path.join(extensionPath, "dist", "wasm", "tree-sitter.wasm"));
      parser = await factory.getParser(grammar.language, path.join(extensionPath, "dist", "wasm", grammar.wasmFile));
    } catch (error) {
      initPromise = null;
      throw new Error(grammar.initFailed, { cause: error });
    }
  };

  return {
    /** Loads the shipped grammar once; a failure is not memoised, so a later call with a right path can succeed. */
    init(extensionPath) {
      initPromise ??= load(extensionPath);
      return initPromise;
    },

    /**
     * Never returns null. Error recovery on garbage is slow (about 8 microseconds a byte for C#), so a deadline cancels
     * the parse, and a cancelled or failed parse resets the parser (its next tree is corrupt otherwise).
     */
    parse(content, source = {}) {
      if (!parser) throw new Error(grammar.notInitialized);
      const started = Date.now();
      let expired = false;
      try {
        // The declaration types the callback `void`; returning true cancels the parse.
        const progressCallback = (() => (expired ||= Date.now() - started > grammar.maxParseMs)) as unknown as () => void;
        const tree = parser.parse(content, null, { progressCallback });
        if (tree) return tree;
        if (expired) throw grammar.parseTimeError(Date.now() - started, source);
        throw new Error(`${grammar.label} parser returned no tree for ${source.side ?? "new"} content of ${visibleText(path.basename(source.filePath ?? "")).slice(0, 512)}`);
      } catch (error) {
        parser.reset();
        throw error;
      }
    },

    /** Test seam: forgets the parser, so the pre-init error is reachable again. */
    reset() {
      parser = null;
      initPromise = null;
    },
  };
}
