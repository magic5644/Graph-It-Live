import { describe, expect, it } from "vitest";
import { MAX_MEMBERS_PER_FILE, TOO_MANY_MEMBERS } from "@/analyzer/callgraph/decoratorApplications";
import { decoratorsOf } from "./decoratorHarness";

const membersOf = async (source: string, grammar: "typescript" | "tsx" = "typescript") => (await decoratorsOf(source, grammar)).decorators;
const short = (rows: { kind: string; name: string; className: string | null }[]) => rows.map((row) => `${row.kind}:${row.className ? `${row.className}.` : ""}${row.name}`);

describe("class members (#868, ADR-414 addendum A1/A2)", () => {
  it("lists every class and method, decorated or not, with visibility", async () => {
    const { members, parseError } = await membersOf([
      "class Plain { run() {} private hide() {} protected guard() {} #secret() {} static make() {} }",
      "export abstract class Base { abstract todo(): void; done() {} }",
      "@Injectable() export class Service { @Get() list() {} }",
    ].join("\n"));

    expect(parseError).toBeNull();
    expect(short(members)).toEqual([
      "class:Plain", "method:Plain.run", "method:Plain.hide", "method:Plain.guard", "method:Plain.#secret", "method:Plain.make",
      "class:Base", "method:Base.done",
      "class:Service", "method:Service.list",
    ]);
    expect(members.filter((row) => row.kind === "method").map((row) => row.visibility)).toEqual(["public", "private", "protected", "#", "public", "public", "public"]);
  });

  it("leaves out constructors, accessors, properties, overload signatures and abstract methods", async () => {
    const { members } = await membersOf("class A { constructor() {} get x() { return 1 } set x(v) {} p = 1; run(): void; run(a?: number) {} static {} }");

    expect(short(members)).toEqual(["class:A", "method:A.run"]);
  });

  it("joins the application rows by position for every declaration form", async () => {
    const source = [
      "@C class Named { @M plain() {} @M 'quoted'() {} @M [Symbol.iterator]() {} @M #hidden() {} }",
      "@C abstract class Abstract { @M run() {} }",
      "@C export default class { @M first() {} }",
    ].join("\n");
    const { applications, members } = await membersOf(source);
    const positions = (rows: { line: number | null; col: number | null }[]) => rows.map((row) => `${row.line}:${row.col}`);
    const applied = applications.filter((row) => row.target === "class" || row.target === "method")
      .map((row) => ({ line: row.declarationLine, col: row.declarationCol }));

    expect(positions(members)).toEqual(positions(applied));
    expect(members.map((row) => row.name)).toEqual(["Named", "plain", "quoted", "[Symbol.iterator]", "#hidden", "Abstract", "run", "default", "first"]);
  });

  it("reads `export default @d class {}` as a class decorator at the class keyword", async () => {
    const { applications, members } = await membersOf("export default @C class { m() {} }");

    expect(applications[0]).toMatchObject({ target: "class", declaration: "default", declarationLine: 1, declarationCol: 19 });
    expect(members[0]).toMatchObject({ kind: "class", name: "default", line: 1, col: 19 });
    expect(members[1]).toMatchObject({ kind: "method", className: "default", classLine: 1, classCol: 19 });
  });

  it("points a method to its own class, not to a same-named class of the file", async () => {
    const { members } = await membersOf("class A { one() {} }\nfunction f() { class A { two() {} } }");
    const [outer, one, inner, two] = members;

    expect([one.classLine, one.classCol]).toEqual([outer.line, outer.col]);
    expect([two.classLine, two.classCol]).toEqual([inner.line, inner.col]);
    expect([inner.line, inner.col]).not.toEqual([outer.line, outer.col]);
  });

  it("keeps methods of a class expression without a class row", async () => {
    const { members } = await membersOf("const X = class Named { run() {} };\nconst Y = class { go() {} };");

    expect(short(members)).toEqual(["method:Named.run", "method:go"]);
    expect(members[1].classLine).toBe(2);
  });

  it("never stores ambient classes", async () => {
    const { members } = await membersOf("declare class Ambient { run(): void }\ndeclare module 'm' { class Inner { go(): void } }\nclass Real {}");

    expect(short(members)).toEqual(["class:Real"]);
  });

  it("reads JS and JSX files with the same rows", async () => {
    const { members } = await membersOf("export class View { render() { return <div /> } }", "tsx");

    expect(short(members)).toEqual(["class:View", "method:View.render"]);
  });

  it("stops at the member cap and says so", async () => {
    const methods = Array.from({ length: MAX_MEMBERS_PER_FILE + 5 }, (_, index) => `m${index}() {}`).join(" ");
    const { members, parseError } = await membersOf(`class Big { ${methods} }`);

    expect(members).toHaveLength(MAX_MEMBERS_PER_FILE);
    expect(parseError).toBe(TOO_MANY_MEMBERS);
  });

  it("returns no member for a file without classes", async () => {
    expect((await membersOf("export function f() { return 1 }")).members).toEqual([]);
  });
});
