import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { coldEdges, copyFixture, deliver, forwardEdges, removeCopies, reverseEdges, writeFiles, type FileEvent } from "./csharpHarness";

/** C# incremental re-resolution on the `incremental` and `rename` fixtures (#886 S14): every settled state equals a cold index. */
type Event = FileEvent;

describe("Spider C# incremental cases", { timeout: 60_000 }, () => {
  let root: string;
  let spider: Spider;
  const abs = (file: string) => path.join(root, file);

  /** Delivers the events as the watcher does, then checks the settled result against a cold index (AC14.8). */
  async function settle(events: Event[]): Promise<{ forward: string[]; reverse: Record<string, string[]> }> {
    await deliver(spider, root, events);
    const warm = { forward: await forwardEdges(spider, root), reverse: await reverseEdges(spider, root) };
    expect(warm).toEqual(await coldEdges(root));
    return warm;
  }

  async function open(fixture: string): Promise<void> {
    root = copyFixture(fixture);
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
    // The first event after a scan trusts no index and queues every file once: settle it so each case starts steady.
    await spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change");
  }

  beforeEach(() => open("incremental"));
  afterEach(async () => {
    await spider.dispose();
    removeCopies();
  });

  it("AC14.1 a type moved to another namespace re-resolves its users: the edge follows an imported namespace, goes with an unseen one", async () => {
    expect((await settle([])).reverse["Models/User.cs"]).toEqual(["Services/Svc.cs"]);

    writeFiles(root, { "Models/User.cs": "namespace App.Models;\npublic class Person { }\n", "Models/Moved.cs": "namespace App.Models;\npublic class User { }\n" });
    const imported = await settle([["change", "Models/User.cs"], ["create", "Models/Moved.cs"]]);
    expect(imported.reverse["Models/Moved.cs"]).toEqual(["Services/Svc.cs"]);

    writeFiles(root, { "Models/Moved.cs": "namespace App.Elsewhere;\npublic class User { }\n" });
    expect((await settle([["change", "Models/Moved.cs"]])).reverse["Models/Moved.cs"]).toEqual([]);
  });

  it("AC14.3 a deleted declaring file drops the edge, and a second declaration takes it over", async () => {
    writeFiles(root, { "Models/Second.cs": "namespace App.Models;\npublic class Second { }\n" });
    fs.rmSync(abs("Models/User.cs"));
    expect((await settle([["create", "Models/Second.cs"], ["delete", "Models/User.cs"]])).forward.some((edge) => edge.startsWith("Services/Svc.cs -> Models/User.cs"))).toBe(false);

    writeFiles(root, { "Models/Again.cs": "namespace App.Models;\npublic class User { }\n" });
    expect((await settle([["create", "Models/Again.cs"]])).reverse["Models/Again.cs"]).toEqual(["Services/Svc.cs"]);
  });

  it("AC14.4 a new declaration gives the edge to a user of an external name; a namesake makes it ambiguous; removing it brings the edge back", async () => {
    writeFiles(root, { "Widgets/Widget.cs": "namespace App.Services;\npublic class Widget { }\n" });
    expect((await settle([["create", "Widgets/Widget.cs"]])).reverse["Widgets/Widget.cs"]).toEqual(["Services/Svc.cs"]);

    writeFiles(root, { "Widgets/Twin.cs": "namespace App.Services;\npublic class Widget { }\n" });
    const ambiguous = await settle([["create", "Widgets/Twin.cs"]]);
    expect(ambiguous.reverse["Widgets/Widget.cs"]).toEqual([]);
    expect(ambiguous.reverse["Widgets/Twin.cs"]).toEqual([]);

    fs.rmSync(abs("Widgets/Twin.cs"));
    expect((await settle([["delete", "Widgets/Twin.cs"]])).reverse["Widgets/Widget.cs"]).toEqual(["Services/Svc.cs"]);
  });

  it.each([
    ["delete first", [["delete", "Models/User.cs"], ["create", "People/User.cs"]]],
    ["create first", [["create", "People/User.cs"], ["delete", "Models/User.cs"]]],
  ] as Array<[string, Event[]]>)("AC14.5 a type moved between files, events in either order (%s), settles to the cold edges", async (_name, events) => {
    writeFiles(root, { "People/User.cs": "namespace App.Models;\npublic class User { }\n" });
    fs.rmSync(abs("Models/User.cs"));

    const warm = await settle(events);

    expect(warm.reverse["People/User.cs"]).toEqual(["Services/Svc.cs"]);
    expect(Object.keys(warm.reverse)).not.toContain("Models/User.cs");
  });

  it("AC14.6 a global using added or removed in another file changes the edges of the files that depend on it", async () => {
    expect((await settle([])).reverse["Models/User.cs"]).toEqual(["Services/Svc.cs"]);

    writeFiles(root, { "Globals.cs": "global using App.Models;\n" });
    expect((await settle([["create", "Globals.cs"]])).reverse["Models/User.cs"]).toEqual(["Services/Svc.cs", "Views/View.cs"]);

    fs.rmSync(abs("Globals.cs"));
    expect((await settle([["delete", "Globals.cs"]])).reverse["Models/User.cs"]).toEqual(["Services/Svc.cs"]);
  });

  it("AC14.6 a global using alias in another file is re-resolved when the type it names moves or goes", async () => {
    writeFiles(root, { "Globals.cs": "global using U = App.Models.User;\n", "Views/Alias.cs": "namespace App.Views;\npublic class Alias { U u; }\n" });
    expect((await settle([["create", "Globals.cs"], ["create", "Views/Alias.cs"]])).reverse["Models/User.cs"]).toEqual(expect.arrayContaining(["Views/Alias.cs"]));

    fs.rmSync(abs("Models/User.cs"));
    const gone = await settle([["delete", "Models/User.cs"]]);
    expect(Object.values(gone.reverse).flat()).not.toContain("Views/Alias.cs");
  });

  it("AC14.6 a partial part added or removed adds or removes the edge to that part", async () => {
    expect((await settle([])).reverse["Services/Order.Part1.cs"]).toEqual(["Services/OrderUser.cs"]);

    writeFiles(root, { "Services/Order.Part2.cs": "namespace App.Services;\npublic partial class Order { }\n" });
    expect((await settle([["create", "Services/Order.Part2.cs"]])).reverse["Services/Order.Part2.cs"]).toEqual(["Services/OrderUser.cs"]);

    fs.rmSync(abs("Services/Order.Part2.cs"));
    expect((await settle([["delete", "Services/Order.Part2.cs"]])).reverse["Services/Order.Part1.cs"]).toEqual(["Services/OrderUser.cs"]);
  });

  it("AC14.7 a folder move and a burst of events settle to the cold edges", async () => {
    fs.mkdirSync(abs("Domain"), { recursive: true });
    fs.renameSync(abs("Models"), abs("Domain/Models"));
    const moved = await settle([["delete", "Models/User.cs"], ["create", "Domain/Models/User.cs"]]);
    expect(moved.reverse["Domain/Models/User.cs"]).toEqual(["Services/Svc.cs"]);

    const burst: Record<string, string> = {};
    for (let index = 0; index < 20; index++) {
      const uses = index > 0 ? "B" + (index - 1) + " previous;" : "";
      burst[`Burst/B${index}.cs`] = `namespace App.Burst;\npublic class B${index} { ${uses} }\n`;
    }
    writeFiles(root, burst);
    const warm = await settle(Object.keys(burst).map((file): Event => ["create", file]));
    expect(warm.reverse["Burst/B0.cs"]).toEqual(["Burst/B1.cs"]);
    expect(warm.reverse["Burst/B19.cs"]).toEqual([]);
  });
});

describe("Spider C# rename on a case-insensitive or sensitive filesystem", { timeout: 60_000 }, () => {
  let root: string;
  let spider: Spider;
  const abs = (file: string) => path.join(root, file);

  beforeEach(async () => {
    root = copyFixture("rename");
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
    await spider.reanalyzeDependentsOf(abs("Models/Account.cs"), "change");
  });
  afterEach(async () => {
    await spider.dispose();
    removeCopies();
  });

  async function settle(events: Event[]): Promise<Record<string, string[]>> {
    await deliver(spider, root, events);
    const reverse = await reverseEdges(spider, root);
    expect(reverse).toEqual((await coldEdges(root)).reverse);
    return reverse;
  }

  it("AC14.2 a renamed file (the type keeps its name) moves the edge to the new path; a renamed type drops it", async () => {
    fs.renameSync(abs("Models/Account.cs"), abs("Models/Customer.cs"));
    const moved = await settle([["delete", "Models/Account.cs"], ["create", "Models/Customer.cs"]]);
    expect(moved["Models/Customer.cs"]).toEqual(["Services/Billing.cs"]);

    fs.writeFileSync(abs("Models/Customer.cs"), "namespace App.Models;\npublic class Client { }\n");
    const renamedType = await settle([["change", "Models/Customer.cs"]]);
    expect(renamedType["Models/Customer.cs"]).toEqual([]);
    expect(await spider.getUnresolvedImports()).toEqual(expect.not.arrayContaining([expect.objectContaining({ ambiguous: expect.anything() })]));
  });

  it.each([
    ["delete then create", [["delete", "Models/Account.cs"], ["create", "Models/account.cs"]]],
    ["create then delete", [["create", "Models/account.cs"], ["delete", "Models/Account.cs"]]],
  ] as Array<[string, Event[]]>)("AC13.2 a rename that changes only the path case leaves no stale entry, events in either order (%s)", async (_name, events) => {
    fs.renameSync(abs("Models/Account.cs"), abs("Models/account.cs"));

    const reverse = await settle(events);

    const names = Object.keys(reverse);
    expect(names.filter((name) => name.toLowerCase() === "models/account.cs")).toEqual(["Models/account.cs"]);
    expect(reverse["Models/account.cs"]).toEqual(["Services/Billing.cs"]);
  });
});
