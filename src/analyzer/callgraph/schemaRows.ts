/**
 * Reads the schema rows of a saved call graph from its bytes, before SQLite opens it: SQLite loads the whole schema
 * table first, with the statistics tables it names, and follows a page as often as the tree names it.
 * Only the layout `CallGraphIndexer.saveToFile` writes is read; anything else throws, so the index is rebuilt.
 */

const PAGE_SIZE = 4096;
const FILE_HEADER = 100;
const LEAF = 13;
const INTERIOR = 5;
/** SQLite moves the end of a longer row to other pages. */
const MAX_LOCAL_PAYLOAD = PAGE_SIZE - 35;
const COLUMNS = 5; // type, name, tbl_name, rootpage, sql

function check(condition: boolean): asserts condition {
  if (!condition) throw new Error("not a schema table written by saveToFile");
}

/** The distinct rows as `[type, name, tbl_name, sql]`, in JSON. */
export function readSchemaRows(data: Buffer): Set<string> {
  // Page size, no reserved bytes, UTF-8: the offsets and texts below depend on them.
  check(data.readUInt16BE(16) === PAGE_SIZE && data[20] === 0 && data.readUInt32BE(56) === 1);
  const rows = new Set<string>();
  for (const page of leafPages(data)) {
    for (const cell of cellsOf(data, page, page === 0 ? FILE_HEADER : 0, 8)) {
      const row = readRow(data, cell, page + PAGE_SIZE);
      check(!rows.has(row));
      rows.add(row);
    }
  }
  return rows;
}

/** Start of each leaf: page 1 itself, or its children. Our schema never needs a third level. */
function leafPages(data: Buffer): number[] {
  if (data[FILE_HEADER] === LEAF) return [0];
  check(data[FILE_HEADER] === INTERIOR);
  const links = [...cellsOf(data, 0, FILE_HEADER, 12), FILE_HEADER + 8]; // the last child is in the page header
  const pages = links.map((link) => (data.readUInt32BE(link) - 1) * PAGE_SIZE);
  check(new Set(pages).size === pages.length && pages.every((page) => page > 0 && data[page] === LEAF));
  return pages;
}

/** Offsets of the cells of a page. SQLite masks an offset past the page instead of refusing it. */
function cellsOf(data: Buffer, page: number, header: number, headerSize: number): number[] {
  const count = data.readUInt16BE(page + header + 3);
  const pointers = header + headerSize;
  return Array.from({ length: count }, (_, i) => {
    const offset = data.readUInt16BE(page + pointers + 2 * i);
    check(offset >= pointers + 2 * count && offset <= PAGE_SIZE - 4);
    return page + offset;
  });
}

function readRow(data: Buffer, cell: number, pageEnd: number): string {
  const [payload, afterSize] = readVarint(data, cell);
  const [, record] = readVarint(data, afterSize); // the row id
  const end = record + payload;
  check(payload <= MAX_LOCAL_PAYLOAD && end <= pageEnd);

  const [headerSize, firstType] = readVarint(data, record);
  let typeAt = firstType;
  let valueAt = record + headerSize;
  const values: (string | null)[] = [];
  for (let column = 0; column < COLUMNS; column++) {
    const [type, nextType] = readVarint(data, typeAt);
    const size = sizeOf(type);
    values.push(type >= 13 ? data.toString("utf8", valueAt, valueAt + size) : null);
    typeAt = nextType;
    valueAt += size;
  }
  check(typeAt === record + headerSize && valueAt === end);
  const [type, name, table, , sql] = values;
  return JSON.stringify([type, name, table, sql]);
}

/** Bytes of a value: NULL, a small integer (`rootpage`), or a text. */
function sizeOf(type: number): number {
  if (type >= 13 && type % 2 === 1) return (type - 13) / 2;
  if (type === 8 || type === 9) return 0; // the constants 0 and 1
  check(type <= 4);
  return type;
}

/** `[value, offset after it]`. Two bytes hold every size of our schema. */
function readVarint(data: Buffer, offset: number): [number, number] {
  const first = data.readUInt8(offset);
  if (first < 0x80) return [first, offset + 1];
  const second = data.readUInt8(offset + 1);
  check(second < 0x80);
  return [(first - 0x80) * 0x80 + second, offset + 2];
}
