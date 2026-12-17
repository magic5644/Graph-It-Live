import { beforeAll } from "vitest";
import { SignatureAnalyzer, type BreakingChange, type SignatureComparisonResult } from "@/analyzer/SignatureAnalyzer";
import { initCSharpSignatures } from "@/analyzer/languages/csharpSignatureParser";

/** Loads the SHIPPED grammar (dist/wasm, copied from node_modules/tree-sitter-c-sharp) once for a suite. */
export function useCSharpGrammar(): void {
  beforeAll(async () => {
    await initCSharpSignatures(process.cwd());
  });
}

export const analyzer = new SignatureAnalyzer();

export const compare = (oldContent: string, newContent: string, symbolName?: string, file = "Api.cs"): SignatureComparisonResult[] =>
  analyzer.analyzeBreakingChanges(file, oldContent, newContent, symbolName);

export const breaking = (oldContent: string, newContent: string): BreakingChange[] => compare(oldContent, newContent).flatMap((r) => r.breakingChanges);
export const infos = (oldContent: string, newContent: string): string[] => compare(oldContent, newContent).flatMap((r) => r.nonBreakingChanges);

/** `namespace N; public class C { <body> }` */
export const inClass = (body: string, header = "public class C"): string => `namespace N;\n${header}\n{\n${body}\n}\n`;
export const inInterface = (body: string): string => inClass(body, "public interface C");

export interface Expected {
  type: BreakingChange["type"];
  severity?: BreakingChange["severity"];
  symbol?: string;
  oldValue?: string;
  newValue?: string;
  description?: RegExp | string;
}

/** The change matching `want`, failing with the whole list when there is none. */
export function find(changes: BreakingChange[], want: Expected): BreakingChange | undefined {
  return changes.find((c) =>
    c.type === want.type && (want.severity === undefined || c.severity === want.severity) && (want.symbol === undefined || c.symbolName === want.symbol)
    && (want.oldValue === undefined || c.oldValue === want.oldValue) && (want.newValue === undefined || c.newValue === want.newValue)
    && (want.description === undefined || (typeof want.description === "string" ? c.description.includes(want.description) : want.description.test(c.description))));
}

/** Best of three runs, in ms: a ratio of two of these compares work, not machine speed (testing.md). */
export const bestOf3 = (run: () => unknown): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
};

const SCANNING = ["includes", "indexOf", "lastIndexOf", "find", "findIndex", "findLast", "some", "every", "filter", "map", "forEach", "flatMap", "reduce", "slice", "splice", "shift", "unshift", "concat", "join"] as const;

/**
 * Array work of `run`: the summed length of every array a scanning method (`includes`, `find`, `filter`, `shift`...) is
 * called on. Linear code adds ~n per pass; a scan per member adds ~n². Counts work, not time, so it holds under load.
 * Limit: a hand-written nested `for` loop is not seen.
 */
export function countArrayScans(run: () => unknown): number {
  const proto = Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = SCANNING.map((name) => proto[name]);
  let work = 0;
  SCANNING.forEach((name, i) => {
    proto[name] = function (this: unknown[], ...args: unknown[]) {
      work += this.length;
      return originals[i].apply(this, args);
    };
  });
  try {
    run();
  } finally {
    SCANNING.forEach((name, i) => { proto[name] = originals[i]; });
  }
  return work;
}
