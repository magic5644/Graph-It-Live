/**
 * E2E Tests for native Language Model Tools registration.
 *
 * Verifies that after extension activation all 26 Graph-It-Live LM tools
 * are present in `vscode.lm.tools`.  Tests are skipped gracefully when the
 * VS Code host doesn't support `vscode.lm.tools` (pre-1.90 or non-Copilot
 * environments) so they never cause false failures on older CI agents.
 *
 * New tools added in session (v1.8.0):
 *   - graph-it-live_resolve_module_path
 *   - graph-it-live_analyze_breaking_changes
 *   - graph-it-live_query_call_graph
 *   - graph-it-live_scan_dead_code
 */

import { before } from 'mocha';
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { ATTRIBUTES_UNIT, DECLARATION, USE, declarationSource, useSource } from '../fixtures/csharpAttributes.fixture';
import { getIndexStatus, getProjectFile, settleFileEvents, sleep } from './_helpers';

// Minimum set of expected tool names.
const EXPECTED_TOOLS = [
  'graph-it-live_find_referencing_files',
  'graph-it-live_analyze_dependencies',
  'graph-it-live_crawl_dependency_graph',
  'graph-it-live_get_symbol_graph',
  'graph-it-live_find_unused_symbols',
  'graph-it-live_get_symbol_callers',
  'graph-it-live_get_impact_analysis',
  'graph-it-live_get_index_status',
  'graph-it-live_parse_imports',
  'graph-it-live_generate_codemap',
  'graph-it-live_expand_node',
  'graph-it-live_verify_dependency_usage',
  'graph-it-live_invalidate_files',
  'graph-it-live_rebuild_index',
  'graph-it-live_get_symbol_dependents',
  'graph-it-live_trace_function_execution',
  'graph-it-live_analyze_file_logic',
  // v1.8.0 batch 2
  'graph-it-live_resolve_module_path',
  'graph-it-live_analyze_breaking_changes',
  'graph-it-live_query_call_graph',
  'graph-it-live_scan_dead_code',
  'graph-it-live_graph_context',
  'graph-it-live_review_pr',
  'graph-it-live_query_natural_language',
  'graph-it-live_find_decorators',
];

/** Returns true when vscode.lm.tools is supported by the current host. */
function lmToolsSupported(): boolean {
  return (
    typeof vscode.lm === 'object' &&
    vscode.lm !== null &&
    'tools' in vscode.lm &&
    Array.isArray((vscode.lm as unknown as { tools: unknown }).tools)
  );
}

/** Returns registered tools as a plain array, or [] when unsupported. */
function getRegisteredTools(): ReadonlyArray<{ name: string }> {
  if (!lmToolsSupported()) return [];
  return (vscode.lm as unknown as { tools: ReadonlyArray<{ name: string }> }).tools;
}

suite('LM Tools Registration Test Suite', () => {
  before(async function () {
    this.timeout(30000);
    const ext = vscode.extensions.getExtension('magic5644.graph-it-live');
    assert.ok(ext, 'Extension should exist');
    if (!ext.isActive) {
      await ext.activate();
    }
    assert.strictEqual(ext.isActive, true, 'Extension should be active');
  });

  test('vscode.lm.registerTool is supported in this VS Code version', function () {
    const supported = typeof (vscode.lm as Record<string, unknown>).registerTool === 'function';
    if (!supported) {
      this.skip();
    }
    assert.ok(supported, 'vscode.lm.registerTool should be a function');
  });

  test('All expected Graph-It-Live LM tools are registered', function () {
    if (!lmToolsSupported()) {
      this.skip();
    }

    const registeredNames = new Set(getRegisteredTools().map((t) => t.name));

    const missing = EXPECTED_TOOLS.filter((name) => !registeredNames.has(name));
    assert.strictEqual(
      missing.length,
      0,
      `Missing LM tools: ${missing.join(', ')}`,
    );
  });

  test('resolve_module_path tool is registered with correct name', function () {
    if (!lmToolsSupported()) {
      this.skip();
    }

    const tool = getRegisteredTools().find((t) => t.name === 'graph-it-live_resolve_module_path');
    assert.ok(tool, 'graph-it-live_resolve_module_path should be registered');
  });

  test('analyze_breaking_changes tool is registered with correct name', function () {
    if (!lmToolsSupported()) {
      this.skip();
    }

    const tool = getRegisteredTools().find((t) => t.name === 'graph-it-live_analyze_breaking_changes');
    assert.ok(tool, 'graph-it-live_analyze_breaking_changes should be registered');
  });

  test('query_call_graph tool is registered with correct name', function () {
    if (!lmToolsSupported()) {
      this.skip();
    }

    const tool = getRegisteredTools().find((t) => t.name === 'graph-it-live_query_call_graph');
    assert.ok(tool, 'graph-it-live_query_call_graph should be registered');
  });

  // #655: Copilot reads TOON unless it asks for JSON; no model or Copilot account is involved.
  test('LM tools return TOON by default and JSON on request', async function () {
    this.timeout(60000);
    if (typeof vscode.lm.invokeTool !== 'function') {
      this.skip();
    }
    const utils = getProjectFile('sample-project', 'src', 'utils.ts');
    const invoke = async (input: object): Promise<string> => {
      const result = await vscode.lm.invokeTool('graph-it-live_find_referencing_files', {
        input: { targetPath: utils.fsPath, ...input },
        toolInvocationToken: undefined,
      });
      return result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('');
    };

    const toon = await invoke({});
    assert.throws(() => JSON.parse(toon), SyntaxError, `Expected TOON, got: ${toon}`);
    assert.match(toon, /referencingFiles\(/, toon);
    assert.match(toon, /src\/main\.ts/, toon);
    assert.ok(!toon.includes(utils.fsPath), `TOON must not leak absolute paths: ${toon}`);

    const json = JSON.parse(await invoke({ response_format: 'json' })) as {
      targetPath: string;
      referencingFiles: Array<{ relativePath: string }>;
    };
    assert.ok(json.targetPath.endsWith('src/utils.ts') && !json.targetPath.includes(utils.fsPath), json.targetPath);
    assert.ok(json.referencingFiles.some((ref) => ref.relativePath.endsWith('src/main.ts')), JSON.stringify(json));
  });

  // #670: without maxFiles the scan covers the whole scope, like MCP and the CLI; invalid caps are refused.
  test('scan_dead_code scans the whole workspace by default and rejects maxFiles 0', async function () {
    this.timeout(240000);
    if (typeof vscode.lm.invokeTool !== 'function') {
      this.skip();
    }
    const scan = async (input: object): Promise<Record<string, unknown>> => {
      const result = await vscode.lm.invokeTool('graph-it-live_scan_dead_code', {
        input: { response_format: 'json', ...input },
        toolInvocationToken: undefined,
      });
      return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Record<string, unknown>;
    };

    // The scan needs the reverse index: wait until background indexing reports it.
    for (const deadline = Date.now() + 120000; Date.now() < deadline;) {
      const status = await getIndexStatus<{ isReady?: boolean; hasReverseIndex?: boolean }>();
      if (status.isReady && status.hasReverseIndex) break;
      await sleep(500);
    }
    const full = await scan({});
    assert.strictEqual(full.error, undefined, JSON.stringify(full));
    assert.strictEqual(full.truncated, false, JSON.stringify(full));
    assert.strictEqual(full.filesBeyondLimit, 0, JSON.stringify(full));
    assert.ok(Number(full.scannedFiles) > 1, JSON.stringify(full));

    const capped = await scan({ maxFiles: 1 });
    assert.strictEqual(capped.truncated, true, JSON.stringify(capped));
    assert.strictEqual(capped.filesBeyondLimit, Number(full.scannedFiles) - 1, JSON.stringify(capped));

    const invalid = await scan({ maxFiles: 0 });
    assert.strictEqual(invalid.error, '"maxFiles" must be >= 1; got 0.', JSON.stringify(invalid));
  });

  // #699: Go, Java and C# files are read by name; another file type is refused with the supported extensions.
  test('find_unused_symbols reads Go, Java and C# files and refuses go.mod', async function () {
    this.timeout(180000);
    if (typeof vscode.lm.invokeTool !== 'function') {
      this.skip();
    }
    const find = async (file: vscode.Uri): Promise<Record<string, unknown>> => {
      const result = await vscode.lm.invokeTool('graph-it-live_find_unused_symbols', {
        input: { filePath: file.fsPath, minConfidence: 'low', response_format: 'json' },
        toolInvocationToken: undefined,
      });
      return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Record<string, unknown>;
    };
    for (const file of [
      getProjectFile('go-project', 'models', 'user.go'),
      getProjectFile('java-project', 'models', 'User.java'),
      getProjectFile('csharp-project', 'Models', 'User.cs'),
    ]) {
      const json = await find(file);
      assert.strictEqual(json.error, undefined, JSON.stringify(json));
      assert.ok(String(json.relativePath).endsWith(vscode.workspace.asRelativePath(file, false).split('/').slice(-2).join('/')), JSON.stringify(json));
      assert.ok(Number(json.totalExportedSymbols) > 0, JSON.stringify(json));
    }
    const refused = await find(getProjectFile('go-project', 'go.mod'));
    assert.match(String(refused.error), /^Unsupported file type '\.mod' for the unused-export check: .*go\.mod\. Supported extensions: .*\.cs, \.go, \.java\./, JSON.stringify(refused));
  });

  // #919: a removed public C# member is a breaking change read from the file on disk; a missing file fails with a relative path.
  test('analyze_breaking_changes compares a C# file and refuses a missing one', async function () {
    this.timeout(180000);
    if (typeof vscode.lm.invokeTool !== 'function') {
      this.skip();
    }
    const analyze = async (input: object): Promise<Record<string, unknown>> => {
      const result = await vscode.lm.invokeTool('graph-it-live_analyze_breaking_changes', {
        input: { response_format: 'json', ...input },
        toolInvocationToken: undefined,
      });
      return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Record<string, unknown>;
    };
    const file = getProjectFile('csharp-project', 'Models', 'User.cs');
    const oldContent = 'namespace MyApp.Models { public class User { public int Id { get; set; } public string Phone { get; set; } = ""; } }';
    const found = await analyze({ filePath: file.fsPath, oldContent });
    assert.strictEqual(found.error, undefined, JSON.stringify(found));
    assert.strictEqual(found.hasBreakingChanges, true, JSON.stringify(found));
    assert.ok(Number(found.breakingChangesCount) > 0, JSON.stringify(found));

    const missing = await analyze({ filePath: getProjectFile('csharp-project', 'Models', 'Nope919.cs').fsPath, oldContent });
    assert.match(String(missing.error), /^Cannot read current file: /, JSON.stringify(missing));
    assert.ok(!String(missing.error).includes(file.fsPath.replace(/Models.*$/, '')), JSON.stringify(missing));
  });

  // #867: graph-it-live_find_decorators on a decorated fixture file, and a scope that matches nothing.
  test('find_decorators lists a decorated class and refuses a scope that matches nothing', async function () {
    this.timeout(180000);
    if (typeof vscode.lm.invokeTool !== 'function') {
      this.skip();
    }
    const file = getProjectFile('sample-project', 'src', 'e2eDecorated867.ts');
    const scope = vscode.workspace.asRelativePath(file, false);
    const find = async (input: object): Promise<Record<string, unknown>> => {
      const result = await vscode.lm.invokeTool('graph-it-live_find_decorators', {
        input: { response_format: 'json', ...input },
        toolInvocationToken: undefined,
      });
      return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Record<string, unknown>;
    };
    try {
      await settleFileEvents([file], () => vscode.workspace.fs.writeFile(file, Buffer.from(
        "function Sealed(path: string) { return (_target: unknown) => undefined; }\n@Sealed('/users') export class E2eBox867 { @Sealed('/x') shut() {} open() {} }\n",
      )));
      const found = await find({ decorator: 'Sealed', scope });
      assert.strictEqual(found.error, undefined, JSON.stringify(found));
      const [application] = found.applications as Array<{ file: string; declaration: string; arguments: Array<{ value: unknown }> }>;
      assert.strictEqual(application.declaration, 'E2eBox867', JSON.stringify(found));
      assert.strictEqual(application.arguments[0].value, '/users', JSON.stringify(found));
      assert.ok(!application.file.startsWith('/'), application.file);

      const missing = await find({ scope: 'nope-867/**' });
      assert.strictEqual(missing.error, 'Scope "nope-867/**" matches no indexed file. Next: check the path.', JSON.stringify(missing));

      // #868: the check returns a fail verdict as a result, not an error (A8.8).
      const checked = await find({ require: 'Sealed', scope, target: 'method' });
      assert.strictEqual(checked.error, undefined, JSON.stringify(checked));
      assert.strictEqual(checked.status, 'fail', JSON.stringify(checked));
      assert.deepStrictEqual((checked.missing as Array<{ name: string }>).map((entry) => entry.name), ['open'], JSON.stringify(checked));
      const usage = await find({ require: 'Sealed', scope });
      assert.strictEqual(usage.error, 'Check mode needs scope and target with require; missing: target. Example: graph-it-live_find_decorators require Injectable scope src/** target class.', JSON.stringify(usage));
    } finally {
      await settleFileEvents([file], () => vscode.workspace.fs.delete(file).then(undefined, () => undefined));
    }
  });

  // #924: C# attributes: listed on every target, resolved once the declaring file exists, check reads .cs.
  test('find_decorators lists C# attributes, resolves one after an edit, and checks a .cs scope', async function () {
    this.timeout(180000);
    if (typeof vscode.lm.invokeTool !== 'function') {
      this.skip();
    }
    const root = vscode.workspace.workspaceFolders![0].uri;
    const folder = vscode.Uri.joinPath(root, ATTRIBUTES_UNIT);
    const use = vscode.Uri.joinPath(root, USE);
    const declaration = vscode.Uri.joinPath(root, DECLARATION);
    const find = async (input: object): Promise<Record<string, unknown>> => {
      const result = await vscode.lm.invokeTool('graph-it-live_find_decorators', {
        input: { response_format: 'json', scope: `${ATTRIBUTES_UNIT}/**`, ...input },
        toolInvocationToken: undefined,
      });
      return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Record<string, unknown>;
    };
    type Application = { decorator: string; target: string; identity: { kind: string; resolvedType?: string }; arguments: Array<{ name?: string; nameKind?: string }> };
    try {
      await settleFileEvents([folder], () => vscode.workspace.fs.createDirectory(folder));
      await settleFileEvents([use], () => vscode.workspace.fs.writeFile(use, Buffer.from(useSource)), 60000);

      const listed = await find({});
      assert.strictEqual(listed.error, undefined, JSON.stringify(listed));
      const applications = listed.applications as Application[];
      assert.deepStrictEqual(applications.map((a) => `${a.decorator}:${a.target}`).sort(), ['Authorize:class', 'Mine:assembly', 'Mine:return'], JSON.stringify(listed));
      const authorize = applications.find((a) => a.decorator === 'Authorize')!;
      assert.deepStrictEqual(authorize.arguments[0].name, 'Roles', JSON.stringify(authorize));
      assert.strictEqual(authorize.arguments[0].nameKind, 'property', JSON.stringify(authorize));
      assert.ok(applications.filter((a) => a.decorator === 'Mine').every((a) => a.identity.resolvedType === undefined), JSON.stringify(applications));

      // IF34: a declaring file written after the index resolves the attribute on the next question.
      await settleFileEvents([declaration], () => vscode.workspace.fs.writeFile(declaration, Buffer.from(declarationSource)), 60000);
      const resolved = await find({ decorator: 'Mine' });
      assert.strictEqual(resolved.error, undefined, JSON.stringify(resolved));
      assert.deepStrictEqual((resolved.applications as Application[]).map((a) => a.identity.resolvedType), ['Zz.Attrs.MineAttribute', 'Zz.Attrs.MineAttribute'], JSON.stringify(resolved));

      // #925: the check reads C#: pass on the class, fail on the method (with the wildcard), error on a bad wildcard.
      const passed = await find({ require: 'Authorize', target: 'class' });
      assert.strictEqual(passed.error, undefined, JSON.stringify(passed));
      assert.strictEqual(passed.status, 'pass', JSON.stringify(passed));
      const failed = await find({ require: 'Auth*', target: 'method' });
      assert.strictEqual(failed.error, undefined, JSON.stringify(failed));
      assert.strictEqual(failed.status, 'fail', JSON.stringify(failed));
      assert.deepStrictEqual((failed.missing as Array<{ name: string }>).map((entry) => entry.name), ['Run'], JSON.stringify(failed));
      const badWildcard = await find({ require: 'Http*x', target: 'class' });
      assert.match(String(badWildcard.error), /^Name "Http\*x" has a wildcard that is not the last character/, JSON.stringify(badWildcard));
      const unknown = await find({ decorator: 'Mien' });
      assert.match(String(unknown.error), /Closest names found: .*Mine/, JSON.stringify(unknown));
    } finally {
      await settleFileEvents([folder], () => vscode.workspace.fs.delete(folder, { recursive: true, useTrash: false }).then(undefined, () => undefined), 60000);
    }
  });

  test('Total Graph-It-Live tool count is exactly 26', function () {
    if (!lmToolsSupported()) {
      this.skip();
    }

    const tools = getRegisteredTools();
    const graphItLiveTools = tools.filter((t) => t.name.startsWith('graph-it-live_'));
    assert.strictEqual(
      graphItLiveTools.length,
      26,
      `Expected 26 graph-it-live tools, found ${graphItLiveTools.length}: ${graphItLiveTools.map((t) => t.name).join(', ')}`,
    );
  });
});
