/** Indexes C# sources with the shipped grammar and reads back the attribute rows, for the #924 tests. */
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { createTreeSitterHarness } from "./treeSitterHarness";

export type Harness = Awaited<ReturnType<typeof createTreeSitterHarness>>;

export interface Row {
  file: string;
  ordinal: number;
  target: string;
  declaration: string | null;
  className: string | null;
  isStatic: number;
  visibility: string | null;
  spelled: string;
  isCall: number;
  kind: string;
  name: string | null;
  module: string | null;
  isPackage: number;
  importedFrom: string | null;
  via: string | null;
  reason: string | null;
  resolvedType: string | null;
  block: number | null;
  container: string | null;
  arguments: unknown;
  argumentCount: number | null;
  capped: number;
  line: number;
  col: number;
  declLine: number | null;
  declCol: number | null;
}

const COLUMNS = `path, ordinal, target, declaration, class_name, is_static, visibility, spelled, is_call, identity_kind, identity_name,
  identity_module, module_is_package, imported_from, via, identity_reason, resolved_type, lookup_block, lookup_container, arguments,
  argument_count, capped, decorator_line, decorator_col, declaration_line, declaration_col`;

export function rowsOf(indexer: CallGraphIndexer, root: string, file?: string): Row[] {
  const where = file === undefined ? "" : " WHERE path = ?";
  const values = indexer.getDb().exec(`SELECT ${COLUMNS} FROM decorator_applications${where} ORDER BY path, ordinal`, file === undefined ? [] : [`${root}/${file}`])[0]?.values ?? [];
  return values.map((v) => ({
    file: String(v[0]).replace(`${root}/`, ""), ordinal: v[1] as number, target: v[2] as string, declaration: v[3] as string | null,
    className: v[4] as string | null, isStatic: v[5] as number, visibility: v[6] as string | null, spelled: v[7] as string, isCall: v[8] as number,
    kind: v[9] as string, name: v[10] as string | null, module: v[11] === null ? null : String(v[11]).replace(`${root}/`, ""), isPackage: v[12] as number,
    importedFrom: v[13] as string | null, via: v[14] === null ? null : String(v[14]).replaceAll(`${root}/`, ""), reason: v[15] as string | null,
    resolvedType: v[16] as string | null, block: v[17] as number | null, container: v[18] as string | null, arguments: JSON.parse(String(v[19])),
    argumentCount: v[20] as number | null, capped: v[21] as number, line: v[22] as number, col: v[23] as number,
    declLine: v[24] as number | null, declCol: v[25] as number | null,
  }));
}

/** A fresh index of `files`, resolved; the caller disposes the indexer. */
export async function indexed(harness: Harness, files: Record<string, string>): Promise<CallGraphIndexer> {
  const indexer = await harness.newIndexer();
  await harness.indexInto(indexer, files);
  return indexer;
}

export function stateOf(indexer: CallGraphIndexer): string | null {
  const v = indexer.getDb().exec("SELECT value FROM metadata WHERE key = 'csharp_resolve'")[0]?.values[0]?.[0];
  return typeof v === "string" ? v : null;
}
