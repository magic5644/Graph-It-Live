import path from "node:path";
import type { Parser, Tree } from "web-tree-sitter";
import { visibleText } from "../utils/skippedFiles";
import { limitError, MAX_CSHARP_PARSE_MS } from "./csharpLimits";
import { WasmParserFactory } from "./WasmParserFactory";

/** One parser per process or worker: parsing is synchronous and never re-entrant across an `await`. */
let parser: Parser | null = null;
let initPromise: Promise<void> | null = null;

const NOT_INITIALIZED = "C# signature analysis parser is not ready: await initCSharpSignatures(extensionPath) before comparing .cs files";
/** Fixed text: the factory messages embed the absolute wasm path, so they only travel as `cause`. */
export const INIT_FAILED = "Failed to initialize C# WASM parser: language files could not be loaded";

/** Loads the shipped grammar once; a failure is not memoised, so a later call with a right path can succeed. */
export function initCSharpSignatures(extensionPath: string): Promise<void> {
  initPromise ??= (async () => {
    try {
      const factory = WasmParserFactory.getInstance();
      await factory.init(path.join(extensionPath, "dist", "wasm", "tree-sitter.wasm"));
      parser = await factory.getParser("c_sharp", path.join(extensionPath, "dist", "wasm", "tree-sitter-c_sharp.wasm"));
    } catch (error) {
      initPromise = null;
      throw new Error(INIT_FAILED, { cause: error });
    }
  })();
  return initPromise;
}

/** Where a parsed text comes from, for messages: never node text, never an absolute path. */
export interface ParseSource {
  side?: "old" | "new";
  filePath?: string;
  rootDir?: string;
}

/**
 * Parses `content`; never returns null. Error recovery on garbage runs at about 8 microseconds a byte, so a deadline
 * cancels the parse, and a cancelled or failed parse resets the parser (its next tree is corrupt otherwise).
 */
export function parseCSharp(content: string, source?: ParseSource): Tree {
  if (!parser) throw new Error(NOT_INITIALIZED);
  const started = Date.now();
  let expired = false;
  try {
    // The declaration types the callback `void`; returning true cancels the parse.
    const progressCallback = (() => (expired ||= Date.now() - started > MAX_CSHARP_PARSE_MS)) as unknown as () => void;
    const tree = parser.parse(content, null, { progressCallback });
    if (tree) return tree;
    const { side = "new", filePath = "", rootDir } = source ?? {};
    if (expired) throw limitError("parse time", Date.now() - started, MAX_CSHARP_PARSE_MS, filePath, rootDir);
    throw new Error(`C# parser returned no tree for ${side} content of ${visibleText(path.basename(filePath)).slice(0, 512)}`);
  } catch (error) {
    parser.reset();
    throw error;
  }
}

/** Test seam: forgets the parser, so the pre-init error is reachable again. */
export function resetCSharpSignatures(): void {
  parser = null;
  initPromise = null;
}
