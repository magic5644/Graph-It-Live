import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { settleFileEvents, sleep, writeFixture } from './_helpers';

type Answer = Record<string, unknown>;

const UNIT = 'src/memberImpact';
const SERVICE = `${UNIT}/service.ts`;
const serviceSource = 'export class MemberService {\n  boot(): void {}\n}\nexport class OtherService {\n  boot(): void {}\n}\nexport function startMember(s: MemberService): void { s.boot(); }\n';

/** #975: impact of a method called on an instance comes from the call graph. */
suite('Method impact language model tools (#975)', function () {
  this.timeout(240_000);
  const root = () => vscode.workspace.workspaceFolders![0].uri;
  const uri = (relative: string) => vscode.Uri.joinPath(root(), relative);

  const invoke = async (tool: string, symbolName: string, file = SERVICE): Promise<Answer> => {
    const input = { filePath: uri(file).fsPath, symbolName, response_format: 'json' };
    const result = await vscode.lm.invokeTool(tool, { input, toolInvocationToken: undefined });
    return JSON.parse(result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('')) as Answer;
  };
  const impact = (symbolName: string) => invoke('graph-it-live_get_impact_analysis', symbolName);
  const callers = (symbolName: string, file?: string) => invoke('graph-it-live_get_symbol_callers', symbolName, file);

  suiteSetup(async function () {
    if (typeof vscode.lm.invokeTool !== 'function') this.skip();
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800);
    // The caller sits in the same file: the extension call graph does not link two files created after its first pass.
    await writeFixture(root(), { [SERVICE]: serviceSource }, 60_000);
  });

  suiteTeardown(async () => {
    await settleFileEvents([uri(SERVICE)], () => vscode.workspace.fs.delete(uri(SERVICE), { useTrash: false }), 60_000);
    await settleFileEvents([uri(UNIT)], () => vscode.workspace.fs.delete(uri(UNIT), { recursive: true, useTrash: false }), 60_000);
  });

  test('lists the callers of a method', async () => {
    const answer = await impact('MemberService.boot');
    assert.strictEqual(answer.error, undefined, JSON.stringify(answer));
    assert.strictEqual(answer.dataSource, 'call-graph');
    assert.strictEqual(answer.totalImpactCount, 1, JSON.stringify(answer));
    assert.match(String(answer.note), /some callers may be missing/);
  });

  test('refuses a method name two classes declare', async () => {
    const answer = await impact('boot');
    assert.match(String(answer.error), /MemberService\.boot \(line 2\), OtherService\.boot \(line 5\)/);
  });

  test('get_symbol_callers gives the callers of the method asked', async () => {
    const answer = await callers('MemberService.boot');
    assert.strictEqual(answer.error, undefined, JSON.stringify(answer));
    assert.strictEqual(answer.callerCount, 1, JSON.stringify(answer));
    assert.match(String(answer.note), /some callers may be missing/);
  });

  test('get_symbol_callers says why it cannot answer', async () => {
    assert.match(String((await callers('boot')).error), /MemberService\.boot \(line 2\), OtherService\.boot \(line 5\)/);
    assert.match(String((await callers('boots')).error), /not found in the call graph index/);
    assert.match(String((await callers('boot', `${UNIT}/absent.ts`)).error), /^File not found: /);
  });

  test('refuses a name a Go file does not write, and says a written one was not verified (#995)', async () => {
    const goFile = `${UNIT}/m.go`;
    await settleFileEvents([uri(goFile)], () => vscode.workspace.fs.writeFile(uri(goFile), Buffer.from('package m\nfunc helper() {}\n')), 60_000);
    try {
      const unknown = await invoke('graph-it-live_get_symbol_dependents', 'nope', goFile);
      assert.match(String(unknown.error), /Symbol 'nope' not found in src\/memberImpact\/m\.go/);
      const written = await invoke('graph-it-live_get_impact_analysis', 'helper', goFile);
      assert.match(String(written.note), /Run query_call_graph with direction=callers/);
    } finally {
      await settleFileEvents([uri(goFile)], () => vscode.workspace.fs.delete(uri(goFile), { useTrash: false }), 60_000);
    }
  });
});
