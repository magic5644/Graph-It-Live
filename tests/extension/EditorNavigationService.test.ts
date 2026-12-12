import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorNavigationService } from '../../src/extension/services/EditorNavigationService';
import type { Spider } from '../../src/analyzer/Spider';
import { SpiderError, SpiderErrorCode } from '../../src/analyzer/types';

const vscodeHoist = vi.hoisted(() => {
  const mocks = {
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    mockEditor: {
      document: { uri: { scheme: 'file' }, fileName: '/workspace/src/app.ts' },
      selection: null as unknown,
      revealRange: vi.fn(),
    },
    openTextDocument: vi.fn(async (path: string) => ({ uri: { fsPath: path } })),
    showTextDocument: vi.fn(async () => mocks.mockEditor),
  };
  return { mocks };
});

class Position {
  constructor(public line: number, public character: number) {}
}

class Selection {
  constructor(public start: Position, public end: Position) {}
}

class Range {
  constructor(public start: Position, public end: Position) {}
}

vi.mock('vscode', () => {
  const { mocks } = vscodeHoist;
  class Position {
    constructor(public line: number, public character: number) {}
  }
  class Selection {
    constructor(public start: Position, public end: Position) {}
  }
  class Range {
    constructor(public start: Position, public end: Position) {}
  }
  return {
    window: {
      activeTextEditor: mocks.mockEditor,
      showInformationMessage: mocks.showInformationMessage,
      showWarningMessage: mocks.showWarningMessage,
      showErrorMessage: mocks.showErrorMessage,
      showTextDocument: mocks.showTextDocument,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
      openTextDocument: mocks.openTextDocument,
    },
    ViewColumn: { One: 1 },
    Position,
    Selection,
    Range,
    TextEditorRevealType: { InCenter: 0 },
  };
});

const { mocks } = vscodeHoist;
const { showInformationMessage, showWarningMessage, showErrorMessage, mockEditor } = mocks;

const createSpider = () =>
  ({
    resolveModuleSpecifier: vi.fn(async () => '/workspace/src/utils.ts'),
    getSymbolGraph: vi.fn(async () => ({ symbols: [{ name: 'foo', id: '/workspace/src/utils.ts:foo', line: 5 }] })),
  }) as unknown as Spider;

describe('EditorNavigationService', () => {
  let spider: Spider;

  beforeEach(() => {
    spider = createSpider();
    showInformationMessage.mockReset();
    showWarningMessage.mockReset();
    showErrorMessage.mockReset();
  });

  afterEach(() => {
    (mockEditor as any).document.fileName = '/workspace/src/app.ts';
  });

  it('parses symbol identifiers correctly', () => {
    const service = new EditorNavigationService(spider, console);
    const parsed = service.parseFilePathAndSymbol('src/utils.ts:formatDate');
    expect(parsed.actualFilePath).toBe('src/utils.ts');
    expect(parsed.symbolName).toBe('formatDate');
  });

  it('resolves module path using active editor as base', async () => {
    const service = new EditorNavigationService(spider, console);
    const resolved = await service.resolveDrillDownPath('./utils', undefined);
    expect(resolved).toBe('/workspace/src/utils.ts');
  });

  it('rejects an absolute drill-down path outside the workspace', async () => {
    const service = new EditorNavigationService(spider, console);

    await expect(service.resolveDrillDownPath('/private/secret.ts')).resolves.toBeUndefined();
  });

  it('shows message when resolution base is missing', async () => {
    const service = new EditorNavigationService(spider, console);
    (mockEditor as any).document.uri.scheme = 'untitled';
    const result = await service.resolveDrillDownPath('./utils', undefined);
    expect(result).toBeUndefined();
    expect(showInformationMessage).toHaveBeenCalled();
    (mockEditor as any).document.uri.scheme = 'file';
  });

  describe('jump to a C# symbol (#912)', () => {
    it('reveals the line of the symbol', async () => {
      (spider.getSymbolGraph as ReturnType<typeof vi.fn>).mockResolvedValue({ symbols: [{ name: 'Foo', id: '/workspace/src/Foo.cs:Foo', line: 7 }] });

      await new EditorNavigationService(spider, console).openFile('/workspace/src/Foo.cs:Foo');

      expect(mockEditor.revealRange).toHaveBeenCalled();
      expect(showWarningMessage).not.toHaveBeenCalled();
    });

    it('shows a warning when a limit stops the analysis, instead of silently not jumping', async () => {
      (spider.getSymbolGraph as ReturnType<typeof vi.fn>).mockRejectedValue(
        new SpiderError('C# analysis limit exceeded: symbols (10001 > 10000) in src/Foo.cs', SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED),
      );

      await new EditorNavigationService(spider, { ...console, warn: vi.fn() } as unknown as Console).openFile('/workspace/src/Foo.cs:Foo');

      expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('C# analysis limit exceeded'));
    });

    it('stays quiet on any other failure', async () => {
      (spider.getSymbolGraph as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));

      await new EditorNavigationService(spider, { ...console, warn: vi.fn() } as unknown as Console).openFile('/workspace/src/Foo.cs:Foo');

      expect(showWarningMessage).not.toHaveBeenCalled();
    });
  });

  describe('openFile and path resolution', () => {
    const quiet = { ...console, debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Console;
    const resolve = (value: string | undefined) => (spider.resolveModuleSpecifier as ReturnType<typeof vi.fn>).mockResolvedValue(value);

    it('parses a Windows drive path with and without a symbol', () => {
      const service = new EditorNavigationService(spider, quiet);
      expect(service.parseFilePathAndSymbol('C:\\w\\a.cs:Foo')).toEqual({ actualFilePath: 'C:\\w\\a.cs', symbolName: 'Foo' });
      expect(service.parseFilePathAndSymbol('C:\\w\\a.cs')).toEqual({ actualFilePath: 'C:\\w\\a.cs' });
    });

    it('opens a relative path resolved through the spider and jumps to a line', async () => {
      await new EditorNavigationService(spider, quiet).openFile('./utils', 3);
      expect(mocks.openTextDocument).toHaveBeenCalledWith('/workspace/src/utils.ts');
      expect(mockEditor.revealRange).toHaveBeenCalled();
    });

    it.each([
      ['@alias/x', 'module alias'],
      ['./gone', 'relative path'],
      ['pkg.mod', 'Cannot resolve module'],
    ])('reports an unresolved %s as an error', async (input, text) => {
      resolve(undefined);
      await new EditorNavigationService(spider, quiet).openFile(input);
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining(text));
    });

    it('says an external bare dependency is outside the project', async () => {
      resolve(undefined);
      await new EditorNavigationService(spider, quiet).openFile('lodash');
      expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('external dependency'));
    });

    it('reports when no base file exists to resolve a relative path', async () => {
      (mockEditor as any).document.uri.scheme = 'untitled';
      await new EditorNavigationService(spider, quiet).openFile('./utils');
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('No active file'));
      (mockEditor as any).document.uri.scheme = 'file';
    });

    it('refuses a file outside the workspace', async () => {
      await new EditorNavigationService(spider, quiet).openFile('/private/secret.ts');
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('outside the current workspace'));
    });

    it('reports a file that cannot be opened', async () => {
      mocks.openTextDocument.mockRejectedValueOnce(new Error('nope'));
      await new EditorNavigationService(spider, quiet).openFile('/workspace/src/a.ts:foo');
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('nope'));
    });

    it('drill-down: refuses an unresolvable or out-of-workspace dependency', async () => {
      const service = new EditorNavigationService(spider, quiet);
      resolve(undefined);
      await expect(service.resolveDrillDownPath('./x')).resolves.toBeUndefined();
      expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('external dependency'));
      resolve('/elsewhere/x.ts');
      await expect(service.resolveDrillDownPath('./x')).resolves.toBeUndefined();
    });

    it('drill-down: accepts an absolute workspace path', async () => {
      await expect(new EditorNavigationService(spider, quiet).resolveDrillDownPath('/workspace/a.cs')).resolves.toBe('/workspace/a.cs');
    });
  });
});
