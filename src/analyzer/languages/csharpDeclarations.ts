import type { SymbolInfo } from "../types";

export const TYPE_DECLARATIONS: Readonly<Record<string, [kind: string, category: SymbolInfo["category"]]>> = {
  class_declaration: ["Class", "class"],
  struct_declaration: ["Struct", "class"],
  interface_declaration: ["Interface", "interface"],
  enum_declaration: ["Enum", "class"],
  record_declaration: ["Record", "class"],
  delegate_declaration: ["Delegate", "type"],
};

export const NAMESPACES = new Set(["namespace_declaration", "file_scoped_namespace_declaration"]);
