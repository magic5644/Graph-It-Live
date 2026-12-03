/**
 * Decorator applications of TS/JS files (#414): the rows the call graph index stores per file.
 * Types and their closed value lists: built by `decoratorApplications.ts` and `importBindings.ts`,
 * read by `decoratorQuery.ts`.
 */

export type DecoratorTarget = "class" | "method" | "property" | "accessor" | "parameter" | "other";
export type IdentityKind = "local" | "imported" | "global" | "unresolved";

export const DECORATOR_TARGETS: readonly DecoratorTarget[] = ["class", "method", "property", "accessor", "parameter", "other"];
export const IDENTITY_KINDS: readonly IdentityKind[] = ["local", "imported", "global", "unresolved"];

/** Files whose decorators are listed: every TS/JS extension; Vue/Svelte SFC scripts are out of scope. */
export const DECORATOR_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

/** Arguments: pure data built from tree nodes, never evaluated (ADR-414 section 4). */
export type DecoratorValue =
  | { status: "resolved"; value: string | number | boolean | null | { identifier: string } }
  | { status: "resolved" | "partial"; value: DecoratorValue[] }
  | { status: "resolved" | "partial"; value: Record<string, DecoratorValue> }
  | { status: "unresolved"; text: string; textTruncated?: true };

export type DecoratorArgument =
  (DecoratorValue | { status: "partial"; valueTruncated: true }) & { text: string; textTruncated?: true };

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
  visibility: "public" | "private" | "protected" | "#" | null;
  /** As written: "A", "ns.Auth". */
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
}

/**
 * One class or method declaration of a TS/JS file, decorated or not (#868, ADR-414 addendum A1): the
 * declarations the missing-decorator check can find eligible. Positions follow `declarationLine`/`declarationCol`,
 * so a member joins its applications by position, and a method joins its class by `classLine`/`classCol`.
 */
export interface ClassMemberRow {
  ordinal: number;
  kind: "class" | "method";
  name: string;
  /** Method: enclosing class ("default" for an anonymous default class, null for a class expression). */
  className: string | null;
  /** Method only. */
  visibility: "public" | "private" | "protected" | "#" | null;
  line: number;
  col: number;
  /** Method: position of its class; null for a class. */
  classLine: number | null;
  classCol: number | null;
}

/** Null on `ExtractionResult`/`indexFile` = language without decorators (non TS/JS, Vue/Svelte SFC). */
export interface FileDecorators {
  applications: DecoratorApplicationRow[];
  /** Every class and method declaration (#868). */
  members: ClassMemberRow[];
  parseError: string | null;
}
