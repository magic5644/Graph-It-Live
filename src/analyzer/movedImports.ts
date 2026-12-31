import * as path from 'node:path';
import { mapWithConcurrency } from '../shared/concurrency';
import { normalizePath } from '../shared/path';
import { Language, LanguageService } from './LanguageService';
import type { RecordedImport } from './types';
import type { PathResolver } from './utils/PathResolver';
import { resolveTargets } from './utils/resolveFileImports';

/** Importing files resolved again at the same time. */
const RESOLVE_CONCURRENCY = 32;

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
    const folder = path.posix.basename(dir);
    for (const word of namesIn(FOLDER_MODULES.has(base) ? folder : name)) moves.names.add(word);
    for (const word of namesIn(folder).slice(-1)) moves.folders.add(word);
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
    const known = bySource.get(recorded.sourcePath);
    if (known) known.push(recorded);
    else bySource.set(recorded.sourcePath, [recorded]);
  }

  const resolvesElsewhere = async ({ sourcePath, specifier, targetPath }: RecordedImport): Promise<boolean> => {
    if (!scriptsMoved && targetPath !== null) return false;
    // The saved specifier is untrusted: one that leaves the workspace is never looked up (CWE-22).
    if (specifier.startsWith('.') && !resolver.isWithinWorkspace(path.resolve(path.dirname(sourcePath), specifier))) return targetPath !== null;
    if (!scriptsMoved && !(await resolver.localTargetOf(sourcePath, specifier))) return false;
    const targets = await resolveTargets(languageService.getAnalyzer(sourcePath), sourcePath, specifier, (file) => resolver.isWithinWorkspace(file));
    const found = targets.flatMap((target) => (target.path ? [normalizePath(target.path)] : []));
    return targetPath === null ? found.length > 0 : !found.includes(targetPath);
  };

  const sources = [...bySource];
  const stale = await mapWithConcurrency(sources, RESOLVE_CONCURRENCY, async ([sourcePath, recorded]) => {
    const language = LanguageService.detectLanguage(sourcePath);
    if (language === Language.TypeScript) return (await Promise.all(recorded.map(resolvesElsewhere))).includes(true);
    const moves = byLanguage.get(language);
    return moves !== undefined && recorded.some((entry) => mayNameMoved(entry, moves));
  });
  return sources.flatMap(([sourcePath], index) => (stale[index] ? [sourcePath] : []));
}
