import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { SVC, TOOLS_UNIT, USE, svcSource, useSource } from '../fixtures/csharpSymbolTools.fixture';
import { settleFileEvents, sleep } from './_helpers';

type Answer = Record<string, unknown>;

/** #913: trace, impact, verify and codemap on a `.cs` file answer from the call graph, the symbol graph and the single-file extraction. */
suite('C# symbol language model tools (#913)', function () {
  this.timeout(240_000);
  const root = () => vscode.workspace.workspaceFolders![0].uri;
  const uri = (relative: string) => vscode.Uri.joinPath(root(), relative);
  const write = (relative: string, content: string) => vscode.workspace.fs.writeFile(uri(relative), Buffer.from(content));

  const invoke = async (tool: string, input: object): Promise<Answer> => {
    const result = await vscode.lm.invokeTool(`graph-it-live_${tool}`, { input: { response_format: 'json', ...input }, toolInvocationToken: undefined });
    return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Answer;
  };
  const callChain = (answer: Answer) => (answer.callChain as Array<{ depth: number; calledSymbolId: string; line: number }>).map((entry) => `${entry.depth}:${entry.calledSymbolId.split(':').at(-2)}@${entry.line}`);

  suiteSetup(async function () {
    if (typeof vscode.lm.invokeTool !== 'function') this.skip();
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800);
    const folder = uri(TOOLS_UNIT);
    await settleFileEvents([folder], () => vscode.workspace.fs.createDirectory(folder));
    await settleFileEvents([uri(SVC), uri(USE)], async () => {
      await write(SVC, svcSource);
      await write(USE, useSource);
    }, 60_000);
  });

  suiteTeardown(async () => {
    const files = [uri(SVC), uri(USE)];
    await settleFileEvents(files, async () => { for (const file of files) await vscode.workspace.fs.delete(file, { useTrash: false }); }, 60_000);
    const folder = uri(TOOLS_UNIT);
    await settleFileEvents([folder], () => vscode.workspace.fs.delete(folder, { recursive: true, useTrash: false }), 60_000);
  });

  test('trace follows the callees of a member, and equals query_call_graph', async () => {
    const traced = await invoke('trace_function_execution', { filePath: uri(SVC).fsPath, symbolName: 'Run', maxDepth: 5 });
    assert.strictEqual(traced.error, undefined, JSON.stringify(traced));
    assert.strictEqual(traced.dataSource, 'call-graph');
    assert.deepStrictEqual(callChain(traced), ['1:Step@5', '2:Leaf@6']);
    const queried = await invoke('query_call_graph', { filePath: uri(SVC).fsPath, symbolName: 'Run', direction: 'callees', depth: 5 });
    assert.strictEqual(
      (queried.callees as unknown[]).length,
      (traced.callChain as unknown[]).length,
      `query_call_graph ${JSON.stringify(queried.callees)}`,
    );
  });

  test('impact lists the callers of a member as runtime uses, as query_call_graph does', async () => {
    const impact = await invoke('get_impact_analysis', { filePath: uri(SVC).fsPath, symbolName: 'Leaf' });
    assert.strictEqual(impact.error, undefined, JSON.stringify(impact));
    assert.strictEqual(impact.dataSource, 'call-graph');
    const items = impact.impactedItems as Array<{ symbolId: string; usageType: string }>;
    assert.ok(items.every(item => item.usageType === 'runtime'), JSON.stringify(items));
    const names = items.map(item => item.symbolId.split(':').at(-2));
    for (const name of ['Step', 'Write']) assert.ok(names.includes(name), `${name} calls Leaf: ${names.join(', ')}`);
    assert.strictEqual(impact.typeOnlyCount, 0);
    const queried = await invoke('query_call_graph', { filePath: uri(SVC).fsPath, symbolName: 'Leaf', direction: 'callers', depth: 1 });
    assert.strictEqual(items.length, (queried.callers as unknown[]).length, `query_call_graph ${JSON.stringify(queried.callers)}`);
  });

  test('impact of a type reads the symbol graph and refuses includeTransitive', async () => {
    const impact = await invoke('get_impact_analysis', { filePath: uri(SVC).fsPath, symbolName: 'Svc' });
    assert.strictEqual(impact.error, undefined, JSON.stringify(impact));
    assert.strictEqual(impact.dataSource, 'symbol-graph');
    const transitive = await invoke('get_impact_analysis', { filePath: uri(SVC).fsPath, symbolName: 'Svc', includeTransitive: true });
    assert.match(String(transitive.error), /Transitive impact of the C# type 'Svc' is not available/);
  });

  test('verify lists the symbols of the target the source uses', async () => {
    const used = await invoke('verify_dependency_usage', { sourceFile: uri(USE).fsPath, targetFile: uri(SVC).fsPath });
    assert.strictEqual(used.error, undefined, JSON.stringify(used));
    assert.strictEqual(used.isUsed, true);
    assert.ok((used.usedSymbolCount as number) > 0, JSON.stringify(used));
    const unused = await invoke('verify_dependency_usage', { sourceFile: uri(SVC).fsPath, targetFile: uri(USE).fsPath });
    assert.strictEqual(unused.isUsed, false, JSON.stringify(unused));
    assert.strictEqual(unused.usedSymbolCount, 0);
  });

  test('codemap draws the calls between the members of the file', async () => {
    const codemap = await invoke('generate_codemap', { filePath: uri(SVC).fsPath });
    assert.strictEqual(codemap.error, undefined, JSON.stringify(codemap));
    const edges = (codemap.callFlow as Array<{ caller: string; callee: string }>).map((edge) => `${edge.caller}>${edge.callee}`).sort();
    assert.deepStrictEqual(edges, ['Ping>Pong', 'Pong>Ping', 'Run>Step', 'Step>Leaf', 'Write:8>Leaf', 'Write:9>Leaf']);
    assert.strictEqual(codemap.hasCycle, true);
  });

  test('an unknown symbol and an ambiguous name are errors that say what to do', async () => {
    const unknown = await invoke('trace_function_execution', { filePath: uri(SVC).fsPath, symbolName: 'Rnu' });
    assert.match(String(unknown.error), /Symbol 'Rnu' not found in .*Svc\.cs\. Did you mean: Run/);
    const ambiguous = await invoke('trace_function_execution', { filePath: uri(SVC).fsPath, symbolName: 'Write' });
    assert.match(String(ambiguous.error), /Write.*2 declarations/);
    const byLine = await invoke('trace_function_execution', { filePath: uri(SVC).fsPath, symbolName: 'Write', startLine: 9 });
    assert.strictEqual(byLine.error, undefined, JSON.stringify(byLine));
  });
});
