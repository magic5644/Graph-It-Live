/** #913: a C# project for the symbol language model tools (overloads, intra- and cross-file calls, a cycle). Written under the E2E workspace by the suite. */
export const TOOLS_UNIT = 'zz-csharp-tools-e2e';

export const SVC = `${TOOLS_UNIT}/Svc.cs`;
export const USE = `${TOOLS_UNIT}/Use.cs`;

export const svcSource = [
  'namespace Zz.Tools;',
  '',
  'public class Svc',
  '{',
  '    public void Run() { Step(); }',
  '    void Step() { Leaf(); }',
  '    public void Leaf() { }',
  '    void Write(string a) { Leaf(); }',
  '    void Write(string a, int b) { Leaf(); }',
  '    void Ping() { Pong(); }',
  '    void Pong() { Ping(); }',
  '}',
  '',
].join('\n');
export const useSource = 'namespace Zz.Tools;\n\npublic class Use\n{\n    void Go(Svc svc) { svc.Run(); svc.Leaf(); }\n}\n';
