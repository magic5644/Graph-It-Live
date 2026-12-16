import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import { CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES } from "@/analyzer/callgraph/decoratorInheritance";
import type { Harness } from "./csharpAttributeHarness";
import { workspace } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cif-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const run = (files: Record<string, string>) => workspace(harness, files, open);

const label = (d: { className: string | null; name: string }) => (d.className === null ? d.name : `${d.className}.${d.name}`);
const missing = (r: CheckDecoratorsResult) => r.missing.map(label);
const incomplete = (r: CheckDecoratorsResult) => r.incomplete.map((d) => `${label(d)}:${d.reason}${d.via === undefined ? "" : `@${d.via}`}`);

describe("closed list of inherited framework attributes (#925 Q10)", () => {
  it("lists exactly the verified class attributes, no wildcard", () => {
    expect([...CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES].sort()).toEqual(
      ["AllowAnonymous", "ApiController", "Authorize", "Produces", "ProducesErrorResponseType", "ProducesResponseType", "Route"].sort(),
    );
  });

  it.each([...CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES])("%s on a workspace base: the derived class is satisfied, never incomplete", async (name) => {
    const { check } = await run({ "a.cs": `[${name}] public class Base { }\npublic class D : Base { public void M() {} }\n` });
    const result = check({ require: name, target: "class" });
    expect(result.counts).toMatchObject({ checked: 2, satisfied: 2, missing: 0, incomplete: 0 });
  });

  it("selection: a method without [Http*] in a class deriving from an [ApiController] base is missing (not base-class), the covered one passes", async () => {
    const { check } = await run({
      "a.cs": "[ApiController] public class Base { }\npublic class D : Base { [HttpGet] public void A() {} public void B() {} }\n",
    });
    const result = check({ require: "Http*", inClassDecorator: "ApiController", publicOnly: true });
    expect(missing(result)).toEqual(["D.B"]);
    expect(result.counts).toMatchObject({ satisfied: 1, missing: 1, incomplete: 0 });
  });

  it("classSatisfies through a listed base gives satisfiedByClass", async () => {
    const { check } = await run({ "a.cs": "[Authorize] public class Base { }\npublic class D : Base { public void M() {} }\n" });
    const result = check({ require: "Authorize", classSatisfies: true });
    expect(result.counts).toMatchObject({ satisfiedByClass: 1, missing: 0, incomplete: 0 });
  });

  it("a deeper chain keeps the certainty", async () => {
    const { check } = await run({ "a.cs": "[Authorize] public class Base { }\npublic class Mid : Base { }\npublic class D : Mid { public void M() {} }\n" });
    expect(check({ require: "Authorize", classSatisfies: true }).counts).toMatchObject({ satisfiedByClass: 1, incomplete: 0 });
  });

  it("an unlisted attribute on a base keeps incomplete base-class", async () => {
    const { check } = await run({ "a.cs": "[Tagged] public class Base { }\npublic class D : Base { public void M() {} }\n" });
    expect(incomplete(check({ require: "Tagged", classSatisfies: true }))).toEqual(["D.M:base-class@Base"]);
  });

  it("a workspace type shadowing a listed name is not the framework attribute: unchanged incomplete", async () => {
    const { check } = await run({
      "a.cs": "public class ApiControllerAttribute : System.Attribute { }\n[ApiController] public class Base { }\npublic class D : Base { public void M() {} }\n",
    });
    const result = check({ require: "ApiController", target: "class" });
    expect(incomplete(result)).toContain("D:base-class@Base");
    expect(result.counts.satisfied).toBe(1);
  });
});
