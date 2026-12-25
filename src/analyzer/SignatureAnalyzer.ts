/**
 * SignatureAnalyzer - Detects breaking changes in function/method signatures
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 *
 * This analyzes function, method, class, and interface signatures to detect:
 * - New required parameters
 * - Removed parameters
 * - Type changes in parameters or return types
 * - Visibility changes (public → private)
 * - Optional → required parameter changes
 */

import { Node, Project, SourceFile, SyntaxKind, ts, type BindingElement, type InterfaceDeclaration, type ParameterDeclaration, type TypeLiteralNode } from 'ts-morph';
import * as path from 'node:path';
import { mapWithConcurrency } from '../shared/concurrency';
import { normalizePath } from '../shared/path';
import { parseSfc, scriptKindOf } from './sfc/sfcBlocks';
import { closestNames, symbolNotFoundMessage } from './utils/SymbolLookup';
import { pythonImportBindings, pythonReExports, pythonStarExports } from './utils/pyRsImports';
import { ASSIGNED, isPublicPythonName, nfkc, PYTHON_PARSE_TIME_LIMIT, pythonModuleView, readPythonModule, type PythonDeclaration, type PythonModule } from './languages/pythonSignatureParser';
import { isReadInPart, isSettledByParser, mayMissChange, scannedPythonModule } from './utils/pythonReview';
import { visibleText } from './utils/skippedFiles';
import { startLineOf } from './utils/lineNumbers';
import { compareCSharpModules } from './utils/csharpApiDiff';
import { csharpDeclaredNames, NOTE_PREFIX, readCSharpApi, withFileNotes, type CSharpApi } from './utils/csharpSignatures';
import { MAX_CSHARP_SYMBOL_FILTER_CHARS, limitError } from './languages/csharpLimits';

/** Export name `export * from '<module>'` is reported under. */
const wildcardExport = (specifier: string | undefined): string => `* from '${specifier}'`;

/** Python modules are compared by the tree-sitter reader in languages/pythonSignatureParser.ts, never parsed as TypeScript. */
export const isPythonFile = (filePath: string): boolean => /\.py(?:\.(?:old|new))?$/i.test(filePath);

/** C# modules are compared by the tree-sitter reader in utils/csharpSignatures.ts, never parsed as TypeScript. `.cs.old`/`.cs.new` are the names of the two sides. */
export const isCSharpFile = (filePath: string): boolean => /\.cs(?:\.(?:old|new))?$/i.test(filePath);

const csharpUnsupported = (what: string): Error => new Error(`C# files are compared by analyzeBreakingChanges only: ${what} does not support .cs`);

const csharpNoReexports = (): Error => new Error('Re-export resolution is not supported for C#: C# has no re-exports');

const PYTHON_KIND_LABELS: Record<PythonDeclaration['kind'], string> = { function: 'Function', method: 'Method', class: 'Class', variable: 'Variable' };
/** Python modules kept read: the sides of a comparison and the modules a declaration moved to. */
const MAX_PYTHON_MODULES = 8;

/** Scratch in-memory file used to parse a parameter's declared type text. */
const PARAMETER_TYPE_FILE = '__parameter_type__.ts';

/**
 * Represents a function/method parameter
 */
export interface ParameterInfo {
  name: string;
  type: string;
  isOptional: boolean;
  hasDefault: boolean;
  isRest: boolean;
  position: number;
  /** Destructured parameter only: its rank among destructured parameters, and the keys callers pass into it. */
  pattern?: { index: number; fields: string[] };
}

/**
 * Represents a function/method signature
 */
export interface SignatureInfo {
  name: string;
  kind: 'function' | 'method' | 'constructor' | 'arrow';
  isExported?: boolean;
  parameters: ParameterInfo[];
  returnType: string;
  isAsync: boolean;
  isStatic?: boolean;
  visibility?: 'public' | 'private' | 'protected';
  typeParameters?: string[];
  line: number;
}

/**
 * Represents an interface property or method
 */
export interface InterfaceMemberInfo {
  name: string;
  kind: 'property' | 'method' | 'index';
  type: string;
  /**
   * A property whose type resolves, in its own file, to literals only (`Exclude<Tab, "flow">`): those literals,
   * sorted. Two spellings of one set (`Exclude<Tab, "flow">` and `Exclude<Tab, "flow" | "sequence">` once Tab
   * gained "sequence") are the same type. Undefined when any part is not a literal (an unresolved import included).
   */
  literals?: string;
  isOptional: boolean;
  isReadonly: boolean;
}

/**
 * Represents a type alias definition
 */
export interface TypeAliasInfo {
  name: string;
  type: string;
  typeParameters?: string[];
  /** Members of a union alias, as written; absent for any other type. */
  unionMembers?: string[];
}

export type { BreakingChange, BreakingChangeType, SignatureComparisonResult } from './utils/signatureTypes';
import type { BreakingChange, BreakingChangeType, SignatureComparisonResult } from './utils/signatureTypes';
import { descendantsOfKind } from "./utils/descendants";

/** A module a re-export points to, loaded by the caller (it owns resolution, workspace bounds and the ref read). */
export interface ReexportedModule {
  filePath: string;
  content: string;
}

export type ReexportModuleLoader = (fromFile: string, specifier: string) => Promise<ReexportedModule | null>;

/** Where an exported name now comes from: `importedName` is its name in the declaring module. */
interface MovedDeclaration extends ReexportedModule {
  importedName: string;
}

/** Result for a symbol the old version does not declare; throws when that version declares nothing. */
function newSymbolResult(symbolName: string, oldNameCount: number, oldContent: string): SignatureComparisonResult {
  // An old version that declares nothing (e.g. a placeholder) is not a baseline: a
  // blank one is a new file, but anything else means the real content was not passed.
  if (oldNameCount === 0 && oldContent.trim() !== '') {
    throw new Error(
      `Symbol '${symbolName}' is not declared in oldContent; cannot compare. Pass the full previous file content.`,
    );
  }
  return {
    symbolName,
    hasBreakingChanges: false,
    breakingChanges: [],
    nonBreakingChanges: [`'${symbolName}' is new: it is not declared in oldContent, so no existing caller can break`],
  };
}

/** A name from the source, safe to print. */
const shownName = (name: string): string => visibleText(name).slice(0, 512);

/** What a comparison left out, under the name of the file: it belongs to no symbol. */
const notComparedResult = (filePath: string, what: string): SignatureComparisonResult => ({
  symbolName: shownName(path.basename(filePath)), hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: [`${NOTE_PREFIX}${what}`],
});

function listed(names: string[]): string {
  const shown = names.slice(0, 3).map((name) => `'${shownName(name)}'`).join(', ');
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** `A.B.c`: `A` and `A.B`. */
function enclosingNames(name: string): string[] {
  const names: string[] = [];
  for (let dot = name.indexOf('.'); dot !== -1; dot = name.indexOf('.', dot + 1)) names.push(name.slice(0, dot));
  return names;
}

/** Whether every definition of `name` is an assignment in a class body: those are not compared. */
function isClassAttribute(name: string, { declarations, skipped }: PythonModule): boolean {
  const kind = declarations.get(name)?.kind;
  return name.includes('.') && (kind === undefined || kind === 'variable') && isOnlyAssigned(skipped.get(name));
}

const isOnlyAssigned = (headers = ''): boolean => headers.split('\0').every((header) => header === '' || header === ASSIGNED);

const comparablePythonNames = (module: PythonModule): string[] =>
  [...new Set([...module.declarations.keys(), ...module.skipped.keys()])].filter((name) => !isClassAttribute(name, module));

/** Who uses `name`: importers of the module, only the classes that inherit from a private class, or nobody outside. */
function pythonReach(name: string, { inherited }: PythonModule): 'public' | 'inherited' | undefined {
  const segments = name.split('.');
  const member = segments.pop() ?? '';
  if (!isPublicPythonName(member)) return undefined;
  const hidden = segments.filter((segment) => !isPublicPythonName(segment));
  if (hidden.length === 0) return 'public';
  return hidden.every((segment) => inherited.has(segment)) ? 'inherited' : undefined;
}

/** Whether something that `compareSignatures` does not see changed in a name that both sides declare. */
function isOtherwiseChanged(name: string, before: PythonModule, after: PythonModule): boolean {
  const old = before.declarations.get(name);
  const now = after.declarations.get(name);
  if (!old || !now) return false;
  const isVariable = old.kind === 'variable' && now.kind === 'variable';
  const oldHeaders = before.skipped.get(name);
  const newHeaders = after.skipped.get(name);
  if (oldHeaders !== newHeaders && !(isVariable && isOnlyAssigned(oldHeaders) && isOnlyAssigned(newHeaders))) return true;
  if (old.kind !== now.kind && (old.kind !== 'variable' || oldHeaders !== undefined)) return true;
  if (old.decorators !== now.decorators || old.receiver !== now.receiver) return true;
  const accessors = after.accessors.get(name);
  return [...(before.accessors.get(name) ?? [])].some((header) => !accessors?.has(header));
}

/** What the "Not compared" line of a file says: the names left unsure, and code with a syntax error. */
function pythonNotes(unsure: string[], isUnreadChanged: boolean): string[] {
  const notes: string[] = [];
  if (unsure.length > 0) notes.push(`${listed(unsure)} (defined conditionally or more than once, cut off from its decorator by a comment, inherited, or changed in more than its parameters)`);
  if (isUnreadChanged) notes.push('code that could not be read (syntax error) and that is not the same in the two versions');
  return notes;
}

/** `X.__init__` that a class of both sides gained with a required parameter: `X()` worked, or ran an inherited constructor. */
function newRequiredConstructors(before: PythonModule, after: PythonModule): string[] {
  return [...after.declarations].filter(([name, { signature }]) => {
    if (!signature || !/\.__(?:init|new)__$/.test(name) || before.declarations.has(name) || before.skipped.has(name)) return false;
    return before.declarations.get(name.slice(0, name.lastIndexOf('.')))?.kind === 'class'
      && signature.parameters.some((parameter) => !parameter.hasDefault && !parameter.isOptional)
      && pythonReach(name, before) !== undefined;
  }).map(([name]) => name);
}

/**
 * SignatureAnalyzer extracts and compares signatures to detect breaking changes.
 */
/** The sorted literal members a node's type resolves to (string, number, boolean literals, null, undefined), or undefined. */
function literalSet(node: Node): string | undefined {
  try {
    const type = node.getType();
    const parts = type.isUnion() ? type.getUnionTypes() : [type];
    if (!parts.every((part) => part.isLiteral() || part.isBooleanLiteral() || part.isUndefined() || part.isNull())) return undefined;
    return parts.map((part) => part.getText()).toSorted().join(' | ');
  } catch {
    // A type the in-memory project cannot resolve compares by its text.
    return undefined;
  }
}

/** An `export *` may not re-export this name at all: report the module once, not per name. */
function unresolvedReexport(name: string, specifier: string, wildcard: boolean | undefined, limit?: string): string {
  const why = limit === undefined ? 'could not be resolved' : `could not be read, because ${limit}`;
  return wildcard
    ? `Re-exports from '${specifier}' ${why}; removals behind them are unverified.`
    : `Re-export of '${name}' from '${specifier}' ${why}; its removal is unverified.`;
}

export class SignatureAnalyzer {
  private readonly project: Project;
  /** The two versions of the file whose functions are compared: where a parameter type's names are declared. */
  private lastCSharp: { oldContent: string; newContent: string; old: CSharpApi; now: CSharpApi } | null = null;
  /** Python modules by content, oldest first: a text is not parsed twice. */
  private readonly pythonModules = new Map<string, PythonModule>();
  private typeScope: { old: SourceFile; new: SourceFile } | undefined;

  /** `rootDir`: the workspace root, so C# limit messages name a workspace-relative path (never an absolute one). */
  constructor(private readonly rootDir?: string) {
    this.project = new Project({
      skipAddingFilesFromTsConfig: true,
      useInMemoryFileSystem: true,
      compilerOptions: {
        target: 99, // ESNext
        module: 99, // ESNext
        strict: true,
      },
    });
  }

  /**
   * Extract all function/method signatures from a file
   */
  public extractSignatures(filePath: string, content: string): SignatureInfo[] {
    if (isCSharpFile(filePath)) throw csharpUnsupported('extractSignatures');
    if (isPythonFile(filePath)) return [...this.pythonModule(content).declarations.values()].flatMap(({ signature }) => signature ?? []);
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const signatures: SignatureInfo[] = [];

    // Extract top-level functions
    for (const func of sourceFile.getFunctions()) {
      const sig = this.extractFunctionSignature(func);
      if (sig) signatures.push(sig);
    }

    // Extract class methods
    for (const classDecl of sourceFile.getClasses()) {
      const className = classDecl.getName() ?? 'Anonymous';
      
      // Constructor
      const ctor = classDecl.getConstructors()[0];
      if (ctor) {
        signatures.push({
          name: `${className}.constructor`,
          kind: 'constructor',
          isExported: classDecl.isExported(),
          parameters: this.extractParameters(ctor.getParameters()),
          returnType: className,
          isAsync: false,
          line: startLineOf(ctor),
        });
      }

      // Methods
      for (const method of classDecl.getMethods()) {
        const methodName = method.getName();
        const visibility = this.getVisibility(method);
        signatures.push({
          name: `${className}.${methodName}`,
          kind: 'method',
          isExported: classDecl.isExported() && visibility !== 'private',
          parameters: this.extractParameters(method.getParameters()),
          returnType: this.safeGetTypeNodeText(method.getReturnTypeNode(), ''),
          isAsync: method.isAsync(),
          isStatic: method.isStatic(),
          visibility,
          typeParameters: method.getTypeParameters().map(tp => this.safeGetText(tp)),
          line: startLineOf(method),
        });
      }
    }

    // Extract arrow functions in variable declarations
    for (const varDecl of sourceFile.getVariableDeclarations()) {
      const initializer = varDecl.getInitializer();
      if (initializer?.getKind() === SyntaxKind.ArrowFunction) {
        const arrowFunc = initializer.asKindOrThrow(SyntaxKind.ArrowFunction);
        signatures.push({
          name: varDecl.getName(),
          kind: 'arrow',
          isExported: varDecl.getVariableStatement()?.isExported() ?? false,
          parameters: this.extractParameters(arrowFunc.getParameters()),
          returnType: this.safeGetTypeNodeText(arrowFunc.getReturnTypeNode(), 'unknown'),
          isAsync: arrowFunc.isAsync(),
          line: startLineOf(varDecl),
        });
      }
    }

    return signatures;
  }

  /**
   * Extract interface members for comparison
   */
  public extractInterfaceMembers(filePath: string, content: string): Map<string, InterfaceMemberInfo[]> {
    if (isCSharpFile(filePath)) throw csharpUnsupported('extractInterfaceMembers');
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const result = new Map<string, InterfaceMemberInfo[]>();

    for (const iface of sourceFile.getInterfaces().filter((candidate) => candidate.isExported())) {
      result.set(iface.getName(), this.membersOf(iface));
    }

    return result;
  }

  /** Members of an interface or of an object literal type. */
  private membersOf(declaration: InterfaceDeclaration | TypeLiteralNode): InterfaceMemberInfo[] {
    const members: InterfaceMemberInfo[] = [];

    // Properties
    for (const prop of declaration.getProperties()) {
      members.push({
        name: prop.getName(),
        kind: 'property',
        type: this.safeGetTypeNodeText(prop.getTypeNode(), 'unknown'),
        literals: literalSet(prop),
        isOptional: prop.hasQuestionToken(),
        isReadonly: prop.isReadonly(),
      });
    }

    // Methods
    for (const method of declaration.getMethods()) {
      const params = method.getParameters().map(p => `${p.getName()}: ${this.safeGetTypeNodeText(p.getTypeNode(), 'unknown')}`).join(', ');
      const returnType = this.safeGetTypeNodeText(method.getReturnTypeNode(), 'unknown');
      members.push({
        name: method.getName(),
        kind: 'method',
        type: `(${params}) => ${returnType}`,
        isOptional: method.hasQuestionToken(),
        isReadonly: false,
      });
    }

    return members;
  }

  /** Members of a type alias whose type is an object literal; undefined for any other alias type. */
  private aliasMembers(filePath: string, content: string, name: string): InterfaceMemberInfo[] | undefined {
    const typeNode = this.getOrCreateSourceFile(filePath, content).getTypeAlias(name)?.getTypeNode();
    return Node.isTypeLiteral(typeNode) ? this.membersOf(typeNode) : undefined;
  }

  /**
   * Extract type alias definitions
   */
  public extractTypeAliases(filePath: string, content: string): TypeAliasInfo[] {
    if (isCSharpFile(filePath)) throw csharpUnsupported('extractTypeAliases');
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const types: TypeAliasInfo[] = [];

    for (const typeAlias of sourceFile.getTypeAliases().filter((candidate) => candidate.isExported())) {
      const typeNode = typeAlias.getTypeNode();
      types.push({
        name: typeAlias.getName(),
        type: this.safeGetTypeNodeText(typeNode, 'unknown'),
        typeParameters: typeAlias.getTypeParameters().map(tp => this.safeGetText(tp)),
        ...(Node.isUnionTypeNode(typeNode) ? { unionMembers: typeNode.getTypeNodes().map((member) => this.safeGetTypeNodeText(member, this.safeGetText(member))) } : {}),
      });
    }

    return types;
  }

  /**
   * Compare two signatures and detect breaking changes
   */
  public compareSignatures(
    oldSig: SignatureInfo,
    newSig: SignatureInfo
  ): SignatureComparisonResult {
    const breakingChanges: BreakingChange[] = [];
    const nonBreakingChanges: string[] = [];

    // Check for parameter changes
    this.compareParameters(oldSig, newSig, breakingChanges, nonBreakingChanges);

    // Check return type. "" = no annotation, so the compiler infers it: adding or dropping one names the
    // type, it does not change it by itself (#776: an inferred return read as 'void' failed the review gate).
    if (oldSig.returnType !== newSig.returnType && (oldSig.returnType === '' || newSig.returnType === '')) {
      nonBreakingChanges.push(`Return type annotation ${newSig.returnType === '' ? 'removed' : 'added'}: '${oldSig.returnType || 'inferred'}' to '${newSig.returnType || 'inferred'}'`);
    } else if (oldSig.returnType !== newSig.returnType) {
      // Widening return type is a breaking change for consumers
      breakingChanges.push({
        type: 'return-type-changed',
        symbolName: newSig.name,
        description: `Return type changed from '${oldSig.returnType}' to '${newSig.returnType}'`,
        severity: 'error',
        oldValue: oldSig.returnType,
        newValue: newSig.returnType,
        line: newSig.line,
      });
    }

    // Check visibility
    if (oldSig.visibility && newSig.visibility) {
      const visibilityOrder = { public: 3, protected: 2, private: 1 };
      const oldLevel = visibilityOrder[oldSig.visibility];
      const newLevel = visibilityOrder[newSig.visibility];
      
      if (newLevel < oldLevel) {
        breakingChanges.push({
          type: 'visibility-reduced',
          symbolName: newSig.name,
          description: `Visibility reduced from '${oldSig.visibility}' to '${newSig.visibility}'`,
          severity: 'error',
          oldValue: oldSig.visibility,
          newValue: newSig.visibility,
          line: newSig.line,
        });
      }
    }

    return {
      symbolName: newSig.name,
      hasBreakingChanges: breakingChanges.length > 0,
      breakingChanges,
      nonBreakingChanges,
    };
  }

  /**
   * Compare interface definitions and detect breaking changes
   */
  public compareInterfaces(
    interfaceName: string,
    oldMembers: InterfaceMemberInfo[],
    newMembers: InterfaceMemberInfo[]
  ): SignatureComparisonResult {
    const breakingChanges: BreakingChange[] = [];
    const nonBreakingChanges: string[] = [];

    const oldMemberMap = new Map(oldMembers.map(m => [m.name, m]));
    const newMemberMap = new Map(newMembers.map(m => [m.name, m]));
    const renamed = this.detectRenamedMembers(
      interfaceName,
      oldMembers,
      newMembers,
      oldMemberMap,
      newMemberMap,
      breakingChanges,
    );

    this.detectRemovedMembers(interfaceName, oldMemberMap, newMemberMap, renamed, breakingChanges);
    this.detectAddedAndChangedMembers(
      interfaceName,
      newMemberMap,
      oldMemberMap,
      renamed,
      breakingChanges,
      nonBreakingChanges,
    );

    return {
      symbolName: interfaceName,
      hasBreakingChanges: breakingChanges.length > 0,
      breakingChanges,
      nonBreakingChanges,
    };
  }

  private detectRenamedMembers(
    interfaceName: string,
    oldMembers: InterfaceMemberInfo[],
    newMembers: InterfaceMemberInfo[],
    oldMemberMap: Map<string, InterfaceMemberInfo>,
    newMemberMap: Map<string, InterfaceMemberInfo>,
    breakingChanges: BreakingChange[],
  ): Map<string, string> {
    const renamed = new Map<string, string>();
    const availableNew = new Set(newMembers
      .filter(member => !oldMemberMap.has(member.name))
      .map(member => member.name));

    for (const oldMember of oldMembers) {
      if (newMemberMap.has(oldMember.name)) continue;
      const candidate = newMembers.find(member => availableNew.has(member.name)
        && this.areEquivalentMembers(oldMember, member));
      if (!candidate) continue;

      renamed.set(oldMember.name, candidate.name);
      availableNew.delete(candidate.name);
      breakingChanges.push({
        type: 'member-renamed',
        symbolName: `${interfaceName}.${candidate.name}`,
        description: `Member '${oldMember.name}' was renamed to '${candidate.name}' in interface '${interfaceName}'`,
        severity: 'error',
        oldValue: oldMember.name,
        newValue: candidate.name,
      });
    }
    return renamed;
  }

  private areEquivalentMembers(oldMember: InterfaceMemberInfo, newMember: InterfaceMemberInfo): boolean {
    return oldMember.type === newMember.type
      && oldMember.kind === newMember.kind
      && oldMember.isOptional === newMember.isOptional
      && oldMember.isReadonly === newMember.isReadonly;
  }

  private detectRemovedMembers(
    interfaceName: string,
    oldMemberMap: Map<string, InterfaceMemberInfo>,
    newMemberMap: Map<string, InterfaceMemberInfo>,
    renamed: Map<string, string>,
    breakingChanges: BreakingChange[],
  ): void {
    for (const [name, oldMember] of oldMemberMap) {
      if (newMemberMap.has(name) || renamed.has(name)) continue;
      breakingChanges.push({
        type: 'member-removed',
        symbolName: `${interfaceName}.${name}`,
        description: `Member '${name}' was removed from interface '${interfaceName}'`,
        severity: 'error',
        oldValue: oldMember.type,
      });
    }
  }

  private detectAddedAndChangedMembers(
    interfaceName: string,
    newMemberMap: Map<string, InterfaceMemberInfo>,
    oldMemberMap: Map<string, InterfaceMemberInfo>,
    renamed: Map<string, string>,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[],
  ): void {
    const renamedNames = new Set(renamed.values());
    for (const [name, newMember] of newMemberMap) {
      if (renamedNames.has(name)) continue;
      const oldMember = oldMemberMap.get(name);
      if (!oldMember) {
        this.handleAddedMember(interfaceName, newMember, breakingChanges, nonBreakingChanges);
        continue;
      }
      this.handleChangedMember(interfaceName, oldMember, newMember, breakingChanges, nonBreakingChanges);
    }
  }

  private handleAddedMember(
    interfaceName: string,
    member: InterfaceMemberInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[],
  ): void {
    if (member.isOptional) {
      nonBreakingChanges.push(`New optional member '${member.name}' added`);
      return;
    }
    breakingChanges.push({
      type: 'member-optional-to-required',
      symbolName: `${interfaceName}.${member.name}`,
      description: `New required member '${member.name}' added to interface '${interfaceName}'`,
      severity: 'error',
      newValue: member.type,
    });
  }

  private handleChangedMember(
    interfaceName: string,
    oldMember: InterfaceMemberInfo,
    newMember: InterfaceMemberInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[],
  ): void {
    // Two literal sets decide by their members (one spelling may change meaning, two spellings may agree); else the text.
    const literalSets = oldMember.literals !== undefined && newMember.literals !== undefined;
    const changed = literalSets ? oldMember.literals !== newMember.literals : oldMember.type !== newMember.type;
    const symbolName = `${interfaceName}.${newMember.name}`;
    // A literal set that only gains values still accepts every value built for it: only a reader that handles every value
    // (exhaustive switch, Record keyed by it) must act, as for a union alias that gains members. The values are the
    // literal sets: the review gate looks for a switch whose cases name the old ones.
    const added = changed && literalSets ? addedLiterals(oldMember.literals ?? '', newMember.literals ?? '') : undefined;
    if (added) {
      breakingChanges.push(memberAddedChange(`Member '${symbolName}'`, symbolName, added, oldMember.literals, newMember.literals));
    } else if (changed && !literalSets && this.isOptionalPropertyWidening(oldMember.type, newMember.type)) {
      // An object type that only gains optional properties still accepts every value built for it and reads the same.
      nonBreakingChanges.push(`Member '${newMember.name}' gained optional properties`);
    } else if (changed) {
      const shown = (member: InterfaceMemberInfo) => (literalSets && oldMember.type === newMember.type ? `${member.type} (${member.literals})` : member.type);
      breakingChanges.push({
        type: 'member-type-changed',
        symbolName,
        description: `Type of member '${newMember.name}' changed from '${shown(oldMember)}' to '${shown(newMember)}'`,
        severity: 'error',
        oldValue: oldMember.type,
        newValue: newMember.type,
      });
    }
    if (oldMember.isOptional && !newMember.isOptional) {
      breakingChanges.push({
        type: 'member-optional-to-required',
        symbolName: `${interfaceName}.${newMember.name}`,
        description: `Member '${newMember.name}' changed from optional to required`,
        severity: 'error',
      });
    }
  }

  /**
   * Compare type aliases and detect breaking changes
   */
  public compareTypeAliases(
    oldType: TypeAliasInfo,
    newType: TypeAliasInfo
  ): SignatureComparisonResult {
    const breakingChanges: BreakingChange[] = [];
    const nonBreakingChanges: string[] = [];

    const added = addedUnionMembers(oldType, newType);
    if (added) {
      breakingChanges.push(memberAddedChange(`Union '${newType.name}'`, newType.name, added, oldType.type, newType.type));
    } else if (oldType.type !== newType.type) {
      breakingChanges.push({
        type: 'type-alias-changed',
        symbolName: newType.name,
        description: `Type alias '${newType.name}' changed from '${oldType.type}' to '${newType.type}'`,
        severity: 'warning', // Type changes might be intentional refinements
        oldValue: oldType.type,
        newValue: newType.type,
      });
    }

    return {
      symbolName: newType.name,
      hasBreakingChanges: breakingChanges.length > 0,
      breakingChanges,
      nonBreakingChanges,
    };
  }

  /**
   * Analyze a file for potential breaking changes compared to an old version.
   * With `symbolName`, only that symbol (or the members of that class) is reported,
   * and a symbol that cannot be compared throws instead of returning an empty, "safe" result.
   */
  public analyzeBreakingChanges(
    filePath: string,
    oldContent: string,
    newContent: string,
    symbolName?: string
  ): SignatureComparisonResult[] {
    const csharp = isCSharpFile(filePath);
    if (csharp && symbolName && symbolName.length > MAX_CSHARP_SYMBOL_FILTER_CHARS) {
      throw limitError('symbolName length', symbolName.length, MAX_CSHARP_SYMBOL_FILTER_CHARS, filePath, this.rootDir);
    }
    if (isPythonFile(filePath)) return this.analyzePythonChanges(filePath, oldContent, newContent, symbolName === undefined ? undefined : nfkc(symbolName));
    const results = this.analyzeAllBreakingChanges(filePath, oldContent, newContent);
    if (!symbolName) return results;

    // C# names carry their namespace (`Ns.Type.Member`): the symbol may sit in the middle.
    const matches = (name: string) =>
      name === symbolName || name.startsWith(`${symbolName}.`) || name.endsWith(`.${symbolName}`) || (csharp && name.includes(`.${symbolName}.`));
    // The "not compared" notes belong to the file, not to a symbol: a filter must not drop them.
    const finish = (list: SignatureComparisonResult[]) => (csharp ? withFileNotes(results, list, filePath) : list);
    // A C# module exports what it declares: there is no export syntax to add.
    const exportsOf = (side: string, content: string) => (csharp ? [] : [...this.exportNames(`${filePath}.${side}`, content)]);
    const oldNames = [...this.declaredNames(filePath, 'old', oldContent), ...exportsOf('old', oldContent)];
    const newNames = [...this.declaredNames(filePath, 'new', newContent), ...exportsOf('new', newContent)];
    if (oldNames.some(matches)) {
      return finish(results.filter((r) => matches(r.symbolName)));
    }
    if (!newNames.some(matches)) {
      const names = [...new Set([...oldNames, ...newNames])];
      throw new Error(symbolNotFoundMessage(symbolName, 'oldContent or newContent', closestNames(names, symbolName)));
    }
    return finish([newSymbolResult(symbolName, oldNames.length, oldContent)]);
  }

  /** `analyzeBreakingChanges` for Python: a symbol in code that could not be read gives a note, not an "unknown symbol" error. */
  private analyzePythonChanges(filePath: string, oldContent: string, newContent: string, symbolName: string | undefined): SignatureComparisonResult[] {
    this.forgetCutPythonModules();
    const before = this.pythonModule(oldContent);
    const after = this.pythonModule(newContent);
    const parsed = this.comparePythonModules(filePath, before, after);
    const reported = new Set(parsed.map((result) => result.symbolName));
    const scanned = mayMissChange(before, after)
      ? this.compareScannedPython(oldContent, newContent).filter((result) => !reported.has(result.symbolName))
      : [];
    const results = [...scanned, ...parsed];
    if (!symbolName) return results;

    const matches = (name: string) => name === symbolName || name.startsWith(`${symbolName}.`) || name.endsWith(`.${symbolName}`);
    const finish = (list: SignatureComparisonResult[]) => withFileNotes(results, list, filePath);
    const oldNames = [...new Set([...comparablePythonNames(before), ...scanned.map((result) => result.symbolName)])];
    const matched = oldNames.filter(matches);
    if (matched.length > 0) {
      // A removed class is reported once, under its own name.
      const enclosing = new Set(matched.flatMap(enclosingNames));
      return finish(results.filter((result) => matches(result.symbolName) || enclosing.has(result.symbolName)));
    }
    if (before.limit || after.limit) return finish([]);
    if (before.unread || after.unread) {
      return finish([notComparedResult(filePath, `'${shownName(symbolName)}' was not found in the code that could be read, and part of the file has a syntax error`)]);
    }
    const newNames = comparablePythonNames(after);
    if (!newNames.some(matches)) {
      throw new Error(symbolNotFoundMessage(symbolName, 'oldContent or newContent', closestNames([...new Set([...oldNames, ...newNames])], symbolName)));
    }
    return finish([newSymbolResult(symbolName, oldNames.length, oldContent)]);
  }

  private analyzeAllBreakingChanges(
    filePath: string,
    oldContent: string,
    newContent: string
  ): SignatureComparisonResult[] {
    if (isCSharpFile(filePath)) return this.compareCSharp(filePath, oldContent, newContent);
    const results: SignatureComparisonResult[] = [];

    // Compare functions
    this.compareFunctions(filePath, oldContent, newContent, results);

    // Compare interfaces
    this.compareInterfaceDefinitions(filePath, oldContent, newContent, results);

    // Compare type aliases
    this.compareTypeAliasDefinitions(filePath, oldContent, newContent, results);

    // An enum keeps its name when it gains or loses members: compare them.
    this.compareEnumDefinitions(filePath, oldContent, newContent, results);

    // A declaration that stays in the file but leaves its export set is compared by none of the above.
    this.compareExportSets(filePath, oldContent, newContent, results);

    // Vue component props are the public contract between a child component and
    // its parents, even though they are declared inside an SFC script block.
    if (this.isVueFile(filePath)) {
      this.compareVueProps(filePath, oldContent, newContent, results);
    }

    return results;
  }

  /** The two sides are read once: a `symbolName` filter takes its names from the same APIs (no second parse). */
  private compareCSharp(filePath: string, oldContent: string, newContent: string): SignatureComparisonResult[] {
    this.lastCSharp = null;
    const { results, old, now } = compareCSharpModules(filePath, oldContent, newContent, this.rootDir);
    this.lastCSharp = { oldContent, newContent, old, now };
    return results;
  }

  /** The surface of one side of a C# file: the one the last comparison read when it is the same content, else read now. */
  public csharpApi(filePath: string, side: 'old' | 'new', content: string): CSharpApi {
    const last = this.lastCSharp;
    if (side === 'old' && last?.oldContent === content) return last.old;
    if (side === 'new' && last?.newContent === content) return last.now;
    return readCSharpApi(content, filePath, this.rootDir, side);
  }

  /**
   * Re-checks symbols reported as removed against the new file's re-exports
   * (`export { x } from`, `import { x }; export { x }`, `export *`): a declaration that
   * moved to another module but is still exported here breaks no import site, so it is
   * compared with its new declaration instead. A re-export target `loadModule` cannot
   * load keeps the removal and is listed in `limitations`.
   */
  public async resolveReexportedRemovals(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[],
    loadModule: ReexportModuleLoader,
  ): Promise<{ results: SignatureComparisonResult[]; limitations: string[] }> {
    // Nothing changed, nothing removed: no need to parse the new content.
    if (results.length === 0) return { results, limitations: [] };
    this.forgetCutPythonModules();
    const newNames = new Set(this.declaredNames(filePath, 'new', newContent));
    // Limitations are collected per result and merged in input order, so output stays deterministic.
    const resolutions = await Promise.all(results.map(async (result) => {
      const limitations = new Set<string>();
      // A member removed from a Python class that is still declared here did not move with it.
      const kept = isPythonFile(filePath) ? result.symbolName.split('.')[0] : result.symbolName;
      const isRemoval = result.breakingChanges.length === 1 && !newNames.has(kept);
      const moved = isRemoval
        ? await this.findMovedDeclaration(filePath, newContent, result.symbolName.split('.')[0], loadModule, limitations, new Set())
        : undefined;
      return { result, limitations, comparison: moved && this.compareMovedSymbol(filePath, oldContent, result.symbolName, moved) };
    }));
    return {
      results: resolutions.flatMap(({ result, comparison }) => {
        if (!comparison) return [result];
        return comparison.hasBreakingChanges || comparison.nonBreakingChanges.length > 0 ? [comparison] : [];
      }),
      limitations: [...new Set(resolutions.flatMap(({ limitations }) => [...limitations]))],
    };
  }

  /** Names of the top-level declarations `content` exports directly (re-exports excluded). */
  public exportedDeclarationNames(filePath: string, content: string): Set<string> {
    if (isCSharpFile(filePath)) return new Set(csharpDeclaredNames(this.csharpApi(filePath, 'new', content), true));
    if (isPythonFile(filePath)) return new Set([...this.pythonModule(content).declarations.keys()].filter((name) => !name.includes('.') && isPublicPythonName(name)));
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const names = new Set<string>();
    for (const declaration of [
      ...sourceFile.getFunctions(),
      ...sourceFile.getClasses(),
      ...sourceFile.getEnums(),
      ...sourceFile.getInterfaces(),
      ...sourceFile.getTypeAliases(),
    ]) {
      const name = declaration.getName();
      if (name && declaration.isExported()) names.add(name);
    }
    for (const statement of sourceFile.getVariableStatements().filter((candidate) => candidate.isExported())) {
      for (const declaration of statement.getDeclarations()) names.add(declaration.getName());
    }
    return names;
  }

  /**
   * Compares a symbol removed from `filePath` with the declaration of the same name in `target`.
   * Undefined when `target` declares no comparable function, member, interface or type alias.
   */
  public compareMovedRemoval(
    filePath: string,
    oldContent: string,
    symbolName: string,
    target: ReexportedModule,
  ): SignatureComparisonResult | undefined {
    if (isCSharpFile(filePath)) throw csharpNoReexports();
    return this.compareMovedSymbol(filePath, oldContent, symbolName, { ...target, importedName: symbolName.split('.')[0] });
  }

  /**
   * Module specifiers through which `content` may reach `name`: named imports and re-exports
   * of `name` (any import when `name` is omitted), plus every form whose use of a name is not followed — default and namespace
   * imports, `export *`, dynamic `import()`, `require()`, `import x = require()` and `import()` types.
   */
  public specifiersThatMayImport(filePath: string, content: string, name?: string): string[] {
    if (isCSharpFile(filePath)) throw csharpNoReexports();
    if (isPythonFile(filePath)) {
      // `import m` and `from m import *` bind the whole module, and `from . import m` may bind a submodule:
      // whether `name` is used through them is not followed.
      const bindings = pythonImportBindings(content)
        .filter((binding) => name === undefined || binding.imported === name || binding.imported === '*')
        .map((binding) => binding.specifier);
      return [...new Set([...bindings, ...pythonReExports(content).namespaces.map((namespace) => namespace.specifier)])];
    }
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const imports = sourceFile.getImportDeclarations()
      .filter((declaration) => name === undefined
        || declaration.getDefaultImport() !== undefined
        || declaration.getNamespaceImport() !== undefined
        || declaration.getNamedImports().some((specifier) => specifier.getName() === name))
      .map((declaration) => declaration.getModuleSpecifierValue());
    const reexports = sourceFile.getExportDeclarations()
      .filter((declaration) => name === undefined
        || !declaration.hasNamedExports()
        || declaration.getNamedExports().some((specifier) => specifier.getName() === name))
      .map((declaration) => declaration.getModuleSpecifierValue());
    return [...imports, ...reexports, ...dynamicSpecifiers(sourceFile)]
      .filter((specifier): specifier is string => Boolean(specifier));
  }

  // ============================================================================
  // Private Helper Methods
  // ============================================================================

  /**
   * Follows the re-exports of `name` (through barrels) to the module that declares it.
   * ponytail: each removed symbol re-parses its chain (the caller memoizes loads); cache the
   * parsed modules per call if a file moving many symbols behind deep barrels gets slow.
   */
  private async findMovedDeclaration(
    fromFile: string,
    content: string,
    name: string,
    loadModule: ReexportModuleLoader,
    limitations: Set<string>,
    visited: Set<string>,
  ): Promise<MovedDeclaration | undefined> {
    const reexports = this.reexportsIn(fromFile, content, name);
    // Load every candidate up front (bounded); the walk below stays in order, so results do not change.
    const targets = await mapWithConcurrency(reexports, 8, ({ specifier }) => loadModule(fromFile, specifier).catch(() => null));
    for (const [index, { specifier, importedName, wildcard }] of reexports.entries()) {
      const target = targets[index];
      if (!target) {
        limitations.add(unresolvedReexport(name, specifier, wildcard));
        continue;
      }
      const key = normalizePath(target.filePath);
      if (visited.has(key)) continue;
      visited.add(key);
      const { isDeclared, unread } = this.lookUpDeclaration(target, importedName, wildcard);
      if (unread !== undefined) limitations.add(unresolvedReexport(name, specifier, wildcard, unread));
      if (isDeclared) return { ...target, importedName };
      if (unread !== undefined) continue;
      // eslint-disable-next-line no-await-in-loop -- depth-first walk: the shared visited set and the first match decide the result
      const moved = await this.findMovedDeclaration(target.filePath, target.content, importedName, loadModule, limitations, visited);
      if (moved) return moved;
    }
    return undefined;
  }

  private reexportsIn(filePath: string, content: string, name: string): Array<{ specifier: string; importedName: string; wildcard?: boolean }> {
    if (isCSharpFile(filePath)) throw csharpNoReexports();
    return isPythonFile(filePath) ? pythonReexportsOf(content, name) : this.reexportsOf(this.getOrCreateSourceFile(filePath, content), name);
  }

  /**
   * Module specifiers that may export `name`, with the name it has there.
   * `export * as ns` is skipped: it exports a namespace object, not the name itself.
   * ponytail: a default import re-exported by name (`import x from`; `export { x }`) is not
   * followed, so its removal stays reported; follow it if barrels use that form.
   */
  private reexportsOf(sourceFile: SourceFile, name: string): Array<{ specifier: string; importedName: string; wildcard?: boolean }> {
    const reexports: Array<{ specifier: string; importedName: string; wildcard?: boolean }> = [];
    for (const declaration of sourceFile.getExportDeclarations()) {
      const specifier = declaration.getModuleSpecifierValue();
      if (specifier && declaration.isNamespaceExport() && !declaration.getNamespaceExport()) {
        reexports.push({ specifier, importedName: name, wildcard: true });
        continue;
      }
      const exported = declaration.getNamedExports()
        .find((specifierNode) => (specifierNode.getAliasNode()?.getText() ?? specifierNode.getName()) === name);
      if (!exported) continue;
      const reexport = specifier
        ? { specifier, importedName: exported.getName() }
        : this.importedBinding(sourceFile, exported.getName());
      if (reexport) reexports.push(reexport);
    }
    return reexports;
  }

  private importedBinding(sourceFile: SourceFile, localName: string): { specifier: string; importedName: string } | undefined {
    for (const declaration of sourceFile.getImportDeclarations()) {
      const imported = declaration.getNamedImports()
        .find((specifierNode) => (specifierNode.getAliasNode()?.getText() ?? specifierNode.getName()) === localName);
      if (imported) return { specifier: declaration.getModuleSpecifierValue(), importedName: imported.getName() };
    }
    return undefined;
  }

  /** Whether a re-export target declares `name`, and why the parser did not read that declaration, if so. */
  private lookUpDeclaration(module: ReexportedModule, name: string, wildcard: boolean | undefined): { isDeclared: boolean; unread?: string } {
    const limit = isPythonFile(module.filePath) ? this.pythonLimit(module.content) : undefined;
    // Past a limit it may declare the name, or not: no reason to drop the removal.
    if (limit !== undefined) return { isDeclared: false, unread: limit };
    if (!this.declaresReachable(module, name, wildcard)) return { isDeclared: false };
    if (!isPythonFile(module.filePath) || this.pythonModule(module.content).declarations.has(name)) return { isDeclared: true };
    return { isDeclared: true, unread: 'its definition has syntax the parser does not know, and was compared by text' };
  }

  /** Whether `module` declares `name` where the re-export reaches it: a Python star import skips names left out of `__all__`. */
  private declaresReachable(module: ReexportedModule, name: string, wildcard: boolean | undefined): boolean {
    return !(wildcard && hiddenFromPythonStar(module, name)) && this.declaresTopLevel(module, name);
  }

  private declaresTopLevel(module: ReexportedModule, name: string): boolean {
    if (isPythonFile(module.filePath)) return this.pythonModule(module.content).declarations.has(name) || this.missedPythonNames(module.content).includes(name);
    const sourceFile = this.getOrCreateSourceFile(module.filePath, module.content);
    return [
      ...sourceFile.getFunctions(),
      ...sourceFile.getClasses(),
      ...sourceFile.getEnums(),
      ...sourceFile.getVariableDeclarations(),
      ...sourceFile.getInterfaces(),
      ...sourceFile.getTypeAliases(),
    ].some((declaration) => declaration.getName() === name);
  }

  /**
   * Compares the old declaration of `symbolName` with the one it moved to, under the old name.
   * Undefined when the moved declaration has no such function, member, interface or type alias.
   */
  private compareMovedSymbol(
    filePath: string,
    oldContent: string,
    symbolName: string,
    moved: MovedDeclaration,
  ): SignatureComparisonResult | undefined {
    if (isPythonFile(filePath)) return this.comparePythonMove(filePath, oldContent, symbolName, moved);
    const exportedName = symbolName.split('.')[0];
    const toOldName = (name: string) => exportedName + name.slice(moved.importedName.length);
    const oldPath = `${filePath}.old`;

    const oldSig = this.extractSignatures(oldPath, oldContent).find((s) => s.name === symbolName);
    if (oldSig) {
      const newSig = this.extractSignatures(moved.filePath, moved.content)
        .find((s) => toOldName(s.name) === symbolName && (s.name === moved.importedName || s.name.startsWith(`${moved.importedName}.`)));
      return newSig && this.compareSignatures(oldSig, { ...newSig, name: symbolName });
    }
    const oldMembers = this.extractInterfaceMembers(oldPath, oldContent).get(symbolName);
    const newMembers = this.extractInterfaceMembers(moved.filePath, moved.content).get(moved.importedName);
    const oldType = this.extractTypeAliases(oldPath, oldContent).find((t) => t.name === symbolName);
    const newType = this.extractTypeAliases(moved.filePath, moved.content).find((t) => t.name === moved.importedName);
    if (oldMembers && newMembers) return this.compareInterfaces(symbolName, oldMembers, newMembers);
    if (oldType && newType) return this.compareTypeAliases(oldType, { ...newType, name: symbolName });
    if (oldMembers && newType) {
      const newAlias = this.aliasMembers(moved.filePath, moved.content, moved.importedName);
      return this.compareAcrossKinds(symbolName, oldMembers, newAlias, 'an interface', 'a type alias');
    }
    if (!oldType || !newMembers) return undefined;
    const oldAlias = this.aliasMembers(oldPath, oldContent, symbolName);
    // An inferred alias (`ReturnType<typeof f>`) has no member list in the source, so
    // spelling the inferred shape out as an interface has nothing to lose that could be compared.
    if (!oldAlias && /^ReturnType\s*</.test(oldType.type)) {
      return this.kindChangeResult(symbolName, [], `'${symbolName}' changed from an inferred type alias to an interface; the inferred shape is not compared`, 'warning');
    }
    return this.compareAcrossKinds(symbolName, oldAlias, newMembers, 'a type alias', 'an interface');
  }

  /**
   * An interface that became an object literal type alias, or the reverse: members compare as
   * between two interfaces, plus a warning for the kind. Any other alias type has no member
   * list to compare, so the change stays breaking.
   */
  private compareAcrossKinds(
    symbolName: string,
    oldMembers: InterfaceMemberInfo[] | undefined,
    newMembers: InterfaceMemberInfo[] | undefined,
    oldKind: string,
    newKind: string,
  ): SignatureComparisonResult {
    if (!oldMembers || !newMembers) {
      return this.kindChangeResult(symbolName, [], `'${symbolName}' changed from ${oldKind} to ${newKind} whose members cannot be compared`, 'error');
    }
    const members = this.compareInterfaces(symbolName, oldMembers, newMembers);
    return this.kindChangeResult(symbolName, members.breakingChanges, `'${symbolName}' changed from ${oldKind} to ${newKind}`, 'warning');
  }

  private kindChangeResult(
    symbolName: string,
    memberChanges: BreakingChange[],
    description: string,
    severity: BreakingChange['severity'],
  ): SignatureComparisonResult {
    return {
      symbolName,
      hasBreakingChanges: true,
      breakingChanges: [...memberChanges, { type: 'type-alias-changed', symbolName, description, severity }],
      nonBreakingChanges: [],
    };
  }

  /**
   * Compare functions between old and new content
   */
  private compareFunctions(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[]
  ): void {
    const oldSigs = this.extractSignatures(`${filePath}.old`, oldContent);
    const newSigs = this.extractSignatures(`${filePath}.new`, newContent);
    
    const oldSigMap = new Map(oldSigs.map(s => [s.name, s]));
    const newSigMap = new Map(newSigs.map(s => [s.name, s]));
    this.typeScope = { old: this.getOrCreateSourceFile(`${filePath}.old`, oldContent), new: this.getOrCreateSourceFile(`${filePath}.new`, newContent) };
    try {
      this.compareFunctionMaps(oldSigMap, newSigMap, results);
    } finally {
      this.typeScope = undefined;
    }
  }

  private compareFunctionMaps(oldSigMap: Map<string, SignatureInfo>, newSigMap: Map<string, SignatureInfo>, results: SignatureComparisonResult[]): void {
    for (const [name, oldSig] of oldSigMap) {
      if (oldSig.isExported === false) continue;
      const newSig = newSigMap.get(name);
      if (newSig) {
        const result = this.compareSignatures(oldSig, newSig);
        if (result.hasBreakingChanges || result.nonBreakingChanges.length > 0) {
          results.push(result);
        }
      } else {
        results.push(this.createRemovedResult(name, 'member-removed', `Function '${name}' was removed`, oldSig.line));
      }
    }
  }

  /**
   * Compare interface definitions between old and new content
   */
  private compareInterfaceDefinitions(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[]
  ): void {
    // The file's own extension, so the type checker resolves each member's type (literalSet); a .vue keeps its names.
    const versioned = (version: string) => (this.isVueFile(filePath) ? `${filePath}.${version}` : `${filePath}.${version}${path.extname(filePath)}`);
    const oldInterfaces = this.extractInterfaceMembers(versioned("old"), oldContent);
    const newInterfaces = this.extractInterfaceMembers(versioned("new"), newContent);

    for (const [name, oldMembers] of oldInterfaces) {
      const newMembers = newInterfaces.get(name);
      if (newMembers) {
        const result = this.compareInterfaces(name, oldMembers, newMembers);
        if (result.hasBreakingChanges || result.nonBreakingChanges.length > 0) {
          results.push(result);
        }
      } else {
        results.push(this.createRemovedResult(name, 'member-removed', `Interface '${name}' was removed`));
      }
    }
  }

  /**
   * Compare type alias definitions between old and new content
   */
  private compareTypeAliasDefinitions(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[]
  ): void {
    const oldTypes = this.extractTypeAliases(`${filePath}.old`, oldContent);
    const newTypes = this.extractTypeAliases(`${filePath}.new`, newContent);
    
    const oldTypeMap = new Map(oldTypes.map(t => [t.name, t]));
    const newTypeMap = new Map(newTypes.map(t => [t.name, t]));

    for (const [name, oldType] of oldTypeMap) {
      const newType = newTypeMap.get(name);
      if (newType) {
        const result = this.compareTypeAliases(oldType, newType);
        if (result.hasBreakingChanges) {
          results.push(result);
        }
      } else {
        results.push(this.createRemovedResult(name, 'type-alias-changed', `Type alias '${name}' was removed`));
      }
    }
  }

  /** Exported enums kept by the new content, member by member; a removed enum leaves the export set, see compareExportSets. */
  private compareEnumDefinitions(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[]
  ): void {
    const newEnums = this.enumMembers(`${filePath}.new`, newContent);
    for (const [name, oldMembers] of this.enumMembers(`${filePath}.old`, oldContent)) {
      const newMembers = newEnums.get(name);
      if (!newMembers) continue;
      const breakingChanges: BreakingChange[] = [];
      for (const [member, oldValue] of oldMembers) {
        const newValue = newMembers.get(member);
        if (!newMembers.has(member)) {
          breakingChanges.push({ type: 'member-removed', symbolName: `${name}.${member}`, severity: 'error', description: `Member '${member}' removed from enum '${name}'` });
        } else if (newValue !== oldValue) {
          // Compiles everywhere, but a value stored or sent elsewhere no longer maps to this member.
          breakingChanges.push({
            type: 'member-type-changed', symbolName: `${name}.${member}`, severity: 'warning',
            description: `Value of enum member '${name}.${member}' changed from ${oldValue} to ${newValue}`, oldValue, newValue,
          });
        }
      }
      const added = [...newMembers.keys()].filter((member) => !oldMembers.has(member));
      if (added.length > 0) breakingChanges.push(memberAddedChange(`Enum '${name}'`, name, added));
      if (breakingChanges.length > 0) results.push({ symbolName: name, hasBreakingChanges: true, breakingChanges, nonBreakingChanges: [] });
    }
  }

  /**
   * Members of each exported enum with their value as written: the initializer, or the
   * implicit number following the previous numeric one ('?' after a computed member).
   */
  private enumMembers(filePath: string, content: string): Map<string, Map<string, string>> {
    const enums = new Map<string, Map<string, string>>();
    for (const declaration of this.getOrCreateSourceFile(filePath, content).getEnums()) {
      if (!declaration.isExported()) continue;
      const members = new Map<string, string>();
      let next: number | undefined = 0;
      for (const member of declaration.getMembers()) {
        const initializer = member.getInitializer()?.getText();
        const value: string = initializer ?? (next === undefined ? '?' : String(next));
        const numeric: number = Number(value);
        next = Number.isFinite(numeric) && value.trim() !== '' ? numeric + 1 : undefined;
        members.set(member.getName(), value);
      }
      enums.set(declaration.getName(), members);
    }
    return enums;
  }

  /**
   * Reports each name the old file exports that the new one no longer does, however it was
   * exported (keyword, `export { x as y }`, default, `export =`, `export *`). A name whose
   * declaration is gone and that a comparison above already reports is not repeated, and a
   * file emptied or deleted is left to those comparisons. A re-export keeps a name exported,
   * and so does an `export *` from the module the name was re-exported from.
   */
  private compareExportSets(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[]
  ): void {
    if (newContent.trim() === '') return;
    const newExports = this.exportNames(`${filePath}.new`, newContent);
    const stillDeclared = new Set(this.declaredNames(filePath, 'new', newContent));
    const reported = new Set(results.map((result) => result.symbolName.split('.')[0]));
    const oldSource = this.getOrCreateSourceFile(`${filePath}.old`, oldContent);
    const reexportedFrom = new Map(this.exportClauseNames(oldSource).map(({ name, from }) => [name, from]));
    for (const name of this.exportNames(`${filePath}.old`, oldContent)) {
      const from = reexportedFrom.get(name);
      if (newExports.has(name) || (from !== undefined && newExports.has(wildcardExport(from)))) continue;
      if (reported.has(name) && !stillDeclared.has(name)) continue;
      results.push(this.createRemovedResult(name, 'member-removed', `Export '${name}' was removed`));
    }
  }

  /** Names `content` exports to importers: 'default' and 'export=' for those forms, `* from '<module>'` for `export *`. */
  private exportNames(filePath: string, content: string): Set<string> {
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const names = new Set([
      ...this.exportedDeclarationExportNames(sourceFile),
      ...this.exportClauseNames(sourceFile).map(({ name }) => name),
    ]);
    for (const assignment of sourceFile.getExportAssignments()) names.add(assignment.isExportEquals() ? 'export=' : 'default');
    return names;
  }

  private exportedDeclarationExportNames(sourceFile: SourceFile): string[] {
    const exported = [
      ...sourceFile.getFunctions(),
      ...sourceFile.getClasses(),
      ...sourceFile.getEnums(),
      ...sourceFile.getInterfaces(),
      ...sourceFile.getTypeAliases(),
    ].filter((declaration) => declaration.isExported());
    return [
      ...exported.map((declaration) => (declaration.isDefaultExport() ? 'default' : declaration.getName() ?? 'default')),
      ...sourceFile.getVariableStatements()
        .filter((statement) => statement.isExported())
        .flatMap((statement) => statement.getDeclarations().flatMap((declaration) => this.boundNames(declaration.getNameNode()))),
    ];
  }

  /** Identifiers a declaration binds: one name, or every element of a destructuring pattern. */
  private boundNames(nameNode: Node): string[] {
    if (Node.isIdentifier(nameNode)) return [nameNode.getText()];
    return descendantsOfKind(nameNode, SyntaxKind.BindingElement)
      .map((element) => element.getNameNode())
      .filter((node) => Node.isIdentifier(node))
      .map((node) => node.getText());
  }

  /** Names of `export { x as y }`, `export { x } from`, `export * as ns` and `export *` clauses, with their source module. */
  private exportClauseNames(sourceFile: SourceFile): Array<{ name: string; from?: string }> {
    return sourceFile.getExportDeclarations().flatMap((declaration) => {
      const from = declaration.getModuleSpecifierValue();
      if (!declaration.isNamespaceExport()) {
        return declaration.getNamedExports().map((specifier) => ({ name: specifier.getAliasNode()?.getText() ?? specifier.getName(), from }));
      }
      return [{ name: declaration.getNamespaceExport()?.getName() ?? wildcardExport(from), from }];
    });
  }

  /**
   * Top-level declarations plus the member names results use (`Class.method`, `Component.props`),
   * so a declared symbol with nothing comparable (an enum, a constant) is not reported as unknown.
   */
  private declaredNames(filePath: string, side: 'old' | 'new', content: string): string[] {
    if (isPythonFile(filePath)) return [...comparablePythonNames(this.pythonModule(content)), ...this.missedPythonNames(content)];
    if (isCSharpFile(filePath)) return csharpDeclaredNames(this.csharpApi(filePath, side, content));
    const sideFilePath = `${filePath}.${side}`;
    const names = [
      ...this.extractSignatures(sideFilePath, content).map((s) => s.name),
      ...this.extractInterfaceMembers(sideFilePath, content).keys(),
      ...this.extractTypeAliases(sideFilePath, content).map((t) => t.name),
    ];
    const sourceFile = this.getOrCreateSourceFile(sideFilePath, content);
    for (const declaration of [
      ...sourceFile.getClasses(),
      ...sourceFile.getEnums(),
      ...sourceFile.getVariableDeclarations(),
      ...sourceFile.getInterfaces(),
      ...sourceFile.getTypeAliases(),
    ]) {
      const name = declaration.getName();
      if (name) names.push(name);
    }
    if (this.isVueFile(filePath) && this.extractVueProps(sideFilePath, content).length > 0) {
      names.push(this.vuePropsName(filePath));
    }
    return names;
  }

  private vuePropsName(filePath: string): string {
    return `${path.basename(filePath, path.extname(filePath))}.props`;
  }

  /** Top-level names the parser may have missed, from the text scan; none when it read the whole file. */
  private missedPythonNames(content: string): string[] {
    return isReadInPart(this.pythonModule(content)) ? [...this.scannedPython(content).declarations.keys()] : [];
  }

  /** `exportedDeclarationNames`, and the names a Python file read in part may export too: to say that a name is absent. */
  public possiblyExportedNames(filePath: string, content: string): Set<string> {
    const names = this.exportedDeclarationNames(filePath, content);
    return isPythonFile(filePath) ? new Set([...names, ...this.missedPythonNames(content)]) : names;
  }

  /** Why `content` was not read as a Python module; undefined when it was. */
  public pythonLimit(content: string): string | undefined {
    return this.pythonModule(content).limit;
  }

  /** A parse cut by the time limit may succeed in a later comparison. */
  private forgetCutPythonModules(): void {
    for (const [content, module] of this.pythonModules) if (module.limit === PYTHON_PARSE_TIME_LIMIT) this.pythonModules.delete(content);
  }

  private pythonModule(content: string): PythonModule {
    const known = this.pythonModules.get(content);
    if (known) return known;
    const module = readPythonModule(content);
    if (this.pythonModules.size >= MAX_PYTHON_MODULES) this.pythonModules.delete([...this.pythonModules.keys()][0]);
    this.pythonModules.set(content, module);
    return module;
  }

  /**
   * Public names of a Python module, methods included, that are gone or whose signature changed. What cannot be compared
   * for sure and is not the same on both sides ends in one "Not compared" note: never in silence, never as a removal.
   */
  private comparePythonModules(filePath: string, before: PythonModule, after: PythonModule): SignatureComparisonResult[] {
    const limits = [before.limit && `the old version: ${before.limit}`, after.limit && `the new version: ${after.limit}`].filter(Boolean);
    if (limits.length > 0) return [notComparedResult(filePath, limits.join('; '))];
    const results: SignatureComparisonResult[] = [];
    const unsure: string[] = [];
    for (const name of new Set([...before.declarations.keys(), ...before.skipped.keys()])) {
      const reach = pythonReach(name, before);
      if (!reach) continue;
      const { result, isUnsure } = this.comparePythonName(name, before, after);
      const isChanged = result !== undefined && (result.hasBreakingChanges || result.nonBreakingChanges.length > 0);
      if (isChanged && reach === 'public') results.push(result);
      // A private class is compared for the public classes that inherit from it: their callers are not known by its name.
      if (isUnsure || (isChanged && reach === 'inherited')) unsure.push(name);
    }
    unsure.push(...newRequiredConstructors(before, after));
    const notes = pythonNotes(unsure, before.unread !== after.unread);
    if (notes.length > 0) results.push(notComparedResult(filePath, notes.join('; ')));
    return results;
  }

  /**
   * What the text scan says of the public top-level names that the parser did not settle. An unread line must not hide a
   * removal, so this only adds to `comparePythonModules`, whose note stays.
   */
  private compareScannedPython(oldContent: string, newContent: string): SignatureComparisonResult[] {
    const [before, after] = [this.pythonModule(oldContent), this.pythonModule(newContent)];
    const [old, now] = [this.scannedPython(oldContent), this.scannedPython(newContent)];
    return [...old.declarations.keys()].filter(isPublicPythonName).flatMap((name) => {
      const { result } = this.comparePythonName(name, old, now);
      const isChanged = result !== undefined && (result.hasBreakingChanges || result.nonBreakingChanges.length > 0);
      return isChanged && !isSettledByParser(name, before, after, !now.declarations.has(name)) ? [result] : [];
    });
  }

  private scannedPython(content: string): PythonModule {
    const module = this.pythonModule(content);
    module.scanned ??= scannedPythonModule(content);
    return module.scanned;
  }

  private comparePythonName(name: string, before: PythonModule, after: PythonModule): { result?: SignatureComparisonResult; isUnsure?: boolean } {
    const old = before.declarations.get(name);
    const now = after.declarations.get(name);
    if (!old) {
      const isChanged = now !== undefined || before.skipped.get(name) !== after.skipped.get(name);
      return { isUnsure: isChanged && before.skipped.has(name) && !isClassAttribute(name, before) };
    }
    if (now) {
      const result = old.signature && now.signature && this.comparePythonFunctions(old.signature, now.signature);
      return { result, isUnsure: isOtherwiseChanged(name, before, after) };
    }
    if (after.skipped.has(name)) return { isUnsure: true };
    const parent = name.slice(0, Math.max(name.lastIndexOf('.'), 0));
    // The class that is gone is reported, not each of its members.
    if (parent && after.declarations.get(parent)?.kind !== 'class') return { isUnsure: !isPublicPythonName(parent.slice(parent.lastIndexOf('.') + 1)) };
    if (after.unread !== before.unread || isClassAttribute(name, before)) return {};
    return { result: this.createRemovedResult(name, 'member-removed', `${PYTHON_KIND_LABELS[old.kind]} '${name}' was removed`, old.line) };
  }

  /** Undefined when the module `moved` does not declare the symbol for sure. A class is compared with its members, in one result. */
  private comparePythonMove(filePath: string, oldContent: string, symbolName: string, moved: MovedDeclaration): SignatureComparisonResult | undefined {
    const [exportedName] = symbolName.split('.', 1);
    const movedName = moved.importedName + symbolName.slice(exportedName.length);
    // A definition that only the text scan saw is compared by it on both sides, or its new parameters would go unseen.
    const isParsed = this.pythonModule(oldContent).declarations.has(symbolName) && this.pythonModule(moved.content).declarations.has(movedName);
    const read = (content: string) => (isParsed ? this.pythonModule(content) : this.scannedPython(content));
    const target = read(moved.content);
    if (!target.declarations.has(movedName)) return undefined;
    const results = this.comparePythonModules(
      filePath,
      pythonModuleView(read(oldContent), symbolName, symbolName),
      pythonModuleView(target, movedName, symbolName),
    );
    // Without `breaksCallsWithArgs`: it counts the arguments of one function, and the calls found are those of the class.
    const isClass = target.declarations.get(movedName)?.kind === 'class';
    const breakingChanges = results.flatMap((result) => result.breakingChanges)
      .map(({ breaksCallsWithArgs, ...change }) => (isClass || breaksCallsWithArgs === undefined ? change : { ...change, breaksCallsWithArgs }));
    return { symbolName, hasBreakingChanges: breakingChanges.length > 0, breakingChanges, nonBreakingChanges: results.flatMap((result) => result.nonBreakingChanges) };
  }

  /**
   * `compareSignatures`, except that adding or dropping an annotation is not a contract change (Python does not
   * check it at a call), and switching between `def` and `async def` is: callers then get, or stop getting, a coroutine.
   */
  private comparePythonFunctions(oldSig: SignatureInfo, newSig: SignatureInfo): SignatureComparisonResult {
    const result = this.compareSignatures(oldSig, newSig);
    const annotationOnly = (change: BreakingChange) =>
      (change.type === 'parameter-type-changed' || change.type === 'return-type-changed') && (change.oldValue === '' || change.newValue === '');
    const breakingChanges = result.breakingChanges.filter((change) => !annotationOnly(change));
    const nonBreakingChanges = [
      ...result.nonBreakingChanges,
      ...result.breakingChanges.filter(annotationOnly).map((change) => `${change.description} (annotation added or removed)`),
    ];
    if (oldSig.isAsync !== newSig.isAsync) {
      breakingChanges.push({
        type: 'return-type-changed', symbolName: newSig.name, severity: 'error', line: newSig.line,
        description: newSig.isAsync ? `'${newSig.name}' became async: callers now get a coroutine` : `'${newSig.name}' is no longer async: callers no longer get a coroutine`,
        oldValue: oldSig.isAsync ? 'async' : 'sync', newValue: newSig.isAsync ? 'async' : 'sync',
      });
    }
    return { ...result, hasBreakingChanges: breakingChanges.length > 0, breakingChanges, nonBreakingChanges };
  }

  /**
   * Create a result for a removed symbol
   */
  private createRemovedResult(
    name: string,
    type: BreakingChangeType,
    description: string,
    line?: number
  ): SignatureComparisonResult {
    return {
      symbolName: name,
      hasBreakingChanges: true,
      breakingChanges: [{
        type,
        symbolName: name,
        description,
        severity: 'error',
        line,
      }],
      nonBreakingChanges: [],
    };
  }

  private getOrCreateSourceFile(filePath: string, content: string): SourceFile {
    // Always remove existing file to avoid stale type references
    const existing = this.project.getSourceFile(filePath);
    if (existing) {
      this.project.removeSourceFile(existing);
    }
    if (!this.isVueFile(filePath)) return this.project.createSourceFile(filePath, content);
    // Same-length script view: signature lines stay those of the `.vue` file.
    const sfc = parseSfc(filePath, content);
    return this.project.createSourceFile(filePath, sfc.scriptView, { scriptKind: scriptKindOf(sfc.scripts) });
  }

  private isVueFile(filePath: string): boolean {
    return /\.vue(?:\.(?:old|new))?$/i.test(filePath);
  }

  private compareVueProps(
    filePath: string,
    oldContent: string,
    newContent: string,
    results: SignatureComparisonResult[],
  ): void {
    const oldProps = this.extractVueProps(`${filePath}.old`, oldContent);
    const newProps = this.extractVueProps(`${filePath}.new`, newContent);
    const componentName = this.vuePropsName(filePath);
    const oldMembers = oldProps;
    const newMembers = newProps;
    if (oldMembers.length === 0 && newMembers.length === 0) return;

    const comparison = this.compareInterfaces(componentName, oldMembers, newMembers);
    if (comparison.hasBreakingChanges || comparison.nonBreakingChanges.length > 0) {
      results.push(comparison);
    }
  }

  private extractVueProps(filePath: string, content: string): InterfaceMemberInfo[] {
    const sourceFile = this.getOrCreateSourceFile(filePath, content);
    const defineProps = descendantsOfKind(sourceFile, SyntaxKind.CallExpression)
      .find(call => call.getExpression().getText() === 'defineProps');
    if (!defineProps) return this.extractDecoratedVueProps(sourceFile);

    const typeArgument = defineProps.getTypeArguments()[0];
    if (typeArgument?.getKind() === SyntaxKind.TypeLiteral) {
      return this.extractTypeLiteralProperties(typeArgument.asKindOrThrow(SyntaxKind.TypeLiteral));
    }
    if (typeArgument?.getKind() === SyntaxKind.TypeReference) {
      const typeName = typeArgument.getText().split('<', 1)[0];
      const interfaceDeclaration = sourceFile.getInterface(typeName)?.getMembers();
      const typeAliasNode = sourceFile.getTypeAlias(typeName)?.getTypeNode();
      const declaration = interfaceDeclaration
        ?? typeAliasNode?.asKind(SyntaxKind.TypeLiteral)?.getMembers();
      if (declaration) {
        return declaration
        .filter(member => member.getKind() === SyntaxKind.PropertySignature)
        .map(member => {
          const property = member.asKindOrThrow(SyntaxKind.PropertySignature);
          return {
            name: property.getName(),
            kind: 'property' as const,
            type: this.safeGetTypeNodeText(property.getTypeNode(), 'unknown'),
            isOptional: property.hasQuestionToken(),
            isReadonly: property.isReadonly(),
          };
        });
      }
    }

    const runtimeObject = defineProps.getArguments()[0]?.asKind(SyntaxKind.ObjectLiteralExpression);
    if (!runtimeObject) return [];
    return runtimeObject.getProperties()
      .filter(property => property.getKind() === SyntaxKind.PropertyAssignment)
      .map(property => {
        const assignment = property.asKindOrThrow(SyntaxKind.PropertyAssignment);
        const initializer = assignment?.getInitializer()?.asKind(SyntaxKind.ObjectLiteralExpression);
        const required = initializer?.getProperty('required')?.getText().includes('true') ?? false;
        const type = initializer?.getProperty('type')?.getText() ?? 'unknown';
        return {
          name: assignment.getName(),
          kind: 'property' as const,
          type,
          isOptional: !required,
          isReadonly: false,
        };
      });
  }

  private extractDecoratedVueProps(sourceFile: SourceFile): InterfaceMemberInfo[] {
    const props: InterfaceMemberInfo[] = [];
    for (const classDeclaration of sourceFile.getClasses()) {
      for (const property of classDeclaration.getProperties()) {
        const decorator = property.getDecorators().find(candidate => {
          const name = candidate.getName();
          return name === 'Prop' || name === 'Model';
        });
        if (!decorator) continue;
        const argument = decorator.getArguments()[0]?.asKind(SyntaxKind.ObjectLiteralExpression);
        const required = argument?.getProperty('required')?.getText().includes('true') ?? false;
        props.push({
          name: property.getName(),
          kind: 'property',
          type: this.safeGetTypeNodeText(property.getTypeNode(), 'unknown'),
          isOptional: !required,
          isReadonly: property.isReadonly(),
        });
      }
    }
    return props;
  }

  /**
   * Whether a parameter type only gained optional properties: an object literal, a type the file
   * declares (`{ a?: T }` to `Options`), or an intersection that keeps its old parts and adds such
   * types (`A` to `A & { b?: U }`). The types differ as text, yet every argument that fitted the old
   * type still fits the new one, so no call site breaks. A kept part must be known and name none of
   * the new properties: `A & { b?: U }` narrows `b` when `A` already has it.
   */
  private isOptionalPropertyWidening(oldType: string, newType: string): boolean {
    const [oldInner, newInner] = [this.readonlyArgument(oldType), this.readonlyArgument(newType)];
    // `Readonly<…>` on both sides keeps the comparison: it changes no property's presence or type.
    if (oldInner !== undefined && newInner !== undefined) return this.isOptionalPropertyWidening(oldInner, newInner);
    const oldParts = this.intersectionParts(oldType);
    const newParts = this.intersectionParts(newType);
    const kept = oldParts.filter((part) => newParts.includes(part));
    const removed = oldParts.filter((part) => !newParts.includes(part));
    const added = newParts.filter((part) => !oldParts.includes(part));
    if (added.length === 0) return false;
    const oldProperties = this.partsProperties(removed, this.typeScope?.old);
    const newProperties = this.partsProperties(added, this.typeScope?.new);
    const keptNames = this.partsProperties(kept, this.typeScope?.new)?.map((property) => property.name);
    return oldProperties !== null && newProperties !== null && keptNames !== undefined
      && !newProperties.some((property) => keptNames.includes(property.name))
      && !this.compareInterfaces('parameter', oldProperties, newProperties).hasBreakingChanges;
  }

  /** `X` when the whole type is `Readonly<X>`, else undefined. */
  private readonlyArgument(typeText: string): string | undefined {
    const typeNode = this.getOrCreateSourceFile(PARAMETER_TYPE_FILE, `type T = ${typeText};`).getTypeAlias('T')?.getTypeNode();
    if (!Node.isTypeReference(typeNode) || typeNode.getTypeName().getText() !== 'Readonly') return undefined;
    const [argument, ...rest] = typeNode.getTypeArguments();
    return argument !== undefined && rest.length === 0 ? argument.getText() : undefined;
  }

  /** The parts of an intersection type as written, or the type itself. */
  private intersectionParts(typeText: string): string[] {
    const typeNode = this.getOrCreateSourceFile(PARAMETER_TYPE_FILE, `type T = ${typeText};`).getTypeAlias('T')?.getTypeNode();
    return Node.isIntersectionTypeNode(typeNode) ? typeNode.getTypeNodes().map((part) => part.getText()) : [typeText.trim()];
  }

  /** The properties of every part, or null when one is not an object literal nor a property-only type the file declares. */
  private partsProperties(parts: readonly string[], scope: SourceFile | undefined): InterfaceMemberInfo[] | null {
    const properties: InterfaceMemberInfo[] = [];
    for (const part of parts) {
      const found = this.parseTypeLiteralProperties(part) ?? this.declaredProperties(part, scope);
      if (found === null) return null;
      properties.push(...found);
    }
    return properties;
  }

  /** The properties of an interface (no `extends`) or object-literal alias named `name` in `scope`; null otherwise. */
  private declaredProperties(name: string, scope: SourceFile | undefined): InterfaceMemberInfo[] | null {
    if (scope === undefined || !/^[A-Za-z_$][\w$]*$/.test(name)) return null;
    const iface = scope.getInterface(name);
    if (iface !== undefined) {
      const plain = iface.getExtends().length === 0 && iface.getTypeParameters().length === 0;
      return plain && iface.getMembers().length === iface.getProperties().length ? this.membersOf(iface) : null;
    }
    const typeNode = scope.getTypeAlias(name)?.getTypeNode();
    return Node.isTypeLiteral(typeNode) ? this.parseTypeLiteralProperties(typeNode.getText()) : null;
  }

  /** Properties of a `{ ... }` type, or null when the type is anything else or has non-property members. */
  private parseTypeLiteralProperties(typeText: string): InterfaceMemberInfo[] | null {
    const typeLiteral = this.getOrCreateSourceFile(PARAMETER_TYPE_FILE, `type T = ${typeText};`)
      .getTypeAlias('T')?.getTypeNode()?.asKind(SyntaxKind.TypeLiteral);
    if (!typeLiteral) return null;
    const properties = this.extractTypeLiteralProperties(typeLiteral);
    return properties.length === typeLiteral.getMembers().length ? properties : null;
  }

  private extractTypeLiteralProperties(typeLiteral: TypeLiteralNode): InterfaceMemberInfo[] {
    return typeLiteral.getMembers()
      .filter(member => member.getKind() === SyntaxKind.PropertySignature)
      .map(member => {
        const property = member.asKindOrThrow(SyntaxKind.PropertySignature);
        return {
          name: property.getName(),
          kind: 'property' as const,
          type: this.safeGetTypeNodeText(property.getTypeNode(), 'unknown'),
          isOptional: property.hasQuestionToken(),
          isReadonly: property.isReadonly(),
        };
      });
  }

  private extractFunctionSignature(func: import('ts-morph').FunctionDeclaration): SignatureInfo | null {
    const name = func.getName();
    if (!name) return null;

    return {
      name,
      kind: 'function',
      isExported: func.isExported(),
      parameters: this.extractParameters(func.getParameters()),
      returnType: this.safeGetTypeNodeText(func.getReturnTypeNode(), ''),
      isAsync: func.isAsync(),
      typeParameters: func.getTypeParameters().map(tp => this.safeGetText(tp)),
      line: startLineOf(func),
    };
  }

  private extractParameters(params: ParameterDeclaration[]): ParameterInfo[] {
    let patterns = 0;
    return params.map((param, index) => {
      const fields = bindingFields(param.getNameNode());
      return {
        name: param.getName(),
        type: this.safeGetTypeNodeText(param.getTypeNode(), 'unknown'),
        isOptional: param.isOptional(),
        hasDefault: param.hasInitializer(),
        isRest: param.isRestParameter(),
        position: index,
        ...(fields ? { pattern: { index: patterns++, fields } } : {}),
      };
    });
  }

  /**
   * Read the declared syntax instead of asking TypeScript's semantic checker.
   * A review diff commonly omits the full project context, so semantic type
   * resolution can throw for unresolved imports even when the declaration is valid.
   */
  private safeGetTypeNodeText(typeNode: { getText?: () => string } | undefined, fallback: string): string {
    if (!typeNode) return fallback;
    try {
      return canonicalTypeText(typeNode) || fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * Safely get text from a node
   */
  private safeGetText(node: { getText?: () => string } | undefined): string {
    if (!node) return '';
    try {
      return node.getText?.() ?? '';
    } catch {
      return '';
    }
  }

  private getVisibility(
    node: { getScope?: () => import('ts-morph').Scope }
  ): 'public' | 'private' | 'protected' {
    const scope = node.getScope?.();
    if (!scope) return 'public';
    
    const scopeText = scope.toString().toLowerCase();
    if (scopeText.includes('private')) return 'private';
    if (scopeText.includes('protected')) return 'protected';
    return 'public';
  }

  private compareParameters(
    oldSig: SignatureInfo,
    newSig: SignatureInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[]
  ): void {
    const oldParams = oldSig.parameters;
    const newParams = newSig.parameters;

    // Build maps for comparison
    const oldParamMap = new Map(oldParams.map(p => [parameterKey(p), p]));
    const newParamMap = new Map(newParams.map(p => [parameterKey(p), p]));

    // Check for removed parameters
    this.detectRemovedParameters(oldParams, newParamMap, newSig, breakingChanges);

    // Check each new parameter
    this.detectNewAndChangedParameters(newParams, oldParamMap, newSig, breakingChanges, nonBreakingChanges);

    // Check for position changes (can break positional calls)
    this.detectPositionChanges(oldParams, newParams, nonBreakingChanges);
  }

  /**
   * Detect parameters that were removed
   */
  private detectRemovedParameters(
    oldParams: ParameterInfo[],
    newParamMap: Map<string, ParameterInfo>,
    newSig: SignatureInfo,
    breakingChanges: BreakingChange[]
  ): void {
    for (const oldParam of oldParams) {
      if (!newParamMap.has(parameterKey(oldParam))) {
        breakingChanges.push({
          type: 'parameter-removed',
          symbolName: newSig.name,
          description: `Parameter '${oldParam.name}' was removed`,
          severity: 'error',
          oldValue: `${oldParam.name}: ${oldParam.type}`,
          line: newSig.line,
          ...(oldParam.isOptional || oldParam.hasDefault || oldParam.isRest
            ? { breaksCallsWithArgs: oldParam.position + 1 }
            : {}),
        });
      }
    }
  }

  /**
   * Detect new parameters and changes to existing parameters
   */
  private detectNewAndChangedParameters(
    newParams: ParameterInfo[],
    oldParamMap: Map<string, ParameterInfo>,
    newSig: SignatureInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[]
  ): void {
    for (const newParam of newParams) {
      const oldParam = oldParamMap.get(parameterKey(newParam));

      if (!oldParam) {
        this.handleNewParameter(newParam, newSig, breakingChanges, nonBreakingChanges);
        continue;
      }

      this.handleChangedParameter(oldParam, newParam, newSig, breakingChanges, nonBreakingChanges);
    }
  }

  /**
   * Handle a newly added parameter
   */
  private handleNewParameter(
    newParam: ParameterInfo,
    newSig: SignatureInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[]
  ): void {
    const isOptionalOrDefault = newParam.isOptional || newParam.hasDefault;
    if (isOptionalOrDefault) {
      nonBreakingChanges.push(`New optional parameter '${newParam.name}' added`);
    } else {
      breakingChanges.push({
        type: 'parameter-added-required',
        symbolName: newSig.name,
        description: `New required parameter '${newParam.name}' added`,
        severity: 'error',
        newValue: `${newParam.name}: ${newParam.type}`,
        line: newSig.line,
      });
    }
  }

  /**
   * Handle changes to an existing parameter
   */
  private handleChangedParameter(
    oldParam: ParameterInfo,
    newParam: ParameterInfo,
    newSig: SignatureInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[]
  ): void {
    this.compareBindingFields(oldParam, newParam, newSig, breakingChanges, nonBreakingChanges);

    // Check type change
    if (oldParam.type !== newParam.type && this.isOptionalPropertyWidening(oldParam.type, newParam.type)) {
      nonBreakingChanges.push(`Parameter '${newParam.name}' gained optional properties`);
    } else if (oldParam.type !== newParam.type) {
      breakingChanges.push({
        type: 'parameter-type-changed',
        symbolName: newSig.name,
        description: `Type of parameter '${newParam.name}' changed from '${oldParam.type}' to '${newParam.type}'`,
        severity: 'error',
        oldValue: oldParam.type,
        newValue: newParam.type,
        line: newSig.line,
      });
    }

    // Check optional → required
    const wasOptional = oldParam.isOptional || oldParam.hasDefault;
    const isNowRequired = !newParam.isOptional && !newParam.hasDefault;
    if (wasOptional && isNowRequired) {
      breakingChanges.push({
        type: 'parameter-optional-to-required',
        symbolName: newSig.name,
        description: `Parameter '${newParam.name}' changed from optional to required`,
        severity: 'error',
        line: newSig.line,
      });
    }
  }

  /**
   * Same-position binding patterns: a dropped or renamed key is breaking, a new key is not.
   */
  private compareBindingFields(
    oldParam: ParameterInfo,
    newParam: ParameterInfo,
    newSig: SignatureInfo,
    breakingChanges: BreakingChange[],
    nonBreakingChanges: string[]
  ): void {
    const oldFields = oldParam.pattern?.fields ?? [];
    const newFields = newParam.pattern?.fields ?? [];
    for (const field of oldFields.filter(f => !newFields.includes(f))) {
      breakingChanges.push({
        type: 'parameter-removed',
        symbolName: newSig.name,
        description: `Field '${field}' of destructured parameter '${oldParam.name}' was removed`,
        severity: 'error',
        oldValue: `${oldParam.name}: ${oldParam.type}`,
        newValue: `${newParam.name}: ${newParam.type}`,
        line: newSig.line,
      });
    }
    for (const field of newFields.filter(f => !oldFields.includes(f))) {
      nonBreakingChanges.push(`Destructured parameter '${newParam.name}' gained field '${field}'`);
    }
  }

  /**
   * Detect parameter position changes
   */
  private detectPositionChanges(
    oldParams: ParameterInfo[],
    newParams: ParameterInfo[],
    nonBreakingChanges: string[]
  ): void {
    const minLength = Math.min(oldParams.length, newParams.length);
    for (let i = 0; i < minLength; i++) {
      if (parameterKey(oldParams[i]) !== parameterKey(newParams[i])) {
        nonBreakingChanges.push(
          `Parameter order changed at position ${i}: '${oldParams[i].name}' → '${newParams[i].name}'`
        );
      }
    }
  }
}

const TYPE_PRINTER = ts.createPrinter({ removeComments: true });

/**
 * The declared type as compared and shown: printed without comments, on one line, at any length. The raw text made a
 * reformatted or commented type look changed, and a type over 200 characters read as `unknown` (#607).
 */
function canonicalTypeText(typeNode: { getText?: () => string }): string {
  if (!Node.isNode(typeNode)) return (typeNode.getText?.() ?? '').replaceAll(/\s+/g, ' ').trim();
  // The printer ends every member with `;`: `{ a: string; }` reads as written, `{ a: string }`.
  return TYPE_PRINTER.printNode(ts.EmitHint.Unspecified, typeNode.compilerNode, typeNode.getSourceFile().compilerNode)
    .replaceAll(/\s+/g, ' ').replaceAll('; }', ' }').trim();
}

/**
 * Comparison key: a binding pattern's text changes with each field, so it is matched by its rank among patterns.
 * shortcut: a pattern turned into a plain parameter (or back) reads as removed + added, upgrade when types are compared.
 */
function parameterKey(param: ParameterInfo): string {
  return param.pattern ? `#${param.pattern.index}` : param.name;
}

/**
 * Keys callers pass into a binding pattern: `a`, nested `a.b`, array slot `0`; rest elements and local names are not keys.
 * shortcut: dropping a rest element is not reported, upgrade when callers' extra keys are tracked.
 */
function bindingFields(node: Node, prefix = ''): string[] | undefined {
  if (!Node.isObjectBindingPattern(node) && !Node.isArrayBindingPattern(node)) return undefined;
  const fields: string[] = [];
  for (const [index, element] of node.getElements().entries()) {
    if (!Node.isBindingElement(element) || element.getDotDotDotToken()) continue;
    const key = Node.isObjectBindingPattern(node) ? propertyKey(element) : String(index);
    const nested = bindingFields(element.getNameNode(), `${prefix}${key}.`);
    fields.push(...(nested?.length ? nested : [prefix + key]));
  }
  return fields;
}

/** `a`, `'a'` and `['a']` name the same property. */
function propertyKey(element: BindingElement): string {
  const nameNode = element.getPropertyNameNode() ?? element.getNameNode();
  const key = Node.isComputedPropertyName(nameNode) ? nameNode.getExpression() : nameNode;
  return Node.isStringLiteral(key) || Node.isNumericLiteral(key) ? key.getLiteralText() : key.getText();
}

/**
 * Python counterpart of `reexportsOf`: every `from m import x [as name]` binds `name` in the module, so importers
 * still find it; `from m import *` may, unless `name` is private.
 */
function pythonReexportsOf(content: string, name: string): Array<{ specifier: string; importedName: string; wildcard?: boolean }> {
  return pythonReExports(content).reExports.flatMap(({ specifier, names }) => {
    if (names === 'all') return pythonStarExports(name, undefined) ? [{ specifier, importedName: name, wildcard: true }] : [];
    const exported = names.find((pair) => pair.exported === name);
    return exported ? [{ specifier, importedName: exported.imported }] : [];
  });
}

/** Whether `from target import *` leaves `name` out: a Python target whose `__all__` does not list it. */
function hiddenFromPythonStar(target: ReexportedModule, name: string): boolean {
  return isPythonFile(target.filePath) && !pythonStarExports(name, pythonReExports(target.content).starNames);
}

/** Specifiers of `import()` calls and types, `require()` calls and `import x = require()`. */
function dynamicSpecifiers(sourceFile: SourceFile): string[] {
  const specifiers: string[] = [];
  for (const call of descendantsOfKind(sourceFile, SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    const [argument] = call.getArguments();
    const isLoader = callee.getKind() === SyntaxKind.ImportKeyword || callee.getText() === 'require';
    if (isLoader && Node.isStringLiteral(argument)) specifiers.push(argument.getLiteralValue());
  }
  for (const importType of descendantsOfKind(sourceFile, SyntaxKind.ImportType)) {
    const literal = importType.getArgument().getFirstDescendantByKind(SyntaxKind.StringLiteral);
    if (literal) specifiers.push(literal.getLiteralValue());
  }
  for (const reference of descendantsOfKind(sourceFile, SyntaxKind.ExternalModuleReference)) {
    const expression = reference.getExpression();
    if (Node.isStringLiteral(expression)) specifiers.push(expression.getLiteralValue());
  }
  return specifiers;
}

/** Members `newType` adds to the union `oldType` (a lone type counts as a one-member union); undefined unless it only adds. */
function addedUnionMembers(oldType: TypeAliasInfo, newType: TypeAliasInfo): string[] | undefined {
  if (!newType.unionMembers) return undefined;
  const before = oldType.unionMembers ?? [oldType.type];
  const after = new Set(newType.unionMembers);
  if (!before.every((member) => after.has(member))) return undefined;
  const added = newType.unionMembers.filter((member) => !before.includes(member));
  return added.length > 0 ? added : undefined;
}

/** Literals `now` adds to the sorted set `old` (both as `literalSet` writes them); undefined unless it only adds. */
function addedLiterals(old: string, now: string): string[] | undefined {
  const before = new Set(splitLiterals(old));
  const after = splitLiterals(now);
  const kept = new Set(after);
  if (![...before].every((literal) => kept.has(literal))) return undefined;
  const added = after.filter((literal) => !before.has(literal));
  return added.length > 0 ? added : undefined;
}

/** The members of a `literalSet` text: ` | ` inside a quoted literal (`"a | b"`) is part of it, an escaped quote does not close it. */
export function splitLiterals(text: string): string[] {
  const parts: string[] = [];
  let quote = '';
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote !== '') {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (text.startsWith(' | ', index)) {
      parts.push(text.slice(start, index));
      start = index + 3;
      index += 2;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** A union or enum that gained members: compatible for its producers, breaking for consumers that handle every member. */
function memberAddedChange(subject: string, symbolName: string, added: string[], oldValue?: string, newValue?: string): BreakingChange {
  return {
    type: 'member-added', symbolName, severity: 'warning', oldValue, newValue,
    description: `${subject} gained member(s) ${added.join(', ')}: consumers that handle every member (exhaustive switch, Record, mapped type) must handle them too`,
  };
}
