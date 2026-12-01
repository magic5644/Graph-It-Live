/**
 * E2E Tests for the Live Call Graph feature.
 *
 * Tests the `graph-it-live.showCallGraph` command, graph rendering via the
 * `callGraphReady` context keys set by CallGraphViewService, cycle detection,
 * live file-save refresh, and Python language smoke.
 *
 * Fixtures used:
 *   symbols/functions.ts  — call hierarchy: helperA, helperB, mainProcess, …
 *   symbols/recursion.ts  — mutual recursion: isEven ↔ isOdd, fibonacci
 *   python-project/main.py — Python smoke (skipped if fixture absent)
 *   graphql-project/fragments/post.graphql — GraphQL fragments and spreads (#523)
 *   symbols/wide-hub.ts   — generated at runtime: one hub with 600 callers
 */

import { after, before, teardown } from 'mocha';
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import {
  getContextKey,
  getProjectFile,
  openCallGraphFor,
  settleFileEvents,
  sleep,
} from './_helpers';

suite('Call Graph Test Suite', () => {
  before(async function () {
    this.timeout(30000);
    vscode.window.showInformationMessage('Starting call graph tests');
    const ext = vscode.extensions.getExtension('magic5644.graph-it-live');
    assert.ok(ext, 'Extension should exist');
    if (!ext.isActive) {
      await ext.activate();
    }
    assert.strictEqual(ext.isActive, true, 'Extension should be active');
  });

  after(() => {
    vscode.window.showInformationMessage('Call graph tests completed');
  });

  teardown(async function () {
    try {
      // Best-effort: reset sidebar view mode so tests don't bleed into each other
      await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
      await sleep(300);
    } catch {
      // Ignore — graph view may not be open
    }
  });

  // ============================================================================
  // B1 — Command registration
  // ============================================================================

  test('Should register showCallGraph command', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(
      commands.includes('graph-it-live.showCallGraph'),
      'graph-it-live.showCallGraph should be registered in the extension',
    );
  });

  // ============================================================================
  // B2 — Smoke: panel opens for a TypeScript file without throwing
  // ============================================================================

  test('Should open call graph for TypeScript file without error', async function () {
    this.timeout(90000);
    await openCallGraphFor('symbols', 'functions.ts');
    assert.ok(true, 'Call graph opened without error');
  });

  test('LM callers include a named import alias (#398)', async function () {
    this.timeout(90000);
    await openCallGraphFor('symbols', 'alias-target.ts');
    const result = await vscode.lm.invokeTool('graph-it-live_query_call_graph', {
      input: { filePath: getProjectFile('symbols', 'alias-target.ts').fsPath, symbolName: 'aliasTarget398', direction: 'callers', response_format: 'json' },
      toolInvocationToken: undefined,
    });
    const part = result.content.find(p => p instanceof vscode.LanguageModelTextPart);
    assert.ok(part instanceof vscode.LanguageModelTextPart, 'Expected a JSON tool result');
    const response = JSON.parse(part.value) as { callers: Array<{ sourceName: string }> };
    assert.ok(response.callers.some(caller => caller.sourceName === 'aliasCaller398'), JSON.stringify(response));
  });

  // #432: a tsconfig `paths` change moves no importer's mtime; the call graph must not keep the edges resolved before it.
  test('LM callers follow a tsconfig alias added while the call graph is built (#432)', async function () {
    this.timeout(180000);
    const target = getProjectFile('sample-project', 'src', 'e2eAliasTarget432.ts');
    const caller = getProjectFile('sample-project', 'src', 'e2eAliasCaller432.ts');
    const tsConfig = getProjectFile('sample-project', 'tsconfig.json');
    const original = await vscode.workspace.fs.readFile(tsConfig);
    const withAlias = Buffer.from(Buffer.from(original).toString('utf8').replace('"paths": {', '"paths": {\n      "@e2e432/*": ["./src/*"],'));
    const callerNames = async (): Promise<string[]> => {
      await openCallGraphFor('sample-project', 'src', 'e2eAliasTarget432.ts');
      const result = await vscode.lm.invokeTool('graph-it-live_query_call_graph', {
        input: { filePath: target.fsPath, symbolName: 'aliasTarget432', direction: 'callers', response_format: 'json' },
        toolInvocationToken: undefined,
      });
      const part = result.content.find(p => p instanceof vscode.LanguageModelTextPart);
      assert.ok(part instanceof vscode.LanguageModelTextPart, 'Expected a JSON tool result');
      return (JSON.parse(part.value) as { callers: Array<{ sourceName: string }> }).callers.map(c => c.sourceName);
    };
    try {
      // Let the create events reach the index.
      await settleFileEvents([target, caller], async () => {
        await vscode.workspace.fs.writeFile(target, Buffer.from('export function aliasTarget432() { return 1; }\n'));
        await vscode.workspace.fs.writeFile(caller, Buffer.from("import { aliasTarget432 } from '@e2e432/e2eAliasTarget432';\nexport function aliasCaller432() { return aliasTarget432(); }\n"));
      });
      assert.deepStrictEqual(await callerNames(), [], 'the alias is not configured yet');

      // Let the config event re-index and drop the call graph.
      await settleFileEvents([tsConfig], () => vscode.workspace.fs.writeFile(tsConfig, withAlias));
      assert.ok((await callerNames()).includes('aliasCaller432'), 'the caller resolves through the new alias');
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      // Let the config and delete events reach the index before the next test.
      await settleFileEvents([tsConfig, target, caller], async () => {
        await vscode.workspace.fs.writeFile(tsConfig, original);
        await vscode.workspace.fs.delete(target).then(undefined, () => undefined);
        await vscode.workspace.fs.delete(caller).then(undefined, () => undefined);
      });
    }
  });

  // #867: an edit to a decorated file shows in the next find_decorators answer, without opening a panel.
  test('LM find_decorators follows an edit of a decorated file (#867)', async function () {
    this.timeout(180000);
    const file = getProjectFile('sample-project', 'src', 'e2eDecoratedEdit867.ts');
    const scope = vscode.workspace.asRelativePath(file, false);
    const source = (value: string) => Buffer.from(`function Tag(value: string) { return (_target: unknown) => undefined; }\n@Tag('${value}') export class Tagged867 {}\n`);
    const tagValue = async (): Promise<unknown> => {
      const result = await vscode.lm.invokeTool('graph-it-live_find_decorators', {
        input: { decorator: 'Tag', scope, response_format: 'json' },
        toolInvocationToken: undefined,
      });
      const part = result.content.find(p => p instanceof vscode.LanguageModelTextPart);
      assert.ok(part instanceof vscode.LanguageModelTextPart, 'Expected a JSON tool result');
      const answer = JSON.parse(part.value) as { error?: string; applications?: Array<{ arguments: Array<{ value: unknown }> }> };
      assert.strictEqual(answer.error, undefined, part.value);
      return answer.applications?.[0]?.arguments[0]?.value;
    };
    try {
      await settleFileEvents([file], () => vscode.workspace.fs.writeFile(file, source('first')));
      assert.strictEqual(await tagValue(), 'first');

      await settleFileEvents([file], () => vscode.workspace.fs.writeFile(file, source('second')));
      assert.strictEqual(await tagValue(), 'second');
    } finally {
      await settleFileEvents([file], () => vscode.workspace.fs.delete(file).then(undefined, () => undefined));
    }
  });

  // ============================================================================
  // B3 — Graph content: nodeCount > 0 after opening
  // ============================================================================

  test('Should have callGraphNodeCount > 0 after opening call graph', async function () {
    this.timeout(90000);
    await openCallGraphFor('symbols', 'functions.ts');

    const nodeCount = await getContextKey<number>('graph-it-live.callGraphNodeCount');
    assert.ok(
      (nodeCount ?? 0) > 0,
      `Expected callGraphNodeCount > 0, got ${nodeCount ?? 'undefined'}`,
    );
  });

  // ============================================================================
  // B4 — Graph content: edgeCount is a non-negative integer
  // ============================================================================

  test('Should have callGraphEdgeCount >= 0 after opening call graph', async function () {
    this.timeout(90000);
    await openCallGraphFor('symbols', 'functions.ts');

    const edgeCount = await getContextKey<number>('graph-it-live.callGraphEdgeCount');
    assert.notStrictEqual(edgeCount, undefined, 'callGraphEdgeCount should be defined');
    assert.ok(
      (edgeCount ?? -1) >= 0,
      `Expected callGraphEdgeCount >= 0, got ${edgeCount ?? 'undefined'}`,
    );
  });

  // ============================================================================
  // B5 — Cycle detection: isCyclic edges present for mutually-recursive code
  // ============================================================================

  test('Should detect cyclic edges in recursion.ts fixture', async function () {
    this.timeout(90000);
    // recursion.ts contains isEven ↔ isOdd mutual recursion and fibonacci self-call
    await openCallGraphFor('symbols', 'recursion.ts');

    const cycleCount = await getContextKey<number>('graph-it-live.callGraphCycleCount');
    assert.ok(
      (cycleCount ?? 0) > 0,
      `Expected callGraphCycleCount > 0 for recursion.ts (mutual recursion), ` +
      `got ${cycleCount ?? 'undefined'}`,
    );
  });

  // ============================================================================
  // B6 — Render count: callGraphRenderCount increments on subsequent open
  // ============================================================================

  test('Should increment callGraphRenderCount on each call graph open', async function () {
    this.timeout(90000);
    await openCallGraphFor('symbols', 'functions.ts');
    const renderCountBefore =
      (await getContextKey<number>('graph-it-live.callGraphRenderCount')) ?? 0;

    // Open a different file so the service re-queries and posts a new callGraphReady
    await openCallGraphFor('symbols', 'recursion.ts');
    const renderCountAfter =
      (await getContextKey<number>('graph-it-live.callGraphRenderCount')) ?? 0;

    assert.ok(
      renderCountAfter > renderCountBefore,
      `callGraphRenderCount should increase after second open ` +
      `(before=${renderCountBefore}, after=${renderCountAfter})`,
    );
  });

  // ============================================================================
  // B7 — viewMode context key is not corrupted by showCallGraph
  // ============================================================================

  test('Should not corrupt viewMode context key when opening call graph', async function () {
    this.timeout(90000);
    // Open the call graph (which uses the sidebar webview, not the viewMode panel)
    await openCallGraphFor('symbols', 'functions.ts');

    const viewMode = await getContextKey<string>('graph-it-live.viewMode');
    // viewMode may be undefined (graph panel not open) or any valid mode string
    // 'callgraph' is a legitimate value set by showCallGraph via setViewModeCallgraph()
    assert.ok(
      viewMode === undefined || ['file', 'list', 'symbol', 'callgraph'].includes(viewMode),
      `viewMode should be undefined or a valid value, got: ${String(viewMode)}`,
    );
  });

  // #770: on an unsupported file, or with no editor, the toolbar switched to call-graph mode over the file graph.
  test('Should keep the view mode when the call graph cannot render the editor', async function () {
    this.timeout(60000);
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    const renders = (await getContextKey<number>('graph-it-live.callGraphRenderCount')) ?? 0;
    const editors = vscode.window.visibleTextEditors.map(editor => editor.document);
    try {
      // Empty, so the untitled editor is not dirty and closes without a save prompt.
      const markdown = await vscode.workspace.openTextDocument({ language: 'markdown', content: '' });
      await vscode.window.showTextDocument(markdown);
      await vscode.commands.executeCommand('graph-it-live.showCallGraph');
      assert.strictEqual(await getContextKey<string>('graph-it-live.viewMode'), 'file', 'Markdown switched to call-graph mode');

      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('graph-it-live.showCallGraph');
      assert.strictEqual(await getContextKey<string>('graph-it-live.viewMode'), 'file', 'No editor switched to call-graph mode');
      assert.strictEqual((await getContextKey<number>('graph-it-live.callGraphRenderCount')) ?? 0, renders, 'Nothing must be rendered');
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      for (const document of editors) await vscode.window.showTextDocument(document, { preview: false });
    }
  });

  // ============================================================================
  // B8 — Live refresh: file save triggers re-render (debounce 500 ms)
  // ============================================================================

  test('Should re-render call graph after saving the source file', async function () {
    this.timeout(90000);
    await openCallGraphFor('symbols', 'functions.ts');
    const renderCountBefore =
      (await getContextKey<number>('graph-it-live.callGraphRenderCount')) ?? 0;

    // Trigger an explicit save of the currently open document.
    // VS Code fires onDidSaveTextDocument even for unmodified files.
    await vscode.commands.executeCommand('workbench.action.files.save');

    // Wait longer than the 500 ms debounce + indexing + query + webview render time
    await sleep(4000);

    const renderCountAfter =
      (await getContextKey<number>('graph-it-live.callGraphRenderCount')) ?? 0;
    assert.ok(
      renderCountAfter > renderCountBefore,
      `callGraphRenderCount should increase after file save ` +
      `(before=${renderCountBefore}, after=${renderCountAfter})`,
    );
  });

  // ============================================================================
  // B8b — Large fan-in: neighbourhood is capped so layout stays responsive (#326)
  // ============================================================================

  test('Should cap the rendered nodes for a hub with hundreds of callers', async function () {
    this.timeout(90000);
    const file = getProjectFile('symbols', 'wide-hub.ts');
    const callers = Array.from({ length: 600 }, (_, i) => `export function caller${i}() { return hub(); }`);
    const source = ['export function hub() { return 0; }', ...callers, ''].join('\n');
    await vscode.workspace.fs.writeFile(file, Buffer.from(source, 'utf8'));
    try {
      await openCallGraphFor('symbols', 'wide-hub.ts');
      const nodeCount = await getContextKey<number>('graph-it-live.callGraphNodeCount');
      assert.strictEqual(nodeCount, 500, `Expected the 500-node cap, got ${nodeCount ?? 'undefined'}`);
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      await vscode.workspace.fs.delete(file);
    }
  });

  // ============================================================================
  // B8b — GraphQL: fragment spreads become edges (#523)
  // ============================================================================

  test('Should open call graph for a GraphQL fragment with its spreads', async function () {
    this.timeout(90000);
    // No GraphQL language id without a GraphQL extension: the file extension selects the language.
    await openCallGraphFor('graphql-project', 'fragments', 'post.graphql');

    const nodeCount = await getContextKey<number>('graph-it-live.callGraphNodeCount');
    const edgeCount = await getContextKey<number>('graph-it-live.callGraphEdgeCount');
    // PostFields spreads UserFields and TimestampFields.
    assert.ok((nodeCount ?? 0) >= 3, `Expected at least 3 GraphQL nodes, got ${nodeCount ?? 'undefined'}`);
    assert.ok((edgeCount ?? 0) >= 2, `Expected at least 2 GraphQL edges, got ${edgeCount ?? 'undefined'}`);
  });

  // ============================================================================
  // B9 — Python smoke: showCallGraph on a Python file does not throw
  // ============================================================================

  test('Should open call graph for Python file without error', async function () {
    this.timeout(90000);
    const pyFile = getProjectFile('python-project', 'main.py');
    try {
      await vscode.workspace.fs.stat(pyFile);
    } catch {
      console.log('Python fixture not found — skipping test');
      return;
    }

    const pyDoc = await vscode.workspace.openTextDocument(pyFile);
    await vscode.window.showTextDocument(pyDoc);

    // Python may or may not produce a full graph; the test only verifies no exception
    try {
      await vscode.commands.executeCommand('graph-it-live.showCallGraph');
      await sleep(5000);
    } catch (err) {
      assert.fail(`showCallGraph on Python file threw an error: ${String(err)}`);
    }

    assert.ok(true, 'showCallGraph on Python file executed without error');
  });
});
