/**
 * Decorator applications of TS/JS files (#414): the rows the call graph index stores per file.
 * Types and their closed value lists: built by `decoratorApplications.ts` and `importBindings.ts`,
 * read by `decoratorQuery.ts`.
 */

export type DecoratorTarget = "class" | "method" | "property" | "accessor" | "parameter" | "other"
  | "field" | "event" | "return" | "assembly" | "module";
export type IdentityKind = "local" | "imported" | "global" | "unresolved";

export const DECORATOR_TARGETS: readonly DecoratorTarget[] = [
  "class", "method", "property", "accessor", "parameter", "other", "field", "event", "return", "assembly", "module",
];
export const IDENTITY_KINDS: readonly IdentityKind[] = ["local", "imported", "global", "unresolved"];

/** Files whose decorators are listed: every TS/JS extension; Vue/Svelte SFC scripts are out of scope. */
export const DECORATOR_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
/** C# files whose attributes are listed (#924). */
export const CSHARP_ATTRIBUTE_FILE = /\.cs$/i;

/** Arguments: pure data built from tree nodes, never evaluated (ADR-414 section 4). */
export type DecoratorValue =
  | { status: "resolved"; value: string | number | boolean | null | { identifier: string } | { type: string } }
  | { status: "resolved" | "partial"; value: DecoratorValue[] }
  | { status: "resolved" | "partial"; value: Record<string, DecoratorValue> }
  | { status: "unresolved"; text: string; textTruncated?: true };

export type DecoratorArgument =
  (DecoratorValue | { status: "partial"; valueTruncated: true })
  & { text: string; textTruncated?: true; name?: string; nameKind?: "property" | "parameter" };

export interface DecoratorIdentity {
  kind: IdentityKind;
  /** Exported or declared name; last segment when unresolved. */
  name: string | null;
  /** Absolute normalized path in the DB, specifier when `moduleIsPackage`. */
  module: string | null;
  moduleIsPackage: boolean;
  /** Module as imported, before barrel following. */
  importedFrom: string | null;
  /** Import specifier as written (import-bound rows). */
  specifier: string | null;
  /** Barrels read, at most 10. */
  via: string[];
  /** Why approximate (imported) or missing (unresolved). */
  reason: string | null;
  /** C#: the full type name when the workspace proves it (#924). */
  resolvedType?: string | null;
}

/** One row of `decorator_applications`; positions 1-based; strings capped at 256 characters ending with "…". */
export interface DecoratorApplicationRow {
  /** Source order in the file. */
  ordinal: number;
  target: DecoratorTarget;
  /** Null for unsupported targets. */
  declaration: string | null;
  className: string | null;
  isStatic: boolean;
  visibility: "public" | "private" | "protected" | "#" | "internal" | "protected internal" | "private protected" | null;
  /** As written: "A", "ns.Auth". C#: canonical, leaf-built (no whitespace or comment). */
  spelled: string;
  isCall: boolean;
  identity: DecoratorIdentity;
  arguments: DecoratorArgument[];
  argumentsTruncated?: true;
  /** Real count when `argumentsTruncated`. */
  argumentCount?: number;
  capped?: true;
  decoratorLine: number;
  decoratorCol: number;
  declarationLine: number | null;
  declarationCol: number | null;
  /** C# only: the directive block and the namespaces and types enclosing the site, for identity resolution. */
  lookup?: { block: number; container: string };
}

/**
 * One class or method declaration of a TS/JS file, decorated or not (#868, ADR-414 addendum A1): the
 * declarations the missing-decorator check can find eligible. Positions follow `declarationLine`/`declarationCol`,
 * so a member joins its applications by position, and a method joins its class by `classLine`/`classCol`.
 */
/** One base type of a C# class as written (#925): resolved at check time, never stored resolved. */
export interface CsharpBaseRef {
  /** Written qualifier without the simple name: "A.B", "global::A.B" (rooted), "M::" (alias); null when none. <= 512 chars. */
  qualifier: string | null;
  /** Simple name as written, `@` removed. <= 512 chars. */
  name: string;
  /** Type argument count: `Entity<TId>` is 1. */
  arity: number;
}

export interface ClassMemberRow {
  ordinal: number;
  kind: "class" | "method";
  name: string;
  /** Method: enclosing class ("default" for an anonymous default class, null for a class expression). */
  className: string | null;
  /** Method only. */
  visibility: "public" | "private" | "protected" | "#" | null;
  /** C# only: the written visibility, every word (`internal`, class rows too); stored in the `visibility` column. */
  csharpVisibility?: DecoratorApplicationRow["visibility"];
  line: number;
  col: number;
  /** Method: position of its class; null for a class. */
  classLine: number | null;
  classCol: number | null;
  /** C# class only: `csharpContainer(node)`, equals `nodes.owner`; "" = none. */
  container?: string;
  /** C# class only: type parameter count. */
  arity?: number;
  /** C# class only: the deepest enclosing namespace whose body holds a `using` directive; absent when none (#925 U1). */
  usingNs?: string;
  /** C# partial class or method: JSON key, see `csharpClassMembers.ts`. <= 2048 chars. */
  partialKey?: string;
  /** C# method with the `override` modifier. */
  override?: true;
  /** C# class only: source order, at most `MAX_CSHARP_BASES_PER_TYPE`. */
  bases?: readonly CsharpBaseRef[];
}

/** Null on `ExtractionResult`/`indexFile` = language without decorators (non TS/JS, Vue/Svelte SFC). */
export interface FileDecorators {
  applications: DecoratorApplicationRow[];
  /** Every class and method declaration (#868). */
  members: ClassMemberRow[];
  parseError: string | null;
  /** C# only, omitted for TS/JS: directive facts stored per file for identity resolution (#924). */
  csharp?: CsharpDirectives;
}

/** `[alias, target]`: an entry pair, never an object key (`__proto__` is a plain name). */
export type CsharpAliasEntry = readonly [alias: string, target: string];

/** The `using` directives of one namespace level of a C# file (block 0 is the compilation unit). */
export interface CsharpDirectiveBlock {
  ns: string;
  /** -1 for block 0, else the index of a smaller block. */
  parent: number;
  usings: string[];
  aliases: CsharpAliasEntry[];
  /** `using static T` targets: their nested classes join the lookup when `T` is a workspace type. */
  statics?: string[];
  unread?: "using static" | "extern alias";
}

/** What other files read of this file: its `global using` facts, or why they could not be read. */
export interface CsharpGlobalFacts {
  usings: string[];
  aliases: CsharpAliasEntry[];
  /** `global using static T` targets. */
  statics?: string[];
  notRead?: string;
}

export interface CsharpDirectives {
  blocks: CsharpDirectiveBlock[];
  global: CsharpGlobalFacts | null;
}
