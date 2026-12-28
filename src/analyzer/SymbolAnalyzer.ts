import {
  Node,
  Project,
  SourceFile,
  SyntaxKind,
  type CallExpression,
  type ClassDeclaration,
  type VariableStatement,
  type ts,
} from "ts-morph";
import { FileReader } from "./FileReader";
import { ISymbolAnalyzer, SpiderError, SpiderErrorCode, SymbolDependency, SymbolInfo } from "./types";
import { defaultExportNameOf, isComponentFactory } from "./utils/declarations";
import { analyzeReactIdentity } from "./ReactIdentity";
import { isSfcFile, langOf, parseSfc, scriptKindOf, type ScriptLang } from "./sfc/sfcBlocks";
import { analyzeSvelteMarkup, type SvelteMarkupUsage } from "./sfc/svelteMarkup";
import { analyzeVueTemplate, type VueTemplateAnalysis } from "./sfc/vueTemplate";
import { endLineOf, startLineOf } from "./utils/lineNumbers";
import { bracketDepth } from "./utils/bracketDepth";
import { descendantsOfKind } from "./utils/descendants";

/** A symbol referenced from a declaration, with the line where it is used */
type UsedSymbol = {
  symbolId: string;
  filePath: string;
  isTypeOnly: boolean;
  line?: number;
  relation?: NonNullable<SymbolDependency["relation"]>;
};

/** Files whose JSX ts-morph parses, as the call graph does (`.js` keeps the TypeScript grammar there). */
const JSX_FILE = /\.[jt]sx$/i;
const VUE_FILE = /\.vue$/i;
const SVELTE_FILE = /\.svelte$/i;
// The TypeScript program drops a file of unknown extension (no checker, so no exports): an SFC script view is
// analyzed under `<file>.vue.sfc.<lang>`, and every path read back from ts-morph is the SFC's own.
const SFC_ANALYZED_PATH = /(\.(?:vue|svelte))\.sfc\.[jt]sx?$/i;
const SFC_SUFFIX: Record<ScriptLang, string> = { ts: ".sfc.ts", tsx: ".sfc.tsx", js: ".sfc.js", jsx: ".sfc.jsx" };

/** The path of the analyzed file: an SFC's own path, not the name it is analyzed under. */
function filePathOf(sourceFile: SourceFile): string {
  return sourceFile.getFilePath().replace(SFC_ANALYZED_PATH, "$1");
}
/** Identifiers that can name a component wrapper: `memo`, `forwardRef`, `lazy`, or the `React` of `React.memo`. */
const FACTORY_IDENTIFIER = /^(?:memo|forwardRef|lazy|React)$/;

/** `memo(...)`, `forwardRef(...)` or `lazy(...)`: a component value, not a plain variable. */
function isFactoryCall(node: Node | undefined): boolean {
  return Node.isCallExpression(node) && isComponentFactory(node.getExpression().getText());
}

/**
 * Whether `identifier` (or the namespace in `ns.Name`) is passed, not called, there: an argument (`register(save)`,
 * `new Worker(run)`) or, in a JSX file, a tag name (`<Card />`, `<UI.Card />`) or an attribute value (`onClick={save}`).
 */
function isRuntimeReference(identifier: Node, jsx: boolean): boolean {
  let node: Node = identifier;
  let parent = node.getParent();
  while (Node.isPropertyAccessExpression(parent) && parent.getExpression() === node) {
    node = parent;
    parent = node.getParent();
  }
  if ((Node.isCallExpression(parent) || Node.isNewExpression(parent)) && parent.getArguments().includes(node)) return true;
  if (!jsx) return false;
  if (Node.isJsxOpeningElement(parent) || Node.isJsxSelfClosingElement(parent) || Node.isJsxClosingElement(parent)) {
    return parent.getTagNameNode() === node;
  }
  return Node.isJsxExpression(parent) && Node.isJsxAttribute(parent.getParent());
}

/** Names a binding declares: `a`, `{ a, b: c }`, `[a, ...rest]`. */
function boundNames(name: Node | undefined): string[] {
  if (!name) return [];
  if (Node.isIdentifier(name)) return [name.getText()];
  return descendantsOfKind(name, SyntaxKind.BindingElement).map((element) => element.getNameNode())
    .flatMap((nameNode) => (Node.isIdentifier(nameNode) ? [nameNode.getText()] : []));
}

/** Names one statement of a block declares: `const a`, `let { b }`, `function c`, `class D`. */
function statementNames(statement: Node): string[] {
  const list = Node.isVariableStatement(statement) ? statement.getDeclarationList() : statement;
  if (Node.isVariableDeclarationList(list)) return list.getDeclarations().flatMap((decl) => boundNames(decl.getNameNode()));
  if (Node.isFunctionDeclaration(statement) || Node.isClassDeclaration(statement)) return [statement.getName() ?? ""];
  return [];
}

/** Names a block or function declares for its own scope: variables, functions, classes, parameters, catch. */
function scopeNames(scope: Node): string[] {
  if (Node.isFunctionLikeDeclaration(scope)) return scope.getParameters().flatMap((param) => boundNames(param.getNameNode()));
  if (Node.isCatchClause(scope)) return boundNames(scope.getVariableDeclaration()?.getNameNode());
  const isBlock = Node.isBlock(scope) || Node.isForOfStatement(scope) || Node.isForInStatement(scope) || Node.isForStatement(scope);
  return isBlock ? (scope.getChildSyntaxList()?.getChildren() ?? scope.getChildren()).flatMap(statementNames) : [];
}

/** Whether a declaration inside the top-level one (a parameter, a local) binds `name` where `identifier` is. */
function isShadowed(identifier: Node, name: string): boolean {
  for (let scope = identifier.getParent(); scope && !Node.isSourceFile(scope); scope = scope.getParent()) {
    // The top-level declaration's own parameters shadow too; its own name is not one of its scope names.
    if (scopeNames(scope).includes(name)) return true;
    if (Node.isSourceFile(scope.getParent())) return false;
  }
  return false;
}

/** Memo of one declaration's call walk: each node climbs once, each class lists its methods once. */
interface ThisScopes {
  owners: Map<Node, Node | undefined>;
  methods: Map<Node, Set<string>>;
}

/** A scope that binds `this`; arrow functions keep the outer one. */
function bindsThis(node: Node): boolean {
  return Node.isClassDeclaration(node)
    || Node.isClassExpression(node)
    || Node.isFunctionDeclaration(node)
    || Node.isFunctionExpression(node)
    || Node.isObjectLiteralExpression(node);
}

/**
 * The nearest ancestor of `node` that binds `this`. Every node passed on the way
 * is memoized, so N calls in an expression N deep cost O(N), not O(N²) climbs.
 */
function thisOwner(node: Node, scopes: ThisScopes): Node | undefined {
  const passed: Node[] = [];
  let owner: Node | undefined;
  for (let current = node.getParent(); current; current = current.getParent()) {
    if (scopes.owners.has(current)) {
      owner = scopes.owners.get(current);
      break;
    }
    if (bindsThis(current)) {
      owner = current;
      break;
    }
    passed.push(current);
  }
  for (const visited of passed) scopes.owners.set(visited, owner);
  return owner;
}

/** The method names of a class, listed once per walk: `getMethod(name)` scans every member per call. */
function classMethodNames(owner: ClassDeclaration, scopes: ThisScopes): Set<string> {
  let names = scopes.methods.get(owner);
  if (!names) {
    names = new Set(owner.getMethods().map((method) => method.getName()));
    scopes.methods.set(owner, names);
  }
  return names;
}

/** `<main />`, `<my-element />`: a lowercase tag name is an intrinsic element, as in React. */
function isIntrinsicTag(identifier: Node): boolean {
  const parent = identifier.getParent();
  const isTag = Node.isJsxOpeningElement(parent) || Node.isJsxSelfClosingElement(parent) || Node.isJsxClosingElement(parent);
  return isTag && /^[a-z]/.test(identifier.getText());
}

/**
 * Whether `identifier` names the wrapper of `const Card = memo(...)` or `export default memo(Card)`: the
 * component is what it wraps, so the wrapper is no dependency of it.
 */
function isFactoryCallee(identifier: Node): boolean {
  const parent = identifier.getParent();
  const callee = Node.isPropertyAccessExpression(parent) && parent.getExpression() === identifier ? parent : identifier;
  const call = callee.getParent();
  if (!Node.isCallExpression(call) || call.getExpression() !== callee || !isFactoryCall(call)) return false;
  const owner = call.getParent();
  return Node.isVariableDeclaration(owner) || Node.isExportAssignment(owner);
}

/** Top-level names a local reference can name: `register(save)`, `<Row />`, `render={Row}` (imports excluded). */
function localReferenceNames(declarations: Array<{ getName(): string | undefined }>, imports: Map<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const decl of declarations) {
    const name = decl.getName();
    if (name && !imports.has(name)) names.add(name);
  }
  return names;
}

/** Adds `dependency` unless the same target is already recorded with the same relation. */
function addUnique(dependencies: UsedSymbol[], dependency: UsedSymbol): void {
  if (!dependencies.some((d) => d.symbolId === dependency.symbolId && d.relation === dependency.relation)) dependencies.push(dependency);
}

/** A use of a top-level declaration of `filePath`: REFERENCES unless it is a call (a Vue template's `save()`). */
function localUse(filePath: string, name: string, line: number, called = false): UsedSymbol {
  return { symbolId: `${filePath}:${name}`, filePath, isTypeOnly: false, line, ...(!called && { relation: "REFERENCES" as const }) };
}

/** A JSX tag or attribute value naming a top-level declaration of this file: one REFERENCES dependency per target. */
function addLocalReference(identifier: Node, name: string, dependencies: UsedSymbol[]): void {
  // `<Ext.Card />` references whatever `Ext` holds, not a declaration of this file.
  if (Node.isPropertyAccessExpression(identifier.getParent())) return;
  const jsx = JSX_FILE.test(identifier.getSourceFile().getFilePath());
  if (!isRuntimeReference(identifier, jsx) || (jsx && isIntrinsicTag(identifier)) || isShadowed(identifier, name)) return;
  addUnique(dependencies, localUse(filePathOf(identifier.getSourceFile()), name, startLineOf(identifier)));
}

/** `import('./m')` written as the body of `lazy(() => import('./m'))`: the component is loaded, not called. */
function isLazyImport(importCall: Node): boolean {
  const loader = importCall.getParent();
  const lazy = Node.isArrowFunction(loader) ? loader.getParent() : undefined;
  return Node.isCallExpression(lazy) && /^(?:React\.)?lazy$/.test(lazy.getExpression().getText());
}

/** React `lazy`, Vue `defineAsyncComponent`, loadable-components `loadable`: a one-argument loader reads `default`. */
const DEFAULT_LOADER = /^(?:(?:React\.)?lazy|defineAsyncComponent|loadable)$/;

/**
 * Exports read from an `import()` neither destructured nor bound: `(await import("./m")).run` reads `run`, as
 * `require("./m").run` does; a side-effect import (`import("./m");`, `await import("./m");`) or the loader
 * `() => import("./m")` of a one-argument `lazy`, `defineAsyncComponent` or `loadable` reads `default` (none listed);
 * a module object that leaves the call (returned, passed on, stored) may be read for any export: `*`.
 */
function unboundImportReads(importCall: Node): string[] {
  const parent = importCall.getParent();
  const outer = Node.isAwaitExpression(parent) ? parent.getParent() : parent;
  if (Node.isExpressionStatement(outer)) return [];
  const read = outer !== parent && Node.isParenthesizedExpression(outer) ? outer.getParent() : undefined;
  if (Node.isPropertyAccessExpression(read)) return [read.getName()];
  const loader = Node.isArrowFunction(parent) ? parent.getParent() : undefined;
  const defaultLoader = Node.isCallExpression(loader) && loader.getArguments().length === 1 && DEFAULT_LOADER.test(loader.getExpression().getText());
  return defaultLoader ? [] : ["*"];
}

/**
 * Unwrap `(x)`, `x as T`, `<T>x`, `x satisfies T` and `x!` around an initializer.
 * Call expressions stay wrapped: `wrap(() => 1)` returns whatever `wrap` returns.
 */
function unwrapInitializer(node: Node | undefined): Node | undefined {
  while (
    Node.isParenthesizedExpression(node) ||
    Node.isAsExpression(node) ||
    Node.isTypeAssertion(node) ||
    Node.isSatisfiesExpression(node) ||
    Node.isNonNullExpression(node)
  ) {
    node = node.getExpression();
  }
  return node;
}

/**
 * Category of a declaration node. The single TS kind→category mapping: MCP tools
 * and the dead-code scan reuse `symbol.category` instead of re-deriving it.
 */
function getCategory(
  node: Node,
): "function" | "class" | "variable" | "interface" | "type" | "other" {
  if (Node.isVariableDeclaration(node) || Node.isPropertyDeclaration(node)) {
    // The kind name never says whether the value is a function: look at it.
    // ponytail: syntactic only, `wrap(() => 1)` stays variable (React `memo`/`forwardRef`/`lazy` excepted); type-based detection if needed
    const value = unwrapInitializer(node.getInitializer());
    return Node.isArrowFunction(value) || Node.isFunctionExpression(value) || isFactoryCall(value)
      ? "function"
      : "variable";
  }
  switch (node.getKindName()) {
    case "FunctionDeclaration":
    case "ArrowFunction":
    case "MethodDeclaration":
    case "GetAccessor":
    case "SetAccessor":
      return "function";
    case "ClassDeclaration":
      return "class";
    case "InterfaceDeclaration":
      return "interface";
    case "TypeAliasDeclaration":
    case "EnumDeclaration": // same category as Rust enums
      return "type";
    default:
      return "other";
  }
}

import { getLogger } from "../shared/logger";

const log = getLogger("SymbolAnalyzer");

/** Configuration for SymbolAnalyzer memory management */
export interface SymbolAnalyzerOptions {
  /** Maximum number of source files to keep in memory (default: 100) */
  maxFiles?: number;
  /** Maximum characters parsed before the project is reset (default: 4,000,000): a few large files hold as much as many small ones. */
  maxChars?: number;
}

/**
 * Exported names of a file whose declaration is in that file. Imports are not resolved (see createProject),
 * but `getExportedDeclarations()` can still reach another loaded file through an ambient `declare module`
 * or a global script, so it would list them only if those files were analyzed before (#541).
 * A symbol belongs to the file that declares it; re-exports are followed by `reExports.ts`.
 */
function localExportedDeclarations(sourceFile: SourceFile): Map<string, Node[]> {
  const local = new Map<string, Node[]>();
  for (const [name, declarations] of sourceFile.getExportedDeclarations()) {
    const own = declarations.filter((decl) => decl.getSourceFile() === sourceFile && !isForeignAlias(decl, sourceFile));
    if (own.length > 0) local.set(name, own);
  }
  // A default export with a declared name is listed under it, as the call graph and its importers name it.
  const declared = defaultExportNameOf(sourceFile.compilerNode);
  if (declared && local.delete("default") && !local.has(declared)) {
    const decl = sourceFile.getFunction(declared) ?? sourceFile.getClass(declared) ?? sourceFile.getVariableDeclaration(declared);
    if (decl) local.set(declared, [decl]);
  }
  return local;
}

/** Name the default export is listed under: its declared name, or `default` when it has none. */
function defaultExportListedName(sourceFile: SourceFile): string {
  return defaultExportNameOf(sourceFile.compilerNode) ?? "default";
}

/**
 * `import y = require()` or `import A = Ns.B` with `Ns` taken from another file: a re-export, whose target
 * ts-morph could reach through an ambient module or a global script once that file is loaded. `import A = N.B` of a namespace declared in the file stays local.
 */
function isForeignAlias(decl: Node, sourceFile: SourceFile): boolean {
  if (!Node.isImportEqualsDeclaration(decl)) return false;
  let root: Node = decl.getModuleReference();
  while (Node.isQualifiedName(root)) root = root.getLeft();
  if (!Node.isIdentifier(root)) return true;
  const rootDeclarations = root.getSymbol()?.getDeclarations() ?? [];
  return !rootDeclarations.some(
    (rootDecl) => rootDecl.getSourceFile() === sourceFile && !Node.isImportEqualsDeclaration(rootDecl) && !isImportBinding(rootDecl),
  );
}

function isImportBinding(node: Node): boolean {
  return Node.isImportSpecifier(node) || Node.isImportClause(node) || Node.isNamespaceImport(node);
}

export class SymbolAnalyzer implements ISymbolAnalyzer {
  private project: Project;
  private readonly maxFiles: number;
  private fileCount = 0;
  private readonly maxChars: number;
  private charCount = 0;
  private readonly fileReader: FileReader;
  /** Bounds the external `<template src>` files a Vue template analysis reads. */
  private readonly rootDir?: string;

  constructor(_rootDir?: string, options: SymbolAnalyzerOptions = {}) {
    this.rootDir = _rootDir;
    this.maxFiles = options.maxFiles ?? 100;
    this.maxChars = options.maxChars ?? 4_000_000;
    this.project = this.createProject();
    this.fileReader = new FileReader();
  }

  /**
   * Create a new ts-morph Project instance
   */
  private createProject(): Project {
    // Don't pass tsConfigFilePath to avoid ts-morph trying to read files
    // Even with useInMemoryFileSystem, ts-morph still tries to read the tsconfig
    // We'll work without tsconfig for now - symbol extraction doesn't strictly need it
    return new Project({
      skipAddingFilesFromTsConfig: true,
      useInMemoryFileSystem: true,
      compilerOptions: {
        // Provide basic compiler options instead of reading from tsconfig
        target: 99, // ESNext
        module: 99, // ESNext
        allowJs: true,
        // No @typescript/lib-* package can exist in the in-memory file system.
        libReplacement: false,
        // Nor any @types package: no automatic type reference to look for.
        types: [],
        // A file's own exports need no standard library, and every new file rebuilds the program:
        // loading lib.*.d.ts each time made the dead-code scan 2.6x slower (#664).
        noLib: true,
      },
      // Symbols keep the file's own declarations only (#541): resolving imports would only cost time.
      resolutionHost: () => ({ resolveModuleNames: (moduleNames) => moduleNames.map(() => undefined) }),
    });
  }

  /**
   * Reset the project after maxFiles parses or maxChars parsed characters to prevent memory bloat
   */
  private maybeResetProject(): void {
    if (this.fileCount >= this.maxFiles || this.charCount >= this.maxChars) {
      log.debug(
        `Resetting ts-morph project (${this.fileCount} parses, ${this.charCount} characters since last reset)`,
      );
      this.reset();
    }
  }

  /**
   * Get the number of source files parsed since the last reset
   */
  public getFileCount(): number {
    return this.fileCount;
  }

  /**
   * Force reset the project to free memory
   */
  public reset(): void {
    log.debug("Forcing ts-morph project reset");
    this.project = this.createProject();
    this.fileCount = 0;
    this.charCount = 0;
  }

  /**
   * Analyze a file to extract exported symbols and their dependencies
   * Internal method that works with file content directly
   */
  public analyzeFileContent(
    filePath: string,
    content: string,
  ): {
    symbols: SymbolInfo[];
    dependencies: SymbolDependency[];
  } {
    this.maybeResetProject();
    try {
      return this.analyzeParsedContent(filePath, content);
    } catch (error) {
      // Nesting that is not made of brackets (`!!!…`, `a=b=…`) passes `refuseTooDeep`: refuse it the same way.
      if (error instanceof Error && error.message.includes("call stack size")) throw tooDeepError();
      throw error;
    }
  }

  private analyzeParsedContent(
    filePath: string,
    content: string,
  ): {
    symbols: SymbolInfo[];
    dependencies: SymbolDependency[];
  } {
    const sourceFile = this.getOrCreateSourceFile(filePath, content);

    const symbols: SymbolInfo[] = [];
    const dependencies: SymbolDependency[] = [];

    // Extract all symbols (exported and non-exported)
    const exportedNames = this.extractExportedSymbols(
      sourceFile,
      filePath,
      symbols,
    );
    this.extractNonExportedSymbols(
      sourceFile,
      filePath,
      exportedNames,
      symbols,
    );

    // Build dependencies
    this.buildDependencies(sourceFile, dependencies, content);

    this.attachReactIdentity(symbols, filePath, content);

    return { symbols, dependencies };
  }

  /**
   * Get or create source file in the project. A reparse counts like a new file:
   * ts-morph keeps wrapper nodes of the previous tree in its node cache, freed
   * only with the project, so a workspace under maxFiles files re-analyzed again
   * and again would otherwise grow without bound.
   */
  private getOrCreateSourceFile(filePath: string, content: string): SourceFile {
    this.fileCount++;
    this.charCount += content.length;
    return this.upsertSourceFile(filePath, content);
  }

  /** A Vue/Svelte SFC is read through its same-length script view, so symbol lines are those of the SFC. */
  private upsertSourceFile(filePath: string, content: string): SourceFile {
    refuseTooDeep(content);
    if (!isSfcFile(filePath)) {
      const sourceFile = this.project.getSourceFile(filePath);
      if (!sourceFile) return this.project.createSourceFile(filePath, content);
      sourceFile.replaceWithText(content);
      return sourceFile;
    }
    const sfc = parseSfc(filePath, content);
    const lang = langOf(sfc.scripts);
    const analyzedPath = filePath + SFC_SUFFIX[lang];
    // A `lang` change renames the analyzed file: the previous name is dropped.
    for (const other of Object.values(SFC_SUFFIX)) {
      const stale = other === SFC_SUFFIX[lang] ? undefined : this.project.getSourceFile(filePath + other);
      if (stale) this.project.removeSourceFile(stale);
    }
    const sourceFile = this.project.getSourceFile(analyzedPath);
    if (!sourceFile) return this.project.createSourceFile(analyzedPath, sfc.scriptView, { scriptKind: scriptKindOf(sfc.scripts) });
    sourceFile.replaceWithText(sfc.scriptView);
    return sourceFile;
  }

  /**
   * Extract exported symbols and return their names
   */
  private extractExportedSymbols(
    sourceFile: SourceFile,
    filePath: string,
    symbols: SymbolInfo[],
  ): Set<string> {
    const exportedDeclarations = localExportedDeclarations(sourceFile);
    const exportedNames = new Set<string>(exportedDeclarations.keys());
    const defaultName = defaultExportListedName(sourceFile);

    for (const [name, declarations] of exportedDeclarations) {
      // Use only the first declaration per name to avoid duplicates
      // (function overloads, merged interfaces return multiple declarations)
      const decl = declarations[0];
      if (!decl) continue;

      this.addSymbol(symbols, name, decl, filePath, true, name === defaultName);

      if (
        decl.getKindName() === "ClassDeclaration" &&
        Node.isClassDeclaration(decl)
      ) {
        this.extractClassMembers(decl, filePath, symbols);
      }
    }

    return exportedNames;
  }

  /**
   * Extract non-exported top-level symbols
   */
  private extractNonExportedSymbols(
    sourceFile: SourceFile,
    filePath: string,
    exportedNames: Set<string>,
    symbols: SymbolInfo[],
  ): void {
    const statements = sourceFile.getStatements();

    for (const statement of statements) {
      if (Node.isVariableStatement(statement)) {
        this.extractVariableDeclarations(
          statement,
          filePath,
          exportedNames,
          symbols,
        );
      } else {
        this.extractOtherDeclarations(
          statement,
          filePath,
          exportedNames,
          symbols,
        );
      }
    }
  }

  /**
   * Extract variable declarations from a variable statement
   */
  private extractVariableDeclarations(
    statement: VariableStatement,
    filePath: string,
    exportedNames: Set<string>,
    symbols: SymbolInfo[],
  ): void {
    const declarations = statement.getDeclarations();
    for (const varDecl of declarations) {
      const varName = varDecl.getName();
      if (!exportedNames.has(varName)) {
        this.addSymbol(symbols, varName, varDecl, filePath, false);
      }
    }
  }

  /**
   * Extract non-variable declarations (class, function, interface, type, enum)
   */
  private extractOtherDeclarations(
    statement: Node,
    filePath: string,
    exportedNames: Set<string>,
    symbols: SymbolInfo[],
  ): void {
    const name = this.getDeclarationName(statement);
    if (!name || exportedNames.has(name)) {
      return;
    }

    this.addSymbol(symbols, name, statement, filePath, false);

    if (Node.isClassDeclaration(statement)) {
      this.extractClassMembers(statement, filePath, symbols);
    }
  }

  /**
   * Name of a class, function, interface, type alias or enum declaration
   */
  private getDeclarationName(statement: Node): string | undefined {
    if (
      Node.isClassDeclaration(statement) ||
      Node.isFunctionDeclaration(statement) ||
      Node.isInterfaceDeclaration(statement) ||
      Node.isTypeAliasDeclaration(statement) ||
      Node.isEnumDeclaration(statement)
    ) {
      return statement.getName();
    }
    return undefined;
  }

  /**
   * Add a symbol to the symbols array
   */
  private addSymbol(
    symbols: SymbolInfo[],
    name: string,
    node: Node,
    filePath: string,
    isExported: boolean,
    isDefaultExport = false,
  ): void {
    symbols.push({
      name,
      kind: node.getKindName(),
      line: startLineOf(node),
      endLine: endLineOf(node),
      isExported,
      id: `${filePath}:${name}`,
      category: getCategory(node),
      ...(isDefaultExport && { isDefaultExport }),
    });
  }

  /**
   * Build dependencies from source file
   */
  private buildDependencies(
    sourceFile: SourceFile,
    dependencies: SymbolDependency[],
    content: string,
  ): void {
    const importMap = this.buildImportMap(sourceFile);
    const symbolUsage = this.findSymbolUsage(sourceFile, importMap, content);

    for (const [symbolId, usedSymbols] of Object.entries(symbolUsage)) {
      for (const usedSymbol of usedSymbols) {
        dependencies.push({
          sourceSymbolId: symbolId,
          targetSymbolId: usedSymbol.symbolId,
          targetFilePath: usedSymbol.filePath,
          line: usedSymbol.line,
          isTypeOnly: usedSymbol.isTypeOnly,
          ...(usedSymbol.relation && { relation: usedSymbol.relation }),
        });
      }
    }
  }

  /**
   * Build a dependency graph between exported symbols in the same file.
   * This is used to avoid reporting exported types/helpers as "unused" when
   * they are part of the public API surface (e.g. referenced in the signature
   * of an exported function) or used by another exported symbol.
   *
   * Note: This is a syntactic scan (identifier matching), not a full type-check,
   * but it's sufficient to capture the common "exported type used in exported signature"
   * and "exported helper used by exported function" cases.
   */
  public getInternalExportDependencyGraph(
    filePath: string,
    content: string,
  ): Map<string, Set<string>> {
    this.maybeResetProject();

    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const exportedDeclarations = localExportedDeclarations(sourceFile);
    const exportedNames = new Set<string>(exportedDeclarations.keys());

    const graph = new Map<string, Set<string>>();

    for (const [exportName, declarations] of exportedDeclarations) {
      const sourceId = `${filePath}:${exportName}`;
      const deps = this.getOrCreateDependencySet(graph, sourceId);

      this.collectExportDependencies(
        declarations,
        exportName,
        exportedNames,
        filePath,
        deps,
      );
    }

    return graph;
  }

  /**
   * Get or create a dependency set for a source ID
   */
  private getOrCreateDependencySet(
    graph: Map<string, Set<string>>,
    sourceId: string,
  ): Set<string> {
    let deps = graph.get(sourceId);
    if (!deps) {
      deps = new Set<string>();
      graph.set(sourceId, deps);
    }
    return deps;
  }

  /**
   * Collect dependencies from declarations for an exported symbol
   */
  private collectExportDependencies(
    declarations: Node[],
    exportName: string,
    exportedNames: Set<string>,
    filePath: string,
    deps: Set<string>,
  ): void {
    for (const decl of declarations) {
      const identifiers = descendantsOfKind(decl, SyntaxKind.Identifier);

      for (const identifier of identifiers) {
        const usedName = identifier.getText();

        if (this.isValidDependency(usedName, exportName, exportedNames)) {
          deps.add(`${filePath}:${usedName}`);
        }
      }
    }
  }

  /**
   * Check if a used name is a valid dependency (exported and not self-referencing)
   */
  private isValidDependency(
    usedName: string,
    exportName: string,
    exportedNames: Set<string>,
  ): boolean {
    return exportedNames.has(usedName) && usedName !== exportName;
  }

  /**
   * Build a map of all imports in the file
   * Maps local name -> { originalName, modulePath, isType }
   */
  private buildImportMap(sourceFile: SourceFile): Map<
    string,
    {
      originalName: string;
      modulePath: string;
      isType: boolean;
    }
  > {
    const importMap = new Map<
      string,
      {
        originalName: string;
        modulePath: string;
        isType: boolean;
      }
    >();

    // Process import declarations
    const importDeclarations = sourceFile.getImportDeclarations();

    for (const importDecl of importDeclarations) {
      const moduleSpecifier = importDecl.getModuleSpecifierValue();
      const isTypeOnly = importDecl.isTypeOnly();

      // Handle default imports: import Foo from './foo'
      const defaultImport = importDecl.getDefaultImport();
      if (defaultImport) {
        const localName = defaultImport.getText();
        importMap.set(localName, {
          originalName: "default",
          modulePath: moduleSpecifier,
          isType: isTypeOnly,
        });
      }

      // Handle named imports: import { foo, bar as baz } from './module'
      const namedImports = importDecl.getNamedImports();
      for (const namedImport of namedImports) {
        // For 'bar as baz':
        // - getNameNode().getText() returns 'bar' (original name from module)
        // - getAliasNode().getText() returns 'baz' (local name in this file)
        // For 'foo' (no alias):
        // - getNameNode().getText() returns 'foo'
        // - getAliasNode() returns undefined

        const originalName = namedImport.getNameNode().getText(); // Original exported name
        const aliasNode = namedImport.getAliasNode();
        const localName = aliasNode ? aliasNode.getText() : originalName; // Local name used in code

        importMap.set(localName, {
          originalName,
          modulePath: moduleSpecifier,
          isType: isTypeOnly || namedImport.isTypeOnly(),
        });
      }

      // Handle namespace imports: import * as Utils from './utils'
      const namespaceImport = importDecl.getNamespaceImport();
      if (namespaceImport) {
        const localName = namespaceImport.getText();
        importMap.set(localName, {
          originalName: "*",
          modulePath: moduleSpecifier,
          isType: isTypeOnly,
        });
      }
    }

    return importMap;
  }

  /**
   * Extract intra-file function/method calls from a declaration
   * Detects calls like: fibonacci() calling fibonacci(), isEven() calling isOdd()
   */
  private extractIntraFileCalls(
    node: Node,
    sourceFile: SourceFile,
    functionNames: Set<string>,
  ): Array<UsedSymbol> {
    const calls: Array<UsedSymbol> = [];
    const filePath = filePathOf(sourceFile);

    // Find all CallExpression nodes in this declaration
    const callExpressions = descendantsOfKind(node, SyntaxKind.CallExpression);
    const scopes: ThisScopes = { owners: new Map(), methods: new Map() };

    for (const callExpr of callExpressions) {
      this.processCallExpression(callExpr, functionNames, filePath, calls, scopes);
    }

    return calls;
  }

  /**
   * Collect the top-level function names of a source file. Class methods are
   * left out: a bare call can only reach a function in scope, never a method.
   */
  private collectFunctionNames(sourceFile: SourceFile): Set<string> {
    const functionNames = new Set<string>();
    for (const func of sourceFile.getFunctions()) {
      const name = func.getName();
      if (name) functionNames.add(name);
    }
    return functionNames;
  }

  /**
   * Process a single call expression and add matching calls to the array
   */
  private processCallExpression(
    callExpr: Node,
    functionNames: Set<string>,
    filePath: string,
    calls: Array<UsedSymbol>,
    scopes: ThisScopes
  ): void {
    if (!Node.isCallExpression(callExpr)) return;

    const expression = callExpr.getExpression();

    // Simple case: direct function call like fibonacci()
    if (Node.isIdentifier(expression)) {
      this.addDirectFunctionCall(expression, functionNames, filePath, calls);
      return;
    }

    // Property access: obj.method()
    if (Node.isPropertyAccessExpression(expression)) {
      this.addPropertyAccessCall(expression, filePath, calls, scopes);
    }
  }

  /**
   * Add a direct function call (e.g., fibonacci())
   */
  private addDirectFunctionCall(
    expression: Node,
    functionNames: Set<string>,
    filePath: string,
    calls: Array<UsedSymbol>
  ): void {
    const calledName = expression.getText();
    if (functionNames.has(calledName)) {
      calls.push({
        symbolId: `${filePath}:${calledName}`,
        filePath,
        isTypeOnly: false,
        line: startLineOf(expression),
      });
    }
  }

  /**
   * Add a `this.method()` call to a method of the enclosing class.
   *
   * Only `this` is known to point into this file. `obj.method()` targets whatever
   * `obj` is, and resolving it by name alone turned `spider.scan()` inside a
   * local `function scan` into a self-call, reported as a dependency cycle.
   */
  private addPropertyAccessCall(
    expression: Node,
    filePath: string,
    calls: Array<UsedSymbol>,
    scopes: ThisScopes
  ): void {
    if (!Node.isPropertyAccessExpression(expression) || !Node.isThisExpression(expression.getExpression())) return;
    const owner = thisOwner(expression, scopes);
    if (!owner || !Node.isClassDeclaration(owner)) return;
    const className = owner.getName();
    const methodName = expression.getName();
    if (!className || !classMethodNames(owner, scopes).has(methodName)) return;
    calls.push({
      symbolId: `${filePath}:${className}.${methodName}`,
      filePath,
      isTypeOnly: false,
      line: startLineOf(expression),
    });
  }

  /**
   * Find which imported symbols are actually used in the code
   * Returns a map of symbolId -> array of used imports
   */
  private findSymbolUsage(
    sourceFile: SourceFile,
    importMap: Map<
      string,
      { originalName: string; modulePath: string; isType: boolean }
    >,
    content: string,
  ): Record<
    string,
    Array<UsedSymbol>
  > {
    const usage: Record<
      string,
      Array<UsedSymbol>
    > = {};
    const filePath = filePathOf(sourceFile);

    // Get all top-level declarations (functions, classes, etc.); interfaces, type aliases and enums use types too.
    const declarations = [
      ...sourceFile.getFunctions(),
      ...sourceFile.getClasses(),
      ...sourceFile.getVariableDeclarations(),
      ...sourceFile.getInterfaces(),
      ...sourceFile.getTypeAliases(),
      ...sourceFile.getEnums(),
    ];
    const localNames = localReferenceNames(declarations, importMap);
    const functionNames = this.collectFunctionNames(sourceFile);

    for (const decl of declarations) {
      const symbolName = decl.getName();
      if (!symbolName) continue;

      const symbolId = `${filePath}:${symbolName}`;
      const deps = this.extractSymbolDependencies(decl, importMap, localNames);

      // CRITICAL: Add intra-file function call detection
      // This detects calls like fibonacci() -> fibonacci(), isEven() -> isOdd(). A type declaration calls nothing.
      if (!Node.isInterfaceDeclaration(decl) && !Node.isTypeAliasDeclaration(decl)) {
        deps.push(...this.extractIntraFileCalls(decl, sourceFile, functionNames));
      }

      usage[symbolId] = deps;
    }

    // New: Scan top-level statements for usage (expressions, export assignments, etc.)
    const statements = sourceFile.getStatements();
    const fileScopeUsages: Array<UsedSymbol> = [];

    for (const stmt of statements) {
      // Skip declarations we already processed
      if (
        Node.isFunctionDeclaration(stmt) ||
        Node.isClassDeclaration(stmt) ||
        Node.isVariableStatement(stmt) ||
        Node.isInterfaceDeclaration(stmt) ||
        Node.isTypeAliasDeclaration(stmt) ||
        Node.isEnumDeclaration(stmt)
      ) {
        continue;
      }

      // Skip import declarations (definitions, not usage)
      if (Node.isImportDeclaration(stmt)) continue;

      // Extract dependencies from this statement
      const deps = this.extractSymbolDependencies(stmt, importMap, localNames);
      fileScopeUsages.push(...deps);
    }

    if (VUE_FILE.test(filePath) || SVELTE_FILE.test(filePath)) fileScopeUsages.push(...this.templateUsages(filePath, content, importMap, localNames));

    if (fileScopeUsages.length > 0) {
      // Use a special ID for file-scope usage
      const fileScopeId = `${filePath}:(file)`;
      usage[fileScopeId] = fileScopeUsages;
    }

    return usage;
  }

  /**
   * A Vue template's or Svelte markup's uses of the script's imports and top-level declarations (`<Child />`, `@click="save"`,
   * `{{ total() }}`), owned by the file scope like a top-level statement, at their lines in the file. A Vue template
   * read only in part uses every binding, so no usage verdict reports one unused.
   */
  private templateUsages(
    filePath: string,
    content: string,
    importMap: Map<string, { originalName: string; modulePath: string; isType: boolean }>,
    localNames: Set<string>,
  ): UsedSymbol[] {
    const bindings = new Set([...importMap.keys(), ...localNames]);
    const { usages, complete, template }: Pick<VueTemplateAnalysis, "complete" | "template"> & { usages: SvelteMarkupUsage[] } = SVELTE_FILE.test(filePath)
      ? { usages: analyzeSvelteMarkup(content, bindings), complete: true, template: undefined }
      : analyzeVueTemplate(filePath, content, bindings, this.rootDir);
    // Uses may be missing from a partial template (`pug`, external `src`, dynamic `:is`): any binding may be used.
    const assumed = complete ? [] : [...bindings].map((name) => ({ kind: "reference" as const, name, line: template?.line ?? 1 }));
    const used: UsedSymbol[] = [];
    for (const { kind, name, line, member } of [...usages, ...assumed.map((use) => ({ ...use, member: undefined }))]) {
      const imported = importMap.get(name);
      // `ns.fmt` uses the export `fmt`, not the whole module.
      const importInfo = imported?.originalName === "*" && member ? { ...imported, originalName: member } : imported;
      const called = kind === "call";
      addUnique(used, importInfo
        ? {
          symbolId: this.buildTargetSymbolId(importInfo),
          filePath: importInfo.modulePath,
          isTypeOnly: importInfo.isType,
          line,
          ...(!called && { relation: "REFERENCES" as const }),
        }
        : localUse(filePath, name, line, called));
    }
    return used;
  }

  /**
   * Extract dependencies for a single symbol declaration or node
   * Now includes type-only imports with isTypeOnly flag
   */
  private extractSymbolDependencies(
    node: Node,
    importMap: Map<
      string,
      { originalName: string; modulePath: string; isType: boolean }
    >,
    localNames: Set<string> = new Set(),
  ): Array<UsedSymbol> {
    const dependencies: Array<UsedSymbol> = [];

    // Extract dependencies from static imports, and JSX references to this file's declarations
    this.extractStaticImportDependencies(node, importMap, dependencies, localNames);

    // Extract dependencies from dynamic import() calls
    this.extractDynamicImportDependencies(node, dependencies);

    // Inline import types: `import("./m").Name`; most declarations have none, skip the walk.
    const importTypes = node.getText().includes("import(") ? descendantsOfKind(node, SyntaxKind.ImportType) : [];
    for (const importType of importTypes) {
      const argument = importType.getArgument();
      const literal = Node.isLiteralTypeNode(argument) ? argument.getLiteral() : undefined;
      if (!Node.isStringLiteral(literal)) continue;
      const modulePath = literal.getLiteralText();
      // `typeof import("./m")` is the whole module object: every export.
      const name = importType.getQualifier()?.getText().split(".")[0] ?? "*";
      addUnique(dependencies, { symbolId: `${modulePath}:${name}`, filePath: modulePath, isTypeOnly: true, line: startLineOf(importType) });
    }

    return dependencies;
  }

  /**
   * Extract dependencies from static import declarations
   */
  private extractStaticImportDependencies(
    node: Node,
    importMap: Map<
      string,
      { originalName: string; modulePath: string; isType: boolean }
    >,
    dependencies: Array<UsedSymbol>,
    localNames: Set<string>,
  ): void {
    const identifiers = descendantsOfKind(node, SyntaxKind.Identifier);
    // JSX only parses in .tsx/.jsx: elsewhere no identifier is a tag or an attribute value.
    const jsx = JSX_FILE.test(node.getSourceFile().getFilePath());

    for (const identifier of identifiers) {
      const text = identifier.getText();
      const importInfo = importMap.get(text);
      if (!importInfo) {
        if (localNames.has(text)) addLocalReference(identifier, text, dependencies);
        continue;
      }
      const dependency = this.importDependency(identifier, text, importInfo, jsx);
      if (dependency) addUnique(dependencies, dependency);
    }
  }

  /** The dependency one use of an import binding records; null for a wrapper callee or an intrinsic tag. */
  private importDependency(
    identifier: Node,
    text: string,
    importInfo: { originalName: string; modulePath: string; isType: boolean },
    jsx: boolean,
  ): UsedSymbol | null {
    if ((FACTORY_IDENTIFIER.test(text) && isFactoryCallee(identifier)) || (jsx && isIntrinsicTag(identifier))) return null;
    const originalName = importInfo.originalName === "*"
      ? (namespaceMemberName(identifier) ?? "*")
      : importInfo.originalName;
    const relation = isRuntimeReference(identifier, jsx) ? "REFERENCES" : undefined;
    return {
      symbolId: this.buildTargetSymbolId({ originalName, modulePath: importInfo.modulePath }),
      filePath: importInfo.modulePath,
      isTypeOnly: importInfo.isType,
      line: startLineOf(identifier),
      ...(relation && { relation }),
    };
  }


  /**
   * Extract dependencies from dynamic import() calls
   */
  private extractDynamicImportDependencies(
    node: Node,
    dependencies: Array<UsedSymbol>,
  ): void {
    const callExpressions = descendantsOfKind(node, SyntaxKind.CallExpression);
    const recorded = new Set(dependencies.map((d) => d.symbolId));
    const boundNames = new Set<string>();

    for (const callExpr of callExpressions) {
      const importPath = this.extractDynamicImportPath(callExpr);
      const modulePath = importPath ?? requiredModulePath(callExpr);
      if (!modulePath) continue;
      if (!firstBindingOf(callExpr, modulePath, boundNames)) continue;

      const importedNames = importPath ? this.extractDynamicImportBindings(callExpr) : requireBindings(callExpr);
      const symbolNames = importedNames.length > 0 ? importedNames : ["default"];

      for (const symbolName of symbolNames) {
        const targetSymbolId = `${modulePath}:${symbolName}`;
        if (recorded.has(targetSymbolId)) continue;
        recorded.add(targetSymbolId);

        dependencies.push({
          symbolId: targetSymbolId,
          filePath: modulePath,
          isTypeOnly: false,
          line: startLineOf(callExpr),
          ...(isLazyImport(callExpr) && { relation: "REFERENCES" as const }),
        });
      }
    }
  }

  /**
   * Extract export names destructured from a dynamic import:
   * `const { a, b: c } = await import("./m")` or `import("./m").then(({ a }) => ...)`. A module object that leaves
   * the call (returned by a loader, passed on, stored) may be read for any export: `*`, as `requireBindings` (#757).
   */
  private extractDynamicImportBindings(callExpr: Node): string[] {
    const parent = callExpr.getParent();
    let pattern: Node | undefined;
    const grandParent = parent?.getParent();

    if (Node.isAwaitExpression(parent) && Node.isVariableDeclaration(grandParent)) {
      pattern = grandParent.getNameNode();
    } else if (Node.isPropertyAccessExpression(parent) && parent.getName() === "then") {
      const callback = Node.isCallExpression(grandParent) ? grandParent.getArguments()[0] : undefined;
      // `.then(register)`: the module object goes to a function the scan does not follow.
      if (!Node.isArrowFunction(callback) && !Node.isFunctionExpression(callback)) return ["*"];
      pattern = callback.getParameters()[0]?.getNameNode();
    } else {
      return unboundImportReads(callExpr);
    }

    if (Node.isIdentifier(pattern)) return namespaceMembersRead(pattern);
    if (!Node.isObjectBindingPattern(pattern)) return [];

    // `...rest` takes every other export.
    return pattern
      .getElements()
      .map((element) => (element.getDotDotDotToken() ? "*" : element.getPropertyNameNode()?.getText() ?? element.getName()));
  }

  /**
   * Extract module path from dynamic import() call expression
   */
  private extractDynamicImportPath(callExpr: Node): string | null {
    if (!Node.isCallExpression(callExpr)) return null;

    const expr = callExpr.getExpression();
    if (expr.getKind() !== SyntaxKind.ImportKeyword) return null;

    const args = callExpr.getArguments();
    if (args.length === 0) return null;

    const firstArg = args[0];
    if (!Node.isStringLiteral(firstArg)) return null;

    return firstArg.getLiteralValue();
  }

  /**
   * Build target symbol ID from import info
   */
  private buildTargetSymbolId(importInfo: {
    originalName: string;
    modulePath: string;
  }): string {
    return importInfo.originalName === "default"
      ? `${importInfo.modulePath}:default`
      : `${importInfo.modulePath}:${importInfo.originalName}`;
  }

  /**
   * Extract methods and properties from a class declaration
   */
  private extractClassMembers(
    classDecl: ClassDeclaration,
    filePath: string,
    symbols: SymbolInfo[],
  ): void {
    const className = classDecl.getName();
    if (!className) return;

    const parentSymbolId = `${filePath}:${className}`;
    const members = classDecl.getMembers();

    for (const member of members) {
      const memberKind = member.getKindName();

      // Only extract methods and properties with names
      if (
        !Node.isMethodDeclaration(member) &&
        !Node.isPropertyDeclaration(member) &&
        !Node.isGetAccessorDeclaration(member) &&
        !Node.isSetAccessorDeclaration(member)
      ) {
        continue;
      }

      // After the type guards above, TypeScript knows member has getName() and isStatic()
      const memberName = member.getName();
      if (!memberName) continue;

      const isStatic = member.isStatic() ?? false;
      const fullName = `${className}.${memberName}`;
      const memberKindForCategory = isStatic
        ? `Static${memberKind}`
        : memberKind;

      symbols.push({
        name: fullName,
        kind: memberKindForCategory,
        line: startLineOf(member),
        endLine: endLineOf(member),
        isExported: false, // Methods are not directly exported
        id: `${filePath}:${fullName}`,
        parentSymbolId,
        category: getCategory(member), // Use base kind for category
      });
    }
  }

  /**
   * Get all exported symbols from a file (simplified version)
   */
  public getExportedSymbols(filePath: string, content: string): SymbolInfo[] {
    this.maybeResetProject();
    const sourceFile = this.getOrCreateSourceFile(filePath, content);

    const symbols: SymbolInfo[] = [];
    const defaultName = defaultExportListedName(sourceFile);
    for (const [name, declarations] of localExportedDeclarations(sourceFile)) {
      // Use only the first declaration per name to avoid duplicates
      const decl = declarations[0];
      if (decl) this.addSymbol(symbols, name, decl, filePath, true, name === defaultName);
    }
    this.attachReactIdentity(symbols, filePath, content);
    return symbols;
  }

  private attachReactIdentity(symbols: SymbolInfo[], filePath: string, content: string): void {
    // React identity reads JS/TS sources; an SFC is never a React component.
    if (isSfcFile(filePath)) return;
    const components = analyzeReactIdentity(filePath, content).components;
    for (const symbol of symbols) {
      if (components.some(component => component.name === symbol.name && component.startLine === symbol.line - 1)) symbol.framework = 'react';
    }
  }

  /**
   * Filter out type-only symbols (interfaces, types)
   * Useful for focusing on executable code
   */
  public filterRuntimeSymbols(symbols: SymbolInfo[]): SymbolInfo[] {
    const typeOnlyKinds = new Set([
      "InterfaceDeclaration",
      "TypeAliasDeclaration",
      "TypeParameter",
    ]);

    return symbols.filter((s) => !typeOnlyKinds.has(s.kind));
  }

  /**
   * ISymbolAnalyzer implementation: Analyze file and return symbol map
   */
  async analyzeFile(filePath: string): Promise<Map<string, SymbolInfo>> {
    const content = await this.fileReader.readFile(filePath);
    const result = this.analyzeFileContent(filePath, content);

    const symbolMap = new Map<string, SymbolInfo>();
    for (const symbol of result.symbols) {
      symbolMap.set(symbol.id, symbol);
    }
    return symbolMap;
  }

  /**
   * ISymbolAnalyzer implementation: Get symbol dependencies
   */
  async getSymbolDependencies(filePath: string): Promise<SymbolDependency[]> {
    const content = await this.fileReader.readFile(filePath);
    const result = this.analyzeFileContent(filePath, content);
    return result.dependencies;
  }
}

/**
 * Export of a namespace import named exactly by this use of the namespace:
 * `ns.fn`, `ns.Type` in a type, or `spyOn(ns, "fn")`. Undefined for a bare use
 * such as `fn(ns)` or `{ ...ns }`, which may touch any export.
 */
function namespaceMemberName(identifier: Node): string | undefined {
  const parent = identifier.getParent();
  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === identifier) {
    return parent.getName();
  }
  if (Node.isQualifiedName(parent) && parent.getLeft() === identifier) {
    return parent.getRight().getText();
  }
  if (Node.isCallExpression(parent) && isSpyOnCall(parent)) {
    const [object, member] = parent.getArguments();
    if (object === identifier && Node.isStringLiteral(member)) return member.getLiteralValue();
  }
  return undefined;
}

/** `spyOn(...)`, `vi.spyOn(...)` or `jest.spyOn(...)`: the second argument names a member of the first. */
function isSpyOnCall(call: CallExpression): boolean {
  const callee = call.getExpression();
  const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
  return name === "spyOn";
}

/** `"./m"` in `require("./m")`; a computed argument is not followed. */
function requiredModulePath(callExpr: Node): string | null {
  if (!Node.isCallExpression(callExpr) || callExpr.getExpression().getText() !== "require") return null;
  const [firstArg] = callExpr.getArguments();
  return Node.isStringLiteral(firstArg) || Node.isNoSubstitutionTemplateLiteral(firstArg) ? firstArg.getLiteralValue() : null;
}

/**
 * Exports a `require()` reads: `const { a, b: c } = require("./m")`, `require("./m").a`, members read on
 * `const m = require("./m")`; anywhere else (returned, passed on) the module object escapes: every export.
 */
function requireBindings(callExpr: Node): string[] {
  const parent = callExpr.getParent();
  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === callExpr) return [parent.getName()];
  if (Node.isExpressionStatement(parent)) return [];
  const pattern = Node.isVariableDeclaration(parent) && parent.getInitializer() === callExpr ? parent.getNameNode() : undefined;
  if (Node.isIdentifier(pattern)) return namespaceMembersRead(pattern);
  if (!Node.isObjectBindingPattern(pattern)) return ["*"];
  return pattern
    .getElements()
    .map((element) => (element.getDotDotDotToken() ? "*" : element.getPropertyNameNode()?.getText() ?? element.getName()));
}

/** Bracket nesting past which the TypeScript parser may overflow the stack (measured, see `bracketDepth`). */
const MAX_BRACKET_DEPTH = 256;

function tooDeepError(): SpiderError {
  return new SpiderError(`TypeScript source nested too deep (more than ${MAX_BRACKET_DEPTH} levels of brackets)`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
}

function refuseTooDeep(content: string): void {
  if (bracketDepth(content, MAX_BRACKET_DEPTH) > MAX_BRACKET_DEPTH) throw tooDeepError();
}

/** `m` in `const m = require("./x")` or `const m = await import("./x")`. */
function namespaceBindingName(callExpr: Node): string | undefined {
  const parent = callExpr.getParent();
  const declaration = Node.isAwaitExpression(parent) ? parent.getParent() : parent;
  if (!Node.isVariableDeclaration(declaration)) return undefined;
  const name = declaration.getNameNode();
  return Node.isIdentifier(name) ? name.getText() : undefined;
}

/**
 * False for a name already bound to the same module in this scan: it reads `*` (each declaration is a read), so the repeat adds
 * no export (#943). Any other call, or a first binding, is true.
 */
function firstBindingOf(callExpr: Node, modulePath: string, seen: Set<string>): boolean {
  const name = namespaceBindingName(callExpr);
  if (name === undefined) return true;
  const key = `${modulePath}\0${name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

/** More distinct members than this read on one name: the module object may as well be read whole (`*`). */
const MAX_NAMESPACE_MEMBERS = 256;

/**
 * Members read on the module object a dynamic import binds (`const m = await import("./x"); m.run()`): `run`.
 * Any other use of the binding (passed on, spread, indexed) may read every member: `*`; an unused binding reads
 * `default`, as before. Same-name identifiers of other scopes count too, which only keeps more exports.
 */
function namespaceMembersRead(binding: Node): string[] {
  // Every read but the binding's own, in the order of the first read left: the binding is skipped,
  // so a member it reads first is ordered by its second read, and dropped when it has none.
  const reads = memberReadsOf(binding.getSourceFile(), binding.getText());
  // Tested on the cached list before the per-binding pass: k bindings of one name cost O(k × MAX), not O(k²).
  if (reads.length > MAX_NAMESPACE_MEMBERS) return ["*"];
  const members = reads
    .filter((read) => read.first !== binding || read.secondAt !== undefined)
    .map((read) => ({ member: read.member, at: read.first === binding ? (read.secondAt as number) : read.firstAt }))
    .sort((a, b) => a.at - b.at)
    .map((read) => read.member);
  return members.length > 0 ? members : ["default"];
}

/** A member read through identifiers of one name: where it is first read, and by whom, and where next. */
interface MemberRead {
  member: string;
  first: Node;
  firstAt: number;
  secondAt?: number;
}

/**
 * The members read through identifiers named `name` in a parsed file, listed once per file and name: a walk of
 * the file per binding was O(bindings × file), and of the same-name identifiers per binding O(k²) for k bindings
 * of one name (#943). A binding then only leaves out its own read. Keyed by the compiler SourceFile: ts-morph
 * replaces it on every edit, so a re-analysis never reads a stale index.
 */
const memberReadsByName = new WeakMap<ts.SourceFile, Map<string, MemberRead[]>>();

function memberReadsOf(sourceFile: SourceFile, name: string): MemberRead[] {
  let byName = memberReadsByName.get(sourceFile.compilerNode);
  if (!byName) {
    byName = new Map();
    const identifiers = new Map<string, Node[]>();
    for (const identifier of descendantsOfKind(sourceFile, SyntaxKind.Identifier)) {
      const text = identifier.getText();
      const named = identifiers.get(text);
      if (named) named.push(identifier);
      else identifiers.set(text, [identifier]);
    }
    for (const [text, named] of identifiers) byName.set(text, memberReads(named));
    memberReadsByName.set(sourceFile.compilerNode, byName);
  }
  return byName.get(name) ?? [];
}

function memberReads(uses: Node[]): MemberRead[] {
  const reads = new Map<string, MemberRead>();
  uses.forEach((use, at) => {
    const member = memberReadBy(use);
    if (member === undefined) return;
    const read = reads.get(member);
    if (!read) reads.set(member, { member, first: use, firstAt: at });
    else read.secondAt ??= at;
  });
  return [...reads.values()];
}

/** The member `use` reads on a module object: `run` in `m.run`, `*` for any other use, none for a property name. */
function memberReadBy(use: Node): string | undefined {
  const parent = use.getParent();
  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === use) return parent.getName();
  return isPropertyName(use, parent) ? undefined : "*";
}

/** `x` in `o.x` or `{ x: 1 }`: a property name, not a use of a binding named x. */
function isPropertyName(use: Node, parent: Node | undefined): boolean {
  return (Node.isPropertyAccessExpression(parent) || Node.isPropertyAssignment(parent)) && parent.getNameNode() === use;
}
