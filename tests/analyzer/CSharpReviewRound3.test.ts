import { describe, expect, it, vi } from "vitest";
import * as mask from "@/analyzer/utils/maskNonCode";
import { ReviewGateAnalyzer } from "@/analyzer/ReviewGateAnalyzer";
import { SignatureAnalyzer } from "@/analyzer/SignatureAnalyzer";
import { provider, repo, review, symbolNamed } from "./csharpReviewHarness";

vi.mock("@/analyzer/utils/maskNonCode", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/analyzer/utils/maskNonCode")>();
  return { ...original, maskNonCode: vi.fn(original.maskNonCode) };
});

const COLOR = { base: "namespace App;\npublic enum Color { Red, Green }\n", head: "namespace App;\npublic enum Color { Red, Green, Blue }\n" };
const SWITCH = "int F(Color c) => c switch { Color.Red => 1, _ => 2 };";

describe("review of C# files, round 3 (#920)", { timeout: 60_000 }, () => {
  describe("exhaustive consumers", () => {
    it("scans a .cs consumer as it is: a verbatim string ending in a backslash hides no switch", async () => {
      const consumer = `namespace App;\npublic class U { string P = @"C:\\temp\\"; ${SWITCH} }\n`;
      const root = repo({ "C.cs": COLOR.base, "U.cs": consumer }, { "C.cs": COLOR.head });
      const result = await review(root, provider(root, { Color: ["U.cs"] }));
      expect(symbolNamed(result, "App.Color.Blue")?.exhaustiveConsumers).toEqual(["U.cs"]);
    });

    it("scans the consumers of a C# enum once, however many values it gains", async () => {
      const values = (count: number) => Array.from({ length: count }, (_unused, index) => `V${index}`).join(", ");
      const consumers = Array.from({ length: 200 }, (_unused, index) => `U${index}.cs`);
      const base = Object.fromEntries(consumers.map((file) => [file, `namespace App;\npublic class ${file.slice(0, -3)} { ${SWITCH} }\n`]));
      const root = repo({ "C.cs": `namespace App;\npublic enum Color { ${values(10)} }\n`, ...base }, { "C.cs": `namespace App;\npublic enum Color { ${values(1010)} }\n` });
      const analyzer = new ReviewGateAnalyzer(root, provider(root, { Color: consumers }), undefined, process.cwd());
      const scan = vi.spyOn(analyzer as unknown as { scanExhaustiveConsumers(): Promise<string[]> }, "scanExhaustiveConsumers");
      const read = vi.spyOn(analyzer as unknown as { readConsumerContent(file: string): Promise<string | null> }, "readConsumerContent");
      const result = await analyzer.analyze({ baseRef: "main" });
      expect(result.symbols.filter((symbol) => symbol.name.startsWith("App.Color.V"))).toHaveLength(1000);
      expect(scan).toHaveBeenCalledTimes(1);
      expect(read.mock.calls.filter(([file]) => file === "U0.cs")).toHaveLength(1);
      expect(symbolNamed(result, "App.Color.V1009")?.exhaustiveConsumers).toHaveLength(200);
    });

    it("masks each TypeScript consumer once for a type widened by 1,000 values", async () => {
      const members = (count: number) => Array.from({ length: count }, (_unused, index) => `"v${index}"`).join(" | ");
      const consumers = Array.from({ length: 200 }, (_unused, index) => `src/use${index}.ts`);
      const base = Object.fromEntries(consumers.map((file) => [file, `import { Lang } from "./lang";\nexport const f = (l: Lang) => { switch (l) { default: return 1; } };\n`]));
      const root = repo({ "src/lang.ts": `export type Lang = ${members(10)};\n`, ...base }, { "src/lang.ts": `export type Lang = ${members(1010)};\n` });
      vi.mocked(mask.maskNonCode).mockClear();
      const result = await review(root, provider(root, { Lang: consumers }));
      expect(symbolNamed(result, "Lang")?.exhaustiveConsumers).toHaveLength(200);
      expect(vi.mocked(mask.maskNonCode).mock.calls.length).toBeLessThanOrEqual(200);
    });
  });

  describe("removed attribute types", () => {
    const ATTRIBUTE = "namespace App;\npublic class AuditAttribute : System.Attribute { }\n";

    it("lists a consumer writing the attribute as [Audit], and not one writing Auditor", async () => {
      const root = repo(
        { "A.cs": ATTRIBUTE, "Svc.cs": "namespace App;\n[Audit]\npublic class Svc { }\n", "Other.cs": "namespace App;\npublic class Auditor { }\n" },
        { "A.cs": null },
      );
      const symbol = symbolNamed(await review(root, provider(root)), "App.AuditAttribute");
      expect(symbol?.consumers.unverified).toEqual(["Svc.cs"]);
      expect(symbol?.risk).not.toBe("low");
    });

    it("still lists a consumer writing the full name", async () => {
      const root = repo({ "A.cs": ATTRIBUTE, "Svc.cs": "namespace App;\n[AuditAttribute]\npublic class Svc { }\n" }, { "A.cs": null });
      expect(symbolNamed(await review(root, provider(root)), "App.AuditAttribute")?.consumers.unverified).toEqual(["Svc.cs"]);
    });
  });

  describe("types declared elsewhere", () => {
    it("never parses again the files the compare deadline left out", async () => {
      const service = (name: string) => `namespace App;\npublic class ${name} { public void Go() { } }\n`;
      const base = { "F0.cs": service("User"), "F1.cs": service("S1"), "F2.cs": service("S2"), "F3.cs": service("S3") };
      const root = repo(base, { "F0.cs": service("Person"), "F1.cs": service("S1").replace("Go", "Run"), "F2.cs": service("S2").replace("Go", "Run"), "F3.cs": service("S3").replace("Go", "Run"), "Added.cs": service("Late") });
      const parsed: string[] = [];
      const original = SignatureAnalyzer.prototype.csharpApi;
      vi.spyOn(SignatureAnalyzer.prototype, "csharpApi").mockImplementation(function (this: SignatureAnalyzer, file, side, content) {
        parsed.push(file);
        return original.call(this, file, side, content);
      });
      let now = 1_000_000;
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === 0) now += 20_000;
        return realSetTimeout(callback, delay);
      }) as unknown as typeof setTimeout);
      const result = await review(root, provider(root));
      vi.restoreAllMocks();
      expect(parsed.filter((file) => /F[23]\.cs|Added\.cs/.test(file))).toEqual([]);
      expect(result.limitations.find((line) => line.startsWith("C# comparison deadline reached"))).toContain("F2.cs, F3.cs");
    });

    it("parses an added file for the removed type it may have received, and says so", async () => {
      const user = "namespace App.Models;\npublic class User { }\n";
      const root = repo({ "Models/User.cs": user }, { "Models/User.cs": null, "People/User.cs": user });
      const result = await review(root, provider(root));
      expect(result.limitations).toContain("Models/User.cs: 'App.Models.User' also declared in People/User.cs; if it moved, nothing breaks, verify by hand");
    });

    it("sees a type that moved into a file already changed", async () => {
      const user = "namespace App.Models;\npublic class User { }\n";
      const other = "namespace App.Models;\npublic class Role { }\n";
      const root = repo({ "Models/User.cs": user, "Models/Role.cs": other }, { "Models/User.cs": null, "Models/Role.cs": `${other}${user.replace("namespace App.Models;\n", "")}` });
      const result = await review(root, provider(root));
      expect(result.limitations).toContain("Models/User.cs: 'App.Models.User' also declared in Models/Role.cs; if it moved, nothing breaks, verify by hand");
    });
  });

  describe("a TypeScript type whose declaring file cannot be read", () => {
    const files = { base: { "src/types.ts": "export interface Opts { id: string }\n", "src/use.ts": 'import type { Opts } from "./types";\nexport class Holder {\n  held: Opts;\n}\n' }, head: { "src/types.ts": "export interface Opts { id: string; name: string }\n" } };

    async function consumersOf(unreadable: boolean): Promise<string[] | undefined> {
      const root = repo(files.base, files.head);
      const analyzer = new ReviewGateAnalyzer(root, provider(root, { Opts: ["src/use.ts"] }));
      if (unreadable) {
        const read = (analyzer as unknown as { readConsumerContent(file: string, ref: unknown): Promise<string | null> }).readConsumerContent.bind(analyzer);
        vi.spyOn(analyzer as unknown as { readConsumerContent(file: string, ref: unknown): Promise<string | null> }, "readConsumerContent")
          .mockImplementation(async (file, ref) => (file === "src/types.ts" ? null : read(file, ref)));
      }
      const result = await analyzer.analyze({ baseRef: "main" });
      return symbolNamed(result, "Opts")?.consumers.unverified;
    }

    it("keeps the consumers it cannot prove safe", async () => {
      expect(await consumersOf(true)).toEqual(["src/use.ts"]);
    });

    it("drops a consumer that only names the type once the shape is known", async () => {
      expect(await consumersOf(false)).toEqual([]);
    });
  });
});
