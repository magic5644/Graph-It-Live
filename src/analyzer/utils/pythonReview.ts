import type { Node } from "web-tree-sitter";
import { emptyModule, isPublicPythonName, nfkc, PYTHON_PARSE_TIME_LIMIT, withPythonTree, type PythonModule } from "../languages/pythonSignatureParser";
import { NOTE_PREFIX } from "./csharpSignatures";
import { pythonDeclarations } from "./pythonSignatures";

/** Limitation prefix of a review whose Python files were not compared; such a result must never be cached: it describes the run. */
export const PYTHON_INIT_LIMITATION = "Python signature comparison unavailable";

/** The top-level names of a file as the text scan reads them: for a file the parser refused, or read in part. */
export function scannedPythonModule(content: string): PythonModule {
  const module = emptyModule();
  const { functions, names } = pythonDeclarations(content);
  // As in Python, the last definition of a name is the one importers get.
  const signatures = new Map(functions.map((fn) => [fn.name, { ...fn, isExported: isPublicPythonName(fn.name) }]));
  for (const [name, { kind, line }] of names) {
    module.declarations.set(name, { kind, line, decorators: "", ...(kind === "function" ? { signature: signatures.get(name) } : {}) });
    module.byTop.set(name, [name]);
  }
  return module;
}

/** Whether the parser may have missed a definition of the file. */
export function isReadInPart(module: PythonModule): boolean {
  return module.limit !== undefined || module.unread !== "" || module.hasUnreadHeader === true;
}

/** Whether the parser may have missed a change: unread code that is the same on both sides did not change. */
export function mayMissChange(before: PythonModule, after: PythonModule): boolean {
  return [before, after].some((module) => module.limit !== undefined || module.hasUnreadHeader) || before.unread !== after.unread;
}

/** Whether the parser settles what became of `name`, so that the text scan has nothing to add. */
export function isSettledByParser(name: string, before: PythonModule, after: PythonModule, isRemoval: boolean): boolean {
  if (isRemoval) return after.declarations.has(name) || after.skipped.has(name);
  if (before.declarations.has(name) && after.declarations.has(name)) return true;
  return before.skipped.has(name) && before.skipped.get(name) === after.skipped.get(name);
}

interface NotedResult { breakingChanges: unknown[]; nonBreakingChanges: string[] }

/**
 * Moves what was not compared to `limitations`, and drops the results it leaves empty. A result without a note is
 * returned as it is: the gate finds its removals by identity.
 */
export function takeNotes<T extends NotedResult>(results: T[], relativePath: string, limitations: string[]): T[] {
  return results.flatMap((result) => {
    const kept = result.nonBreakingChanges.filter((line) => !line.startsWith(NOTE_PREFIX));
    if (kept.length === result.nonBreakingChanges.length) return [result];
    for (const note of result.nonBreakingChanges.filter((line) => line.startsWith(NOTE_PREFIX))) {
      const limitation = `${relativePath}: ${note}`;
      if (!limitations.includes(limitation)) limitations.push(limitation);
    }
    return kept.length === 0 && result.breakingChanges.length === 0 ? [] : [{ ...result, nonBreakingChanges: kept }];
  });
}

/** Whether a comparison was cut by the parse-time limit, which depends on the machine and not on the inputs. */
export function hitTimeLimit(results: readonly NotedResult[]): boolean {
  return results.some((result) => result.nonBreakingChanges.some((line) => line.includes(PYTHON_PARSE_TIME_LIMIT)));
}

/** How one Python file uses a name. */
export interface NameUse {
  /** Most arguments one call passes: Infinity when it cannot be counted (keyword, `*args`, unclosed), -1 without a call. */
  args: number;
  /** Named outside a call: passed as a value, read as an attribute, or quoted alone (`getattr(s, "name")`). */
  other: boolean;
  /** Imported under another name, or a base class: its calls can be written with another name. */
  renamed: boolean;
}

export interface PythonUses {
  names: ReadonlyMap<string, NameUse>;
  /** Why some uses may be missing: then the file is never "safe". */
  unread?: string;
}

const QUOTED_NAME = /^[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*$/u;
/** Nodes whose `name` is declared or bound there, not used. */
const BINDS_NAME = new Set(["function_definition", "class_definition", "keyword_argument", "default_parameter", "typed_default_parameter"]);
const IMPORTS = new Set(["import_statement", "import_from_statement", "future_import_statement"]);
const UNCOUNTED = new Set(["keyword_argument", "list_splat", "dictionary_splat"]);

/** Every name a Python file uses, from one walk of its tree: the file is read once whatever the number of changed methods. */
export function readPythonUses(content: string): PythonUses {
  return withPythonTree<PythonUses>(
    content,
    (root) => ({ names: new UseReader().read(root), ...(root.hasError ? { unread: "it has a syntax error" } : {}) }),
    (limit) => ({ names: new Map(), unread: limit }),
  );
}

/** A node still to read, and whether it is part of a superclass list. */
type Pending = [node: Node, bases: boolean];

/** An explicit stack: the nesting of a file is chosen by its author. */
class UseReader {
  private readonly names = new Map<string, NameUse>();
  private readonly pending: Pending[] = [];

  read(root: Node): ReadonlyMap<string, NameUse> {
    this.pending.push([root, false]);
    for (let next = this.pending.pop(); next; next = this.pending.pop()) this.visit(...next);
    return this.names;
  }

  private visit(node: Node, bases: boolean): void {
    if (node.type === "identifier") {
      this.use(node, bases).other = true;
    } else if (IMPORTS.has(node.type)) {
      this.imports(node);
    } else if (node.type === "string") {
      this.string(node, bases);
    } else if (node.type === "call") {
      this.call(node, bases);
    } else if (node.type === "assignment") {
      this.binding(node, node.childForFieldName("left"), bases);
    } else if (node.type === "type" && node.firstNamedChild?.type === "identifier" && node.namedChildCount === 1) {
      // An annotation is no value: `def f(x: S)` does not pass the class on.
      this.use(node.firstNamedChild, bases);
    } else if (BINDS_NAME.has(node.type)) {
      this.binding(node, node.childForFieldName("name"), bases);
    } else {
      this.push(node.namedChildren, bases);
    }
  }

  private push(nodes: ReadonlyArray<Node | null>, bases: boolean): void {
    for (const node of nodes) if (node) this.pending.push([node, bases]);
  }

  private use(node: Node, bases: boolean): NameUse {
    const name = nfkc(node.text);
    let use = this.names.get(name);
    if (!use) {
      use = { args: -1, other: false, renamed: false };
      this.names.set(name, use);
    }
    if (bases) use.renamed = true;
    return use;
  }

  /** A definition, keyword or assignment: `bound` is a name it gives, so only the rest of the node is read. */
  private binding(node: Node, bound: Node | null, bases: boolean): void {
    const superclasses = node.type === "class_definition" ? node.childForFieldName("superclasses") : null;
    if (bound?.type === "identifier") this.use(bound, bases);
    else if (bound?.type === "attribute") {
      this.use(bound.childForFieldName("attribute")!, bases);
      this.push([bound.childForFieldName("object")], bases);
    }
    const skipped = bound?.type === "identifier" || bound?.type === "attribute" ? bound.id : undefined;
    for (const child of node.namedChildren) if (child && child.id !== skipped) this.pending.push([child, bases || child.id === superclasses?.id]);
  }

  private call(node: Node, bases: boolean): void {
    const called = node.childForFieldName("function");
    const callee = called?.type === "attribute" ? called.childForFieldName("attribute") : called;
    if (!called || callee?.type !== "identifier") {
      this.push(node.namedChildren, bases);
      return;
    }
    const args = node.childForFieldName("arguments");
    const use = this.use(callee, bases);
    use.args = Math.max(use.args, argumentCount(args));
    this.push([called.type === "attribute" ? called.childForFieldName("object") : null, args], bases);
  }

  /** The fields of an f-string are code; a string that is one name may be a `getattr` argument. */
  private string(node: Node, bases: boolean): void {
    const fields = node.namedChildren.filter((child) => child?.type === "interpolation");
    if (fields.length > 0) {
      this.push(fields, bases);
      return;
    }
    const body = node.namedChildren.find((child) => child?.type === "string_content")?.text;
    if (body === undefined || !QUOTED_NAME.test(body)) return;
    const name = nfkc(body);
    const use = this.names.get(name) ?? { args: -1, other: false, renamed: false };
    this.names.set(name, { ...use, other: true });
  }

  /** Imports are no use of a name, but `as` gives it another one. */
  private imports(node: Node): void {
    for (const child of node.namedChildren) {
      const original = child?.type === "aliased_import" ? child.childForFieldName("name")?.lastNamedChild : undefined;
      if (original) this.use(original, false).renamed = true;
    }
  }
}

/** Arguments of one call; Infinity when a keyword or `*` makes them uncountable. */
function argumentCount(args: Node | null): number {
  // `f(x for x in y)` has a generator for its argument list.
  if (args?.type !== "argument_list") return 1;
  const passed = args.namedChildren.filter((child) => child !== null && child.type !== "comment");
  return passed.some((child) => UNCOUNTED.has(child!.type)) ? Infinity : passed.length;
}

/** A changed Python function or method, as its callers write it. */
export interface PythonCallee {
  name: string;
  /** For `__init__` and `__new__`: the class whose call runs them. */
  constructs?: string;
  /** Fewest arguments of a call the change breaks; absent when it breaks every call. */
  minArgs?: number;
}

/** The callee of a changed `Class.member`; only `__init__` and `__new__` are constructors, `constructor` is a plain name. */
export function pythonCallee(symbolName: string, minArgs: number | undefined): PythonCallee {
  const parts = nfkc(symbolName).split(".");
  const name = parts.at(-1)!;
  const constructs = (name === "__init__" || name === "__new__") && parts.length > 1 ? parts.at(-2) : undefined;
  return { name, ...(constructs === undefined ? {} : { constructs }), ...(minArgs === undefined ? {} : { minArgs }) };
}

/** Whether a file may use the changed member: a call that can break, or a use no call shows. */
export function mayUseMember({ names, unread }: PythonUses, callee: PythonCallee): boolean {
  if (unread !== undefined) return true;
  const use = names.get(callee.name);
  const breaks = (candidate: NameUse | undefined) => candidate !== undefined && candidate.args >= (callee.minArgs ?? 0);
  if (callee.constructs !== undefined) {
    const owner = names.get(callee.constructs);
    // The class passed as a value (`map(S, xs)`) is built where no call names it.
    return breaks(owner) || owner?.renamed === true || owner?.other === true || breaks(use);
  }
  if (use === undefined) return false;
  return callee.minArgs === undefined || breaks(use) || use.other || use.renamed;
}

/** What a file's calls to a function say: one that can break, none that can, or no answer (alias, passed as a value, no call written). */
export function functionCalls(uses: PythonUses, name: string, minArgs: number): "break" | "safe" | "unclear" {
  const use = uses.names.get(nfkc(name));
  if (use && use.args >= minArgs) return "break";
  return uses.unread !== undefined || !use || use.args < 0 || use.other || use.renamed ? "unclear" : "safe";
}
