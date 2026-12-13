import type { CSharpParam } from "./csharpApiModel";
import type { Changes } from "./csharpChanges";

/** Where the parameters belong: the member's symbol, signature and new line. */
export interface ParamSite {
  out: Changes;
  symbol: string;
  signature: string;
  line: number;
}

const modifiersOfParam = (param: CSharpParam): string =>
  [param.isThis ? "this" : "", param.isScoped ? "scoped" : "", param.refKind, param.isParams ? "params" : ""].filter(Boolean).join(" ");

const typeWithModifiers = (param: CSharpParam): string => [modifiersOfParam(param), param.type].filter(Boolean).join(" ");

const VALUE_KEYWORDS = new Set(["int", "long", "short", "byte", "sbyte", "uint", "ulong", "ushort", "bool", "char", "float", "double", "decimal", "nint", "nuint"]);
const WELL_KNOWN_STRUCTS = new Set(["DateTime", "DateTimeOffset", "TimeSpan", "Guid", "DateOnly", "TimeOnly", "CancellationToken", "Span", "ReadOnlySpan", "Memory", "ReadOnlyMemory"]);

/** A value type by its keyword, a tuple, a struct or enum of the file, or a well-known one of the framework. */
function isValueType(out: Changes, text: string): boolean {
  const name = text.split("<")[0].replace(/^System\./, "");
  return VALUE_KEYWORDS.has(name) || text.startsWith("(") || WELL_KNOWN_STRUCTS.has(name) || out.facts.valueTypes.has(name);
}

/** `plain` when `annotated` is `plain?`. */
const unannotated = (annotated: string, plain: string): string | undefined => (annotated === `${plain}?` ? plain : undefined);

/**
 * A type text that changed: `string` and `string?` differ by an annotation only (a warning), `int` and `int?` are another
 * type, and a text naming an alias declared with two targets cannot be compared: a warning.
 */
export function typeChangeSeverity(out: Changes, old: string, now: string): "error" | "warning" {
  if (out.facts.uncertain.has(old) || out.facts.uncertain.has(now)) return "warning";
  const plain = unannotated(old, now) ?? unannotated(now, old);
  return plain !== undefined && !isValueType(out, plain) ? "warning" : "error";
}

function comparePositions(site: ParamSite, old: CSharpParam, now: CSharpParam, position: number): void {
  const { out, symbol, signature, line } = site;
  const where = `${signature}: parameter ${position + 1}`;
  const modifierChanged = old.refKind !== now.refKind || old.isScoped !== now.isScoped || old.isThis !== now.isThis || (old.isParams && !now.isParams);
  if (modifierChanged) {
    out.add("parameter-modifier-changed", symbol, line, `${where} modifier changed '${modifiersOfParam(old)}' -> '${modifiersOfParam(now)}'`, { oldValue: typeWithModifiers(old), newValue: typeWithModifiers(now) });
  } else if (!old.isParams && now.isParams) {
    out.info(symbol, line, `${where} became params`);
  }
  if (old.type !== now.type) {
    out.add("parameter-type-changed", symbol, line, `${where} type changed ${old.type} -> ${now.type}`, {
      oldValue: old.type, newValue: now.type, severity: typeChangeSeverity(out, old.type, now.type),
    });
  }
  if (old.hasDefault && !now.hasDefault) out.add("parameter-optional-to-required", symbol, line, `${where} lost its default value`, { oldValue: old.type, newValue: now.type });
  else if (!old.hasDefault && now.hasDefault) out.info(symbol, line, `${where} gained a default value`);
}

/** Parameter lists are compared by position (3.5 M6-M10): an insertion in the middle shifts every later position. */
export function compareParams(site: ParamSite, old: readonly CSharpParam[], now: readonly CSharpParam[], oldLine: number): void {
  const common = Math.min(old.length, now.length);
  for (let i = 0; i < common; i++) comparePositions(site, old[i], now[i], i);
  for (let i = common; i < now.length; i++) {
    const added = now[i];
    const where = `${site.signature}: parameter ${i + 1}`;
    if (added.hasDefault || added.isParams) site.out.info(site.symbol, site.line, `${where} added (optional)`);
    else site.out.add("parameter-added-required", site.symbol, site.line, `${where} added and required`, { newValue: added.type });
  }
  for (let i = common; i < old.length; i++) {
    const removed = old[i];
    site.out.add("parameter-removed", site.symbol, oldLine, `${site.signature}: parameter ${i + 1} removed`, {
      oldValue: removed.type, ...(removed.hasDefault || removed.isParams ? { breaksCallsWithArgs: i + 1 } : {}),
    });
  }
}
