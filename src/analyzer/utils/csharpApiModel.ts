export type CSharpAccessibility =
  'public' | 'protected internal' | 'protected' | 'internal' | 'private protected' | 'private' | 'file';

export interface CSharpParam {
  name: string;
  /** canonical text */
  type: string;
  refKind: '' | 'ref' | 'out' | 'in' | 'ref readonly';
  isParams: boolean;
  hasDefault: boolean;
  isThis: boolean;
  isScoped: boolean;
}

export interface CSharpMember {
  kind: 'method' | 'constructor' | 'property' | 'indexer' | 'field' | 'event' | 'operator' | 'conversion' | 'enum-member';
  name: string;
  typeParamArity: number;
  params: CSharpParam[];
  returnType: string;
  accessibility: CSharpAccessibility;
  /** Who may use the member (`ACCESS` bits), declaring types included. */
  mask: number;
  isStatic: boolean; isAbstract: boolean; isSealed: boolean; isReadonly: boolean;
  isVirtual: boolean; isOverride: boolean; isRequired: boolean;
  constraints: string[][];
  /** Accessor masks (effective); `init` is a mask too, so narrowing it is seen. */
  accessors?: { get?: number; set?: number; init?: number };
  hasBody: boolean;
  /** The compiler's own parameterless constructor: never a renamed explicit one. */
  isImplicit?: boolean;
  enumValue?: string;
  /** Value of an enum member as an integer, when its initializer is an integer literal (or implicit after one). */
  enumNumber?: bigint;
  /** `const`: its value is baked into callers. */
  isConst?: boolean;
  /** Canonical text of a `const` initializer. */
  constValue?: string;
  /** What two `const` values are compared by (`1` and `0x1` share one; a string by its decoded value). */
  constKey?: string;
  line: number;
  identity: string;
}

export interface CSharpType {
  key: string;
  display: string;
  /** Namespace the outermost declaring type sits in; empty for the global namespace. */
  namespace?: string;
  kind: 'class' | 'struct' | 'interface' | 'enum' | 'record' | 'record struct' | 'delegate';
  accessibility: CSharpAccessibility;
  mask: number;
  /** Key of the declaring type, when nested. */
  outer?: string;
  isStatic: boolean; isAbstract: boolean; isSealed: boolean; isReadonly: boolean;
  constraints: string[][];
  /** Canonical texts of the base class and interfaces (the underlying type of an enum). */
  bases: string[];
  /** Names of the type parameters this type declares; the ones of its declaring types are reached through `outerType`. */
  paramNames: string[];
  /** The declaring type, for the type parameters in scope. */
  outerType?: CSharpType;
  /** Declared `partial`: parts may sit in other files, so a removal may be a move. */
  isPartial: boolean;
  members: CSharpMember[];
  line: number;
}

/** Names of the type parameters in scope (declaring types first): the canonical `!i` of a base is shown by name. */
export function scopeParamNames(type: CSharpType): string[] {
  const names: string[] = [];
  for (let at: CSharpType | undefined = type; at; at = at.outerType) names.unshift(...at.paramNames);
  return names;
}

export interface CSharpApi {
  types: CSharpType[];
  notes: string[];
  /** Canonical type texts that name a `using` alias declared with two targets: compared, never an error. */
  uncertain: Set<string>;
  /** Namespaces the file imports with a plain `using N;` (aliases and `using static` left out). */
  imports: string[];
}

/** Who may use a symbol: outside code, outside derived types, same-assembly code, same-assembly derived types. */
const OUTSIDE = 1;
const OUTSIDE_DERIVED = 2;
const INSIDE = 4;
const INSIDE_DERIVED = 8;

export const ACCESS = {
  public: OUTSIDE | OUTSIDE_DERIVED | INSIDE | INSIDE_DERIVED,
  'protected internal': OUTSIDE_DERIVED | INSIDE | INSIDE_DERIVED,
  protected: OUTSIDE_DERIVED | INSIDE_DERIVED,
  internal: INSIDE | INSIDE_DERIVED,
  'private protected': INSIDE_DERIVED,
  private: 0,
  file: 0,
} as const satisfies Record<CSharpAccessibility, number>;

/** Names of the masks `&` of two accessibilities can give. */
const NAME_OF_MASK = new Map<number, CSharpAccessibility>([
  [ACCESS.public, 'public'], [ACCESS['protected internal'], 'protected internal'], [ACCESS.protected, 'protected'],
  [ACCESS.internal, 'internal'], [ACCESS['private protected'], 'private protected'], [0, 'private'],
]);

export const accessName = (mask: number): CSharpAccessibility => NAME_OF_MASK.get(mask) ?? 'private';

/** On the API surface: code outside the assembly can use it. */
export const isOnSurface = (mask: number): boolean => (mask & (OUTSIDE | OUTSIDE_DERIVED)) !== 0;

/** Someone who could use `before` cannot use `after`. */
export const isNarrowed = (before: number, after: number): boolean => (before & ~after) !== 0;

/** Outside code can derive from the type (or use a constructor of it from a derived type). */
export const isDerivableOutside = (mask: number): boolean => (mask & OUTSIDE_DERIVED) !== 0;

/** A type nobody derives from: its `protected` members are not reachable by derived types. */
export const withoutDerived = (own: number): number => (own === ACCESS.public ? own : own & ~OUTSIDE_DERIVED);

function protectedMask(mods: readonly string[]): number {
  if (mods.includes('internal')) return ACCESS['protected internal'];
  return mods.includes('private') ? ACCESS['private protected'] : ACCESS.protected;
}

/** The mask a modifier list declares; `fallback` when it names no accessibility (the default of the container). */
export function maskOfModifiers(mods: readonly string[], fallback: number): number {
  const has = (name: string) => mods.includes(name);
  if (has('file')) return ACCESS.file;
  if (has('public')) return ACCESS.public;
  if (has('protected')) return protectedMask(mods);
  if (has('internal')) return ACCESS.internal;
  return has('private') ? ACCESS.private : fallback;
}
