import type { SymbolDependency, SymbolInfo, SymbolUse } from "../types";

const rangeOf = (symbol: SymbolInfo): [number, number] => [symbol.startLine ?? symbol.line, symbol.endLine ?? symbol.line];

/**
 * The symbol a use at `line` belongs to, from the sweep stack: the innermost whose lines hold it. Several symbols of the
 * very same lines (members written on one line) tie: the one that encloses the others, else their common parent type, else
 * none (file scope).
 */
function innermost(stack: readonly SymbolInfo[], byId: ReadonlyMap<string, SymbolInfo>): SymbolInfo | undefined {
  const top = stack.at(-1);
  if (!top) return undefined;
  const [start, end] = rangeOf(top);
  const tied: SymbolInfo[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const [s, e] = rangeOf(stack[i]);
    if (s !== start || e !== end) break;
    tied.unshift(stack[i]);
  }
  if (tied.length === 1) return top;
  const encloses = (outer: SymbolInfo, inner: SymbolInfo): boolean => {
    for (let id = inner.parentSymbolId; id !== undefined; id = byId.get(id)?.parentSymbolId) if (id === outer.id) return true;
    return false;
  };
  const outer = tied.find((candidate) => tied.every((other) => other === candidate || encloses(candidate, other)));
  return outer ?? (tied[0].parentSymbolId === undefined ? undefined : byId.get(tied[0].parentSymbolId));
}

/**
 * Attributes each use to the symbol it sits in (pure, one sweep over symbols and uses sorted by line):
 * `sourceSymbolId` is the innermost symbol, `<file>:(file)` outside every symbol. The target is a placeholder, resolved by
 * the caller: `targetFilePath` = the bound full name, `targetSymbolId` = `<full name>:<member or empty>`. One edge per
 * (source, full name, member), the first use's line kept. An ambiguous name (`A.U | B.U`) is no edge.
 */
export function attributeUses(symbols: readonly SymbolInfo[], uses: readonly SymbolUse[], filePath: string): SymbolDependency[] {
  const byId = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  const ordered = symbols.toSorted((a, b) => rangeOf(a)[0] - rangeOf(b)[0] || rangeOf(b)[1] - rangeOf(a)[1]);
  const stack: SymbolInfo[] = [];
  const edges = new Map<string, SymbolDependency>();
  let next = 0;
  for (const use of uses.toSorted((a, b) => a.line - b.line || a.column - b.column)) {
    if (use.module.includes(" | ")) continue;
    while (next < ordered.length && rangeOf(ordered[next])[0] <= use.line) stack.push(ordered[next++]);
    while (stack.length > 0 && rangeOf(stack.at(-1) as SymbolInfo)[1] < use.line) stack.pop();
    const source = innermost(stack, byId)?.id ?? `${filePath}:(file)`;
    const targetSymbolId = `${use.module}:${use.member ?? ""}`;
    const key = `${source}\0${targetSymbolId}`;
    if (!edges.has(key)) edges.set(key, { sourceSymbolId: source, targetFilePath: use.module, targetSymbolId, line: use.line });
  }
  return [...edges.values()];
}
