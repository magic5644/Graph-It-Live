import { beforeEach, describe, expect, it } from "vitest";
import { Language, LanguageService } from "../../src/analyzer/LanguageService";

describe("LanguageService", () => {
  beforeEach(() => {
    // Reset cached analyzers before each test
    LanguageService.reset();
  });

  describe("detectLanguage", () => {
    it("should detect TypeScript files", () => {
      expect(LanguageService.detectLanguage("/project/file.ts")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/component.tsx")).toBe(
        Language.TypeScript,
      );
    });

    it("detects ES module and CommonJS TypeScript files (.mts, .cts, .d.mts) (#726)", () => {
      for (const file of ["/project/vite.config.mts", "/project/tool.CTS", "/project/types.d.mts", String.raw`C:\project\index.cts`]) {
        expect(LanguageService.detectLanguage(file), file).toBe(Language.TypeScript);
      }
      expect(LanguageService.detectLanguage("/project/file.mtsx")).toBe(Language.Unknown);
    });

    it("should detect JavaScript files", () => {
      expect(LanguageService.detectLanguage("/project/file.js")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/component.jsx")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/module.mjs")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/module.cjs")).toBe(
        Language.TypeScript,
      );
    });

    it("should detect Vue/Svelte files as TypeScript", () => {
      expect(LanguageService.detectLanguage("/project/Component.vue")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/Component.svelte")).toBe(
        Language.TypeScript,
      );
    });

    it("should detect GraphQL files as TypeScript", () => {
      expect(LanguageService.detectLanguage("/project/schema.gql")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/query.graphql")).toBe(
        Language.TypeScript,
      );
    });

    it("should detect Python files", () => {
      expect(LanguageService.detectLanguage("/project/main.py")).toBe(
        Language.Python,
      );
      expect(LanguageService.detectLanguage("/project/types.pyi")).toBe(
        Language.Python,
      );
    });

    it("should detect Rust files", () => {
      expect(LanguageService.detectLanguage("/project/main.rs")).toBe(
        Language.Rust,
      );
      expect(LanguageService.detectLanguage("/project/Cargo.toml")).toBe(
        Language.Rust,
      );
    });

    it("should detect C# files", () => {
      expect(LanguageService.detectLanguage("/project/Program.cs")).toBe(
        Language.CSharp,
      );
      expect(LanguageService.detectLanguage("/project/MyApp.csproj")).toBe(
        Language.CSharp,
      );
    });

    it("maps the .NET project-family files to C# (#958), never .fsproj", () => {
      for (const file of ["Shop.sln", "Shop.SLNX", "Directory.Build.props", "x.targets", "C.projitems", "C.shproj"]) {
        expect(LanguageService.detectLanguage(`/project/${file}`)).toBe(Language.CSharp);
      }
      expect(LanguageService.detectLanguage("/project/A.fsproj")).toBe(Language.Unknown);
    });

    it("projectNotes is empty for a file of no project family (#958)", async () => {
      const service = new LanguageService("/project");
      expect(await service.projectNotes("/project/a.ts")).toEqual({ problems: [], info: [] });
    });

    it("should detect Go files", () => {
      expect(LanguageService.detectLanguage("/project/main.go")).toBe(
        Language.Go,
      );
    });

    it("should detect Java files", () => {
      expect(LanguageService.detectLanguage("/project/Main.java")).toBe(
        Language.Java,
      );
    });

    it("should return Unknown for unsupported extensions", () => {
      expect(LanguageService.detectLanguage("/project/file.txt")).toBe(
        Language.Unknown,
      );
      expect(LanguageService.detectLanguage("/project/README.md")).toBe(
        Language.Unknown,
      );
    });

    it("should be case-insensitive", () => {
      expect(LanguageService.detectLanguage("/project/FILE.TS")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/MAIN.PY")).toBe(
        Language.Python,
      );
      expect(LanguageService.detectLanguage("/project/LIB.RS")).toBe(
        Language.Rust,
      );
    });

    it("should extract file path from symbol IDs", () => {
      // TypeScript symbol ID
      expect(
        LanguageService.detectLanguage("/project/file.ts:functionName"),
      ).toBe(Language.TypeScript);
      expect(
        LanguageService.detectLanguage("/project/component.tsx:Component"),
      ).toBe(Language.TypeScript);

      // Python symbol ID
      expect(LanguageService.detectLanguage("/project/main.py:main")).toBe(
        Language.Python,
      );

      // Rust symbol ID
      expect(LanguageService.detectLanguage("/project/lib.rs:function")).toBe(
        Language.Rust,
      );

      // Vue/Svelte symbol ID
      expect(
        LanguageService.detectLanguage("/project/Component.vue:setup"),
      ).toBe(Language.TypeScript);
      expect(
        LanguageService.detectLanguage("/project/Component.svelte:onMount"),
      ).toBe(Language.TypeScript);

      // GraphQL symbol ID
      expect(LanguageService.detectLanguage("/project/schema.gql:User")).toBe(
        Language.TypeScript,
      );
      expect(
        LanguageService.detectLanguage("/project/query.graphql:getUsers"),
      ).toBe(Language.TypeScript);
    });

    it("should handle Windows paths with drive letters correctly", () => {
      // Windows drive letter should not be confused with symbol ID
      expect(LanguageService.detectLanguage("C:/project/file.ts")).toBe(
        Language.TypeScript,
      );
      expect(
        LanguageService.detectLanguage(String.raw`C:\project\file.ts`),
      ).toBe(Language.TypeScript);
      expect(LanguageService.detectLanguage("D:/work/main.py")).toBe(
        Language.Python,
      );

      // Windows path with symbol ID
      expect(
        LanguageService.detectLanguage("C:/project/file.ts:functionName"),
      ).toBe(Language.TypeScript);
      expect(
        LanguageService.detectLanguage(
          String.raw`C:\project\file.ts:functionName`,
        ),
      ).toBe(Language.TypeScript);
    });

    it("should not treat colons in paths without extensions as symbol IDs", () => {
      // Edge case: colon in path but no file extension
      expect(LanguageService.detectLanguage("/project:name/file.ts")).toBe(
        Language.TypeScript,
      );
      expect(LanguageService.detectLanguage("/project/folder:name")).toBe(
        Language.Unknown,
      );
    });
  });

  describe("getAnalyzer", () => {
    it("should return TypeScript parser for .ts files", () => {
      const analyzer = LanguageService.getAnalyzer("/project/file.ts");
      expect(analyzer).toBeDefined();
      expect(analyzer.parseImports).toBeDefined();
      expect(analyzer.resolvePath).toBeDefined();
    });

    it("should return the same instance for multiple TypeScript files (singleton)", () => {
      const analyzer1 = LanguageService.getAnalyzer("/project/file1.ts");
      const analyzer2 = LanguageService.getAnalyzer("/project/file2.ts");
      expect(analyzer1).toBe(analyzer2);
    });

    it("should use a separate TypeScript parser when ignoreTypeImports changes", () => {
      const analyzer1 = LanguageService.getAnalyzer("/project/file1.ts");
      const analyzer2 = LanguageService.getAnalyzer(
        "/project/file2.ts",
        undefined,
        undefined,
        true,
      );
      const analyzer3 = LanguageService.getAnalyzer(
        "/project/file3.ts",
        undefined,
        undefined,
        true,
      );

      expect(analyzer1).not.toBe(analyzer2);
      expect(analyzer2).toBe(analyzer3);
    });

    it("should throw error for Python files (not yet implemented)", () => {
      const analyzer = LanguageService.getAnalyzer("/project/main.py");
      expect(analyzer).toBeDefined();
      expect(analyzer.parseImports).toBeDefined();
    });

    it("should return RustParser for Rust files", () => {
      const analyzer = LanguageService.getAnalyzer("/project/main.rs");
      expect(analyzer).toBeDefined();
      expect(analyzer.parseImports).toBeDefined();
      expect(analyzer.constructor.name).toBe("RustParser");
    });

    it("should return CSharpParser for C# files", () => {
      const analyzer = LanguageService.getAnalyzer("/project/Program.cs");
      expect(analyzer).toBeDefined();
      expect(analyzer.parseImports).toBeDefined();
      expect(analyzer.constructor.name).toBe("CSharpParser");
    });

    it("should return GoParser for Go files", () => {
      const analyzer = LanguageService.getAnalyzer("/project/main.go");
      expect(analyzer).toBeDefined();
      expect(analyzer.parseImports).toBeDefined();
      expect(analyzer.constructor.name).toBe("GoParser");
    });

    it("should return JavaParser for Java files", () => {
      const analyzer = LanguageService.getAnalyzer("/project/Main.java");
      expect(analyzer).toBeDefined();
      expect(analyzer.parseImports).toBeDefined();
      expect(analyzer.constructor.name).toBe("JavaParser");
    });

    it("should throw error for unsupported files", () => {
      expect(() => LanguageService.getAnalyzer("/project/file.txt")).toThrow(
        "Unsupported language for file",
      );
    });
  });

  describe("getSymbolAnalyzer", () => {
    it("should return TypeScript symbol analyzer for .ts files", () => {
      const analyzer = LanguageService.getSymbolAnalyzer("/project/file.ts");
      expect(analyzer).toBeDefined();
      expect(analyzer.analyzeFile).toBeDefined();
      expect(analyzer.getSymbolDependencies).toBeDefined();
    });

    it("should return the same instance for multiple TypeScript files (singleton)", () => {
      const analyzer1 = LanguageService.getSymbolAnalyzer("/project/file1.ts");
      const analyzer2 = LanguageService.getSymbolAnalyzer("/project/file2.ts");
      expect(analyzer1).toBe(analyzer2);
    });

    it("should return PythonSymbolAnalyzer for Python files", () => {
      const analyzer = LanguageService.getSymbolAnalyzer("/project/main.py");
      expect(analyzer).toBeDefined();
      expect(analyzer.constructor.name).toBe("PythonSymbolAnalyzer");
    });

    it("should return RustSymbolAnalyzer for Rust files", () => {
      const analyzer = LanguageService.getSymbolAnalyzer("/project/main.rs");
      expect(analyzer).toBeDefined();
      expect(analyzer.constructor.name).toBe("RustSymbolAnalyzer");
    });
  });

  describe("isSupported", () => {
    it("should return true for supported file types", () => {
      expect(LanguageService.isSupported("/project/file.ts")).toBe(true);
      expect(LanguageService.isSupported("/project/file.js")).toBe(true);
      expect(LanguageService.isSupported("/project/main.py")).toBe(true);
      expect(LanguageService.isSupported("/project/main.rs")).toBe(true);
      expect(LanguageService.isSupported("/project/Program.cs")).toBe(true);
      expect(LanguageService.isSupported("/project/main.go")).toBe(true);
      expect(LanguageService.isSupported("/project/Main.java")).toBe(true);
    });

    it("should return false for unsupported file types", () => {
      expect(LanguageService.isSupported("/project/file.txt")).toBe(false);
      expect(LanguageService.isSupported("/project/README.md")).toBe(false);
    });
  });

  describe("reset", () => {
    it("should clear cached analyzers", () => {
      const analyzer1 = LanguageService.getAnalyzer("/project/file.ts");
      LanguageService.reset();
      const analyzer2 = LanguageService.getAnalyzer("/project/file.ts");
      expect(analyzer1).not.toBe(analyzer2);
    });
  });

  describe("declaration index (#886)", () => {
    it("affectedBy is [] for an unsupported file and for an analyzer without affectedBy", async () => {
      const service = new LanguageService("/ws");
      expect(await service.affectedBy("/ws/notes.txt")).toEqual([]);
      expect(await service.affectedBy("/ws/a.py")).toEqual([]);
    });

    it("indexRevisions lists the revision of each created analyzer of this workspace only", () => {
      const service = new LanguageService("/ws-a");
      expect(service.indexRevisions()).toEqual([]);
      const analyzer = service.getAnalyzer("/ws-a/A.cs");
      expect(service.indexRevisions()).toEqual([analyzer.indexRevision?.()]);
      expect(new LanguageService("/ws-b").indexRevisions()).toEqual([]);
    });
  });
});
