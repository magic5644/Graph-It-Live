import * as path from 'node:path';
import * as vscode from 'vscode';
import { IGNORE_FILES } from '../../analyzer/SourceFileFilters';
import { DOTNET_BUILD_FILE_GLOB, DOTNET_SKIPPED_DIRECTORIES, inDotnetSkippedDirectory, PROJECT_MARKER_GLOB } from '../../analyzer/utils/workspaceBoundary';
import { ARCHITECTURE_RULES_GLOB, RESOLVER_CONFIG_GLOB, WATCH_GLOB, isProjectFamilyFile } from '../../shared/constants';
import type { FileChangeScheduler } from './FileChangeScheduler';

type Logger = {
  debug: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
};

interface SourceFileWatcherOptions {
  context: vscode.ExtensionContext;
  logger: Logger;
  fileChangeScheduler: FileChangeScheduler;
  /** A props or targets file changed: never enqueued (no `.cs` binding changes), only the Architecture view hears it. */
  onBuildFileEvent?: (filePath: string, eventType: 'create' | 'change' | 'delete') => void;
}


/** A project-family file under bin, obj, node_modules or .git (relative to its workspace folder) is not indexed (#958). */
function isBuildOutputProjectFile(uri: vscode.Uri): boolean {
  if (!isProjectFamilyFile(uri.fsPath)) return false;
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return folder !== undefined && inDotnetSkippedDirectory(path.relative(folder.uri.fsPath, uri.fsPath));
}

/** The ignore files: only the root ones count, the event hub leaves out the others. */
const IGNORE_RULES_GLOB = `**/{${IGNORE_FILES.join(',')}}`;

const IGNORED_DIRECTORIES = ['.git', '.graph-it', 'node_modules', 'dist', 'build', 'out', 'coverage', '.vscode-test'];

export class SourceFileWatcher {
  private readonly logger: Logger;
  private readonly fileChangeScheduler: FileChangeScheduler;
  private readonly watchers: vscode.FileSystemWatcher[];

  constructor(options: SourceFileWatcherOptions) {
    this.logger = options.logger;
    this.fileChangeScheduler = options.fileChangeScheduler;

    // Architecture rule, resolver config and project marker files (go.mod, pom.xml...) are outside the source glob,
    // yet they make the index or the Architecture view stale: a project marker adds or removes a unit (#758).
    // An ignore file moves the files it names in or out of the index (#1037).
    const globs = [WATCH_GLOB, ARCHITECTURE_RULES_GLOB, RESOLVER_CONFIG_GLOB, PROJECT_MARKER_GLOB, IGNORE_RULES_GLOB];
    this.watchers = globs.map((glob) => vscode.workspace.createFileSystemWatcher(glob));

    const ignoredDirectories = new Set(IGNORED_DIRECTORIES);
    const isIgnored = (uri: vscode.Uri) => uri.fsPath.split(/[\\/]/).some(segment => ignoredDirectories.has(segment)) || isBuildOutputProjectFile(uri);

    for (const watcher of this.watchers) {
      watcher.onDidCreate((uri) => {
        if (isIgnored(uri)) return;
        this.logger.debug('File created (external):', uri.fsPath);
        this.fileChangeScheduler.enqueue(uri.fsPath, 'create');
      });

      watcher.onDidChange((uri) => {
        if (isIgnored(uri)) return;
        this.logger.debug('File changed (external):', uri.fsPath);
        this.fileChangeScheduler.enqueue(uri.fsPath, 'change');
      });

      watcher.onDidDelete((uri) => {
        if (isIgnored(uri)) return;
        this.logger.debug('File deleted (external):', uri.fsPath);
        this.fileChangeScheduler.enqueue(uri.fsPath, 'delete');
      });

      options.context.subscriptions.push(watcher);
    }
    this.watchCreatedFolders(options, globs, isIgnored);
    this.watchBuildFiles(options);
  }

  /**
   * Linux: files written right after their folder is created get no event (the folder is not watched yet), so a created
   * folder is listed and its files enqueued as creates (#960). Files that did get their event coalesce with these.
   */
  private watchCreatedFolders(options: SourceFileWatcherOptions, globs: readonly string[], isIgnored: (uri: vscode.Uri) => boolean): void {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, true);
    const exclude = `**/{${IGNORED_DIRECTORIES.join(',')}}/**`;
    watcher.onDidCreate((uri) => {
      if (isIgnored(uri)) return;
      void this.fileChangeScheduler.enqueueListed(uri.fsPath, async () => {
        const stat = await vscode.workspace.fs.stat(uri).then(undefined, () => undefined);
        // FileType is a bit set: a symlinked folder is Directory | SymbolicLink.
        if (stat === undefined || (stat.type & vscode.FileType.Directory) === 0) return []; // NOSONAR typescript:S1529 bit test on purpose
        try {
          const found = await Promise.all(globs.map((glob) => vscode.workspace.findFiles(new vscode.RelativePattern(uri, glob), exclude)));
          return found.flat().filter((file) => !isIgnored(file)).map((file) => file.fsPath);
        } catch (error) {
          // Deleted between the stat and the search (the search spawn fails on a missing cwd): its delete event follows.
          if (await vscode.workspace.fs.stat(uri).then(() => false, () => true)) return [];
          throw error;
        }
      });
    });
    this.watchers.push(watcher);
    options.context.subscriptions.push(watcher);
  }

  /** Own watcher for MSBuild props and targets, ignoring dependency and build-output folders by their workspace-relative path (#896). */
  private watchBuildFiles(options: SourceFileWatcherOptions): void {
    const onBuildFileEvent = options.onBuildFileEvent;
    if (onBuildFileEvent === undefined) return;
    const watcher = vscode.workspace.createFileSystemWatcher(DOTNET_BUILD_FILE_GLOB);
    // Relative to the folder: a workspace opened under .../bin/proj must stay watched.
    const isIgnored = (uri: vscode.Uri): boolean => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (folder === undefined) return true;
      return path.relative(folder.uri.fsPath, uri.fsPath).split(/[\\/]/).some((segment) => DOTNET_SKIPPED_DIRECTORIES.has(segment));
    };
    for (const [subscribe, type] of [[watcher.onDidCreate, 'create'], [watcher.onDidChange, 'change'], [watcher.onDidDelete, 'delete']] as const) {
      subscribe.call(watcher, (uri: vscode.Uri) => {
        if (!isIgnored(uri)) onBuildFileEvent(uri.fsPath, type);
      });
    }
    this.watchers.push(watcher);
    options.context.subscriptions.push(watcher);
  }

  dispose(): void {
    for (const watcher of this.watchers) watcher.dispose();
  }
}
