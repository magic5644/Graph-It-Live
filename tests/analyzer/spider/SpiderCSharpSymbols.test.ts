import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AstWorkerHost } from '@/analyzer/ast/AstWorkerHost';
import { SymbolAnalysisCache, type SymbolGraph } from '@/analyzer/cache/SymbolAnalysisCache';
import { Cache } from '@/analyzer/Cache';
import type { FileReader } from '@/analyzer/FileReader';
import type { LanguageService } from '@/analyzer/LanguageService';
import {
  MAX_CSHARP_EDGES_PER_FILE, MAX_DEPENDENT_FILES, MAX_PARTS_PER_TYPE, MAX_REQUEST_RETAINED_CHARS, MAX_TARGET_FILES_PER_REQUEST,
} from '@/analyzer/languages/csharpLimits';
import { CSharpSymbolGraph, newSymbolRequest, type CSharpSymbolDeps } from '@/analyzer/spider/SpiderCSharpSymbols';
import { SpiderSymbolService, unsupportedSymbolSurface } from '@/analyzer/spider/SpiderSymbolService';
import { SymbolDependencyHelper } from '@/analyzer/SymbolDependencyHelper';
import { SpiderErrorCode, normalizePath, type SpiderConfig, type SymbolInfo, type SymbolUse } from '@/analyzer/types';
import type { PathResolver } from '@/analyzer/utils/PathResolver';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-cs-unit-')));
afterEach(() => vi.restoreAllMocks());
/** Index keys are normalized (forward slashes, lowercase drive): the fake files are keyed the way the Spider keys them. */
const inRoot = (name: string): string => normalizePath(path.join(ROOT, name));

const type = (file: string, name: string, extra: Partial<SymbolInfo> = {}): SymbolInfo => ({
  name, kind: 'Class', category: 'class', isExported: true, line: 1, startLine: 1, endLine: 5, id: `${file}:${name}`, fullName: `N.${name}`, ...extra,
});
const member = (file: string, owner: string, name: string): SymbolInfo => ({
  name, kind: 'Method', category: 'function', isExported: true, line: 2, startLine: 2, endLine: 2, id: `${file}:${owner}.${name}`, parentSymbolId: `${file}:${owner}`,
});
const SRC = inRoot('Src.cs');

/** A builder over fake files: `declared` maps a file to its symbols, `resolutions` a full name to the files declaring it. */
function builder(options: {
  declared: Record<string, SymbolInfo[]>;
  resolutions: Record<string, string[]>;
  uses: SymbolUse[];
  overflow?: Record<string, number>;
  readFile?: (file: string) => Promise<string>;
}) {
  const analyze = vi.fn(async (key: string): Promise<SymbolGraph> => ({
    symbols: options.declared[key] ?? [],
    dependencies: [],
    nameUses: { bare: [], members: [], supertypes: [] },
    ...(options.overflow?.[key] ? { overflow: options.overflow[key] } : {}),
  }));
  const readFile = vi.fn(options.readFile ?? (async () => 'x'));
  const deps: CSharpSymbolDeps = {
    readFile,
    analyze,
    resolve: async (_from, specifier) => options.resolutions[specifier] ?? [],
    languageService: { getAnalyzer: () => ({ symbolUses: async () => options.uses }) } as unknown as LanguageService,
    rootDir: () => ROOT,
  };
  return { graph: new CSharpSymbolGraph(deps), analyze, readFile };
}

const files = (count: number, prefix = 'T') => Array.from({ length: count }, (_, i) => inRoot(`${prefix}${i}.cs`));
const touch = (file: string) => fs.writeFileSync(file, '');

describe('CSharpSymbolGraph (#912)', () => {
  const srcSymbols = [type(SRC, 'Src', { endLine: 20 }), { ...member(SRC, 'Src', 'Run'), endLine: 8 }];

  it('points a use to the target type, and a Type.Member use to the member the target declares', async () => {
    const target = inRoot('Util.cs');
    touch(target);
    const { graph } = builder({
      declared: { [SRC]: srcSymbols, [target]: [type(target, 'Util'), member(target, 'Util', 'Make')] },
      resolutions: { 'N.Util': [target] },
      uses: [{ module: 'N.Util', line: 2, column: 4, member: 'Make' }, { module: 'N.Util', line: 3, column: 4, member: 'Missing' }, { module: 'N.Util', line: 4, column: 0 }],
    });
    const { dependencies } = await graph.build(SRC, SRC, newSymbolRequest());
    expect(dependencies.map((d) => [d.sourceSymbolId, d.targetSymbolId, d.targetFilePath, d.line])).toEqual([
      [`${SRC}:Src.Run`, `${target}:Util.Make`, target, 2],
      [`${SRC}:Src.Run`, `${target}:Util`, target, 3],
    ]);
  });

  it('makes one edge per part of a partial type, the member edge only on the part that declares it', async () => {
    const [a, b] = [inRoot('PartA.cs'), inRoot('PartB.cs')];
    [a, b].forEach(touch);
    const { graph } = builder({
      declared: { [SRC]: srcSymbols, [a]: [type(a, 'P', { partial: true }), member(a, 'P', 'One')], [b]: [type(b, 'P', { partial: true })] },
      resolutions: { 'N.P': [a, b] },
      uses: [{ module: 'N.P', line: 2, column: 0, member: 'One' }],
    });
    const { dependencies } = await graph.build(SRC, SRC, newSymbolRequest());
    expect(dependencies.map((d) => d.targetSymbolId).sort()).toEqual([`${a}:P.One`, `${b}:P`].sort());
  });

  it('draws no edge to itself, to a file outside the root, to an external name, or to a name no symbol carries', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-cs-out-')));
    const stranger = normalizePath(path.join(outside, 'Stranger.cs'));
    touch(stranger);
    const none = inRoot('Empty.cs');
    touch(none);
    const { graph, analyze } = builder({
      declared: { [SRC]: srcSymbols, [none]: [type(none, 'Else')] },
      resolutions: { 'N.Self': [SRC], 'N.Away': [stranger], 'N.Wrong': [none] },
      uses: ['N.Self', 'N.Away', 'N.External', 'N.Wrong'].map((module) => ({ module, line: 2, column: 0 })),
    });
    const { dependencies } = await graph.build(SRC, SRC, newSymbolRequest());
    expect(dependencies).toEqual([]);
    expect(analyze).not.toHaveBeenCalledWith(stranger, expect.anything());
  });

  it('refuses a type of more than 64 parts, never leaving a placeholder edge; 64 parts are fine', async () => {
    expect(MAX_PARTS_PER_TYPE).toBe(64);
    const parts = files(65, 'Part');
    parts.forEach(touch);
    const declared = Object.fromEntries([[SRC, srcSymbols], ...parts.map((file): [string, SymbolInfo[]] => [file, [type(file, 'Big', { partial: true })]])]);
    const use = [{ module: 'N.Big', line: 2, column: 0 }];
    await expect(builder({ declared, resolutions: { 'N.Big': parts }, uses: use }).graph.build(SRC, SRC, newSymbolRequest())).rejects.toMatchObject({
      code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: 'C# analysis limit exceeded: parts of one type (65 > 64) in Src.cs',
    });
    const ok = await builder({ declared, resolutions: { 'N.Big': parts.slice(0, 64) }, uses: use }).graph.build(SRC, SRC, newSymbolRequest());
    expect(ok.dependencies).toHaveLength(64);
  });

  it('stops at 1,000 distinct target files per request, shared by every call of the request', async () => {
    expect(MAX_TARGET_FILES_PER_REQUEST).toBe(1000);
    const targets = files(1001);
    const declared = Object.fromEntries(targets.map((file, i): [string, SymbolInfo[]] => [file, [type(file, `X${i}`)]]));
    const resolutions = Object.fromEntries(targets.map((file, i) => [`N.X${i}`, [file]]));
    const uses = targets.map((_, i) => ({ module: `N.X${i}`, line: 2, column: 0 }));
    const { graph, readFile } = builder({ declared: { ...declared, [SRC]: srcSymbols }, resolutions, uses });
    await expect(graph.build(SRC, SRC, newSymbolRequest())).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: expect.stringContaining('target files read (1001 > 1000)') });
    expect(readFile.mock.calls.length).toBeLessThanOrEqual(1001);

    const shared = newSymbolRequest();
    const first = builder({ declared: { ...declared, [SRC]: srcSymbols }, resolutions, uses: uses.slice(0, 600) });
    await first.graph.build(SRC, SRC, shared);
    const second = builder({ declared: { ...declared, [SRC]: srcSymbols }, resolutions, uses: uses.slice(400, 1001) });
    await expect(second.graph.build(SRC, SRC, shared)).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED });
  });

  it('charges what a request keeps of its targets to one budget shared by its calls: the next target over it is a limit error', async () => {
    // Each target lists many members under a long owner id, so a few files hold more than the budget.
    const owner = 'P'.repeat(4000);
    const heavy = (file: string, name: string): SymbolInfo[] => [type(file, owner), ...Array.from({ length: 2000 }, (_, i) => member(file, owner, `${name}${i}`))];
    const targets = files(8, 'Heavy');
    const declared = Object.fromEntries(targets.map((file, i): [string, SymbolInfo[]] => [file, heavy(file, `m${i}_`)]));
    const resolutions = Object.fromEntries(targets.map((file, i) => [`N.H${i}`, [file]]));
    const uses = targets.map((_, i) => ({ module: `N.H${i}`, line: 2, column: 0 }));
    const make = (count: number) => builder({ declared: { ...declared, [SRC]: srcSymbols }, resolutions, uses: uses.slice(0, count) });

    const probe = newSymbolRequest();
    await make(1).graph.build(SRC, SRC, probe);
    const perFile = probe.retained;
    expect(perFile).toBeGreaterThan(0);
    const fits = Math.floor(MAX_REQUEST_RETAINED_CHARS / perFile);
    expect(fits).toBeLessThan(targets.length);

    const within = newSymbolRequest();
    await make(fits).graph.build(SRC, SRC, within);
    expect(within.retained).toBeLessThanOrEqual(MAX_REQUEST_RETAINED_CHARS);
    await expect(make(fits + 1).graph.build(SRC, SRC, newSymbolRequest())).rejects.toMatchObject({
      code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: expect.stringContaining('characters kept from target files'),
    });
    // A second call of the same request starts from what the first one kept.
    await expect(make(fits + 1).graph.build(SRC, SRC, within)).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED });
  });

  it('reads each target once per request even when several sources use it', async () => {
    const target = inRoot('Shared.cs');
    touch(target);
    const request = newSymbolRequest();
    const one = builder({ declared: { [SRC]: srcSymbols, [target]: [type(target, 'Shared')] }, resolutions: { 'N.Shared': [target] }, uses: [{ module: 'N.Shared', line: 2, column: 0 }] });
    await one.graph.build(SRC, SRC, request);
    await one.graph.build(SRC, SRC, request);
    expect(one.readFile.mock.calls.filter(([file]) => file === target)).toHaveLength(1);
  });

  it('stops expanding at 10,000 distinct edges', async () => {
    expect(MAX_CSHARP_EDGES_PER_FILE).toBe(10_000);
    const target = inRoot('Wide.cs');
    touch(target);
    const owners = Array.from({ length: MAX_CSHARP_EDGES_PER_FILE + 1 }, (_, i) => member(SRC, 'Src', `M${i}`));
    const lines = owners.map((o, i) => ({ ...o, startLine: i + 2, line: i + 2, endLine: i + 2 }));
    const uses = lines.map((l) => ({ module: 'N.Wide', line: l.line, column: 0 }));
    const { graph } = builder({ declared: { [SRC]: [type(SRC, 'Src', { endLine: 20_000 }), ...lines], [target]: [type(target, 'Wide')] }, resolutions: { 'N.Wide': [target] }, uses });
    await expect(graph.build(SRC, SRC, newSymbolRequest())).rejects.toMatchObject({ message: 'C# analysis limit exceeded: edges (10001 > 10000) in Src.cs' });
    const fits = builder({ declared: { [SRC]: [type(SRC, 'Src', { endLine: 20_000 }), ...lines.slice(1)], [target]: [type(target, 'Wide')] }, resolutions: { 'N.Wide': [target] }, uses: uses.slice(1) });
    expect((await fits.graph.build(SRC, SRC, newSymbolRequest())).dependencies).toHaveLength(MAX_CSHARP_EDGES_PER_FILE);
  });

  it('fails, naming the file, when the source or a target has symbols over the listing caps', async () => {
    const target = inRoot('Big.cs');
    touch(target);
    const source = builder({ declared: { [SRC]: srcSymbols }, resolutions: {}, uses: [], overflow: { [SRC]: 3 } });
    await expect(source.graph.build(SRC, SRC, newSymbolRequest())).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: 'C# analysis limit exceeded: symbols listed (5 > 2) in Src.cs' });
    const targetOverflow = builder({ declared: { [SRC]: srcSymbols, [target]: [type(target, 'Big')] }, resolutions: { 'N.Big': [target] }, uses: [{ module: 'N.Big', line: 2, column: 0 }], overflow: { [target]: 1 } });
    await expect(targetOverflow.graph.build(SRC, SRC, newSymbolRequest())).rejects.toMatchObject({ message: expect.stringContaining('in Big.cs') });
  });

  it('propagates a limit error of a target analysis, and skips a target deleted since the index was built', async () => {
    const target = inRoot('Gone.cs');
    const gone = builder({
      declared: { [SRC]: srcSymbols }, resolutions: { 'N.Gone': [target] }, uses: [{ module: 'N.Gone', line: 2, column: 0 }],
      readFile: async (file) => {
        if (file === target) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return 'x';
      },
    });
    touch(target);
    expect((await gone.graph.build(SRC, SRC, newSymbolRequest())).dependencies).toEqual([]);

    const broken = builder({ declared: { [SRC]: srcSymbols }, resolutions: { 'N.Gone': [target] }, uses: [{ module: 'N.Gone', line: 2, column: 0 }],
      readFile: async (file) => { if (file === target) throw new Error('disk failure'); return 'x'; } });
    await expect(broken.graph.build(SRC, SRC, newSymbolRequest())).rejects.toThrow('disk failure');
  });
});

describe('SpiderSymbolService on .cs (#912)', () => {
  function service(options: { referencing?: string[]; analyze?: ReturnType<typeof vi.fn>; cache?: SymbolAnalysisCache } = {}) {
    const analyzeFile = options.analyze ?? vi.fn().mockResolvedValue({ symbols: [], dependencies: [], nameUses: { bare: [], members: [], supertypes: [] } });
    const symbolUses = vi.fn().mockResolvedValue([]);
    const svc = new SpiderSymbolService(
      { analyzeFile } as unknown as AstWorkerHost,
      new Cache<SymbolGraph>({ maxSize: 10 }),
      { readFile: vi.fn().mockResolvedValue('class A {}') } as unknown as FileReader,
      { resolve: vi.fn().mockResolvedValue(null) } as unknown as PathResolver,
      new SymbolDependencyHelper({ resolve: vi.fn() }),
      () => ({ rootDir: ROOT }) as SpiderConfig,
      vi.fn().mockResolvedValue((options.referencing ?? []).map((file) => ({ path: file, type: 'import', line: 1, module: 'N.A' }))),
      { getAnalyzer: () => ({ symbolUses }) } as unknown as LanguageService,
    );
    if (options.cache) svc.useAnalysisCache(options.cache);
    return { svc, analyzeFile, symbolUses };
  }

  it('does not keep a .cs graph in the LRU cache: each call binds again', async () => {
    const { svc, symbolUses } = service();
    await svc.getSymbolGraph(SRC);
    await svc.getSymbolGraph(SRC);
    expect(symbolUses).toHaveBeenCalledTimes(2);
  });

  it('throws ANALYSIS_LIMIT_EXCEEDED for an overflow file, also on a cache hit, never an empty graph', async () => {
    const dir = fs.mkdtempSync(inRoot('cache-'));
    const overflowing = { symbols: [type(SRC, 'Src')], dependencies: [], nameUses: { bare: [], members: [], supertypes: [] }, overflow: 4 };
    const analyze = vi.fn().mockResolvedValue(overflowing);
    const { svc } = service({ analyze, cache: new SymbolAnalysisCache(dir, 'b1') });
    await expect(svc.getSymbolGraph(SRC)).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED });
    await expect(svc.getSymbolGraph(SRC)).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: 'C# analysis limit exceeded: symbols listed (5 > 1) in Src.cs' });
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it('returns an empty graph only for a file that is gone, and rethrows any other failure', async () => {
    const gone = service({ analyze: vi.fn().mockRejectedValue(Object.assign(new Error('x'), { code: 'ENOENT' })) });
    await expect(gone.svc.getSymbolGraph(SRC)).resolves.toEqual({ symbols: [], dependencies: [] });
    const broken = service({ analyze: vi.fn().mockRejectedValue(new Error('Failed to parse C# file')) });
    await expect(broken.svc.getSymbolGraph(SRC)).rejects.toThrow('Failed to parse');
  });

  it('answers getSymbolDependents for more than 1,000 referencing files with an error, analysing none of them', async () => {
    expect(MAX_DEPENDENT_FILES).toBe(1000);
    const { svc, analyzeFile } = service({ referencing: files(1001, 'R') });
    await expect(svc.getSymbolDependents(SRC, 'Src')).rejects.toMatchObject({
      code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED,
      message: 'C# analysis limit exceeded: referencing files (1001 > 1000) in Src.cs. Use get_dependency_graph / find_referencing_files for file-level dependents.',
    });
    expect(analyzeFile).not.toHaveBeenCalled();
  });

  it('answers getSymbolDependents for 1,000 referencing files (the prepended target is not counted)', async () => {
    const { svc, analyzeFile } = service({ referencing: files(1000, 'R') });
    await expect(svc.getSymbolDependents(SRC, 'Src')).resolves.toEqual([]);
    expect(analyzeFile).toHaveBeenCalledTimes(1001);
  });
});

describe('unsupportedSymbolSurface (#912)', () => {
  it.each(['trace', 'impact', 'logic', 'verify', 'dependents', 'callers'] as const)('answers one message for %s on a .cs file and none for TypeScript', (surface) => {
    const message = unsupportedSymbolSurface('/ws/A.cs', surface);
    expect(message).toMatch(/^[a-z_]+ does not support C# files yet \(#913\): .+\. Use query_call_graph\.$/);
    expect(unsupportedSymbolSurface('/ws/A.CS', surface)).toBe(message);
    expect(unsupportedSymbolSurface('/ws/a.ts', surface)).toBeNull();
    expect(unsupportedSymbolSurface('/ws/app.csproj', surface)).toBeNull();
  });
});
