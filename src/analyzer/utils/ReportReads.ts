import * as fs from "node:fs";
import * as fsp from "node:fs/promises";

/** A file or folder name up to its first dot, whatever its case or the form of its accents: `User.service.ts` is `user`. */
export const stemOf = (name: string): string => name.split(".", 1)[0].normalize("NFC").toLowerCase();

/**
 * The file-system reads of one unresolved-import report, each made once: a workspace's imports point into the
 * same folders and files, read thousands of times otherwise (#774). Lives for one report only, so it never serves
 * a stale read.
 */
export class ReportReads {
  private readonly names = new Map<string, string[]>();
  private readonly folders = new Map<string, boolean>();
  private readonly texts = new Map<string, Promise<string | null>>();
  private readonly answers = new Map<string, unknown>();

  /** The answer to `key`, computed once: what a language derives from the files it reads. */
  once<T>(key: string, compute: () => T): T {
    if (!this.answers.has(key)) this.answers.set(key, compute());
    return this.answers.get(key) as T;
  }

  /** The stems (`stemOf`) of the files and folders of `dir`, none when it does not exist; null when they cannot be told. */
  stemsIn(dir: string): ReadonlySet<string> | null {
    return this.once(`stems\0${dir}`, () => {
      try {
        return new Set(fs.readdirSync(dir).map(stemOf));
      } catch (error) {
        return ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "") ? new Set<string>() : null;
      }
    });
  }

  /** The file names of `dir`, none when it cannot be read. */
  fileNames(dir: string): readonly string[] {
    let names = this.names.get(dir);
    if (names === undefined) {
      try {
        names = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
      } catch {
        names = [];
      }
      this.names.set(dir, names);
    }
    return names;
  }

  /** Whether `dir` is a readable folder; any stat error (ENOENT, ENOTDIR, EACCES) means no. */
  isDirectory(dir: string): boolean {
    let found = this.folders.get(dir);
    if (found === undefined) {
      try {
        // No exception for the common miss: most probed folders do not exist.
        found = fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
      } catch {
        found = false;
      }
      this.folders.set(dir, found);
    }
    return found;
  }

  /** The text of `file`, null when it cannot be read; one copy however many imports it holds. */
  text(file: string): Promise<string | null> {
    let text = this.texts.get(file);
    if (text === undefined) {
      text = fsp.readFile(file, "utf8").catch(() => null);
      this.texts.set(file, text);
    }
    return text;
  }
}
