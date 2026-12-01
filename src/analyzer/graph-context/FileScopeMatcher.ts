import path from 'node:path';
import { normalizePath } from '@/shared/path';

export interface CompiledFileScope {
  sqlGlob: string;
  matches(filePath: string): boolean;
}

const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:\//;
const WINDOWS_ROOT_PATH = /^[a-zA-Z]:\/$/;

function isAbsolutePath(filePath: string): boolean {
  return filePath.startsWith('/') || filePath.startsWith('//') || WINDOWS_ABSOLUTE_PATH.test(filePath);
}

function normalizeResolvedPath(filePath: string): string {
  const normalized = normalizePath(filePath);
  const isUncPath = normalized.startsWith('//');
  const resolved = normalizePath(path.posix.normalize(normalized));
  return isUncPath && !resolved.startsWith('//') ? `/${resolved}` : resolved;
}

function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  const normalizedRoot = normalizeResolvedPath(workspaceRoot);
  if (normalizedRoot === '/' || WINDOWS_ROOT_PATH.test(normalizedRoot)) {
    return normalizedRoot;
  }
  return normalizedRoot.replace(/\/+$/, '');
}

function joinToRoot(workspaceRoot: string, relativePath: string): string {
  return workspaceRoot.endsWith('/')
    ? `${workspaceRoot}${relativePath}`
    : `${workspaceRoot}/${relativePath}`;
}

function rootBoundary(workspaceRoot: string): string {
  return workspaceRoot.endsWith('/') ? workspaceRoot : `${workspaceRoot}/`;
}

function isWithinRoot(filePath: string, workspaceRoot: string): boolean {
  return filePath === workspaceRoot || filePath.startsWith(rootBoundary(workspaceRoot));
}

function escapeRegexCharacter(character: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
}

/** `*` within a segment, `**` across segments, `?` one character; everything else literal. */
export function globToRegexSource(pattern: string): string {
  let source = '';

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (character === '*') {
      source += '[^/]*';
    } else if (character === '?') {
      source += '[^/]';
    } else {
      source += escapeRegexCharacter(character);
    }
  }

  return source;
}

/** Longest candidate path `matches()` compares; longer paths never match. */
const MAX_SCOPE_PATH_LENGTH = 1024;

type GlobToken =
  | { kind: 'literal'; value: string }
  | { kind: 'segmentRun' | 'oneCharacter' | 'anyRun' | 'directoryRun' };

/** Same reading as `globToRegexSource`, as tokens for `matchGlobTokens`. */
function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*' && pattern[index + 1] === '*') {
      const beforeSlash = pattern[index + 2] === '/';
      tokens.push({ kind: beforeSlash ? 'directoryRun' : 'anyRun' });
      index += beforeSlash ? 2 : 1;
    } else if (character === '*') {
      tokens.push({ kind: 'segmentRun' });
    } else if (character === '?') {
      tokens.push({ kind: 'oneCharacter' });
    } else {
      tokens.push({ kind: 'literal', value: character });
    }
  }
  return tokens;
}

type TokenStep = (token: GlobToken, before: Uint8Array, after: Uint8Array, text: string, end: number, reachedEarlier: boolean) => boolean;

/** Whether position `end` of `text` is reachable after a token, one rule per token kind. */
const TOKEN_STEPS: Record<GlobToken['kind'], TokenStep> = {
  literal: (token, before, _after, text, end) =>
    end > 0 && before[end - 1] === 1 && token.kind === 'literal' && text[end - 1] === token.value,
  oneCharacter: (_token, before, _after, text, end) => end > 0 && before[end - 1] === 1 && text[end - 1] !== '/',
  segmentRun: (_token, before, after, text, end) =>
    before[end] === 1 || (end > 0 && after[end - 1] === 1 && text[end - 1] !== '/'),
  anyRun: (_token, before, after, _text, end) => before[end] === 1 || (end > 0 && after[end - 1] === 1),
  // Empty, or any run of characters that ends with a separator.
  directoryRun: (_token, before, _after, text, end, reachedEarlier) =>
    before[end] === 1 || (reachedEarlier && text[end - 1] === '/'),
};

/** Positions of `text` reachable after `token`, given the positions reachable before it. */
function advanceToken(token: GlobToken, before: Uint8Array, text: string): Uint8Array {
  const after = new Uint8Array(text.length + 1);
  const step = TOKEN_STEPS[token.kind];
  let reachedEarlier = false;
  for (let end = 0; end <= text.length; end += 1) {
    after[end] = step(token, before, after, text, end, reachedEarlier) ? 1 : 0;
    reachedEarlier ||= before[end] === 1;
  }
  return after;
}

/** Matches without backtracking: one pass over `text` per token. */
function matchGlobTokens(tokens: GlobToken[], text: string): boolean {
  let reachable: Uint8Array = new Uint8Array(text.length + 1);
  reachable[0] = 1;
  for (const token of tokens) {
    reachable = advanceToken(token, reachable, text);
  }
  return reachable[text.length] === 1;
}

function escapeSqlGlobLiteral(value: string): string {
  return value
    .replaceAll('[', '[[]')
    .replaceAll('*', '[*]')
    .replaceAll('?', '[?]');
}

function globToSqlGlob(pattern: string): string {
  let sqlGlob = '';

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*' && pattern[index + 1] === '*') {
      sqlGlob += '*';
      index += pattern[index + 2] === '/' ? 2 : 1;
    } else if (character === '*' || character === '?') {
      sqlGlob += character;
    } else if (character === '[') {
      sqlGlob += '[[]';
    } else {
      sqlGlob += character;
    }
  }

  return sqlGlob;
}

export function compileFileScope(workspaceRoot: string, pattern: string): CompiledFileScope {
  const normalizedRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const normalizedPattern = normalizePath(pattern || '**');
  const qualifiedPattern = normalizeResolvedPath(
    isAbsolutePath(normalizedPattern)
      ? normalizedPattern
      : joinToRoot(normalizedRoot, normalizedPattern),
  );

  if (!isWithinRoot(qualifiedPattern, normalizedRoot)) {
    throw new Error('File scope must stay within the workspace root');
  }

  const relativePattern = qualifiedPattern === normalizedRoot
    ? ''
    : qualifiedPattern.slice(rootBoundary(normalizedRoot).length);
  const tokens = tokenizeGlob(relativePattern);
  const escapedSqlRoot = escapeSqlGlobLiteral(normalizedRoot);
  const sqlGlob = relativePattern.length > 0
    ? joinToRoot(escapedSqlRoot, globToSqlGlob(relativePattern))
    : escapedSqlRoot;

  return {
    sqlGlob,
    matches(filePath: string): boolean {
      if (filePath.length > MAX_SCOPE_PATH_LENGTH) {
        return false;
      }
      const normalizedFilePath = normalizeResolvedPath(filePath);
      if (!isAbsolutePath(normalizedFilePath) || !isWithinRoot(normalizedFilePath, normalizedRoot)) {
        return false;
      }
      if (relativePattern.length === 0) {
        return normalizedFilePath === normalizedRoot;
      }
      const boundary = rootBoundary(normalizedRoot);
      return normalizedFilePath.startsWith(boundary)
        && matchGlobTokens(tokens, normalizedFilePath.slice(boundary.length));
    },
  };
}
