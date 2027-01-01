import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { mapWithConcurrency } from '../shared/concurrency';
import { normalizePath } from '../shared/path';
import { Language, LanguageService } from './LanguageService';
import type { RecordedImport } from './types';
import { isRelativePath, type PathResolver } from './utils/PathResolver';
import { ReportReads, stemOf } from './utils/ReportReads';
import { resolveTargets } from './utils/resolveFileImports';

/** Importing files resolved again at the same time, and imports of one file. */
const RESOLVE_CONCURRENCY = 32;
/** No file system holds a longer name. */
const MAX_NAME_LENGTH = 255;

/** The files that are the module of their folder. */
const FOLDER_MODULES = new Set(['__init__.py', '__init__.pyi', 'mod.rs']);

/** The names in a path or an import specifier, in lower case: `./lib/x`, `com.acme.Tool`, `crate::a`. */
export const namesIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_$-]+/gu) ?? [];

/** What the files of one language that came or left can change in the imports of that language. */
interface Moves {
  /** The names of those files, and of the folders that `__init__.py` or `mod.rs` stands for: anywhere in an import. */
  names: Set<string>;
  /** The names of their folders, which `from app import b` or a Go package ends with. In the middle, `app` would match every import. */
  folders: Set<string>;
  /** The folders of the crates whose root file (`crate::` starts at lib.rs, else at main.rs) came or left. */
  crates: string[];
}

function movesByLanguage(moved: readonly string[]): Map<Language, Moves> {
  const byLanguage = new Map<Language, Moves>();
  for (const file of moved) {
    const language = LanguageService.detectLanguage(file);
    const moves = byLanguage.get(language) ?? { names: new Set(), folders: new Set(), crates: [] };
    byLanguage.set(language, moves);
    const { dir, name, base } = path.posix.parse(file);
    const isFolderModule = FOLDER_MODULES.has(base);
    for (const word of namesIn(isFolderModule ? path.posix.basename(dir) : name)) moves.names.add(word);
    // A folder module is a member of the folder above: `from app import x` can mean `app/x/__init__.py`.
    for (const word of namesIn(path.posix.basename(isFolderModule ? path.posix.dirname(dir) : dir)).slice(-1)) moves.folders.add(word);
    if (base === 'lib.rs' || base === 'main.rs') moves.crates.push(`${path.posix.dirname(dir)}/`);
  }
  return byLanguage;
}

/** Whether an import may name a file that moved: it has one of its names, or none (`from . import b`). */
function mayNameMoved({ sourcePath, specifier, targetPath }: RecordedImport, { names, folders, crates }: Moves): boolean {
  const words = namesIn(specifier);
  return words.length === 0 || folders.has(words.at(-1) ?? '') || words.some((word) => names.has(word))
    || crates.some((crate) => sourcePath.startsWith(crate) || targetPath?.startsWith(crate));
}

const withoutExtension = (name: string): string => name.slice(0, name.length - path.posix.extname(name).length);

/** The folders of a path and its file name, with and without the extension, in lower case (macOS and Windows open `./X` as `x.ts`). */
const segmentsOf = (file: string): string[] => {
  const segments = file.toLowerCase().split('/');
  return [...segments, withoutExtension(segments.at(-1) ?? '')];
};

/**
 * Whether a script import keeps its target, on its text alone: it ends with a name the target has (`@/lib/x`, `./x.js`) and
 * no moved file has. An import whose target does not show its name (an exact alias, a renamed package) is resolved again.
 * shortcut: an exact alias with several targets, whose first one appears under another name, waits for its importer to change;
 * read the alias targets here if a project needs it.
 */
function keepsTarget({ sourcePath, specifier, targetPath }: RecordedImport, movedNames: ReadonlySet<string>): boolean {
  if (targetPath === null) return false;
  const text = isRelativePath(specifier) ? path.posix.join(path.posix.dirname(sourcePath), specifier) : specifier;
  const last = path.posix.basename(text.split('?', 1)[0]).toLowerCase();
  const names = [last, withoutExtension(last)];
  const target = segmentsOf(targetPath);
  return names.some((name) => target.includes(name)) && !names.some((name) => movedNames.has(name));
}

/**
 * The files to read again because `moved` files (normalized) came or left, or because an import without a target may
 * have one now. TypeScript and JavaScript imports are resolved again, which is exact and parses nothing; the other
 * languages resolve through what their files declare, so their importers are found by name.
 */
export async function importersToReadAgain(
  imports: readonly RecordedImport[],
  moved: readonly string[],
  languageService: LanguageService,
  resolver: PathResolver,
): Promise<string[]> {
  const byLanguage = movesByLanguage(moved);
  const scriptsMoved = byLanguage.has(Language.TypeScript);
  const bySource = new Map<string, RecordedImport[]>();
  for (const recorded of imports) {
    // No file can answer a Node.js built-in, most of the imports without a target here: this runs before each query.
    if (recorded.targetPath === null && recorded.specifier.startsWith('node:')) continue;
    const known = bySource.get(recorded.sourcePath);
    if (known) known.push(recorded);
    else bySource.set(recorded.sourcePath, [recorded]);
  }

  const movedNames = new Set(moved.flatMap(segmentsOf));
  const targetsOf = async (sourcePath: string, specifier: string): Promise<string[]> => {
    const targets = await resolveTargets(languageService.getAnalyzer(sourcePath), sourcePath, specifier, (file) => resolver.isWithinWorkspace(file));
    return targets.flatMap((target) => (target.path ? [normalizePath(target.path)] : []));
  };
  // The saved specifier is untrusted: one that leaves the workspace is never looked up (CWE-22).
  const leavesWorkspace = (sourcePath: string, specifier: string): boolean =>
    isRelativePath(specifier) && !resolver.isWithinWorkspace(path.resolve(path.dirname(sourcePath), specifier));
  const reads = new ReportReads();
  // Every file `./x` can name starts with `x`: one listing of its folder spares a probe for each extension.
  const mayBeThere = (sourcePath: string, specifier: string): boolean => {
    const target = path.resolve(path.dirname(sourcePath), specifier.split('?', 1)[0]);
    const folder = path.dirname(target);
    const name = path.basename(target);
    // Before `stemOf`: normalizing a name takes a time that grows with the square of its length.
    if (name.length > MAX_NAME_LENGTH) return false;
    const stems = reads.once(`inside\0${folder}`, () => resolver.isWithinWorkspace(folder)) ? reads.stemsIn(folder) : null;
    return stems?.has(stemOf(name)) ?? true;
  };
  const hasScriptTarget = async (sourcePath: string, specifier: string): Promise<boolean> => {
    if ((isRelativePath(specifier) && !mayBeThere(sourcePath, specifier)) || leavesWorkspace(sourcePath, specifier)) return false;
    if (!scriptsMoved && !(await resolver.localTargetOf(sourcePath, specifier))) return false;
    return (await targetsOf(sourcePath, specifier)).length > 0;
  };
  // Hundreds of files may ask for the same missing file or package, before each query: one answer for a place, or for a name in a folder.
  const answers = new Map<string, Promise<boolean>>();
  const resolvesElsewhere = async (recorded: RecordedImport): Promise<boolean> => {
    const { sourcePath, specifier, targetPath } = recorded;
    if (targetPath !== null) {
      if (!scriptsMoved || keepsTarget(recorded, movedNames)) return false;
      return leavesWorkspace(sourcePath, specifier) || !(await targetsOf(sourcePath, specifier)).includes(targetPath);
    }
    const folder = path.dirname(sourcePath);
    const key = isRelativePath(specifier) ? path.join(folder, specifier) : `${folder}\0${specifier}`;
    const answer = answers.get(key) ?? hasScriptTarget(sourcePath, specifier);
    answers.set(key, answer);
    return answer;
  };
  // A file of an ignored folder is in no list of moved files: only its import, without a target until then, tells it.
  const hasTargetNow = async ({ sourcePath, specifier, targetPath }: RecordedImport): Promise<boolean> => {
    const analyzer = languageService.getAnalyzer(sourcePath);
    const target = targetPath === null ? await analyzer.localTargetOf?.(sourcePath, specifier, reads) : null;
    // Resolving loads a grammar: only for a target that is there, as a file, a folder (Rust) or without its extension (Python).
    if (!target || ![target, `${target}.py`, target.slice(0, -path.extname(target).length || undefined)].some((file) => existsSync(file))) return false;
    return (await resolveTargets(analyzer, sourcePath, specifier, (file) => resolver.isWithinWorkspace(file))).some((target) => target.path);
  };

  const sources = [...bySource];
  const stale = await mapWithConcurrency(sources, RESOLVE_CONCURRENCY, async ([sourcePath, recorded]) => {
    const language = LanguageService.detectLanguage(sourcePath);
    // Only a damaged index names such a file: no analyzer reads it.
    if (language === Language.Unknown) return false;
    if (language === Language.TypeScript) return (await mapWithConcurrency(recorded, RESOLVE_CONCURRENCY, resolvesElsewhere)).includes(true);
    const moves = byLanguage.get(language);
    if (moves !== undefined && recorded.some((entry) => mayNameMoved(entry, moves))) return true;
    return (await mapWithConcurrency(recorded, RESOLVE_CONCURRENCY, hasTargetNow)).includes(true);
  });
  return sources.flatMap(([sourcePath], index) => (stale[index] ? [sourcePath] : []));
}
