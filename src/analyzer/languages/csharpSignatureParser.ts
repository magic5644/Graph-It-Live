import { limitError, MAX_CSHARP_PARSE_MS } from "./csharpLimits";
import { createSignatureParser } from "./signatureParserLoader";

export type { ParseSource } from "./signatureParserLoader";

/** Fixed text: the factory messages embed the absolute wasm path, so they only travel as `cause`. */
export const INIT_FAILED = "Failed to initialize C# WASM parser: language files could not be loaded";

const loader = createSignatureParser({
  label: "C#",
  language: "c_sharp",
  wasmFile: "tree-sitter-c_sharp.wasm",
  notInitialized: "C# signature analysis parser is not ready: await initCSharpSignatures(extensionPath) before comparing .cs files",
  initFailed: INIT_FAILED,
  maxParseMs: MAX_CSHARP_PARSE_MS,
  parseTimeError: (elapsedMs, { filePath = "", rootDir }) => limitError("parse time", elapsedMs, MAX_CSHARP_PARSE_MS, filePath, rootDir),
});

/** Loads the shipped grammar once; a failure is not memoised, so a later call with a right path can succeed. */
export const initCSharpSignatures = loader.init;
/** Parses `content`; never returns null. */
export const parseCSharp = loader.parse;
/** Test seam: forgets the parser, so the pre-init error is reachable again. */
export const resetCSharpSignatures = loader.reset;
