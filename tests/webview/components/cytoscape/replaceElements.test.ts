import cytoscape from "cytoscape";
import { describe, expect, it } from "vitest";
import { buildCallGraphStylesheet } from "../../../../src/webview/components/cytoscape/CytoscapeTheme";
import { replaceElements } from "../../../../src/webview/components/cytoscape/replaceElements";

const node = (id: string, parent?: string) => ({ group: "nodes" as const, data: { id, label: id, name: id, parent } });
const edge = (source: string, target: string) => ({
  group: "edges" as const, data: { id: `${source}→${target}`, source, target, typeRelation: "USES" },
});

/** A folder holding two files, one symbol each, edges between them and a self-loop: what a type-heavy file shows. */
const graph = () => ({
  nodes: [node("dir"), node("a.cs", "dir"), node("b.cs", "dir"), node("A", "a.cs"), node("B", "b.cs")],
  edges: [edge("A", "B"), edge("B", "A"), edge("A", "A")],
});

const headless = (): cytoscape.Core =>
  cytoscape({ headless: true, styleEnabled: true, style: buildCallGraphStylesheet(true) as cytoscape.StylesheetJson });

describe("replaceElements", () => {
  it("replaces a graph whose styles were never computed (the mount replay before the first paint)", () => {
    const cy = headless();
    const { nodes, edges } = graph();
    replaceElements(cy, nodes, edges);
    expect(cy.elements()).toHaveLength(8);

    expect(() => replaceElements(cy, nodes, edges)).not.toThrow();
    expect(cy.nodes()).toHaveLength(5);
    expect(cy.edges()).toHaveLength(3);
  });

  it("swaps in a different graph and keeps compound parents", () => {
    const cy = headless();
    const first = graph();
    replaceElements(cy, first.nodes, first.edges);
    replaceElements(cy, [node("x")], []);

    expect(cy.elements().map((element) => element.id())).toEqual(["x"]);
    replaceElements(cy, first.nodes, first.edges);
    expect(cy.getElementById("A").parent().id()).toBe("a.cs");
  });

  it("empties the graph", () => {
    const cy = headless();
    const { nodes, edges } = graph();
    replaceElements(cy, nodes, edges);
    replaceElements(cy, [], []);
    expect(cy.elements()).toHaveLength(0);
  });
});
