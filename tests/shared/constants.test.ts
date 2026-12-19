import { describe, expect, it } from "vitest";
import {
  DOTNET_PROJECT_FILE_EXTENSIONS,
  EXTENSION_COLORS,
  INDEXED_FILE_EXTENSIONS,
  isProjectFamilyFile,
  LANGUAGE_COLORS,
  WATCH_GLOB,
  SUPPORTED_FILE_EXTENSIONS,
  SUPPORTED_SOURCE_FILE_REGEX,
  VIEWABLE_SOURCE_EXTENSIONS,
  VIEWABLE_SOURCE_FILE_REGEX,
} from "@/shared/constants";
import { PROJECT_MARKERS } from "@/analyzer/utils/workspaceBoundary";

describe("project family (#958)", () => {
  const six = [".sln", ".slnx", ".props", ".targets", ".projitems", ".shproj"];

  it("keeps the code extension lists as they were", () => {
    for (const ext of six) {
      expect(SUPPORTED_FILE_EXTENSIONS).not.toContain(ext);
      expect(SUPPORTED_SOURCE_FILE_REGEX.test(`a${ext}`)).toBe(false);
    }
    expect(SUPPORTED_FILE_EXTENSIONS).toContain(".csproj");
  });

  it("indexes and views code plus the six", () => {
    expect([...DOTNET_PROJECT_FILE_EXTENSIONS]).toEqual(six);
    expect([...INDEXED_FILE_EXTENSIONS]).toEqual([...SUPPORTED_FILE_EXTENSIONS, ...six]);
    expect(VIEWABLE_SOURCE_EXTENSIONS).toEqual(expect.arrayContaining(["cs", "csproj", ...six.map((ext) => ext.slice(1))]));
    for (const ext of [...six, ".csproj", ".ts"]) expect(VIEWABLE_SOURCE_FILE_REGEX.test(`dir/a${ext}`)).toBe(true);
    expect(VIEWABLE_SOURCE_FILE_REGEX.test("a.fsproj")).toBe(false);
  });

  it("watches the six", () => {
    for (const ext of six) expect(WATCH_GLOB).toContain(`${ext.slice(1)},`);
  });

  it("colours the six as C#", () => {
    for (const ext of six) expect(EXTENSION_COLORS[ext]).toBe(LANGUAGE_COLORS.csharp);
  });

  it("isProjectFamilyFile: .csproj and the six, any case, nothing else", () => {
    for (const name of ["A.csproj", "a.SLN", "x.slnx", "Directory.Build.props", "a.targets", "a.projitems", "a.shproj"]) expect(isProjectFamilyFile(name)).toBe(true);
    for (const name of ["a.cs", "a.fsproj", "a.vbproj", "props", "a.props.bak", "a.ts"]) expect(isProjectFamilyFile(name)).toBe(false);
  });

  it("pins the csharp project markers (solutions already listed)", () => {
    expect(PROJECT_MARKERS.csharp).toEqual(expect.arrayContaining(["*.sln", "*.slnx"]));
  });
});
