import { limitError, MAX_CSHARP_BASE_PAIRS, MAX_CSHARP_CHANGES_PER_FILE, type OutputBudget } from "../languages/csharpLimits";
import type { BreakingChange, BreakingChangeType, SignatureComparisonResult } from "./signatureTypes";

interface Group {
  line: number;
  breaking: BreakingChange[];
  info: string[];
}

export interface ChangeOptions {
  severity?: BreakingChange["severity"];
  oldValue?: string;
  newValue?: string;
  breaksCallsWithArgs?: number;
}

/** What the two sides of one file say about types: names that are value types, and texts that name an ambiguous alias. */
export interface TypeFacts {
  valueTypes: ReadonlySet<string>;
  uncertain: ReadonlySet<string>;
  /** Namespaces each side imports with `using N;`: where a simple base name may come from. */
  imports: { old: ReadonlySet<string>; now: ReadonlySet<string> };
  /** `Name/arity` of the types either side declares, by declaring type key (`""` for top-level): a simple base with such a name in scope is that type, not an import. */
  declared: ReadonlyMap<string, ReadonlySet<string>>;
  /** `Name/arity` in scope everywhere: the top-level types, and the nested types of a type some base list names (they may be inherited). */
  shadowEverywhere: ReadonlySet<string>;
}

const NO_FACTS: TypeFacts = { valueTypes: new Set(), uncertain: new Set(), imports: { old: new Set(), now: new Set() }, declared: new Map(), shadowEverywhere: new Set() };

/** Collects what a comparison finds, grouped by symbol; every line is charged and counted against the per-file caps. */
export class Changes {
  private readonly groups = new Map<string, Group>();
  private lines = 0;
  private pairs = 0;

  constructor(private readonly budget: OutputBudget, private readonly filePath: string, private readonly rootDir: string | undefined, readonly facts: TypeFacts = NO_FACTS) {}

  /** Charges `count` base pairs against the file's budget; false once it is spent (the caller then pairs nothing). */
  spendPairs(count: number): boolean {
    this.pairs += count;
    return this.pairs <= MAX_CSHARP_BASE_PAIRS;
  }

  private group(symbol: string, line: number): Group {
    let group = this.groups.get(symbol);
    if (!group) {
      group = { line, breaking: [], info: [] };
      this.groups.set(symbol, group);
    } else {
      group.line = Math.min(group.line, line);
    }
    if (++this.lines > MAX_CSHARP_CHANGES_PER_FILE) throw limitError("changes", this.lines, MAX_CSHARP_CHANGES_PER_FILE, this.filePath, this.rootDir);
    return group;
  }

  /** One breaking (or warning) line. */
  add(type: BreakingChangeType, symbol: string, line: number, description: string, options: ChangeOptions = {}): void {
    const change: BreakingChange = {
      type, symbolName: this.budget.charge(symbol), description: this.budget.charge(description), severity: options.severity ?? "error", line,
    };
    if (options.oldValue !== undefined) change.oldValue = this.budget.charge(options.oldValue);
    if (options.newValue !== undefined) change.newValue = this.budget.charge(options.newValue);
    if (options.breaksCallsWithArgs !== undefined) change.breaksCallsWithArgs = options.breaksCallsWithArgs;
    this.group(symbol, line).breaking.push(change);
  }

  /** One non-breaking line. */
  info(symbol: string, line: number, text: string): void {
    this.group(symbol, line).info.push(this.budget.charge(text));
  }

  /** Notes (3.7) count against the cap and go to the first result; without a result they become one under `fallback`. */
  results(notes: readonly string[], fallback: string): SignatureComparisonResult[] {
    this.lines += notes.length;
    if (this.lines > MAX_CSHARP_CHANGES_PER_FILE) throw limitError("changes", this.lines, MAX_CSHARP_CHANGES_PER_FILE, this.filePath, this.rootDir);
    const results = [...this.groups.entries()]
      .sort(([nameA, a], [nameB, b]) => a.line - b.line || Number(nameA > nameB) - Number(nameA < nameB))
      .map(([symbolName, group]): SignatureComparisonResult => ({
        symbolName, hasBreakingChanges: group.breaking.length > 0, breakingChanges: group.breaking, nonBreakingChanges: group.info,
      }));
    if (notes.length === 0) return results;
    if (results.length === 0) return [{ symbolName: fallback, hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: [...notes] }];
    results[0].nonBreakingChanges.push(...notes);
    return results;
  }
}
