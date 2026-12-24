import { lineEnd, pythonCode } from './pyRsImports';

/*
 * Top-level names of a Python module: a linear scan of the code with strings and comments blanked, like pyRsImports.
 * For src/mcp/tools/memberCallGraph.ts, which cannot wait for a grammar to load; signatures and methods are read by
 * languages/pythonSignatureParser.ts.
 */

export type PythonDeclarationKind = 'function' | 'class' | 'variable';

export interface PythonDeclarations {
  /** Every top-level name the module binds by `def`, `class` or assignment, with the line it is bound on. */
  names: Map<string, { kind: PythonDeclarationKind; line: number }>;
}

/** `def`/`async def`/`class` at column 0; the parameters are not read. */
const PY_DEF = /^(async[ \t]+def|def|class)[ \t]+([A-Za-z_]\w*)/;
/** `NAME = ...` or `NAME: T = ...` at column 0, not `==`. */
const PY_ASSIGN = /^([A-Za-z_]\w*)[ \t]*(?::[^=\n]*)?=(?!=)/;
/** Headers that `PY_ASSIGN` would read as an annotated name in a one-line block (`else: x = 1`). */
const BLOCK_KEYWORDS = new Set(['else', 'try', 'finally']);

export function pythonDeclarations(content: string): PythonDeclarations {
  // Lines kept: the line of each declaration is reported.
  const code = pythonCode(content, true);
  const names: PythonDeclarations['names'] = new Map();
  let offset = 0;
  let line = 1;
  while (offset < code.length) {
    const end = lineEnd(code, offset);
    readStatement(code, offset, line, names);
    offset = end + 1;
    line++;
  }
  return { names };
}

/** Records the declaration the column-0 line starting at `offset` makes, if any. */
function readStatement(code: string, offset: number, line: number, names: PythonDeclarations['names']): void {
  const text = code.slice(offset, lineEnd(code, offset));
  const declared = PY_DEF.exec(text);
  if (declared) {
    names.set(declared[2], { kind: declared[1] === 'class' ? 'class' : 'function', line });
    return;
  }
  const assigned = PY_ASSIGN.exec(text);
  if (assigned && !BLOCK_KEYWORDS.has(assigned[1]) && !names.has(assigned[1])) names.set(assigned[1], { kind: 'variable', line });
}
