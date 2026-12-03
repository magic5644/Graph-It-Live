import { describe, expect, it } from "vitest";
import type { DecoratorApplicationRow } from "@/analyzer/callgraph/decoratorTypes";
import { decoratorsOf } from "./decoratorHarness";

async function rows(source: string, grammar: "typescript" | "tsx" = "typescript"): Promise<DecoratorApplicationRow[]> {
  const { decorators } = await decoratorsOf(source, grammar);
  return decorators.applications;
}

function pick(row: DecoratorApplicationRow) {
  return { target: row.target, declaration: row.declaration, className: row.className, isStatic: row.isStatic, visibility: row.visibility };
}

describe("extractDecoratorApplications: targets (A1)", () => {
  it("lists a decorated class with its name (A1.1)", async () => {
    const [row] = await rows("@Injectable() class S {}");

    expect(pick(row)).toEqual({ target: "class", declaration: "S", className: null, isStatic: false, visibility: null });
    expect(row).toMatchObject({ spelled: "Injectable", isCall: true, arguments: [] });
  });

  it("lists instance and static methods with their class (A1.2)", async () => {
    const result = await rows("class C {\n  @Get() list() {}\n  @Cache() static load() {}\n}");

    expect(result.map(pick)).toEqual([
      { target: "method", declaration: "list", className: "C", isStatic: false, visibility: "public" },
      { target: "method", declaration: "load", className: "C", isStatic: true, visibility: "public" },
    ]);
  });

  it("reads legacy and standard decorator syntax the same way (A1.3)", async () => {
    const legacy = await rows("@Component({ a: 1 })\nexport class A {\n  @Input() m() {}\n}");
    const standard = await rows("export @Component({ a: 1 }) class A {\n  @Input() m() {}\n}");

    expect(legacy.map(pick)).toEqual(standard.map(pick));
    expect(legacy.map((row) => row.arguments)).toEqual(standard.map((row) => row.arguments));
  });

  it("gives one row per decorator in source order, each with its own location (A1.8)", async () => {
    const result = await rows("class C {\n  @A()\n  @B @C() m() {}\n}");

    expect(result.map((row) => [row.ordinal, row.spelled, row.decoratorLine, row.decoratorCol, row.declaration])).toEqual([
      [0, "A", 2, 3, "m"],
      [1, "B", 3, 3, "m"],
      [2, "C", 3, 6, "m"],
    ]);
  });

  it.each([
    ["@d export default class {}", { target: "class", declaration: "default" }, [1, 19]],
    ["export default @d class {}", { target: "class", declaration: "default" }, [1, 19]],
    ["class K { @d [Symbol.iterator]() {} }", { target: "method", declaration: "[Symbol.iterator]" }, [1, 14]],
    ['class K { @d "my-method"() {} }', { target: "method", declaration: "my-method" }, [1, 14]],
    ["class K { @d #secret() {} }", { target: "method", declaration: "#secret", visibility: "#" }, [1, 14]],
    ["class K { @d private p() {} @d protected q() {} }", { target: "method", declaration: "p", visibility: "private" }, [1, 22]],
    ["class K { @d constructor() {} }", { target: "other", declaration: null }, null],
    ["class K { constructor(@Inject() x: X) {} }", { target: "parameter", declaration: null }, null],
    ["class K { m(@Inject() x?: X) {} }", { target: "parameter", declaration: null }, null],
    ["class K { @d x = 1; }", { target: "property", declaration: null }, null],
    ["class K { @d get g() { return 1; } }", { target: "accessor", declaration: null }, null],
    ["class K { @d set s(v) {} }", { target: "accessor", declaration: null }, null],
    ["const E = @d class {};", { target: "other", declaration: null }, null],
    ["export @d class C {}", { target: "class", declaration: "C" }, [1, 17]],
    ["@d export class C {}", { target: "class", declaration: "C" }, [1, 17]],
    ["@d abstract class A {}", { target: "class", declaration: "A" }, [1, 19]],
    ["class K { run(a: A): void; @d run(a: any) {} }", { target: "method", declaration: "run" }, [1, 31]],
  ])("classifies %s (A1.9)", async (source, expected, declarationAt) => {
    const [row] = await rows(source);

    expect(row).toMatchObject(expected);
    expect(row.declarationLine === null ? null : [row.declarationLine, row.declarationCol]).toEqual(declarationAt);
  });

  it("names a method of an anonymous default class 'default' and of a class expression null", async () => {
    const defaultClass = await rows("export default class { @d m() {} }");
    const expression = await rows("const E = class { @d m() {} };");
    const named = await rows("const E = class Named { @d m() {} };");

    expect(defaultClass[0].className).toBe("default");
    expect(expression[0].className).toBeNull();
    expect(named[0].className).toBe("Named");
  });

  it("applies stacked class-body decorators to the member after them", async () => {
    const result = await rows("class K {\n  @a /* note */ @b\n  // line\n  @c\n  static run() {}\n  @d x = 1;\n}");

    expect(result.map((row) => [row.spelled, row.target, row.declaration, row.isStatic])).toEqual([
      ["a", "method", "run", true],
      ["b", "method", "run", true],
      ["c", "method", "run", true],
      ["d", "property", null, false],
    ]);
  });

  it.each([
    ["typescript", "@d class A { @m() run() {} }"],
    ["tsx", "@d class A { @m() run() { return <div />; } }"],
  ] as const)("captures decorators with the %s grammar and query (A1.4)", async (grammar, source) => {
    const result = await rows(source, grammar);

    expect(result.map((row) => [row.target, row.declaration])).toEqual([["class", "A"], ["method", "run"]]);
  });
});

describe("extractDecoratorApplications: expressions and arguments (A3)", () => {
  it("reads literal arguments as resolved values (A3.1)", async () => {
    const [row] = await rows('@Roles("admin", 3, true, null) class A {}');

    expect(row.arguments).toEqual([
      { status: "resolved", value: "admin", text: '"admin"' },
      { status: "resolved", value: 3, text: "3" },
      { status: "resolved", value: true, text: "true" },
      { status: "resolved", value: null, text: "null" },
    ]);
  });

  it("keeps identifiers and member chains as names, not evaluated (A3.2)", async () => {
    const [row] = await rows("@Roles(Role.Admin, x, undefined) class A {}");

    expect(row.arguments).toEqual([
      { status: "resolved", value: { identifier: "Role.Admin" }, text: "Role.Admin" },
      { status: "resolved", value: { identifier: "x" }, text: "x" },
      { status: "resolved", value: { identifier: "undefined" }, text: "undefined" },
    ]);
  });

  it("marks an object partial when one entry is not static (A3.3)", async () => {
    const [row] = await rows('@Module({ imports: [A, load()], name: "x" }) class M {}');
    const [argument] = row.arguments;

    expect(argument.status).toBe("partial");
    expect(argument).toMatchObject({
      value: {
        imports: { status: "partial", value: [{ status: "resolved", value: { identifier: "A" } }, { status: "unresolved", text: "load()" }] },
        name: { status: "resolved", value: "x" },
      },
    });
  });

  it.each([
    ["f()", { status: "unresolved", text: "f()" }],
    ["...rest", { status: "unresolved", text: "...rest" }],
    ["`a${b}`", { status: "unresolved", text: "`a${b}`" }],
    ["/x/g", { status: "unresolved", text: "/x/g" }],
    ["() => 1", { status: "unresolved", text: "() => 1" }],
    ["new X()", { status: "unresolved", text: "new X()" }],
    ["10n", { status: "unresolved", text: "10n" }],
    ["-1", { status: "resolved", value: -1 }],
    ["+2", { status: "resolved", value: 2 }],
    ["!x", { status: "unresolved", text: "!x" }],
    ["3 as const", { status: "resolved", value: 3 }],
    ['"a" as const', { status: "resolved", value: "a" }],
    ["(4)", { status: "resolved", value: 4 }],
    ["x!", { status: "resolved", value: { identifier: "x" } }],
    ['{ a: 1 } satisfies T', { status: "resolved", value: { a: { status: "resolved", value: 1 } } }],
    ["`plain`", { status: "resolved", value: "plain" }],
    ["0x1F", { status: "resolved", value: 31 }],
    ["0b101", { status: "resolved", value: 5 }],
    ["0o17", { status: "resolved", value: 15 }],
    ["1_000", { status: "resolved", value: 1000 }],
    ["1e999", { status: "unresolved", text: "1e999" }],
    ["a[0]", { status: "unresolved", text: "a[0]" }],
    ["this.x", { status: "unresolved", text: "this.x" }],
  ])("reads the argument %s (A3.4)", async (argument, expected) => {
    const [row] = await rows(`@D(${argument}) class A {}`);

    expect(row.arguments[0]).toMatchObject({ ...expected, text: argument });
  });

  it("keys computed and spread object entries by their source text", async () => {
    const [row] = await rows('@D({ [k]: 1, ...s, "q-r": 2, short, m() {} }) class A {}');

    expect(row.arguments[0]).toMatchObject({
      status: "partial",
      value: {
        "[k]": { status: "unresolved", text: "1" },
        "...s": { status: "unresolved", text: "...s" },
        "q-r": { status: "resolved", value: 2 },
        short: { status: "resolved", value: { identifier: "short" } },
        "m() {}": { status: "unresolved", text: "m() {}" },
      },
    });
  });

  it("decodes escapes and leaves an undecodable escape unresolved", async () => {
    const [row] = await rows(String.raw`@D("a\nA\u{1F600}\x42\"", 'q\'', "\u{110000}", "\1") class A {}`);

    expect(row.arguments.map((argument) => argument.status)).toEqual(["resolved", "resolved", "unresolved", "unresolved"]);
    expect(row.arguments[0]).toMatchObject({ value: 'a\nA😀B"' });
    expect(row.arguments[1]).toMatchObject({ value: "q'" });
  });

  it("does not run argument code (A3.5)", async () => {
    const before = process.exitCode;
    const [row] = await rows('@D(process.exit(1), require("fs").writeFileSync("/tmp/x", "y")) class A {}');

    expect(process.exitCode).toBe(before);
    expect(row.arguments.map((argument) => argument.status)).toEqual(["unresolved", "unresolved"]);
  });

  it("tells a call from a bare decorator (A3.7)", async () => {
    const result = await rows("@Sealed class A {}\n@Sealed() class B {}");

    expect(result.map((row) => [row.isCall, row.arguments])).toEqual([[false, []], [true, []]]);
  });

  it("spells namespace and deeper member decorators as written", async () => {
    const { decorators, references } = await decoratorsOf("@ns.Auth() class A {}\n@a.b.c class B {}\n@this.d class C {}");

    expect(decorators.applications.map((row) => [row.spelled, row.identity.name, row.identity.reason])).toEqual([
      ["ns.Auth", "Auth", null],
      ["a.b.c", "a.b.c", "decorator expression is not a name"],
      ["this.d", "this.d", "decorator expression is not a name"],
    ]);
    expect(references.map((reference) => reference && [reference.name, reference.member])).toEqual([["ns", "Auth"], null, null]);
    expect(decorators.parseError).toBeNull();
  });

  it.each([
    ["@x[0] class C {}", 1],
    ["@(f()) class C {}", 1],
    ["class K {\n  @d abstract run(): void;\n}", 2],
    ["class K {\n  m() {}\n  @d run(a: A): void;\n  run(a: any) {}\n}", 3],
    ["class K {\n\n  @d accessor z = 1;\n}", 3],
    ["@Foo<T>() class C {}", 1],
  ])("reports %s as a syntax error with its line (grammar gap)", async (source, line) => {
    const { decorators } = await decoratorsOf(source);

    expect(decorators.parseError).toBe(`syntax error at line ${line}`);
  });
});

describe("extractDecoratorApplications: locations (A4)", () => {
  it("separates the decorator line from the declaration line (A4.1)", async () => {
    const [row] = await rows("class C {\n\n  @Get()\n  list() {}\n}");

    expect([row.decoratorLine, row.decoratorCol, row.declarationLine, row.declarationCol]).toEqual([3, 3, 4, 3]);
  });

  it("gives different columns on one line (A4.2)", async () => {
    const [row] = await rows("class C { @Get() list() {} }");

    expect(row.decoratorLine).toBe(row.declarationLine);
    expect([row.decoratorCol, row.declarationCol]).toEqual([11, 18]);
  });

  it("locates a multi-line decorator at its @ (A4.3)", async () => {
    const [row] = await rows("@Component({\n  a: 1,\n})\nclass C {}");

    expect([row.decoratorLine, row.decoratorCol, row.declarationLine]).toEqual([1, 1, 4]);
  });

  it("counts columns in UTF-16 code units after a non-ASCII string", async () => {
    const [row] = await rows('const s = "héllo😀"; @D() class A {}');

    expect(row.decoratorCol).toBe(22);
    expect(row.declarationCol).toBe(33);
  });
});
