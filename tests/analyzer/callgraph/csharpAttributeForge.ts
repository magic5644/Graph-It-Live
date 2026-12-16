/**
 * Builds C# class, base and application rows straight into a call graph index (#925 bounds, probes and corrupt-cache
 * tests): the indexer is the real one, only the rows are written without a parse, so 20,000 classes cost milliseconds.
 */
import type { Database, SqlValue } from "sql.js";

export interface ForgedClass {
  file: string;
  ordinal: number;
  name: string;
  container?: string;
  arity?: number;
  partialKey?: string | null;
  line?: number;
  bases?: { qualifier?: string | null; name: string; arity?: number }[];
  visibility?: string;
}

export interface ForgedMethod {
  file: string;
  ordinal: number;
  name: string;
  className: string;
  classLine: number;
  line: number;
  partialKey?: string | null;
  override?: boolean;
}

export interface ForgedApplication {
  file: string;
  ordinal: number;
  target: "class" | "method" | "assembly";
  line: number;
  name: string;
  kind?: "local" | "imported" | "global" | "unresolved";
  reason?: string | null;
}

export class Forge {
  private readonly files = new Set<string>();

  constructor(readonly db: Database, readonly root: string) {}

  file(relative: string, parseError: string | null = null): string {
    const filePath = `${this.root}/${relative}`;
    if (!this.files.has(filePath)) {
      this.db.run("INSERT INTO file_index (path, lang, last_modified, indexed_at, parse_error) VALUES (?, 'csharp', 1, 1, ?)", [filePath, parseError]);
      this.files.add(filePath);
    }
    return filePath;
  }

  classRow(row: ForgedClass): void {
    const filePath = this.file(row.file);
    this.db.run(
      "INSERT INTO class_members (path, ordinal, kind, name, class_name, visibility, line, col, class_line, class_col, container, arity, partial_key, is_override) VALUES (?, ?, 'class', ?, NULL, ?, ?, 1, NULL, NULL, ?, ?, ?, 0)",
      [filePath, row.ordinal, row.name, row.visibility ?? "public", row.line ?? row.ordinal + 1, row.container ?? "", row.arity ?? 0, row.partialKey ?? null],
    );
    row.bases?.forEach((base, index) => this.db.run("INSERT INTO class_bases (path, class_ordinal, ordinal, qualifier, name, arity) VALUES (?, ?, ?, ?, ?, ?)", [filePath, row.ordinal, index, base.qualifier ?? null, base.name, base.arity ?? 0]));
  }

  method(row: ForgedMethod): void {
    const filePath = this.file(row.file);
    this.db.run(
      "INSERT INTO class_members (path, ordinal, kind, name, class_name, visibility, line, col, class_line, class_col, container, arity, partial_key, is_override) VALUES (?, ?, 'method', ?, ?, 'public', ?, 5, ?, 1, NULL, NULL, ?, ?)",
      [filePath, row.ordinal, row.name, row.className, row.line, row.classLine, row.partialKey ?? null, row.override ? 1 : 0],
    );
  }

  application(row: ForgedApplication): void {
    const filePath = this.file(row.file);
    const column = row.target === "method" ? 5 : 1;
    this.db.run(
      `INSERT INTO decorator_applications (path, ordinal, target, declaration, class_name, is_static, visibility, spelled, is_call, identity_kind, identity_name,
         identity_module, module_is_package, identity_reason, decorator_line, decorator_col, declaration_line, declaration_col)
       VALUES (?, ?, ?, NULL, NULL, 0, 'public', ?, 0, ?, ?, ?, 0, ?, ?, 1, ?, ?)`,
      [filePath, row.ordinal, row.target, row.name, row.kind ?? "imported", row.name, `${this.root}/attrs.cs`, row.reason ?? null, row.line, row.target === "assembly" ? null : row.line, row.target === "assembly" ? null : column],
    );
  }

  /** Runs `body` inside one transaction: thousands of inserts stay fast. */
  batch(body: () => void): void {
    this.db.run("BEGIN");
    try {
      body();
      this.db.run("COMMIT");
    } catch (error) {
      this.db.run("ROLLBACK");
      throw error;
    }
  }

  raw(sql: string, params: SqlValue[] = []): void {
    this.db.run(sql, params);
  }
}
