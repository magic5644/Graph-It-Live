import { accessName, isDerivableOutside, isNarrowed, isOnSurface, type CSharpMember, type CSharpType } from "./csharpApiModel";
import type { Changes } from "./csharpChanges";
import { compareParams, typeChangeSeverity, type ParamSite } from "./csharpParamDiff";

const CALLABLE = new Set<CSharpMember["kind"]>(["method", "constructor", "indexer", "operator", "conversion"]);
const TYPE_KINDS = new Set<CSharpMember["kind"]>(["property", "field", "event", "indexer"]);

/** `Write(string,int)`: what a message calls an overload. */
export const signatureOf = (member: CSharpMember): string =>
  CALLABLE.has(member.kind) ? `${member.name}(${member.params.map((param) => param.type).join(",")})` : member.name;

interface Pairing {
  pairs: Array<[CSharpMember, CSharpMember]>;
  removed: CSharpMember[];
  added: CSharpMember[];
}

/**
 * Matches the members of one type (3.4): equal identity first (the k-th with the k-th when an identity repeats), then one
 * leftover old and one leftover new member of the same name, kind and arity are the same member whose signature changed.
 */
// shortcut: 1-to-1 pairing is a guess when two unrelated overloads are swapped; upgrade to a parameter-similarity match if black-box shows false pairs.
function pairMembers(old: readonly CSharpMember[], now: readonly CSharpMember[]): Pairing {
  const queues = new Map<string, { list: CSharpMember[]; next: number }>();
  for (const member of now) {
    const queue = queues.get(member.identity);
    if (queue) queue.list.push(member);
    else queues.set(member.identity, { list: [member], next: 0 });
  }
  const pairs: Pairing["pairs"] = [];
  const consumed = new Set<CSharpMember>();
  const leftovers: CSharpMember[] = [];
  for (const member of old) {
    const queue = queues.get(member.identity);
    const match = queue && queue.next < queue.list.length ? queue.list[queue.next++] : undefined;
    if (match) {
      pairs.push([member, match]);
      consumed.add(match);
    } else {
      leftovers.push(member);
    }
  }
  const added = now.filter((member) => !consumed.has(member));
  const paired = pairLeftovers(leftovers, added);
  for (const [before, after] of paired) pairs.push([before, after]);
  const taken = new Set(paired.flat());
  return { pairs, removed: leftovers.filter((member) => !taken.has(member)), added: added.filter((member) => !taken.has(member)) };
}

/** One leftover old and one leftover new member of the same name, kind and arity: the same member whose signature changed. */
function pairLeftovers(old: readonly CSharpMember[], now: readonly CSharpMember[]): Array<[CSharpMember, CSharpMember]> {
  const groups = new Map<string, { old: CSharpMember[]; now: CSharpMember[] }>();
  const groupOf = (member: CSharpMember) => {
    const key = `${member.kind}\0${member.name}\0${member.typeParamArity}`;
    const known = groups.get(key);
    if (known) return known;
    const created = { old: [] as CSharpMember[], now: [] as CSharpMember[] };
    groups.set(key, created);
    return created;
  };
  // An implicit constructor is added or removed with the explicit ones, never "changed into" one.
  for (const member of old) if (!member.isImplicit) groupOf(member).old.push(member);
  for (const member of now) if (!member.isImplicit) groupOf(member).now.push(member);
  return [...groups.values()].filter((group) => group.old.length === 1 && group.now.length === 1).map((group): [CSharpMember, CSharpMember] => [group.old[0], group.now[0]]);
}

/** Where a member change is reported. */
interface Site {
  symbol: string;
  line: number;
  signature: string;
}

/** One flag that turned on (an error), or off (a non-breaking line). */
function flag(out: Changes, at: Site, label: string, before: boolean, after: boolean, breaksWhen: "on" | "both"): void {
  if (before === after) return;
  const text = `${at.signature}: ${label} ${after ? "added" : "removed"}`;
  const breaks = after || breaksWhen === "both";
  if (breaks) out.add("modifier-changed", at.symbol, at.line, text, { oldValue: String(before), newValue: String(after) });
  else out.info(at.symbol, at.line, text);
}

/** `where` constraints per type parameter: a constraint the old set lacked breaks callers, a removed one does not. */
export function compareConstraints(out: Changes, symbol: string, line: number, label: string, old: readonly string[][], now: readonly string[][]): void {
  for (let i = 0; i < Math.max(old.length, now.length); i++) {
    const before = new Set(old[i] ?? []);
    const after = new Set(now[i] ?? []);
    const text = `${label}: constraints of type parameter ${i + 1}`;
    if ([...after].some((constraint) => !before.has(constraint))) {
      out.add("modifier-changed", symbol, line, `${text} added or changed`, { oldValue: [...before].join(", "), newValue: [...after].join(", ") });
    } else if (before.size !== after.size) {
      out.info(symbol, line, `${text} removed`);
    }
  }
}

function compareAccessors(out: Changes, symbol: string, line: number, old: CSharpMember, now: CSharpMember): void {
  for (const accessor of ["get", "set", "init"] as const) {
    const before = old.accessors?.[accessor];
    const after = now.accessors?.[accessor];
    const name = `${symbol}.${accessor}`;
    if (before !== undefined && after === undefined) out.add("member-removed", name, old.line, `Accessor '${accessor}' of ${signatureOf(old)} removed (or renamed)`, { oldValue: accessor });
    else if (before === undefined && after !== undefined) out.info(name, line, `Accessor '${accessor}' of ${signatureOf(now)} added`);
    else if (before !== undefined && after !== undefined && isNarrowed(before, after)) {
      out.add("visibility-reduced", name, line, `Accessor '${accessor}' of ${signatureOf(now)} narrowed ${accessName(before)} -> ${accessName(after)}`, { oldValue: accessName(before), newValue: accessName(after) });
    }
  }
}

/** M4-M5q, M5d, M5g: the modifiers of a matched member. */
function compareModifiers(out: Changes, at: Site, old: CSharpMember, now: CSharpMember, inInterface: boolean): void {
  const { symbol, line, signature } = at;
  flag(out, at, "static", old.isStatic, now.isStatic, "both");
  flag(out, at, "abstract", old.isAbstract, now.isAbstract, "on");
  flag(out, at, "sealed", old.isSealed, now.isSealed, "on");
  flag(out, at, "readonly", old.isReadonly, now.isReadonly, "on");
  flag(out, at, "required", old.isRequired, now.isRequired, "on");
  if (old.isVirtual && !now.isVirtual && !now.isAbstract) out.add("modifier-changed", symbol, line, `${signature}: virtual removed`, { oldValue: "true", newValue: "false" });
  if (old.isOverride && !now.isOverride) out.add("modifier-changed", symbol, line, `${signature}: override removed`, { severity: "warning", oldValue: "true", newValue: "false" });
  if (inInterface && old.hasBody && !now.hasBody) out.add("modifier-changed", symbol, line, `${signature}: default implementation removed`, { oldValue: "true", newValue: "false" });
  compareConstraints(out, symbol, line, signature, old.constraints, now.constraints);
}

function compareTypes(out: Changes, symbol: string, line: number, sig: string, old: CSharpMember, now: CSharpMember): void {
  if (old.returnType === now.returnType) return;
  const type = TYPE_KINDS.has(old.kind) ? "member-type-changed" : "return-type-changed";
  out.add(type, symbol, line, `${sig}: ${TYPE_KINDS.has(old.kind) ? "type" : "return type"} changed ${old.returnType} -> ${now.returnType}`, {
    oldValue: old.returnType, newValue: now.returnType, severity: typeChangeSeverity(out, old.returnType, now.returnType),
  });
}

/** `const` is baked into callers: its value and its being const both break them when they change; becoming const does not. */
function compareConst(out: Changes, at: Site, old: CSharpMember, now: CSharpMember): void {
  const { symbol, line, signature } = at;
  if (old.isConst && !now.isConst) out.add("modifier-changed", symbol, line, `${signature}: const removed`, { oldValue: "true", newValue: "false" });
  else if (!old.isConst && now.isConst) out.info(symbol, line, `${signature}: const added`);
  else if (old.isConst && (old.constKey ?? old.constValue) !== (now.constKey ?? now.constValue)) {
    out.add("member-type-changed", symbol, line, `${signature}: const value changed ${old.constValue ?? "(unreadable)"} -> ${now.constValue ?? "(unreadable)"}`, { oldValue: old.constValue ?? "", newValue: now.constValue ?? "" });
  }
}

/** The value of an enum member: compared as an integer when both are known, else noted (a computed initializer, or implicit after one). */
function compareEnumValue(out: Changes, at: Site, old: CSharpMember, now: CSharpMember): void {
  const { symbol, line, signature } = at;
  if (old.enumNumber !== undefined && now.enumNumber !== undefined) {
    if (old.enumNumber === now.enumNumber) return;
    const [before, after] = [String(old.enumNumber), String(now.enumNumber)];
    out.add("member-type-changed", symbol, line, `${signature}: value changed ${before} -> ${after}`, { oldValue: before, newValue: after });
  } else if (old.enumValue === undefined || old.enumValue !== now.enumValue) {
    out.info(symbol, line, `Not compared: enum value of ${symbol}`);
  }
}

/** A matched pair: accessibility first (a narrowed member reports nothing else), then modifiers, parameters, types, accessors. */
function comparePair(out: Changes, parent: CSharpType, old: CSharpMember, now: CSharpMember): void {
  const symbol = `${parent.display}.${old.name}`;
  const sig = signatureOf(now);
  if (!isOnSurface(old.mask)) {
    if (isOnSurface(now.mask)) out.info(symbol, now.line, `${sig}: now ${now.accessibility}`);
    return;
  }
  if (isNarrowed(old.mask, now.mask)) {
    out.add("visibility-reduced", symbol, now.line, `${sig}: accessibility narrowed ${old.accessibility} -> ${now.accessibility}`, { oldValue: old.accessibility, newValue: now.accessibility });
    return;
  }
  if (old.mask !== now.mask) out.info(symbol, now.line, `${sig}: accessibility widened ${old.accessibility} -> ${now.accessibility}`);
  compareModifiers(out, { symbol, line: now.line, signature: sig }, old, now, parent.kind === "interface");
  const site: ParamSite = { out, symbol, signature: sig, line: now.line };
  compareParams(site, old.params, now.params, old.line);
  compareTypes(out, symbol, now.line, sig, old, now);
  compareAccessors(out, symbol, now.line, old, now);
  if (old.kind === "field") compareConst(out, { symbol, line: now.line, signature: sig }, old, now);
  if (old.kind === "enum-member") compareEnumValue(out, { symbol, line: now.line, signature: sig }, old, now);
}

/** The type and a constructor are open to derived types outside the assembly (the implicit constructor is protected). */
function opensToDerived(type: CSharpType): boolean {
  const constructors = type.members.filter((member) => member.kind === "constructor");
  return isDerivableOutside(type.mask) && (constructors.length === 0 || constructors.some((member) => isDerivableOutside(member.mask)));
}

/** An `internal abstract` or `private protected abstract` member: no derived type outside the assembly can implement it (CS0534). */
const hasInaccessibleAbstract = (type: CSharpType): boolean => type.members.some((member) => member.isAbstract && !isOnSurface(member.mask));

/** Outside code can derive from the type: it is open to derived types, and no member it declares blocks them. */
const isDerivable = (type: CSharpType): boolean => opensToDerived(type) && !hasInaccessibleAbstract(type);

const isAbstractClass = (type: CSharpType): boolean => (type.kind === "class" || type.kind === "record") && type.isAbstract;

/** A member in the new type with no old counterpart: an interface member without a body breaks implementers. */
function reportAdded(out: Changes, old: CSharpType, parent: CSharpType, member: CSharpMember): void {
  const symbol = `${parent.display}.${member.name}`;
  const text = `Member ${signatureOf(member)} added`;
  if (member.kind === "enum-member") out.add("member-added", symbol, member.line, `Enum member ${member.name} added: exhaustive switches may stop covering every value`, { severity: "warning", newValue: member.name });
  // Only derived types the old class allowed outside the assembly can break.
  else if (isAbstractClass(parent) && member.isAbstract && isDerivable(old) && isDerivable(parent)) {
    out.add("member-added", symbol, member.line, `Abstract member ${signatureOf(member)} added: derived types stop compiling`, { newValue: signatureOf(member) });
  } else if (parent.kind === "interface" && !member.hasBody && member.kind !== "field" && (!member.isStatic || member.isAbstract)) {
    out.add("member-added", symbol, member.line, `Interface member ${signatureOf(member)} added without a default implementation: implementers stop compiling`, { newValue: signatureOf(member) });
  } else out.info(symbol, member.line, text);
}

/** Members of a type present on both sides. */
export function compareMembers(out: Changes, old: CSharpType, now: CSharpType): void {
  const { pairs, removed, added } = pairMembers(old.members, now.members);
  for (const [before, after] of pairs) comparePair(out, now, before, after);
  for (const member of removed) {
    if (!isOnSurface(member.mask)) continue;
    const symbol = `${old.display}.${member.name}`;
    // A partial new type may declare the member in another part; a type no longer partial has no other part.
    const partial = now.isPartial;
    out.add("member-removed", symbol, member.line, `Member ${signatureOf(member)} removed (or renamed)${partial ? " (partial type: it may be declared by another part)" : ""}`, { oldValue: signatureOf(member), severity: partial ? "warning" : "error" });
  }
  for (const member of added) {
    if (isOnSurface(member.mask)) reportAdded(out, old, now, member);
    else if (member.isAbstract && isAbstractClass(now) && opensToDerived(now) && isDerivable(old)) {
      // Derived types outside the assembly could implement the old members: the new one blocks them (CS0534).
      out.add("member-added", `${now.display}.${member.name}`, member.line, `Member ${signatureOf(member)} added: abstract member not accessible outside the assembly: derived types cannot implement it`, { newValue: signatureOf(member) });
    }
  }
}
