import path from "node:path";
import { OutputBudget } from "../languages/csharpLimits";
import { isNarrowed, isOnSurface, scopeParamNames, type CSharpApi, type CSharpType } from "./csharpApiModel";
import { Changes, type TypeFacts } from "./csharpChanges";
import { compareConstraints, compareMembers } from "./csharpMemberDiff";
import { assertSourceSize, partialNote, readCSharpApi } from "./csharpSignatures";
import type { SignatureComparisonResult } from "./signatureTypes";
import { visibleText } from "./skippedFiles";

/** `X` for `N.X<T>`: the name a type is written by without its namespace and type arguments. */
const simpleName = (text: string): string => text.split("<")[0].split(".").at(-1) as string;

/** Number of type arguments a type text writes at its top level (`Dictionary<K, List<V>>` is 2). */
function arityOfText(text: string): number {
  const open = text.indexOf("<");
  if (open < 0) return 0;
  let depth = 0;
  let arity = 1;
  for (const char of text.slice(open)) {
    if (char === "<") depth++;
    else if (char === ">") depth--;
    else if (char === "," && depth === 1) arity++;
  }
  return arity;
}

/** `X/0` for `X`, `X/1` for `X<T>`: a type is told from its namesakes of another arity (a `X<T>` of the file does not shadow `X`). */
const declaredKey = (text: string): string => `${simpleName(text)}/${arityOfText(text)}`;

/** The same for a type key (`N.Outer`1.Inner`2` is `Inner/2`). */
function declaredKeyOf(key: string): string {
  const match = /^(.*)`(\d+)$/.exec(key.split(".").at(-1) as string);
  return match ? `${match[1]}/${match[2]}` : `${key.split(".").at(-1)}/0`;
}

/**
 * A type of the file named `simple` is in scope where the base is written: a top-level type, a nested type of a type some base
 * list names (it may be inherited), or a nested type of the deriving type or an enclosing one. Walks the enclosing chain
 * (at most the nesting cap) over sets built once per file: nothing is copied per type.
 */
function shadowed(facts: TypeFacts, scopes: readonly CSharpType[], simple: string): boolean {
  const key = declaredKey(simple);
  if (facts.shadowEverywhere.has(key)) return true;
  return scopes.some((scope) => {
    for (let type: CSharpType | undefined = scope; type; type = type.outerType) if (facts.declared.get(type.key)?.has(key)) return true;
    return false;
  });
}

/** `simple` names `qualified` through an import, unless a type of the file in scope has that simple name (it would shadow the import). */
function fits(simple: string, qualified: string, imports: ReadonlySet<string>, isShadowed: (simple: string) => boolean): boolean {
  const cut = qualified.length - simple.length - 1;
  const named = qualified === simple || (cut > 0 && qualified.endsWith(`.${simple}`) && imports.has(qualified.slice(0, cut)));
  return named && !isShadowed(simple);
}

/**
 * A base written simply on one side (`List<int>` with `using System.Collections.Generic;`) and qualified on the other is
 * the same base, when exactly one base of the other side fits. Anything else stays a removal and an addition: no false negative.
 * Each pair costs one set lookup; the pairs of a file are budgeted, and past it nothing is paired.
 */
function pairBases(removed: string[], added: string[], out: Changes, scopes: readonly CSharpType[]): { removed: string[]; added: string[] } {
  if (!out.spendPairs(removed.length * added.length)) return { removed, added };
  const { imports } = out.facts;
  const isShadowed = (simple: string): boolean => shadowed(out.facts, scopes, simple);
  const matched = new Set<string>();
  const kept = removed.filter((listed) => {
    const hits = added.filter((other) => !matched.has(other) && (fits(listed, other, imports.old, isShadowed) || fits(other, listed, imports.now, isShadowed)));
    if (hits.length !== 1) return true;
    matched.add(hits[0]);
    return false;
  });
  return { removed: kept, added: added.filter((other) => !matched.has(other)) };
}

/** `B<!0>` is how a base is compared; it is shown with the type parameter names of the type that lists it. */
const shown = (text: string, names: readonly string[]): string => text.replaceAll(/(?<!!)!(\d+)/g, (all, index: string) => names[Number(index)] ?? all);

/** A base class or interface the type no longer lists breaks its users (conversions, members it brought); a new one does not. */
function compareBases(out: Changes, old: CSharpType, now: CSharpType): void {
  const { display, line } = now;
  const { removed, added } = pairBases(old.bases.filter((b) => !now.bases.includes(b)), now.bases.filter((b) => !old.bases.includes(b)), out, [old, now]);
  if (old.kind === "enum" && now.kind === "enum" && removed.length > 0) {
    const [before, after] = [removed[0], added[0] ?? "(none)"];
    out.add("member-removed", display, line, `Enum ${display}: underlying type changed ${before} -> ${after}`, { oldValue: before, newValue: after });
    return;
  }
  for (const listed of removed) {
    const uncertain = out.facts.uncertain.has(listed);
    // A partial new type may list the base in another part: the removal is then a warning.
    const partial = now.isPartial;
    const text = `Type ${display} no longer derives from or implements ${shown(listed, scopeParamNames(old))}`;
    out.add("member-removed", display, line, partial ? `${text} (partial type: it may be listed by another part)` : text, { severity: uncertain || partial ? "warning" : "error", oldValue: shown(listed, scopeParamNames(old)) });
  }
  for (const listed of added) out.info(display, line, `Type ${display} now derives from or implements ${shown(listed, scopeParamNames(now))}`);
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
  const declared = new Map<string, Set<string>>();
  const types = [...old.types, ...now.types];
  const baseNames = new Set(types.flatMap((type) => type.bases.map(declaredKey)));
  for (const type of types) {
    const scope = declared.get(type.outer ?? "") ?? new Set<string>();
    declared.set(type.outer ?? "", scope.add(declaredKeyOf(type.key)));
    if (type.kind !== "struct" && type.kind !== "enum" && type.kind !== "record struct") continue;
    valueTypes.add(type.display);
    valueTypes.add(type.display.slice(type.display.lastIndexOf(".") + 1));
  }
  // shortcut: nested types of any class a base list names count as inherited everywhere (no base resolution); errs toward keeping a removal.
  const shadowEverywhere = new Set(declared.get(""));
  for (const type of types) {
    if (baseNames.has(declaredKeyOf(type.key))) for (const name of declared.get(type.key) ?? []) shadowEverywhere.add(name);
  }
  return { valueTypes, uncertain: new Set([...old.uncertain, ...now.uncertain]), imports: { old: new Set(old.imports), now: new Set(now.imports) }, declared, shadowEverywhere };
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
  const nowByKey = new Map(now.types.map((type) => [type.key, type]));
  const partials = new Map<string, string>();
  for (const type of old.types) if (type.isPartial && (nowByKey.get(type.key)?.isPartial ?? true)) partials.set(type.key, type.display);
  for (const type of now.types) if (type.isPartial) partials.set(type.key, type.display);
  const notes = [...new Set([...old.notes, ...now.notes, ...partialNote([...partials.values()]).map((note) => budget.charge(note))])];
  return { results: out.results(notes, visibleText(path.basename(filePath)).slice(0, 512)), old, now };
}
