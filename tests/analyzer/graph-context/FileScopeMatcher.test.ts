import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizePath } from '../../../src/shared/path';
import { compileFileScope, globToRegexSource } from '../../../src/analyzer/graph-context/FileScopeMatcher';

describe('compileFileScope', () => {
  it('matches recursive paths under the requested directory only', () => {
    const scope = compileFileScope('/workspace', 'src/analyzer/**');

    expect(scope.matches('/workspace/src/analyzer/path.ts')).toBe(true);
    expect(scope.matches('/workspace/src/analyzer/nested/path.ts')).toBe(true);
    expect(scope.matches('/workspace/src/webview/path.ts')).toBe(false);
  });

  it('keeps a single star within one path segment', () => {
    const scope = compileFileScope('/workspace', 'src/*.ts');

    expect(scope.matches('/workspace/src/index.ts')).toBe(true);
    expect(scope.matches('/workspace/src/nested/index.ts')).toBe(false);
  });

  it('supports globstars and single-character wildcards together', () => {
    const scope = compileFileScope('/workspace', 'src/**/path?.ts');

    expect(scope.matches('/workspace/src/path1.ts')).toBe(true);
    expect(scope.matches('/workspace/src/analyzer/pathA.ts')).toBe(true);
    expect(scope.matches('/workspace/src/analyzer/path.ts')).toBe(false);
  });

  it('treats an empty pattern as the whole workspace', () => {
    const scope = compileFileScope('/workspace', '');

    expect(scope.matches('/workspace/src/index.ts')).toBe(true);
    expect(scope.matches('/other/src/index.ts')).toBe(false);
  });

  it('canonicalizes a trailing separator on the workspace root', () => {
    const scope = compileFileScope('/workspace/', 'src/**');

    expect(scope.sqlGlob).toBe('/workspace/src/*');
    expect(scope.matches('/workspace/src/index.ts')).toBe(true);
  });

  it('joins patterns and paths correctly at the filesystem root', () => {
    const scope = compileFileScope('/', '**');

    expect(scope.sqlGlob).toBe('/*');
    expect(scope.matches('/src/index.ts')).toBe(true);
  });

  it('normalizes Windows separators in roots, patterns, and candidates', () => {
    const scope = compileFileScope('C:\\workspace', 'src\\analyzer\\**');

    expect(scope.sqlGlob).toBe('c:/workspace/src/analyzer/*');
    expect(scope.matches('C:\\workspace\\src\\analyzer\\path.ts')).toBe(true);
    expect(scope.matches('C:\\workspace\\src\\webview\\path.ts')).toBe(false);
  });

  it('rejects a pattern that escapes the workspace root', () => {
    expect(() => compileFileScope('/workspace', '../outside/**')).toThrow(
      'File scope must stay within the workspace root',
    );
  });

  it('rejects candidate paths outside the workspace', () => {
    const scope = compileFileScope('/workspace', '**');

    expect(scope.matches('/workspace/src/index.ts')).toBe(true);
    expect(scope.matches('/workspace-other/src/index.ts')).toBe(false);
    expect(scope.matches('/outside/src/index.ts')).toBe(false);
  });

  it('escapes literal SQLite GLOB character classes', () => {
    const scope = compileFileScope('/workspace', 'src/literal[1].ts');

    expect(scope.sqlGlob).toBe('/workspace/src/literal[[]1].ts');
    expect(scope.matches('/workspace/src/literal[1].ts')).toBe(true);
    expect(scope.matches('/workspace/src/literal1.ts')).toBe(false);
  });

  it('treats wildcard characters in the workspace root as literals', () => {
    const scope = compileFileScope('/work*space', 'src/**');

    expect(scope.sqlGlob).toBe('/work[*]space/src/*');
    expect(scope.matches('/work*space/src/index.ts')).toBe(true);
    expect(scope.matches('/workspace/src/index.ts')).toBe(false);
  });

  it('reads a path over 1,024 characters as outside the scope', () => {
    const scope = compileFileScope('/workspace', '**');
    const prefix = '/workspace/';
    const longPath = `${prefix}${'a'.repeat(1025 - prefix.length)}`;

    expect(longPath).toHaveLength(1025);
    expect(scope.matches(longPath)).toBe(false);
    expect(scope.matches(longPath.slice(0, 1024))).toBe(true);
  });

  it('answers a pattern with many star runs on a path that does not match (F-02)', () => {
    const pattern = `src/${'*a'.repeat(200)}b.ts`;
    const scope = compileFileScope('/workspace', pattern);

    expect(scope.matches(`/workspace/src/${'a'.repeat(400)}c.ts`)).toBe(false);
    expect(scope.matches(`/workspace/src/${'a'.repeat(200)}b.ts`)).toBe(true);
  });

  it('keeps a directory globstar on segment boundaries', () => {
    const scope = compileFileScope('/workspace', 'src/**/x.ts');

    expect(scope.matches('/workspace/src/x.ts')).toBe(true);
    expect(scope.matches('/workspace/src/a/b/x.ts')).toBe(true);
    expect(scope.matches('/workspace/src/abcx.ts')).toBe(false);
  });

  it('matches the workspace root itself only for a pattern naming the root', () => {
    expect(compileFileScope('/workspace', '**').matches('/workspace')).toBe(false);
    expect(compileFileScope('/workspace', '.').matches('/workspace')).toBe(true);
    expect(compileFileScope('/workspace', '.').matches('/workspace/a.ts')).toBe(false);
  });

  const parityPatterns = [
    '**', '*', '?', 'src', 'src/*', 'src/**', 'src/*.ts', 'src/**/*.ts', 'src/**/x.ts', 'src/a?.ts',
    '**/*.test.ts', '**/index.ts', 'src/**.ts', 'src/a**b.ts', 'src/***.ts', '*/**/*', '**/a/**/b',
    'src/**/', 'a*b*c*d', '?*?', 'src/[x].ts', 'src/a+b.ts', 'src/(a).ts', 'src/a.b/c', 'src/**/**/z',
    'src/*/*/*.ts', 'src/a*/b?/**', '**/*', 'src/é*.ts', 'tests/**/fixtures/**/*.js',
  ];
  const parityPaths = [
    'src/index.ts', 'src/a/b/x.ts', 'src/x.ts', 'src/abcx.ts', 'src/ab.ts', 'src/a/b.ts', 'src/a1.ts',
    'src/a.test.ts', 'a/b/c.test.ts', 'index.ts', 'src/axb.ts', 'src/a/b', 'src/', 'abcd', 'axbxcxd',
    'src/[x].ts', 'src/x.ts.bak', 'src/a+b.ts', 'src/(a).ts', 'src/a.b/c', 'src/q/r/z', 'src/a1/b2/c.ts',
    'src/é1.ts', 'tests/a/fixtures/b/c.js', 'a/b', 'x/a/y/b', 'a', 'src/a/b/c.ts', 'src/**', 'src//x.ts',
  ];

  it('agrees with the regular-expression reading of the same patterns', () => {
    for (const pattern of parityPatterns) {
      const scope = compileFileScope('/workspace', pattern);
      // The previous matcher read the normalized pattern and candidate.
      const relativePattern = normalizePath(path.posix.normalize(`/workspace/${pattern}`)).slice('/workspace/'.length);
      const expected = new RegExp(`^/workspace/${globToRegexSource(relativePattern)}$`);
      for (const candidate of parityPaths) {
        const filePath = `/workspace/${candidate}`;
        const normalized = normalizePath(path.posix.normalize(filePath));
        expect({ pattern, candidate, matches: scope.matches(filePath) })
          .toEqual({ pattern, candidate, matches: expected.test(normalized) });
      }
    }
  });

  it('matches with a Windows drive root and backslash candidates', () => {
    const scope = compileFileScope('C:\\', 'src/**/*.ts');

    expect(scope.matches('C:\\src\\a\\b.ts')).toBe(true);
    expect(scope.matches('C:\\lib\\b.ts')).toBe(false);
  });
});
