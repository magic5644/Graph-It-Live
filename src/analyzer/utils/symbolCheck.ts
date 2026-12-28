import { readCacheFile } from "../cache/cacheRead";
import { SpiderError, SpiderErrorCode, type SymbolInfo } from "../types";
import { MAX_CURRENT_FILE_BYTES } from "./currentFile";
// Loads the TypeScript compiler: kept out of SymbolLookup.ts, which the MCP server imports at startup.
import { readCommonJsExports, readModuleReExports } from "./reExports";
import { closestNames } from "./SymbolLookup";

export type SymbolCheck =
  | { status: "found" }
  | { status: "missing"; suggestions: string[] }
  /** The symbols could not be listed, or the name is written in the file but the symbol graph does not list it. */
  | { status: "unverified" };

/**
 * Checks that `symbolName` is declared in `filePath`, so that "no dependents"
 * is never reported for a symbol that does not exist. A method matches by its
 * full name (`Class.method`) or by its member name (`method`). A name the graph
 * does not list is `missing` only when the file does not write it. Rethrows an
 * `ANALYSIS_LIMIT_EXCEEDED` refusal so the file's limit message reaches the user.
 */
export async function checkSymbolInFile(
  spider: { getSymbolGraph(filePath: string): Promise<{ symbols: SymbolInfo[] }> },
  filePath: string,
  symbolName: string,
): Promise<SymbolCheck> {
  let symbols: SymbolInfo[];
  try {
    ({ symbols } = await spider.getSymbolGraph(filePath));
  } catch (error) {
    // A refused file is not an unreadable one: "unverified" would let callers report an empty success.
    if (error instanceof SpiderError && error.code === SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED) throw error;
    return { status: "unverified" };
  }

  const names = [...new Set(symbols.map((s) => s.name))];
  if (names.some((name) => name === symbolName || name.endsWith(`.${symbolName}`))) {
    return { status: "found" };
  }

  const text = readText(filePath);
  // An unreadable file: the listed names are all there is to judge by.
  if (text === undefined) {
    return names.length === 0 ? { status: "unverified" } : { status: "missing", suggestions: closestNames(names, symbolName) };
  }
  const words = new Set(text.match(IDENTIFIER));
  if (symbolName.split(".").every((part) => words.has(part)) || exportsUnwrittenName(filePath, text, symbolName)) {
    return { status: "unverified" };
  }
  return { status: "missing", suggestions: closestNames(names.length === 0 ? [...words] : names, symbolName) };
}

/** A whole identifier: letters, combining marks (Java, NFD names), digits, `_` and `$`. */
const IDENTIFIER = /[\p{L}\p{M}\p{N}_$]+/gu;

function readText(filePath: string): string | undefined {
  try {
    return readCacheFile(filePath, MAX_CURRENT_FILE_BYTES).toString("utf8");
  } catch {
    return undefined;
  }
}

/** Whether the file may export `symbolName` without writing it: a star re-export, or a `default` no one spells. */
function exportsUnwrittenName(filePath: string, text: string, symbolName: string): boolean {
  if (readModuleReExports(filePath, text).reExports.some((reExport) => reExport.names === "all")) return true;
  if (symbolName === "default" && /\.(?:vue|svelte)$/i.test(filePath)) return true;
  if (!/\.[cm]?[jt]sx?$/i.test(filePath) || !/\bexport(?:s\b|\s*=)/.test(text)) return false;
  const { assigns, forwards } = readCommonJsExports(filePath, text);
  return forwards || (assigns && symbolName === "default");
}
