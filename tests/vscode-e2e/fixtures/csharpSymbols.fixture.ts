/** #912: a C# project for the Symbol View (types, members, a nested type, a partial type, one cross-file edge). Written under the E2E workspace by the suite. */
export const SYMBOLS_UNIT = 'zz-csharp-symbols-e2e';

export const WIDGET = `${SYMBOLS_UNIT}/Widget.cs`;
export const WIDGET_PART = `${SYMBOLS_UNIT}/Widget.Part.cs`;
export const HELPER = `${SYMBOLS_UNIT}/Helper.cs`;
export const HUB = `${SYMBOLS_UNIT}/Hub.cs`;

export const widgetSource = [
  'namespace Zz.Sym;',
  '',
  'public partial class Widget',
  '{',
  '    public int Size;',
  '    public Helper Aid { get; set; }',
  '    public void Render() { }',
  '    public class Inner { }',
  '}',
  '',
].join('\n');
export const widgetPartSource = 'namespace Zz.Sym;\n\npublic partial class Widget\n{\n    public void Extra() { }\n}\n';
export const helperSource = 'namespace Zz.Sym;\n\npublic class Helper\n{\n}\n';
export const hubSource = 'namespace Zz.Sym;\n\npublic class Hub\n{\n}\n';

/** More files than the Symbol View incoming scan reads (200). */
export const HUB_USERS = 201;
export const hubUser = (index: number) => ({
  file: `${SYMBOLS_UNIT}/Users/User${String(index).padStart(3, '0')}.cs`,
  source: `namespace Zz.Sym;\n\npublic class User${index}\n{\n    private Hub hub;\n}\n`,
});
