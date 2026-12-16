/**
 * The attribute or decorator a check requires (#868, #925 spec 4.2 to 4.4): validation of the written name (one
 * trailing-`*` wildcard prefix, E4), the name parsed once into a `Requirement`, and the one matching rule of both
 * languages (`isMatch`: proven, `isCandidate`: could be it, not proven). No `Database`, no I/O.
 */
import { MAX_CSHARP_NAME_CHARS } from "@/analyzer/languages/csharpLimits";
import { csharpAttributeName } from "@/analyzer/languages/csharpSyntax";
import { NOT_A_NAME } from "./decoratorApplications";
import {
  escapeInvisible, isCsharpRow, matchesCsharpNameOnly, matchesModule, parseCsharpInput, qualifierProved, type ParsedCsharpInput, type QueryStyle, type StoredRow,
} from "./decoratorQuery";

export interface Requirement {
  /** The name as typed; with a wildcard, without the leading `@` and the `*`. */
  name: string;
  module: string | undefined;
  /** A trailing `*` was written: the declared prefix, never empty. */
  prefix: string | null;
  csharp: ParsedCsharpInput;
}

const WILDCARD_CHARACTER = /[?[]/;
const PREFIX_QUALIFIER = /[.:\s]/;

/** Refuses a bad required name before any read (E4); `<x>` goes through `escapeInvisible` after the length test. */
export function validateRequiredName(input: string, role: "require" | "inClassDecorator", style: QueryStyle): void {
  if (input.length > MAX_CSHARP_NAME_CHARS) throw new Error(`Name too long (over ${MAX_CSHARP_NAME_CHARS} characters); use a shorter name.`);
  const shown = escapeInvisible(input);
  if (WILDCARD_CHARACTER.test(input)) throw new Error(`Name "${shown}" contains "?" or "[", which are not name characters; use a prefix such as Http*.`);
  if (!input.includes("*")) return;
  if (role === "inClassDecorator") throw new Error(`${style.option("inClassDecorator")} takes one name, no wildcard.`);
  const bare = input.startsWith("@") ? input.slice(1) : input;
  if (bare.indexOf("*") !== bare.length - 1) throw new Error(`Name "${shown}" has a wildcard that is not the last character; use a prefix such as Http*.`);
  const prefix = bare.slice(0, -1);
  if (prefix === "") throw new Error("A wildcard needs a prefix; use a name such as Http*.");
  if (PREFIX_QUALIFIER.test(prefix)) throw new Error(`Wildcard prefix "${shown.replace(/^@/, "").slice(0, -1)}" is a simple name; drop the qualifier or use the exact name.`);
}

/** The validated input as a `Requirement`: parsed once, before any loop. */
export function requirementOf(input: string, module: string | undefined): Requirement {
  const bare = input.startsWith("@") ? input.slice(1) : input;
  const prefix = bare.endsWith("*") ? bare.slice(0, -1) : null;
  const name = prefix ?? input;
  return { name, module, prefix, csharp: parseCsharpInput(name) };
}

/** The one name test of both languages: a wildcard prefix, C# also through the `Attribute` suffix a row drops. */
export function prefixMatches(requirement: Requirement, name: string, csharp: boolean): boolean {
  const { prefix } = requirement;
  return prefix !== null && (name.startsWith(prefix) || (csharp && `${name}Attribute`.startsWith(prefix)));
}

const isResolved = (row: StoredRow) => row.kind === "local" || row.kind === "imported";

/** The row's resolved name is the required one (any qualifier or module aside). */
export function rowNameMatches(row: StoredRow, requirement: Requirement): boolean {
  const csharp = isCsharpRow(row);
  if (requirement.prefix !== null) return row.name !== null && prefixMatches(requirement, row.name, csharp);
  return csharp ? matchesCsharpNameOnly(row, requirement.csharp) : row.name === requirement.name;
}

/** The way the row is written is the required name: a global or unresolved row has no proven name, only a spelling. */
export function rowSpellingMatches(row: StoredRow, requirement: Requirement): boolean {
  if (rowNameMatches(row, requirement)) return true;
  const csharp = isCsharpRow(row);
  if (requirement.prefix !== null) return prefixMatches(requirement, csharp ? csharpAttributeName(row.spelled).name : row.spelled, csharp);
  return !csharp && row.spelled === requirement.name;
}

/** C# only: a reasonless `global` row names a type of a referenced assembly (rule G), no workspace type of that name exists. */
function isRuleG(row: StoredRow, requirement: Requirement): boolean {
  return row.kind === "global" && row.reason === null && requirement.module === undefined;
}

/** The required name, proven: a resolved identity (and module), or for C# rule G a name no workspace type claims. */
export function isMatch(row: StoredRow, requirement: Requirement, root: string): boolean {
  if (!rowNameMatches(row, requirement)) return false;
  if (!isCsharpRow(row)) return isResolved(row) && (requirement.module === undefined || matchesModule(row, requirement.module, root));
  if (requirement.prefix === null && !qualifierProved(row, requirement.csharp)) return false;
  if (isResolved(row)) return requirement.module === undefined || matchesModule(row, requirement.module, root);
  return isRuleG(row, requirement);
}

/** Could be the required name, not proven; the caller has already found `isMatch` false (one `isMatch` per row, P2). */
export function couldBe(row: StoredRow, requirement: Requirement): boolean {
  if (row.kind === "unresolved" && row.reason === NOT_A_NAME) return true;
  if (row.kind === "global" || row.kind === "unresolved") return rowSpellingMatches(row, requirement);
  if (!rowNameMatches(row, requirement)) return false;
  // A C# row whose proved type sits under another qualifier is another attribute, whatever its approximate reason.
  if (isCsharpRow(row) && requirement.prefix === null && !qualifierProved(row, requirement.csharp)) return row.resolvedType === null;
  return row.kind === "imported" && row.reason !== null;
}

/** Could be the required name, not proven: unresolved or global spelling, a nameless expression, an approximate module. */
export function isCandidate(row: StoredRow, requirement: Requirement, root: string): boolean {
  return !isMatch(row, requirement, root) && couldBe(row, requirement);
}

/** A candidate that exists only because the assembly of a framework attribute cannot be proved (LIM3). */
export function isUnprovableGlobal(row: StoredRow, requirement: Requirement): boolean {
  if (!isCsharpRow(row) || row.kind !== "global" || row.reason !== null) return false;
  return requirement.module !== undefined || (requirement.prefix === null && requirement.csharp.qualifier !== null && !qualifierProved(row, requirement.csharp));
}
