/** #924: C# attributes for find_decorators. Written under the E2E workspace by the suite. */
export const ATTRIBUTES_UNIT = 'zz-csharp-attributes-e2e';

export const USE = `${ATTRIBUTES_UNIT}/Use.cs`;
export const DECLARATION = `${ATTRIBUTES_UNIT}/MineAttribute.cs`;

// No declaration of MineAttribute yet: the attribute is `global` through the using.
export const useSource = [
  'using Zz.Attrs;',
  '[assembly: Mine]',
  'namespace Zz.Use;',
  '',
  '[Authorize(Roles = "admin")]',
  'public class Box',
  '{',
  '    [return: Mine]',
  '    public int Run() => 1;',
  '}',
  '',
].join('\n');

export const declarationSource = 'namespace Zz.Attrs;\n\npublic class MineAttribute : System.Attribute { }\n';
