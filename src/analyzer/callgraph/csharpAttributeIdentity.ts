/**
 * Identity of a C# attribute name (#924, ADR-414 addendum C3): a pure lookup over the workspace's classes and the
 * stored directive facts. No I/O, no tree, no database: the resolver (`csharpAttributeResolve.ts`) feeds it.
 * Names are looked up like the compiler does, innermost first, and stop at the first step with a match. Without
 * assembly metadata a name no workspace type matches is `global`, never a guess; every approximation carries a reason.
 */
import { MAX_CSHARP_GLOBAL_USINGS } from "../languages/csharpLimits";
import { trimAttributeSuffix, type Chain } from "../languages/csharpSyntax";
import type { CsharpDirectiveBlock, IdentityKind } from "./decoratorTypes";

export const PROJECT_SCOPE = "project scope not checked";
export const USING_STATIC_NOT_READ = "using static not read";
export const EXTERN_ALIAS_NOT_READ = "extern alias not read";
const UNREAD_REASONS: Record<string, string[]> = { "using static": [USING_STATIC_NOT_READ], "extern alias": [EXTERN_ALIAS_NOT_READ] };
export const TOO_MANY_GLOBAL_USINGS = `more than ${MAX_CSHARP_GLOBAL_USINGS} global usings`;
export const DIRECTIVES_UNREADABLE = "using directives unreadable; rebuild the index";
export const COULD_NOT_RESOLVE = "identity could not be resolved";
const MAX_AMBIGUOUS_NAMES = 5;
const MAX_NAME_CHARS = 256;
/** Chain of blocks walked (a stored `parent` is checked on read, this only guards a hand-made input). */
const MAX_BLOCK_CHAIN = 128;

export interface ClassRef {
  owner: string;
  path: string;
}

/** Workspace classes by simple name (`nodes` of type `class`, language C#). */
export interface ClassIndex {
  /** The classes with this simple name and this owner: a direct lookup, never a scan of every class of that name. */
  named(name: string, owner: string): readonly ClassRef[];
}

/** What every file's `global using` directives contribute, each fact with the first file (binary order) that holds it. */
export interface GlobalFacts {
  usings: ReadonlyArray<{ ns: string; path: string }>;
  aliases: ReadonlyArray<{ alias: string; target: string; path: string }>;
  /** `global using static T` targets, each with the first file (binary order) that holds it. */
  statics?: ReadonlyArray<{ type: string; path: string }>;
  /** Files whose directives were not read (a `notRead` marker, unreadable facts) and files that failed to index. */
  unreadFiles: number;
  overCap: boolean;
}

export interface AttributeSite {
  path: string;
  chain: Chain;
  verbatim: boolean;
  /** Blocks of the file, null when its facts are unreadable. */
  blocks: readonly CsharpDirectiveBlock[] | null;
  block: number;
  container: string;
}

export interface Resolution {
  kind: IdentityKind;
  module: string | null;
  moduleIsPackage: boolean;
  importedFrom: string | null;
  resolvedType: string | null;
  reason: string | null;
  /** The file holding the `global using` the type came through. */
  via: string | null;
  /** The identity name when an alias rewrites it (the alias target's last name, suffix trimmed). */
  name: string | null;
}

interface Match {
  full: string;
  owner: string;
  path: string;
  /** The file whose `global using` supplied the namespace; null for the file's own scope. */
  via: string | null;
  from: string;
}

interface AliasFact {
  alias: string;
  target: string;
  /** The file whose `global using` wrote it; null for the file's own scope. */
  via: string | null;
}

interface UsingFact {
  ns: string;
  via: string | null;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

function result(partial: Partial<Resolution> & Pick<Resolution, "kind">): Resolution {
  return { module: null, moduleIsPackage: false, importedFrom: null, resolvedType: null, reason: null, via: null, name: null, ...partial };
}

export function unresolved(reason: string): Resolution {
  return result({ kind: "unresolved", reason });
}

function joinReasons(...parts: Array<string | null>): string | null {
  const kept = parts.filter((part): part is string => part !== null);
  return kept.length > 0 ? kept.join("; ") : null;
}

/** `A.B.C` -> `A.B.C`, `A.B`, `A`: the namespace and type levels enclosing a site, innermost first. */
function levelsOf(container: string): string[] {
  if (container === "") return [];
  const parts = container.split(".");
  return parts.map((_, at) => parts.slice(0, parts.length - at).join("."));
}

const quote = (name: string): string => `"${name.length > MAX_NAME_CHARS ? name.slice(0, MAX_NAME_CHARS) : name}"`;

/** The lookup of one pass: classes, global facts, and memos (spelled-only for the global step, per site for the rest). */
export class AttributeLookup {
  memoHits = 0;
  private readonly memo = new Map<string, Resolution>();
  private unreadStaticFiles: number | null = null;

  /** `otherType` tells whether a workspace interface, enum or delegate has this owner and name (classes come from `classes`). */
  constructor(private readonly classes: ClassIndex, private readonly globals: GlobalFacts, private readonly otherType: (owner: string, name: string) => boolean = () => false) {}

  resolve(site: AttributeSite): Resolution {
    if (!site.blocks?.[site.block]) return unresolved(DIRECTIVES_UNREADABLE);
    const key = `${site.path}\0${site.block}\0${site.container}\0${site.verbatim}\0${site.chain.qualifier ?? ""}\0${site.chain.segs.map((seg) => seg.name).join(".")}`;
    const known = this.memo.get(key);
    if (known) {
      this.memoHits += 1;
      return known;
    }
    const resolution = this.lookup(site);
    this.memo.set(key, resolution);
    return resolution;
  }

  private lookup(site: AttributeSite): Resolution {
    const { qualifier, segs } = site.chain;
    if (qualifier !== null && qualifier !== "global") return result({ kind: "global", reason: EXTERN_ALIAS_NOT_READ });
    const written = segs.map((seg) => seg.name);
    if (qualifier === "global") return this.rooted(site, written);
    return written.length === 1 ? this.simple(site, written[0]) : this.qualified(site, written);
  }

  // -- matching ---------------------------------------------------------------

  private candidates(name: string, verbatim: boolean): string[] {
    return verbatim ? [name] : [name, `${name}Attribute`];
  }

  private typesIn(owner: string, names: readonly string[], via: string | null = null, from = owner): Match[] {
    const found: Match[] = [];
    for (const name of names) {
      for (const type of this.classes.named(name, owner)) {
        found.push({ full: owner === "" ? name : `${owner}.${name}`, owner, path: type.path, via, from });
      }
    }
    return found;
  }

  /** One workspace type for matches of one full name; ambiguity when several full names match. */
  private fromMatches(site: AttributeSite, matches: Match[], notice: string | null): Resolution {
    const fulls = [...new Set(matches.map((match) => match.full))].toSorted(compareText);
    if (fulls.length > 1) {
      const shown = fulls.slice(0, MAX_AMBIGUOUS_NAMES).map(quote);
      const list = shown.length === 2 ? `${shown[0]} and ${shown[1]}` : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
      return unresolved(joinReasons(`ambiguous between ${list}`, notice) as string);
    }
    const same = matches.filter((match) => match.full === fulls[0]);
    const paths = [...new Set(same.map((match) => match.path))].toSorted(compareText);
    const owner = same[0].owner;
    const base = { module: paths[0], importedFrom: owner === "" ? null : owner, resolvedType: fulls[0] };
    if (paths.length === 1 && paths[0] === site.path) return result({ ...base, kind: "local", reason: notice });
    // Found only through another file's `global using`: name it (the view shows its relative path).
    const through = same.every((match) => match.via !== null) ? same[0] : null;
    const via = through === null ? null : [...new Set(same.map((match) => match.via as string))].toSorted(compareText)[0];
    let scope = PROJECT_SCOPE;
    if (paths.length > 1) scope = `declared in ${paths.length} files; ${PROJECT_SCOPE}`;
    else if (through !== null) scope = `found through "global using ${through.from}"; ${PROJECT_SCOPE}`;
    return result({ ...base, kind: "imported", reason: joinReasons(scope, notice), via });
  }

  // -- block chain ------------------------------------------------------------

  private chainOf(site: AttributeSite): CsharpDirectiveBlock[] {
    const blocks = site.blocks as readonly CsharpDirectiveBlock[];
    const chain: CsharpDirectiveBlock[] = [];
    for (let at = site.block; at >= 0 && chain.length < MAX_BLOCK_CHAIN; at = blocks[at]?.parent ?? -1) chain.push(blocks[at]);
    return chain;
  }

  /** A `using static` target no workspace class matches (external or unknown type): its nested classes cannot be read. */
  private staticUnread(type: string): boolean {
    const dot = type.lastIndexOf(".");
    const owner = dot < 0 ? "" : type.slice(0, dot);
    const name = type.slice(dot + 1);
    return this.classes.named(name, owner).length === 0 && !this.otherType(owner, name);
  }

  private unreadNotice(): string | null {
    this.unreadStaticFiles ??= new Set((this.globals.statics ?? []).filter((entry) => this.staticUnread(entry.type)).map((entry) => entry.path)).size;
    const files = this.globals.unreadFiles + this.unreadStaticFiles;
    return files > 0 ? `global usings of ${files} C# files not read` : null;
  }

  /** The `using static` targets of a block, read like `using` namespaces: their nested classes sit under the target's full name. */
  private staticUsings(statics: readonly string[] | undefined, via: string | null = null): UsingFact[] {
    return (statics ?? []).map((type) => ({ ns: type, via }));
  }

  // -- a bare name ------------------------------------------------------------

  private simple(site: AttributeSite, name: string): Resolution {
    const names = this.candidates(name, site.verbatim);
    const chain = this.chainOf(site);
    for (const level of levelsOf(site.container)) {
      const hit = this.levelHit(site, names, chain, level);
      if (hit) return hit;
    }
    return this.globalLevel(site, names, chain);
  }

  /** Types of a level, then the aliases and `using` namespaces of the block written at that level. */
  private levelHit(site: AttributeSite, names: string[], chain: CsharpDirectiveBlock[], level: string): Resolution | null {
    const types = this.typesIn(level, names);
    if (types.length > 0) return this.fromMatches(site, types, null);
    for (const block of chain.filter((candidate) => candidate.ns === level)) {
      const aliases = block.aliases.map(([alias, target]) => ({ alias, target, via: null }));
      const hit = this.blockHit(site, names, aliases, [...block.usings.map((ns) => ({ ns, via: null })), ...this.staticUsings(block.statics)], level, null);
      if (hit) return hit;
    }
    return null;
  }

  private blockHit(site: AttributeSite, names: string[], aliases: AliasFact[], usings: UsingFact[], level: string, notice: string | null): Resolution | null {
    const aliased = aliases.filter((entry) => names.includes(entry.alias));
    if (aliased.length > 0) return this.fromAliases(site, aliased, level, notice);
    const matches = usings.flatMap((using) => this.typesIn(using.ns, names, using.via, using.ns));
    return matches.length > 0 ? this.fromMatches(site, this.preferOwn(matches), notice) : null;
  }

  /** A type reached both through the file's own `using` and through a global one counts as the file's own. */
  private preferOwn(matches: Match[]): Match[] {
    const own = new Set(matches.filter((match) => match.via === null).map((match) => `${match.full}\0${match.path}`));
    return matches.map((match) => (match.via !== null && own.has(`${match.full}\0${match.path}`) ? { ...match, via: null } : match));
  }

  // -- the global level -------------------------------------------------------

  private globalLevel(site: AttributeSite, names: string[], chain: CsharpDirectiveBlock[]): Resolution {
    if (this.globals.overCap) return unresolved(TOO_MANY_GLOBAL_USINGS);
    const notice = this.unreadNotice();
    const types = this.typesIn("", names);
    if (types.length > 0) return this.fromMatches(site, types, notice);
    const root = chain.find((block) => block.ns === "" && block.parent === -1);
    const aliases: AliasFact[] = [
      ...(root?.aliases ?? []).map(([alias, target]) => ({ alias, target, via: null })),
      ...this.globals.aliases.map((entry) => ({ alias: entry.alias, target: entry.target, via: entry.path })),
    ];
    const usings: UsingFact[] = [
      ...(root?.usings ?? []).map((ns) => ({ ns, via: null })),
      ...this.globals.usings.map((entry) => ({ ns: entry.ns, via: entry.path })),
      ...(root?.statics ?? []).map((type) => ({ ns: type, via: null })),
      ...(this.globals.statics ?? []).map((entry) => ({ ns: entry.type, via: entry.path })),
    ];
    const hit = this.blockHit(site, names, aliases, usings, "", notice);
    if (hit) return hit;
    const unread = chain.flatMap((block) => [
      ...(UNREAD_REASONS[block.unread ?? ""] ?? []),
      ...((block.statics ?? []).some((type) => this.staticUnread(type)) ? [USING_STATIC_NOT_READ] : []),
    ]);
    return result({ kind: "global", reason: joinReasons(...new Set(unread), notice) });
  }

  // -- aliases ----------------------------------------------------------------

  private fromAliases(site: AttributeSite, aliases: AliasFact[], level: string, notice: string | null): Resolution {
    const targets = [...new Set(aliases.map((entry) => entry.target))];
    if (targets.length > 1) {
      const list = targets.toSorted(compareText).slice(0, MAX_AMBIGUOUS_NAMES).map(quote);
      return unresolved(joinReasons(`ambiguous between ${list.slice(0, -1).join(", ")} and ${list.at(-1)}`, notice) as string);
    }
    const entry = aliases[0];
    const segs = entry.target.split(".");
    const last = segs.at(-1) as string;
    const name = trimAttributeSuffix(last.replace(/^@/, ""));
    const matches = this.aliasTarget(segs, level);
    if (matches.length > 0) {
      const found = this.fromMatches(site, entry.via === null ? matches : matches.map((match) => ({ ...match, via: entry.via, from: `${entry.alias} = ${entry.target}` })), notice);
      return { ...found, name };
    }
    // The alias names a type outside the workspace: proved by the alias itself, as written.
    const generic = entry.target.includes("<");
    const module = segs.length > 1 ? segs.slice(0, -1).join(".") : entry.target;
    return result({ kind: "imported", module, moduleIsPackage: true, importedFrom: module, resolvedType: generic ? null : entry.target, reason: notice, name });
  }

  /** The workspace types an alias target names, read from the enclosing namespaces without the block's own usings. */
  private aliasTarget(segs: string[], level: string): Match[] {
    const last = segs.at(-1) as string;
    const outer = segs.slice(0, -1).join(".");
    for (const base of [...levelsOf(level), ""]) {
      const owner = [base, outer].filter(Boolean).join(".");
      const found = this.typesIn(owner, [last]);
      if (found.length > 0) return found;
    }
    return [];
  }

  // -- qualified names --------------------------------------------------------

  private rooted(site: AttributeSite, written: string[]): Resolution {
    const owner = written.slice(0, -1).join(".");
    const names = this.candidates(written.at(-1) as string, site.verbatim);
    const matches = this.typesIn(owner, names);
    if (matches.length > 0) return this.fromMatches(site, matches, this.unreadNoticeAtGlobal(owner));
    if (owner === "") return result({ kind: "global", reason: this.unreadNotice() });
    return result({ kind: "imported", module: owner, moduleIsPackage: true, importedFrom: owner });
  }

  private unreadNoticeAtGlobal(owner: string): string | null {
    return owner === "" ? this.unreadNotice() : null;
  }

  private qualified(site: AttributeSite, written: string[]): Resolution {
    const names = this.candidates(written.at(-1) as string, site.verbatim);
    const middle = written.slice(0, -1);
    const chain = this.chainOf(site);
    const aliased = this.aliasOf(chain, middle[0]);
    const levels = [...levelsOf(site.container), ""];
    if (aliased) {
      const owner = [aliased.target, ...middle.slice(1)].join(".");
      for (const base of levels) {
        const matches = this.typesIn([base, owner].filter(Boolean).join("."), names, aliased.via, `${aliased.alias} = ${aliased.target}`);
        if (matches.length > 0) return this.fromMatches(site, matches, null);
      }
      return result({ kind: "imported", module: owner, moduleIsPackage: true, importedFrom: owner });
    }
    for (const base of levels) {
      const matches = this.typesIn([base, middle.join(".")].filter(Boolean).join("."), names);
      if (matches.length > 0) return this.fromMatches(site, matches, null);
    }
    const module = middle.join(".");
    return result({ kind: "imported", module, moduleIsPackage: true, importedFrom: module });
  }

  /** The alias a qualified name starts with: the blocks of the chain (innermost first), then every `global using` alias. */
  private aliasOf(chain: CsharpDirectiveBlock[], first: string): AliasFact | null {
    for (const block of chain) {
      const own = block.aliases.find(([alias]) => alias === first);
      if (own) return { alias: own[0], target: own[1], via: null };
    }
    const global = this.globals.aliases.find((entry) => entry.alias === first);
    return global ? { alias: global.alias, target: global.target, via: global.path } : null;
  }
}
