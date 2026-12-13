import path from "node:path";
import { OutputBudget } from "../languages/csharpLimits";
import { isNarrowed, isOnSurface, type CSharpApi, type CSharpType } from "./csharpApiModel";
import { Changes, type TypeFacts } from "./csharpChanges";
import { compareConstraints, compareMembers } from "./csharpMemberDiff";
import { assertSourceSize, readCSharpApi } from "./csharpSignatures";
import type { SignatureComparisonResult } from "./signatureTypes";
import { visibleText } from "./skippedFiles";

/** A base class or interface the type no longer lists breaks its users (conversions, members it brought); a new one does not. */
function compareBases(out: Changes, old: CSharpType, now: CSharpType): void {
  const before = new Set<string>(old.bases);
  const after = new Set<string>(now.bases);
  const { display, line } = now;
  for (const listed of before) {
    if (after.has(listed)) continue;
    const severity = out.facts.uncertain.has(listed) ? "warning" : "error";
    out.add("member-removed", display, line, `Type ${display} no longer derives from or implements ${listed}`, { severity, oldValue: listed });
  }
  for (const listed of after) if (!before.has(listed)) out.info(display, line, `Type ${display} now derives from or implements ${listed}`);
}

/** T2, T4, T8, T9: what changed on a type that stays on the surface. */
function compareTypeShape(out: Changes, old: CSharpType, now: CSharpType): void {
  const { display, line } = now;
  if (old.kind !== now.kind) out.add("modifier-changed", display, line, `Type ${display} kind changed ${old.kind} -> ${now.kind}`, { oldValue: old.kind, newValue: now.kind });
  for (const [label, before, after] of [["abstract", old.isAbstract, now.isAbstract], ["sealed", old.isSealed, now.isSealed], ["static", old.isStatic, now.isStatic]] as const) {
    if (before === after) continue;
    const breaks = after || label === "static";
    const text = `Type ${display}: ${label} ${after ? "added" : "removed"}`;
    if (breaks) out.add("modifier-changed", display, line, text, { oldValue: String(before), newValue: String(after) });
    else out.info(display, line, text);
  }
  if (old.isReadonly && !now.isReadonly && now.kind === "struct") out.add("modifier-changed", display, line, `Type ${display}: readonly removed`, { severity: "warning", oldValue: "true", newValue: "false" });
  compareConstraints(out, display, line, `Type ${display}`, old.constraints, now.constraints);
  compareBases(out, old, now);
}

/** One old surface type against the new API: removed, narrowed (its members are then not repeated), or compared. */
function compareType(out: Changes, old: CSharpType, now: CSharpType | undefined, newByKey: ReadonlyMap<string, CSharpType>, hidden: Set<string>): void {
  if (old.outer !== undefined && hidden.has(old.outer)) {
    hidden.add(old.key);
    return;
  }
  if (!now) {
    // A removed outer type reports itself; its nested types and members are not repeated (T7).
    if (old.outer === undefined || newByKey.has(old.outer)) out.add("member-removed", old.display, old.line, `Type ${old.display} removed (or renamed)`, { oldValue: old.display });
    hidden.add(old.key);
    return;
  }
  if (isNarrowed(old.mask, now.mask)) {
    out.add("visibility-reduced", old.display, now.line, `Type ${old.display} accessibility narrowed ${old.accessibility} -> ${now.accessibility}`, { oldValue: old.accessibility, newValue: now.accessibility });
    hidden.add(old.key);
    return;
  }
  compareTypeShape(out, old, now);
  compareMembers(out, old, now);
}

/** Compares the surface of two sides of one file (3.5): every old surface type is looked up in the new API, every new surface type unseen is added. */
export function compareCSharpApis(oldApi: CSharpApi, newApi: CSharpApi, out: Changes): void {
  const newByKey = new Map(newApi.types.map((type) => [type.key, type]));
  const oldKeys = new Set(oldApi.types.map((type) => type.key));
  const hidden = new Set<string>();
  for (const old of oldApi.types) {
    const now = newByKey.get(old.key);
    if (isOnSurface(old.mask)) compareType(out, old, now, newByKey, hidden);
    else if (now && isOnSurface(now.mask)) out.info(now.display, now.line, `Type ${now.display} is now ${now.accessibility}`);
  }
  for (const type of newApi.types) {
    if (!oldKeys.has(type.key) && isOnSurface(type.mask)) out.info(type.display, type.line, `Type ${type.display} added`);
  }
}

/** Names of the structs and enums of both sides (full and simple), and the texts that name an ambiguous alias. */
function typeFacts(old: CSharpApi, now: CSharpApi): TypeFacts {
  const valueTypes = new Set<string>();
  for (const type of [...old.types, ...now.types]) {
    if (type.kind !== "struct" && type.kind !== "enum" && type.kind !== "record struct") continue;
    valueTypes.add(type.display);
    valueTypes.add(type.display.slice(type.display.lastIndexOf(".") + 1));
  }
  return { valueTypes, uncertain: new Set([...old.uncertain, ...now.uncertain]) };
}

/** C# modules are compared on their declared surface (3.6); the two APIs come back so a symbol filter reuses them. */
export function compareCSharpModules(filePath: string, oldContent: string, newContent: string, rootDir?: string): { results: SignatureComparisonResult[]; old: CSharpApi; now: CSharpApi } {
  // Size first, for both sides, before any other work on either.
  assertSourceSize(oldContent, filePath, rootDir);
  assertSourceSize(newContent, filePath, rootDir);
  const budget = new OutputBudget(filePath, rootDir);
  const old = readCSharpApi(oldContent, filePath, rootDir, "old", budget);
  const now = readCSharpApi(newContent, filePath, rootDir, "new", budget);
  const out = new Changes(budget, filePath, rootDir, typeFacts(old, now));
  compareCSharpApis(old, now, out);
  const notes = [...new Set([...old.notes, ...now.notes])];
  return { results: out.results(notes, visibleText(path.basename(filePath)).slice(0, 512)), old, now };
}
