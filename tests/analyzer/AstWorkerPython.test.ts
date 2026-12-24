import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import fs from 'node:fs/promises';
import { AstWorkerHost } from '../../src/analyzer/ast/AstWorkerHost';

describe('AstWorkerHost - Python Support', () => {
  const fixturesDir = path.resolve(__dirname, '../fixtures/python-project');
  let astWorkerHost: AstWorkerHost;

  beforeEach(async () => {
    // Use the bundled astWorker.js from dist/
    const workerPath = path.resolve(__dirname, '../../dist/astWorker.js');
    // Note: extensionPath is not provided in unit tests
    // WASM parsers will not initialize, so Python/Rust tests will fail
    // These tests should be run in E2E environment with real Electron
    // or the worker should be mocked
    astWorkerHost = new AstWorkerHost(workerPath);
    await astWorkerHost.start();
  });

  afterEach(async () => {
    await astWorkerHost.stop();
  });

  // WASM parsers don't work reliably in Node.js test environments
  // These tests should be run in E2E environment with real Electron
  // See Requirements 5.3 - Workers should delegate parsing to extension host if WASM fails
  it.skip('should analyze Python file and extract symbols', async () => {
    const helpersFile = path.join(fixturesDir, 'utils', 'helpers.py');
    const content = await fs.readFile(helpersFile, 'utf-8');

    const result = await astWorkerHost.analyzeFile(helpersFile, content);

    expect(result.symbols).toBeDefined();
    expect(result.dependencies).toBeDefined();

    const symbolNames = result.symbols.map((s: { name: string }) => s.name);
    expect(symbolNames).toContain('calculate');
    expect(symbolNames).toContain('format_result');
    expect(symbolNames).toContain('advanced_calc');
  });

  it.skip('should analyze Python class file and extract methods', async () => {
    const classesFile = path.join(fixturesDir, 'classes.py');
    const content = await fs.readFile(classesFile, 'utf-8');

    const result = await astWorkerHost.analyzeFile(classesFile, content);

    const symbolNames = result.symbols.map((s: { name: string }) => s.name);
    expect(symbolNames).toContain('Animal');
    expect(symbolNames).toContain('Dog');
    expect(symbolNames).toContain('speak');
  });

  it.skip('should extract symbol dependencies in Python', async () => {
    const helpersFile = path.join(fixturesDir, 'utils', 'helpers.py');
    const content = await fs.readFile(helpersFile, 'utf-8');

    const result = await astWorkerHost.analyzeFile(helpersFile, content);

    expect(result.dependencies).toBeDefined();
    // helpers.py has internal function calls between calculate, format_result, advanced_calc
    expect(result.dependencies.length).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(result.dependencies)).toBe(true);
  });

  it('loads the Python grammar to read and compare signatures (#984)', async () => {
    const source = (parameters: string) => `class S:\n    def init(${parameters}): pass\n`;
    const results = await astWorkerHost.analyzeBreakingChanges('/pkg/shapes.py', source('self'), source('self, force'));
    expect(results.map((result) => [result.symbolName, result.breakingChanges.map((change) => change.type)])).toEqual([['S.init', ['parameter-added-required']]]);
    expect((await astWorkerHost.extractSignatures('/pkg/shapes.py', source('self, force'))).map((signature) => signature.name)).toEqual(['S.init']);
  }, 60_000);

  it('should handle TypeScript files with ts-morph', async () => {
    const tsFixturesDir = path.resolve(__dirname, '../fixtures/sample-project');
    const mainFile = path.join(tsFixturesDir, 'src', 'main.ts');
    const content = await fs.readFile(mainFile, 'utf-8');

    const result = await astWorkerHost.analyzeFile(mainFile, content);

    expect(result.symbols).toBeDefined();
    expect(result.symbols.length).toBeGreaterThan(0);

    const symbolNames = result.symbols.map((s: { name: string }) => s.name);
    expect(symbolNames).toContain('main');
  });
});
