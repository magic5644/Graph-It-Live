/** #886: a C# project whose file edges follow the declared types, not the folders. Written under the E2E workspace by the suite. */
export const CSHARP_UNIT = 'zz-csharp-e2e';

export const DECLARING = `${CSHARP_UNIT}/Models/Greeter.cs`;
export const RENAMED = `${CSHARP_UNIT}/Models/Welcomer.cs`;
export const CONSUMER = `${CSHARP_UNIT}/App/Program.cs`;

const greeter = (type: string) => `namespace Zz.Models;\n\npublic class ${type}\n{\n    public string Hi() => "hi";\n}\n`;

export const consumerSource = 'using Zz.Models;\n\nnamespace Zz.App;\n\npublic class Program\n{\n    private readonly Greeter greeter = new Greeter();\n}\n';

/** The declaring file, with the type it declares. */
export const declaringSource = (type = 'Greeter') => greeter(type);

/** An unrelated file: it declares nothing the consumer uses. */
export const bystanderSource = 'namespace Zz.Models;\n\npublic class Bystander\n{\n}\n';
export const BYSTANDER = `${CSHARP_UNIT}/Models/Bystander.cs`;
