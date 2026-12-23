// Duplicated lines on new code as SonarCloud measures them: blocks of 10 lines, strings compared as one
// literal, repeated lines collapsed, imports ignored, 100 tokens at least. Its gate fails a pull request over
// 3 % and counts tests, while the local Sonar analysis (one file at a time) never sees a copy.
import ts from 'typescript';

export const MAX_DUPLICATION = 3;
const BLOCK_LINES = 10;
const MIN_TOKENS = 100;

/** Code lines of a file: their compared text, and the token count before and after them. */
function codeLines(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const byLine = new Map();
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    const children = node.getChildren(source);
    if (children.length > 0) {
      children.forEach((child) => visit(child));
      return;
    }
    const start = node.getStart(source);
    if (node.end <= start) return;
    const line = source.getLineAndCharacterOfPosition(start).line + 1;
    if (!byLine.has(line)) byLine.set(line, []);
    byLine.get(line).push(ts.isStringLiteral(node) ? 'LITERAL' : text.slice(start, node.end));
  };
  source.statements.forEach((statement) => visit(statement));
  let tokens = 0;
  const lines = [...byLine].sort(([a], [b]) => a - b).map(([line, parts]) => {
    const from = tokens;
    tokens += parts.length;
    return { line, text: parts.join(' '), from, to: tokens };
  });
  // Of a run of equal lines, only the first and the last count.
  return lines.filter((entry, i) => entry.text !== lines[i - 1]?.text || entry.text !== lines[i + 1]?.text);
}

const blockAt = (lines, i) => lines.slice(i, i + BLOCK_LINES).map(({ text }) => text).join('\n');

/** Length of the common run of two files from the given positions. */
function runLength(a, i, b, j) {
  let n = 0;
  while (i + n < a.length && j + n < b.length && a[i + n].text === b[j + n].text) n++;
  return n;
}

/** Every place each block of 10 lines appears: `[file, position]`. */
function indexBlocks(files) {
  const index = new Map();
  for (const [file, lines] of files) {
    for (let i = 0; i + BLOCK_LINES <= lines.length; i++) {
      const key = blockAt(lines, i);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push([file, i]);
    }
  }
  return index;
}

/** The copy that starts at these two positions; null for the block itself, the middle of a longer copy, or a short one. */
function copyAt(files, file, i, other, j) {
  const lines = files.get(file);
  const otherLines = files.get(other);
  const isSelf = other === file && i === j;
  const isInsideRun = i > 0 && j > 0 && lines[i - 1].text === otherLines[j - 1].text;
  if (isSelf || isInsideRun) return null;
  const last = lines[i + runLength(lines, i, otherLines, j) - 1];
  if (last.to - lines[i].from < MIN_TOKENS) return null;
  return { file, from: lines[i].line, to: last.line, other, otherLine: otherLines[j].line };
}

/** Copied blocks of the `changed` files: `{ file, from, to, other, otherLine }`. `sources` maps every scanned file to its text. */
export function duplicatedBlocks(sources, changed) {
  const files = new Map([...sources].map(([file, text]) => [file, codeLines(file, text)]));
  const index = indexBlocks(files);
  return changed.filter((name) => files.has(name)).flatMap((file) =>
    files.get(file).flatMap((_, i, lines) => (index.get(blockAt(lines, i)) ?? []).map(([other, j]) => copyAt(files, file, i, other, j)).filter((copy) => copy !== null)));
}

/** Prepush entry: share of the added lines (`{ file, line }`) that sit in a copied block, against the SonarCloud limit. */
export function duplicationResult(blocks, added) {
  const isIn = ({ file, line }) => (block) => block.file === file && line >= block.from && line <= block.to;
  const copied = added.filter((entry) => blocks.some(isIn(entry)));
  const percent = added.length === 0 ? 0 : (100 * copied.length) / added.length;
  const hit = blocks.filter((block) => copied.some((entry) => isIn(entry)(block)));
  const summary = `${percent.toFixed(1)} % of ${added.length} added line(s) duplicated, limit ${MAX_DUPLICATION} %`;
  const places = hit.map(({ file, from, to, other, otherLine }) => `${file}:${from}-${to} copies ${other}:${otherLine}`).join('; ');
  const ok = percent <= MAX_DUPLICATION;
  const detail = places ? `${summary}: ${places}` : summary;
  return { ok, detail: ok ? detail : `${detail}. Move the shared code to a helper` };
}
