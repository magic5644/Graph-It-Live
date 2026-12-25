import type { Node } from "web-tree-sitter";
import { createSignatureParser } from "./signatureParserLoader";

/*
 * Declarations of one side of a Python file, for signature comparison (#524, #984). The reader never guesses: what it
 * cannot place for sure goes to `skipped`, `unread` or `limit`, and the comparison turns a difference there into a note.
 */

/** Same shape as `ParameterInfo` in SignatureAnalyzer.ts (structural, so the two modules do not import each other). */
export interface PythonParameter {
  name: string;
  /** Annotation text, or '' when the parameter is not annotated. */
  type: string;
  isOptional: boolean;
  hasDefault: boolean;
  isRest: boolean;
  position: number;
}

/** Same shape as a function `SignatureInfo` in SignatureAnalyzer.ts. The parameters of a method leave out its receiver. */
export interface PythonFunction {
  name: string;
  kind: "function" | "method";
  isExported: boolean;
  isStatic?: boolean;
  parameters: PythonParameter[];
  /** `-> X` annotation text, or '' when absent. */
  returnType: string;
  isAsync: boolean;
  line: number;
}

export interface PythonDeclaration {
  kind: "function" | "method" | "class" | "variable";
  line: number;
  /** Text of the decorators, '' without any. */
  decorators: string;
  /** What became of the first parameter of a method: dropped, kept because the method is static, or not a plain name. */
  receiver?: "dropped" | "static" | "none";
  signature?: PythonFunction;
  /** Class only: every identifier of its superclass list. */
  bases?: string[];
}

export interface PythonModule {
  /** Every definition that is certain, by qualified name (`Outer.Inner.method`); a later definition replaces an earlier one. */
  declarations: Map<string, PythonDeclaration>;
  /** Definitions that are not compared (inside `if` or `try`, replaced, header unreadable): name to header texts. */
  skipped: Map<string, string>;
  /** Headers of the `@x.setter`, `@x.getter` and `@x.deleter` functions of a property. */
  accessors: Map<string, Set<string>>;
  /** Code that could not be read, '' when all of it was. */
  unread: string;
  /** Whether `skipped` holds a function whose header or decorators could not be read. */
  hasUnreadHeader?: boolean;
  /** Names that a class of the module inherits from. */
  inherited: Set<string>;
  /** The names of the three maps by their first segment. */
  byTop: Map<string, string[]>;
  /** Why nothing was read: the file is past a limit. */
  limit?: string;
  /** What a text scan of the same file finds, once a comparison needed it: see `scannedPythonModule`. */
  scanned?: PythonModule;
}

/** `skipped` text of an assignment: its value is never compared. */
export const ASSIGNED = "=";
export const MAX_PYTHON_SOURCE_CHARS = 1_048_576;
export const MAX_PYTHON_PARSE_MS = 1_500;
/** CPython refuses 100 nested blocks. */
const MAX_NESTED_CLASSES = 99;
const MAX_NAME_CHARS = 512;
/** `limit` of a file that is too long. */
export const PYTHON_SOURCE_LIMIT = `it is longer than ${MAX_PYTHON_SOURCE_CHARS} characters`;
/** `limit` of a file whose parse was cancelled: depends on the machine, so a result that holds it must not be cached. */
export const PYTHON_PARSE_TIME_LIMIT = `reading it took more than ${MAX_PYTHON_PARSE_MS} ms`;
/** Fixed text: the factory messages embed the absolute wasm path, so they only travel as `cause`. */
export const PYTHON_INIT_FAILED = "Failed to initialize Python WASM parser: language files could not be loaded";

class PythonParseTimeError extends Error {}

/**
 * `normalize("NFKC")` is quadratic on a run of combining marks, and Unicode's stream-safe format allows 30. The two
 * half-width sound marks are the only other code points that decompose to one.
 */
const LONG_MARK_RUN = /[\p{M}\uFF9E\uFF9F]{31}/u;
const PYTHON_MARKS_LIMIT = "it holds more than 30 combining marks in a row";

/** NFKC, as Python compares identifiers; a text past the mark limit is returned as it is. */
export function nfkc(text: string): string {
  return LONG_MARK_RUN.test(text) ? text : text.normalize("NFKC");
}

const loader = createSignatureParser({
  label: "Python",
  language: "python",
  wasmFile: "tree-sitter-python.wasm",
  notInitialized: "Python signature analysis parser is not ready: await initPythonSignatures(extensionPath) before comparing .py files",
  initFailed: PYTHON_INIT_FAILED,
  maxParseMs: MAX_PYTHON_PARSE_MS,
  parseTimeError: () => new PythonParseTimeError(PYTHON_PARSE_TIME_LIMIT),
});

/** Loads the shipped grammar once; a failure is not memoised, so a later call with a right path can succeed. */
export const initPythonSignatures = loader.init;
/** Test seam: forgets the parser, so the pre-init error is reachable again. */
export const resetPythonSignatures = loader.reset;

/** Whether the module's importers are meant to use `name`: not `_private`, dunder names included. */
export function isPublicPythonName(name: string): boolean {
  return !name.startsWith("_") || (name.startsWith("__") && name.endsWith("__"));
}

/**
 * Parses a Python file for `read`, and frees the tree. `refused` gets the reason when the file is past a limit, so
 * nothing was read. Throws only when the grammar is not loaded.
 */
export function withPythonTree<T>(content: string, read: (root: Node, code: string) => T, refused: (limit: string) => T): T {
  if (content.length > MAX_PYTHON_SOURCE_CHARS) return refused(PYTHON_SOURCE_LIMIT);
  if (LONG_MARK_RUN.test(content)) return refused(PYTHON_MARKS_LIMIT);
  // Python ends a line at a lone CR, the grammar does not: `# note<CR>def f(): ...` would stay a comment. Same length.
  const code = content.replaceAll(/\r(?!\n)/g, "\n");
  try {
    const tree = loader.parse(code);
    try {
      return read(tree.rootNode, code);
    } finally {
      tree.delete();
    }
  } catch (error) {
    if (error instanceof PythonParseTimeError) return refused(PYTHON_PARSE_TIME_LIMIT);
    throw error;
  }
}

/** Reads one side of a Python file. */
export function readPythonModule(content: string): PythonModule {
  return withPythonTree(content, (root, code) => new ModuleReader(code).read(root), emptyModule);
}

/**
 * `module` reduced to the declaration `name`, called `as`: with the members of a class, and those of the private classes
 * it inherits from.
 */
export function pythonModuleView(module: PythonModule, name: string, as: string): PythonModule {
  const view = emptyModule();
  view.inherited = module.inherited;
  const isClass = module.declarations.get(name)?.kind === "class";
  if (!isClass) {
    copyName(module, view, name, as);
    return view;
  }
  view.unread = module.unread;
  const top = name.split(".")[0];
  const own = (module.byTop.get(top) ?? []).filter((candidate) => candidate === name || candidate.startsWith(`${name}.`));
  for (const candidate of own) copyName(module, view, candidate, as + candidate.slice(name.length));
  const seen = new Set([top]);
  const pending = [own];
  for (let names = pending.pop(); names; names = pending.pop()) {
    for (const base of names.flatMap((candidate) => module.declarations.get(candidate)?.bases ?? [])) {
      if (seen.has(base) || isPublicPythonName(base)) continue;
      seen.add(base);
      const members = module.byTop.get(base) ?? [];
      for (const member of members) copyName(module, view, member, member);
      pending.push(members);
    }
  }
  return view;
}

function copyName(from: PythonModule, to: PythonModule, name: string, as: string): void {
  const declaration = from.declarations.get(name);
  const signature = declaration?.signature;
  if (declaration) to.declarations.set(as, { ...declaration, ...(signature && { signature: { ...signature, name: as } }) });
  const skipped = from.skipped.get(name);
  if (skipped !== undefined) to.skipped.set(as, skipped);
  const accessors = from.accessors.get(name);
  if (accessors) to.accessors.set(as, accessors);
}

export function emptyModule(limit?: string): PythonModule {
  return { declarations: new Map(), skipped: new Map(), accessors: new Map(), unread: "", inherited: new Set(), byTop: new Map(), limit };
}

/** Statements whose body may not run, or runs with other definitions of the same name beside it. */
const CONDITIONAL = new Set([
  "if_statement", "elif_clause", "else_clause", "try_statement", "except_clause", "except_group_clause", "finally_clause",
  "with_statement", "for_statement", "while_statement", "match_statement", "case_clause", "block",
]);
const TARGET_LISTS = new Set(["pattern_list", "tuple_pattern", "list_pattern", "list_splat_pattern"]);
const NOT_PARAMETERS = new Set(["comment", "line_continuation", "keyword_separator", "positional_separator"]);
const SPLATS = new Set(["list_splat_pattern", "dictionary_splat_pattern"]);
const IDENTIFIERS = /[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{M}\p{N}\p{Pc}]*/gu;
/** Between two texts kept as one: the grammar reads no name or header with it. */
const SEPARATOR = "\0";

interface Entry extends PythonDeclaration {
  /** Header text of a function: kept in `skipped` when a later definition replaces it. */
  header?: string;
  members?: Scope;
}

/** The module, or one class body. */
interface Scope {
  /** Qualified name of the class, '' for the module. */
  prefix: string;
  /** Number of classes around the statements. */
  depth: number;
  entries: Map<string, Entry>;
}

interface Statements {
  nodes: Node[];
  scope: Scope;
  conditional: boolean;
  /** The text is already in `unread`, through a statement around it. */
  covered: boolean;
  /** Set for the statements of a module or a block, which Python wants at one indentation: 0, or that of the first one. */
  margin?: number;
  /** The error the grammar put between a class header and its body. */
  before?: Node;
}

interface Definition {
  node: Node;
  decorators: Node[];
  decoratorText: string;
  unreadable: boolean;
}

/** The grammar drops a decorator, as an error, when a comment at a lower indentation separates it from its definition. */
function endsWithDecorator(node: Node | undefined): boolean {
  return node?.type === "ERROR" && node.namedChildren.findLast((child) => child.type !== "comment")?.type === "decorator";
}

/** One pass over the statements of a module and its classes, with an explicit stack: function bodies are never entered. */
class ModuleReader {
  private readonly skipped = new Map<string, string[]>();
  private readonly module = emptyModule();
  private readonly unread: string[] = [];
  private readonly pending: Statements[] = [];

  private root?: Node;

  constructor(private readonly code: string) {}

  read(root: Node): PythonModule {
    const scope: Scope = { prefix: "", depth: 0, entries: new Map() };
    this.root = root;
    const covered = root.type === "ERROR";
    if (covered) this.unread.push(this.code);
    this.pending.push({ nodes: root.namedChildren, scope, conditional: false, covered, margin: 0 });
    for (let statements = this.pending.pop(); statements; statements = this.pending.pop()) this.readStatements(statements);
    if (root.hasError && this.unread.length === 0 && !this.module.hasUnreadHeader) this.unread.push(this.code);
    this.flatten(scope);
    for (const [name, headers] of this.skipped) this.module.skipped.set(name, headers.join(SEPARATOR));
    this.module.unread = this.unread.join(SEPARATOR);
    this.indexByTop();
    return this.module;
  }

  private readStatements(statements: Statements): void {
    let previous = statements.before;
    for (const node of statements.nodes) {
      // The grammar accepts a wrong indentation, Python does not: what such a statement defines is not certain.
      if (this.isMisplaced(node, statements)) this.markUnread(node, statements);
      // Without its decorator, the parameters of a method cannot be compared: `@staticmethod` keeps the first one.
      else this.readStatement(node, statements.scope.depth > 0 && endsWithDecorator(previous) ? { ...statements, conditional: true } : statements);
      if (node.type !== "comment") previous = node;
    }
  }

  private isMisplaced(node: Node, { margin }: Statements): boolean {
    if (margin === undefined) return false;
    const parts = node.type === "decorated_definition" ? node.namedChildren : [node];
    return parts.some((part) => {
      const indentation = part.type === "comment" ? undefined : this.indentationOf(part);
      return indentation !== undefined && indentation !== margin;
    });
  }

  /** The margin of a block: the indentation of its first statement that starts a line. */
  private marginOf(statements: Node[]): number | undefined {
    for (const node of statements) {
      const indentation = node.type === "comment" ? undefined : this.indentationOf(node);
      if (indentation !== undefined) return indentation;
    }
    return undefined;
  }

  /** The indentation of a node, with tabs of 8; undefined when the node does not start a line. */
  private indentationOf(node: Node): number | undefined {
    let start = node.startIndex;
    while (start > 0 && " \t\f\uFEFF".includes(this.code[start - 1])) start--;
    if (start > 0 && (this.code[start - 1] !== "\n" || this.isContinued(start - 1))) return undefined;
    // A form feed or a byte order mark starts the count again.
    const indentation = this.code.slice(start, node.startIndex).split(/[\f\uFEFF]/).at(-1) ?? "";
    let width = 0;
    for (const char of indentation) width = char === "\t" ? (Math.floor(width / 8) + 1) * 8 : width + 1;
    return width;
  }

  /** Whether a backslash joins the line that ends at `newline` to the next one; at the end of a comment it does not. */
  private isContinued(newline: number): boolean {
    const last = this.code[newline - 1] === "\r" ? newline - 2 : newline - 1;
    return this.code[last] === "\\" && this.root?.descendantForIndex(last)?.type !== "comment";
  }

  private readStatement(node: Node, at: Statements): void {
    if (node.type === "ERROR") {
      this.markUnread(node, at);
    } else if (node.type === "function_definition") {
      this.readFunction({ node, decorators: [], decoratorText: "", unreadable: false }, at);
    } else if (node.type === "class_definition") {
      this.readClass({ node, decorators: [], decoratorText: "", unreadable: false }, at);
    } else if (node.type === "decorated_definition") {
      this.readDecorated(node, at);
    } else {
      const covered = at.covered || node.hasError;
      if (node.hasError) this.markUnread(node, at);
      if (node.type === "expression_statement") this.readAssignments(node, at);
      else if (CONDITIONAL.has(node.type)) {
        const nodes = this.branches(node);
        this.pending.push({ ...at, nodes, conditional: true, covered, margin: node.type === "block" ? this.marginOf(nodes) : undefined });
      }
    }
  }

  /** The parts of a compound statement; the body of `if __name__ == "__main__":` is left out, importers never run it. */
  private branches(node: Node): Node[] {
    const children = node.namedChildren;
    if (node.type !== "if_statement") return children;
    const condition = node.childForFieldName("condition");
    if (!condition || !/^\(?\s*__name__\s*==/.test(this.text(condition).slice(0, 64))) return children;
    const body = node.childForFieldName("consequence");
    return children.filter((child) => child.id !== body?.id);
  }

  private readDecorated(node: Node, at: Statements): void {
    const definition = node.childForFieldName("definition");
    if (!definition) {
      this.markUnread(node, at);
      return;
    }
    const children = node.namedChildren;
    const decorators = children.filter((child) => child.type === "decorator")
      .map((child) => child.namedChildren.find((part) => part.type !== "comment") ?? child);
    const read: Definition = {
      node: definition,
      decorators,
      decoratorText: decorators.map((decorator) => this.flatText(decorator)).join("\n"),
      unreadable: children.some((child) => child.id !== definition.id && child.hasError),
    };
    if (definition.type === "class_definition") this.readClass(read, at);
    else this.readFunction(read, at);
  }

  private readClass({ node, decoratorText, unreadable }: Definition, at: Statements): void {
    const nameNode = node.childForFieldName("name");
    const name = nameNode && this.name(nameNode);
    const qualified = name && this.qualify(at.scope, name);
    const depth = at.scope.depth + 1;
    if (!name || !qualified || depth > MAX_NESTED_CLASSES) {
      this.markUnread(node, at);
      return;
    }
    const body = node.childForFieldName("body");
    const headerError = unreadable || hasHeaderError(node, body);
    if (headerError) this.markUnread(node, at);
    const superclasses = node.childForFieldName("superclasses");
    const bases = superclasses ? [...new Set(nfkc(this.text(superclasses)).match(IDENTIFIERS))] : [];
    for (const base of bases) this.module.inherited.add(base);
    const members: Scope = { prefix: qualified, depth, entries: new Map() };
    if (at.conditional) this.skip(qualified, `${decoratorText}\n${this.headerText(node, body)}`);
    else at.scope.entries.set(name, { kind: "class", line: lineOf(node), decorators: decoratorText, bases, members });
    if (!body) return;
    const nodes = body.namedChildren;
    this.pending.push({ nodes, scope: members, conditional: at.conditional, covered: at.covered || headerError, margin: this.marginOf(nodes), before: node.namedChildren.findLast((child) => child.type === "ERROR") });
  }

  private readFunction({ node, decorators, decoratorText, unreadable }: Definition, at: Statements): void {
    const nameNode = node.childForFieldName("name");
    const body = node.childForFieldName("body");
    const header = `${decoratorText}\n${this.headerText(node, body)}`;
    const name = nameNode && this.name(nameNode);
    const qualified = name && this.qualify(at.scope, name);
    // An error in a body may have swallowed the definitions that follow it.
    if (body?.hasError) this.markUnread(body, at);
    if (!name || !qualified) {
      this.markUnread(header, at);
      return;
    }
    const parameters = node.childForFieldName("parameters");
    if (unreadable || !parameters || hasHeaderError(node, body)) {
      this.module.hasUnreadHeader = true;
      // It replaces the earlier definition of the name, which is then not the one callers get.
      if (!at.conditional) {
        this.skipReplaced(at.scope.entries.get(name), qualified);
        at.scope.entries.delete(name);
      }
      this.skip(qualified, header);
      return;
    }
    if (at.conditional) {
      this.skip(qualified, header);
      return;
    }
    const previous = at.scope.entries.get(name);
    const accessor = decorators.some((decorator) => /^(.*)\.(?:setter|getter|deleter)$/s.exec(this.shortText(decorator))?.[1] === name);
    if (previous && accessor) {
      this.module.accessors.set(qualified, (this.module.accessors.get(qualified) ?? new Set()).add(header));
      return;
    }
    this.skipReplaced(previous, qualified);
    at.scope.entries.set(name, { ...this.functionEntry(node, parameters, qualified, decorators, at.scope.depth > 0), decorators: decoratorText, header });
  }

  private functionEntry(node: Node, parameterList: Node, qualified: string, decorators: Node[], isMethod: boolean): Omit<Entry, "decorators"> {
    const listed = parameterList.namedChildren;
    const isStatic = isMethod && decorators.some((decorator) => /(?:^|\.)staticmethod$/.test(this.shortText(decorator)));
    const receiver = receiverOf(listed, isMethod, isStatic);
    const parameters = listed.filter((child) => !NOT_PARAMETERS.has(child.type)).slice(receiver === "dropped" ? 1 : 0)
      .map((child, position) => this.parameter(child, position));
    const returned = node.childForFieldName("return_type");
    const kind = isMethod ? "method" : "function";
    const line = lineOf(node);
    return {
      kind, line, receiver,
      signature: {
        name: qualified, kind, line, parameters,
        isExported: qualified.split(".").every(isPublicPythonName),
        ...(isMethod && { isStatic }),
        returnType: returned ? this.typeText(returned) : "",
        isAsync: this.code.startsWith("async", node.startIndex),
      },
    };
  }

  private parameter(node: Node, position: number): PythonParameter {
    const inner = node.childForFieldName("name") ?? (node.type === "typed_parameter" ? firstCode(node) : node);
    const isRest = SPLATS.has(inner.type);
    const annotation = node.childForFieldName("type");
    return {
      name: nfkc(this.flatText(isRest ? firstCode(inner) : inner)),
      type: annotation ? this.typeText(annotation) : "",
      isOptional: isRest,
      hasDefault: node.childForFieldName("value") !== null,
      isRest,
      position,
    };
  }

  /** `a = b = 1` and `a, b = 1, 2`; `a: int` without a value binds nothing. */
  private readAssignments(statement: Node, at: Statements): void {
    let node: Node | null | undefined = statement.namedChildren.find((child) => child.type === "assignment");
    while (node?.type === "assignment") {
      const target = node.childForFieldName("left");
      const value = node.childForFieldName("right");
      if (target && value) {
        for (const part of TARGET_LISTS.has(target.type) ? target.namedChildren : [target]) {
          if (part.type === "identifier") this.bindVariable(part, at);
        }
      }
      node = value;
    }
  }

  private bindVariable(node: Node, { scope, conditional, covered }: Statements): void {
    const name = this.name(node);
    const qualified = name && this.qualify(scope, name);
    if (!name || !qualified) {
      this.markUnread(node, { covered });
      return;
    }
    const previous = scope.entries.get(name);
    if (conditional || (previous && previous.kind !== "variable")) this.skip(qualified, ASSIGNED);
    else if (!previous) scope.entries.set(name, { kind: "variable", line: lineOf(node), decorators: "" });
  }

  /** A change in a definition that a later one replaces is still a change: an accessor only adds to it. */
  private skipReplaced(replaced: Entry | undefined, qualified: string): void {
    if (replaced?.header !== undefined) this.skip(qualified, replaced.header);
  }

  private skip(qualified: string, header: string): void {
    const headers = this.skipped.get(qualified);
    if (headers) headers.push(header);
    else this.skipped.set(qualified, [header]);
  }

  private markUnread(code: Node | string, { covered }: Pick<Statements, "covered">): void {
    if (!covered) this.unread.push(typeof code === "string" ? code : this.text(code));
  }

  /** The name as Python compares it, undefined past the limit. */
  private name(node: Node): string | undefined {
    return node.endIndex - node.startIndex > MAX_NAME_CHARS ? undefined : nfkc(this.text(node));
  }

  private qualify({ prefix }: Scope, name: string): string | undefined {
    const length = prefix.length + name.length + 1;
    if (length > MAX_NAME_CHARS) return undefined;
    return prefix ? `${prefix}.${name}` : name;
  }

  private text(node: Node): string {
    return this.code.slice(node.startIndex, node.endIndex);
  }

  /** Text of a decorator that may be a plain dotted name; '' for a longer one. */
  private shortText(node: Node): string {
    return node.endIndex - node.startIndex > 2 * MAX_NAME_CHARS ? "" : nfkc(this.text(node));
  }

  private flatText(node: Node): string {
    return collapse(this.text(node));
  }

  /** `"Box"` and `Box` are the same annotation. */
  private typeText(node: Node): string {
    return this.flatText(node).replace(/^(["'])([^"'\\]*)\1$/, "$2");
  }

  private headerText(node: Node, body: Node | null): string {
    return collapse(this.code.slice(node.startIndex, body?.startIndex ?? node.endIndex));
  }

  /** Recursive: classes nest at most `MAX_NESTED_CLASSES` deep. */
  private flatten({ prefix, entries }: Scope): void {
    for (const [name, { members, header: _header, ...declaration }] of entries) {
      this.module.declarations.set(prefix ? `${prefix}.${name}` : name, declaration);
      if (members) this.flatten(members);
    }
  }

  private indexByTop(): void {
    const { declarations, skipped, accessors, byTop } = this.module;
    for (const name of new Set([...declarations.keys(), ...skipped.keys(), ...accessors.keys()])) {
      const top = name.split(".", 1)[0];
      const names = byTop.get(top);
      if (names) names.push(name);
      else byTop.set(top, [name]);
    }
  }
}

function receiverOf(listed: Node[], isMethod: boolean, isStatic: boolean): PythonDeclaration["receiver"] {
  if (!isMethod) return undefined;
  if (isStatic) return "static";
  const first = listed.find((child) => child.type !== "comment" && child.type !== "line_continuation");
  const isPlainName = first?.type === "identifier" || (first?.type === "typed_parameter" && firstCode(first).type === "identifier");
  return isPlainName ? "dropped" : "none";
}

function firstCode(node: Node): Node {
  return node.namedChildren.find((child) => child.type !== "comment" && child.type !== "line_continuation") ?? node;
}

/** Whether something before the body of a definition could not be read. */
function hasHeaderError(node: Node, body: Node | null): boolean {
  return node.hasError && node.children.some((child) => child.id !== body?.id && (child.hasError || child.isMissing));
}

const lineOf = (node: Node): number => node.startPosition.row + 1;

const collapse = (text: string): string => text.replaceAll(/\s+/g, " ").trim();
