import { describe, expect, it, vi } from "vitest";
import type { GraphData } from "../../../../src/shared/types";
import type { BuildGraphCallbacks } from "../../../../src/webview/components/reactflow/buildGraph";
import {
  buildReactFlowGraph,
  GRAPH_LIMITS,
} from "../../../../src/webview/components/reactflow/buildGraph";

describe("buildReactFlowGraph", () => {
  const createMockCallbacks = (): BuildGraphCallbacks => ({
    onNodeClick: vi.fn(),
    onDrillDown: vi.fn(),
    onFindReferences: vi.fn(),
    onToggleParents: vi.fn(),
    onToggle: vi.fn(),
    onExpandRequest: vi.fn(),
  });

  const createBasicGraphData = (): GraphData => ({
    nodes: ["root.ts", "child1.ts", "child2.ts"],
    edges: [
      { source: "root.ts", target: "child1.ts" },
      { source: "root.ts", target: "child2.ts" },
    ],
    nodeLabels: {
      "root.ts": "root.ts",
      "child1.ts": "child1.ts",
      "child2.ts": "child2.ts",
    },
  });

  describe("empty data handling", () => {
    it("should return empty result when data is undefined", () => {
      const result = buildReactFlowGraph({
        data: undefined,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
      expect(result.cycles.size).toBe(0);
      expect(result.edgesTruncated).toBe(false);
      expect(result.nodesTruncated).toBe(false);
    });

    it("should return empty result when nodes array is empty", () => {
      const result = buildReactFlowGraph({
        data: { nodes: [], edges: [] },
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });
  });

  describe("basic graph building", () => {
    it("should build graph with root node only when nothing is expanded", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodes.length).toBeGreaterThan(0);
      expect(result.nodes.some((n) => n.id === "root.ts")).toBe(true);
    });

    it("should include children when root is expanded", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodes.some((n) => n.id === "child1.ts")).toBe(true);
      expect(result.nodes.some((n) => n.id === "child2.ts")).toBe(true);
    });

    it("should expand all nodes when expandAll is true", () => {
      const data = createBasicGraphData();
      // When expandAll=true, expandedNodes should contain all nodes with children
      const expandedNodes = new Set(["root.ts"]);
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes,
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodes.length).toBe(3);
      // Only nodes with children (or root) are marked as expanded
      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect(rootNode?.data.isExpanded).toBe(true);
      // Children are visible (meaning root is expanded)
      expect(result.nodes.some((n) => n.id === "child1.ts")).toBe(true);
      expect(result.nodes.some((n) => n.id === "child2.ts")).toBe(true);
    });
  });

  describe("parent nodes handling", () => {
    it("should include parent nodes when showParents is true", () => {
      const data: GraphData = {
        nodes: ["parent.ts", "root.ts", "child.ts"],
        edges: [
          { source: "parent.ts", target: "root.ts" },
          { source: "root.ts", target: "child.ts" },
        ],
        nodeLabels: {
          "parent.ts": "parent.ts",
          "root.ts": "root.ts",
          "child.ts": "child.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: true,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodes.some((n) => n.id === "parent.ts")).toBe(true);
      const parentNode = result.nodes.find((n) => n.id === "parent.ts");
      expect((parentNode?.data as any).isParent).toBe(true);
    });
  });

  describe("cycle detection", () => {
    describe("type-only edges (#745)", () => {
      const build = (edges: GraphData["edges"], hideTypeOnly?: boolean) => buildReactFlowGraph({
        data: { nodes: ["/w/a.ts", "/w/b.ts", "/w/c.ts"], edges },
        currentFilePath: "/w/a.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
        hideTypeOnly,
      });
      const labelOf = (result: ReturnType<typeof build>, id: string) => result.edges.find((edge) => edge.id === id)?.label;
      const dashOf = (result: ReturnType<typeof build>, id: string) => result.edges.find((edge) => edge.id === id)?.style?.strokeDasharray;

      it("draws a cycle whose every import is type-only apart, without the node cycle badge", () => {
        const result = build([
          { source: "/w/a.ts", target: "/w/b.ts", typeOnly: true },
          { source: "/w/b.ts", target: "/w/a.ts", typeOnly: true },
        ]);
        expect(result.cycles.size).toBe(0);
        expect(result.nodes.some((node) => (node.data as { isInCycle: boolean }).isInCycle)).toBe(false);
        expect(labelOf(result, "/w/a.ts->/w/b.ts")).toBe("type-only");
        expect(dashOf(result, "/w/a.ts->/w/b.ts")).toBe("2 3");
      });

      it("keeps a cycle with one runtime import a runtime cycle, its type-only edge dotted", () => {
        const result = build([
          { source: "/w/a.ts", target: "/w/b.ts" },
          { source: "/w/b.ts", target: "/w/a.ts", typeOnly: true },
          { source: "/w/a.ts", target: "/w/c.ts", typeOnly: true },
        ]);
        expect([...result.cycles].sort((left, right) => left.localeCompare(right))).toEqual(["/w/a.ts", "/w/b.ts"]);
        expect(labelOf(result, "/w/b.ts->/w/a.ts")).toBe("cycle");
        expect(labelOf(result, "/w/a.ts->/w/c.ts")).toBeUndefined();
        expect(dashOf(result, "/w/a.ts->/w/c.ts")).toBe("2 3");
      });

      it("hides the type-only edges when ignoreTypeImports is on, and their cycle with them", () => {
        const edges = [
          { source: "/w/a.ts", target: "/w/b.ts", typeOnly: true },
          { source: "/w/b.ts", target: "/w/a.ts" },
          { source: "/w/a.ts", target: "/w/c.ts" },
        ];
        expect(build(edges).edges).toHaveLength(3);
        const hidden = build(edges, true);
        // b.ts was reached only through the hidden type-only import: it goes with it.
        expect(hidden.edges.map((edge) => edge.id)).toEqual(["/w/a.ts->/w/c.ts"]);
        expect(hidden.nodes.map((node) => node.id).sort((left, right) => left.localeCompare(right))).toEqual(["/w/a.ts", "/w/c.ts"]);
        expect(hidden.cycles.size).toBe(0);
      });
    });

    it("draws a Rust mod containment edge without marking a cycle (#595)", () => {
      const data: GraphData = {
        nodes: ["/w/src/lib.rs", "/w/src/a.rs"],
        edges: [
          { source: "/w/src/lib.rs", target: "/w/src/a.rs", relationType: "containment" },
          { source: "/w/src/a.rs", target: "/w/src/lib.rs" },
        ],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "/w/src/lib.rs",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.cycles.size).toBe(0);
      expect(result.edges).toHaveLength(2);
      expect(result.edges.some((e) => String(e.label ?? "").includes("cycle"))).toBe(false);
    });

    it("should detect cycles in the graph", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts", "c.ts"],
        edges: [
          { source: "a.ts", target: "b.ts" },
          { source: "b.ts", target: "c.ts" },
          { source: "c.ts", target: "a.ts" }, // Cycle
        ],
        nodeLabels: {
          "a.ts": "a.ts",
          "b.ts": "b.ts",
          "c.ts": "c.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.cycles.size).toBeGreaterThan(0);
      const cyclicNodes = result.nodes.filter((n) => (n.data as any).isInCycle);
      expect(cyclicNodes.length).toBeGreaterThan(0);
    });

    it("should mark cyclic edges with special styling", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [
          { source: "a.ts", target: "b.ts" },
          { source: "b.ts", target: "a.ts" }, // Cycle
        ],
        nodeLabels: {
          "a.ts": "a.ts",
          "b.ts": "b.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const cyclicEdge = result.edges.find((e) => e.label === "Cycle");
      if (cyclicEdge) {
        expect(cyclicEdge.style).toHaveProperty("stroke", "#ff4d4d");
        expect(cyclicEdge.style).toHaveProperty("strokeDasharray", "5,5");
      }
    });
  });

  describe("edge truncation", () => {
    it("should truncate edges when exceeding MAX_PROCESS_EDGES", () => {
      const edges = Array.from(
        { length: GRAPH_LIMITS.MAX_PROCESS_EDGES + 100 },
        (_, i) => ({
          source: "root.ts",
          target: `child${i}.ts`,
        }),
      );

      const nodes = ["root.ts", ...edges.map((e) => e.target)];

      const data: GraphData = {
        nodes,
        edges,
        nodeLabels: Object.fromEntries(nodes.map((n) => [n, n])),
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.edgesTruncated).toBe(true);
    });

    it("should not truncate when edges are within limits", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.edgesTruncated).toBe(false);
    });

    it("keeps edges relevant to expanded nodes when the full edge list is truncated", () => {
      const root = "/workspace/src/root.ts";
      const nodeB = "/workspace/src/b.ts";
      const nodeC = "/workspace/src/c.ts";

      const noiseEdges = Array.from(
        { length: GRAPH_LIMITS.MAX_PROCESS_EDGES + 5 },
        (_, i) => ({
          source: `/workspace/noise/${i}.ts`,
          target: `/workspace/noise/${i}-dep.ts`,
        }),
      );

      const data: GraphData = {
        nodes: [root, nodeB, nodeC],
        edges: [
          ...noiseEdges,
          // Put the relevant edges at the very end: old "slice(0, N)" logic would drop them.
          { source: root, target: nodeB },
          { source: nodeB, target: nodeC },
        ],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: root,
        expandAll: false,
        expandedNodes: new Set([nodeB]),
        showParents: false,
        callbacks: {
          onNodeClick: () => {},
          onDrillDown: () => {},
          onFindReferences: () => {},
          onToggle: () => {},
          onExpandRequest: () => {},
        },
      });

      // Root expands by default and nodeB is explicitly expanded, so nodeC must be visible.
      expect(result.nodes.some((n) => n.id.endsWith("/c.ts"))).toBe(true);
    });
  });

  describe("node data properties", () => {
    it("should mark root node correctly", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect(rootNode?.data.isRoot).toBe(true);
      expect(rootNode?.data.isExpanded).toBe(true); // Root is always expanded
    });

    it("should set hasChildren property correctly", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect(rootNode?.data.hasChildren).toBe(true);

      const childNode = result.nodes.find((n) => n.id === "child1.ts");
      expect(childNode?.data.hasChildren).toBe(false);
    });

    it("should bind callbacks to node data", () => {
      const callbacks = createMockCallbacks();
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks,
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect(rootNode?.data.onDrillDown).toBeDefined();
      expect(rootNode?.data.onToggle).toBeDefined();
      expect(rootNode?.data.onExpandRequest).toBeDefined();

      // Test callback execution
      rootNode?.data.onToggle?.();
      expect(callbacks.onToggle).toHaveBeenCalledWith("root.ts");
    });
  });

  describe("path normalization", () => {
    it("should normalize paths consistently", () => {
      const data: GraphData = {
        nodes: ["root.ts", "Child1.ts"],
        edges: [{ source: "root.ts", target: "Child1.ts" }],
        nodeLabels: {
          "root.ts": "root.ts",
          "Child1.ts": "Child1.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // Should find node regardless of case (on case-insensitive systems)
      expect(result.nodes.length).toBeGreaterThan(0);
    });
  });

  describe("expanded nodes tracking", () => {
    it("should respect expandedNodes set", () => {
      const data: GraphData = {
        nodes: ["root.ts", "a.ts", "b.ts", "c.ts"],
        edges: [
          { source: "root.ts", target: "a.ts" },
          { source: "a.ts", target: "b.ts" },
          { source: "b.ts", target: "c.ts" },
        ],
        nodeLabels: {
          "root.ts": "root.ts",
          "a.ts": "a.ts",
          "b.ts": "b.ts",
          "c.ts": "c.ts",
        },
      };

      // Expand only 'a.ts'
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // Should include root, a, and b (child of a), but not necessarily c
      expect(result.nodes.some((n) => n.id === "root.ts")).toBe(true);
      expect(result.nodes.some((n) => n.id === "a.ts")).toBe(true);
      expect(result.nodes.some((n) => n.id === "b.ts")).toBe(true);
    });
  });

  describe("node labels", () => {
    it("should use provided node labels", () => {
      const data: GraphData = {
        nodes: ["src/components/Button.tsx"],
        edges: [],
        nodeLabels: {
          "src/components/Button.tsx": "Button Component",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "src/components/Button.tsx",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const node = result.nodes.find((n) => n.id.includes("Button"));
      expect(node?.data.label).toBe("Button Component");
    });

    it("should fallback to filename when no label provided", () => {
      const data: GraphData = {
        nodes: ["src/components/Button.tsx"],
        edges: [],
        nodeLabels: {},
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "src/components/Button.tsx",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const node = result.nodes[0];
      expect(node?.data.label).toBe("Button.tsx");
    });
  });

  describe("parent count tracking", () => {
    it("should include parent count in node data", () => {
      const data: GraphData = {
        nodes: ["root.ts", "child.ts"],
        edges: [{ source: "root.ts", target: "child.ts" }],
        nodeLabels: {
          "root.ts": "root.ts",
          "child.ts": "child.ts",
        },
        parentCounts: {
          "child.ts": 5,
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const childNode = result.nodes.find((n) => n.id === "child.ts");
      expect((childNode?.data as any).parentCount).toBe(5);
      expect((childNode?.data as any).hasReferencingFiles).toBe(true);
    });

    it("should keep root reverse-dependency toggle available without parentCounts", () => {
      const data: GraphData = {
        nodes: ["root.ts", "child.ts"],
        edges: [{ source: "root.ts", target: "child.ts" }],
        nodeLabels: {
          "root.ts": "root.ts",
          "child.ts": "child.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect((rootNode?.data as any).hasReferencingFiles).toBe(true);
    });
  });

  describe("edge deduplication", () => {
    it("should deduplicate edges with same source and target", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [
          { source: "a.ts", target: "b.ts" },
          { source: "a.ts", target: "b.ts" }, // Duplicate
          { source: "a.ts", target: "b.ts" }, // Duplicate
        ],
        nodeLabels: {
          "a.ts": "a.ts",
          "b.ts": "b.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // Should only have one edge
      const edges = result.edges.filter(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(edges.length).toBe(1);
    });
  });

  describe("node truncation", () => {
    it("should truncate nodes when exceeding MAX_RENDER_NODES", () => {
      const nodeCount = GRAPH_LIMITS.MAX_RENDER_NODES + 50;
      const nodes = Array.from({ length: nodeCount }, (_, i) => `node${i}.ts`);
      const edges = nodes.slice(1).map((target, i) => ({
        source: nodes[i],
        target,
      }));

      const data: GraphData = {
        nodes,
        edges,
        nodeLabels: Object.fromEntries(nodes.map((n) => [n, n])),
      };

      // When expandAll=true, expandedNodes should contain all nodes with children (sources in edges)
      const expandedNodes = new Set(edges.map((e) => e.source));
      const result = buildReactFlowGraph({
        data,
        currentFilePath: nodes[0],
        expandAll: true,
        expandedNodes,
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodesTruncated).toBe(true);
      expect(result.nodes.length).toBeLessThanOrEqual(
        GRAPH_LIMITS.MAX_RENDER_NODES,
      );
    });
  });

  describe("render edge truncation", () => {
    it("should truncate rendered edges when exceeding MAX_RENDER_EDGES", () => {
      // Dense, not a star: the node cap (MAX_RENDER_NODES) would stop a star before its edges reach the edge cap.
      const nodes = Array.from({ length: 60 }, (_, i) => `node${i}.ts`);
      const edges = nodes.flatMap((source) => nodes.filter((target) => target !== source).map((target) => ({ source, target })));
      expect(edges.length).toBeGreaterThan(GRAPH_LIMITS.MAX_RENDER_EDGES);

      const data: GraphData = {
        nodes,
        edges,
        nodeLabels: Object.fromEntries(nodes.map((n) => [n, n])),
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "node0.ts",
        expandAll: true,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.renderEdgesTruncated).toBe(true);
      expect(result.edges.length).toBeLessThanOrEqual(
        GRAPH_LIMITS.MAX_RENDER_EDGES,
      );
    });
  });

  describe("edge styling - call vs reference (T053)", () => {
    it("should apply solid style to call edges", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [{ source: "a.ts", target: "b.ts", relationType: "call" }],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const edge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(edge).toBeDefined();
      expect(edge?.style?.strokeWidth).toBe(2);
      expect(edge?.style?.strokeDasharray).toBeUndefined();
      expect(edge?.animated).toBe(true);
    });

    it("should apply dashed style to reference edges", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [{ source: "a.ts", target: "b.ts", relationType: "reference" }],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const edge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(edge).toBeDefined();
      expect(edge?.style?.strokeDasharray).toBe("4 4");
      expect(edge?.label).toBe("references");
      expect(edge?.animated).toBe(true);
    });

    it("should apply cycle badge to circular dependencies", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [
          { source: "a.ts", target: "b.ts", relationType: "call" },
          { source: "b.ts", target: "a.ts", relationType: "call" },
        ],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts", "b.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // Both nodes should be in cycles
      expect(result.cycles.has("a.ts")).toBe(true);
      expect(result.cycles.has("b.ts")).toBe(true);

      // At least one edge should have cycle styling
      const cycleEdge = result.edges.find(
        (e) => typeof e.label === "string" && e.label.includes("cycle"),
      );
      expect(cycleEdge).toBeDefined();
      expect(cycleEdge?.style?.strokeWidth).toBe(2.5);
      expect(cycleEdge?.animated).toBe(true);
    });

    it("should apply dim style to unused edges when mode is dim", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts", "c.ts"],
        edges: [
          { source: "a.ts", target: "b.ts", relationType: "call" },
          { source: "a.ts", target: "c.ts", relationType: "call" },
        ],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts", "c.ts": "c.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        unusedEdges: ["a.ts->c.ts"],
        unusedDependencyMode: "dim",
        filterUnused: true,
      });

      const unusedEdge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "c.ts",
      );
      expect(unusedEdge).toBeDefined();
      expect(unusedEdge?.style?.opacity).toBe(0.3);
      expect(unusedEdge?.style?.strokeDasharray).toBe("5 5");
      expect(unusedEdge?.label).toBe("unused");
      expect(unusedEdge?.animated).toBe(false);

      const usedEdge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(usedEdge).toBeDefined();
      expect(usedEdge?.style?.opacity).not.toBe(0.3);
    });

    it("should prioritize cycle styling over reference styling", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [
          { source: "a.ts", target: "b.ts", relationType: "reference" },
          { source: "b.ts", target: "a.ts", relationType: "reference" },
        ],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts", "b.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // Cycle detection should override reference styling
      const edges = result.edges.filter(
        (e) => typeof e.label === "string" && e.label.includes("cycle"),
      );
      expect(edges.length).toBeGreaterThan(0);

      // Cycle styling takes precedence
      const cycleEdge = edges[0];
      expect(cycleEdge.style?.strokeWidth).toBe(2.5);
      expect(typeof cycleEdge.label === "string" && cycleEdge.label).toContain(
        "cycle",
      );
    });

    it("should handle mixed edge types in same graph", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts", "c.ts", "d.ts"],
        edges: [
          { source: "a.ts", target: "b.ts", relationType: "call" },
          { source: "a.ts", target: "c.ts", relationType: "reference" },
          { source: "b.ts", target: "d.ts", relationType: "call" },
        ],
        nodeLabels: {
          "a.ts": "a.ts",
          "b.ts": "b.ts",
          "c.ts": "c.ts",
          "d.ts": "d.ts",
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts", "b.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const callEdges = result.edges.filter(
        (e) => e.style?.strokeWidth === 2 && !e.style?.strokeDasharray,
      );
      const referenceEdges = result.edges.filter(
        (e) => e.style?.strokeDasharray === "4 4",
      );

      expect(callEdges.length).toBeGreaterThan(0);
      expect(referenceEdges.length).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Additional coverage: internal helpers exercised via buildReactFlowGraph
  // ---------------------------------------------------------------------------

  describe("unusedDependencyMode: hide — getEdgesForProcessing + createVisibleEdges", () => {
    it("removes unused edges completely when mode is hide", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts", "c.ts"],
        edges: [
          { source: "a.ts", target: "b.ts" },
          { source: "a.ts", target: "c.ts" },
        ],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts", "c.ts": "c.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        unusedEdges: ["a.ts->c.ts"],
        unusedDependencyMode: "hide",
        filterUnused: true,
      });

      // c.ts edge is completely removed
      const cEdge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "c.ts",
      );
      expect(cEdge).toBeUndefined();

      // b.ts edge is kept
      const bEdge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(bEdge).toBeDefined();
    });

    it("keeps all edges when filterUnused is false regardless of mode", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [{ source: "a.ts", target: "b.ts" }],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        unusedEdges: ["a.ts->b.ts"],
        unusedDependencyMode: "hide",
        filterUnused: false,
      });

      const edge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(edge).toBeDefined();
    });

    it("unusedDependencyMode: none keeps all edges without dim", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts"],
        edges: [{ source: "a.ts", target: "b.ts" }],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "a.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        unusedEdges: ["a.ts->b.ts"],
        unusedDependencyMode: "none",
        filterUnused: true,
      });

      const edge = result.edges.find(
        (e) => e.source === "a.ts" && e.target === "b.ts",
      );
      expect(edge).toBeDefined();
      // No dim/opacity override
      expect(edge?.style?.opacity).not.toBe(0.3);
    });
  });

  describe("layout variants — force and radial", () => {
    it("builds graph with layout: force", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        layout: "force",
      });

      expect(result.nodes.length).toBeGreaterThan(0);
      expect(result.edgesTruncated).toBe(false);
    });

    it("builds graph with layout: radial", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        layout: "radial",
      });

      expect(result.nodes.length).toBeGreaterThan(0);
    });

    it("builds graph with layout: hierarchical (default)", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        layout: "hierarchical",
      });

      expect(result.nodes.length).toBeGreaterThan(0);
    });
  });

  describe("symbol mode — createNodeData symbol branch", () => {
    it("builds symbol nodes from symbolData", () => {
      const data: GraphData = {
        nodes: ["file.ts:FunctionA", "file.ts:FunctionB"],
        edges: [
          { source: "file.ts:FunctionA", target: "file.ts:FunctionB" },
        ],
        nodeLabels: {
          "file.ts:FunctionA": "FunctionA",
          "file.ts:FunctionB": "FunctionB",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:FunctionA",
            name: "FunctionA",
            kind: "function",
            category: "function" as const,
            line: 10,
            isExported: true,
          },
          {
            id: "file.ts:FunctionB",
            name: "FunctionB",
            kind: "function",
            category: "function" as const,
            line: 20,
            isExported: false,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:FunctionA",
        expandAll: true,
        expandedNodes: new Set(["file.ts:FunctionA"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        mode: "symbol",
        symbolData,
      });

      expect(result.nodes.length).toBeGreaterThan(0);
      const nodeA = result.nodes.find((n) =>
        n.id.includes("FunctionA"),
      );
      expect(nodeA).toBeDefined();
      expect(nodeA?.type).toBe("symbol");
    });

    it("handles external symbols (not found in symbolData.symbols)", () => {
      const data: GraphData = {
        nodes: ["file.ts:LocalFn", "external-lib:ExternalFn"],
        edges: [
          { source: "file.ts:LocalFn", target: "external-lib:ExternalFn" },
        ],
        nodeLabels: {
          "file.ts:LocalFn": "LocalFn",
          "external-lib:ExternalFn": "ExternalFn",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:LocalFn",
            name: "LocalFn",
            kind: "function",
            category: "function" as const,
            line: 5,
            isExported: true,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:LocalFn",
        expandAll: true,
        expandedNodes: new Set(["file.ts:LocalFn"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        mode: "symbol",
        symbolData,
      });

      // ExternalFn is an external symbol — should still be a node
      const externalNode = result.nodes.find((n) =>
        n.id.includes("ExternalFn"),
      );
      expect(externalNode).toBeDefined();
    });

    it("infers category: method for dotted external symbol labels", () => {
      // label "service.doThing" → contains '.' → category inferred as 'method'
      const data: GraphData = {
        nodes: ["file.ts:LocalFn", "lib:service.doThing"],
        edges: [
          { source: "file.ts:LocalFn", target: "lib:service.doThing" },
        ],
        nodeLabels: {
          "file.ts:LocalFn": "LocalFn",
          "lib:service.doThing": "service.doThing",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:LocalFn",
            name: "LocalFn",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: false,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:LocalFn",
        expandAll: true,
        expandedNodes: new Set(["file.ts:LocalFn"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        mode: "symbol",
        symbolData,
      });

      const methodNode = result.nodes.find((n) =>
        n.id.includes("service.doThing"),
      );
      expect(methodNode).toBeDefined();
    });
  });

  describe("highlightState — étape 4 highlight props", () => {
    it("marks highlighted nodes when highlightState is provided", () => {
      const data: GraphData = {
        nodes: ["file.ts:FnA", "file.ts:FnB"],
        edges: [{ source: "file.ts:FnA", target: "file.ts:FnB" }],
        nodeLabels: {
          "file.ts:FnA": "FnA",
          "file.ts:FnB": "FnB",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:FnA",
            name: "FnA",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: true,
          },
          {
            id: "file.ts:FnB",
            name: "FnB",
            kind: "function",
            category: "function" as const,
            line: 5,
            isExported: false,
          },
        ],
        dependencies: [],
      };

      const highlightState = {
        highlightedNodes: new Set(["file.ts:FnA"]),
        highlightedEdges: new Set(["file.ts:FnA->file.ts:FnB"]),
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:FnA",
        expandAll: true,
        expandedNodes: new Set(["file.ts:FnA"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        mode: "symbol",
        symbolData,
        highlightState,
      });

      const nodeA = result.nodes.find((n) => n.id === "file.ts:FnA");
      expect((nodeA?.data as any).isHighlighted).toBe(true);
      expect((nodeA?.data as any).isHighlightActive).toBe(true);

      const nodeB = result.nodes.find((n) => n.id === "file.ts:FnB");
      expect((nodeB?.data as any).isHighlighted).toBe(false);
      expect((nodeB?.data as any).isHighlightActive).toBe(true);
    });

    it("sets isHighlightActive to false when highlightState is null", () => {
      const data: GraphData = {
        nodes: ["file.ts:FnA"],
        edges: [],
        nodeLabels: { "file.ts:FnA": "FnA" },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:FnA",
            name: "FnA",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: true,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:FnA",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
        mode: "symbol",
        symbolData,
        highlightState: null,
      });

      const nodeA = result.nodes.find((n) => n.id === "file.ts:FnA");
      expect((nodeA?.data as any).isHighlightActive).toBe(false);
    });
  });

  describe("addParentNodes — parent truncation", () => {
    it("marks nodesTruncated when parents exceed MAX_RENDER_NODES", () => {
      // Build a graph where root has more parents than the limit
      const parentCount = GRAPH_LIMITS.MAX_RENDER_NODES + 10;
      const parents = Array.from(
        { length: parentCount },
        (_, i) => `parent${i}.ts`,
      );
      const data: GraphData = {
        nodes: ["root.ts", ...parents],
        edges: parents.map((p) => ({ source: p, target: "root.ts" })),
        nodeLabels: {
          "root.ts": "root.ts",
          ...Object.fromEntries(parents.map((p) => [p, p])),
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: true,
        callbacks: createMockCallbacks(),
      });

      expect(result.nodesTruncated).toBe(true);
    });
  });

  describe("buildRelationshipMaps — edge processing", () => {
    it("handles graph where a node has both incoming and outgoing edges", () => {
      const data: GraphData = {
        nodes: ["a.ts", "b.ts", "c.ts"],
        edges: [
          { source: "a.ts", target: "b.ts" },
          { source: "b.ts", target: "c.ts" },
        ],
        nodeLabels: { "a.ts": "a.ts", "b.ts": "b.ts", "c.ts": "c.ts" },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "b.ts",
        expandAll: true,
        expandedNodes: new Set(["a.ts", "b.ts"]),
        showParents: true,
        callbacks: createMockCallbacks(),
      });

      // b.ts is root, should have both a.ts (parent) and c.ts (child) visible
      expect(result.nodes.some((n) => n.id === "a.ts")).toBe(true);
      expect(result.nodes.some((n) => n.id === "c.ts")).toBe(true);
    });
  });

  describe("large graph cycle detection", () => {
    it("detects cycles above the former 3,000-edge threshold", () => {
      // A deep cycle must remain detectable even when most nodes are not rendered.
      const edgeCount = 3001;
      const nodes = Array.from({ length: edgeCount + 1 }, (_, i) => `n${i}.ts`);
      const edges = Array.from({ length: edgeCount }, (_, i) => ({
        source: `n${i}.ts`,
        target: `n${i + 1}.ts`,
      }));

      edges.push({ source: nodes[nodes.length - 1], target: nodes[0] });
      const data: GraphData = {
        nodes,
        edges,
        nodeLabels: Object.fromEntries(nodes.map((n) => [n, n])),
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "n0.ts",
        expandAll: true,
        expandedNodes: new Set(nodes),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      expect(result.cycles.size).toBe(nodes.length);
    });
  });

  it("counts collapsed cycle nodes but does not label a one-way bridge as cyclic", () => {
    const data: GraphData = {
      nodes: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      edges: [
        { source: 'a.ts', target: 'b.ts' }, { source: 'b.ts', target: 'a.ts' },
        { source: 'b.ts', target: 'c.ts' },
        { source: 'c.ts', target: 'd.ts' }, { source: 'd.ts', target: 'c.ts' },
      ],
    };
    const params = { data, currentFilePath: 'a.ts', expandAll: false, expandedNodes: new Set<string>(), showParents: false, callbacks: createMockCallbacks() };
    const collapsed = buildReactFlowGraph(params);
    expect(collapsed.cycles.size).toBe(4);
    expect(collapsed.nodes.map(n => n.id)).toEqual(['a.ts', 'b.ts']);
    const expanded = buildReactFlowGraph({ ...params, expandedNodes: new Set(data.nodes) });
    expect(expanded.edges.find(e => e.id === 'b.ts->c.ts')?.label).toBeUndefined();
    expect(expanded.edges.find(e => e.id === 'c.ts->d.ts')?.label).toBe('cycle');
    const filtered = buildReactFlowGraph({ ...params, unusedDependencyMode: 'hide', unusedEdges: ['b.ts->a.ts'], filterUnused: true });
    expect(filtered.cycles).toEqual(new Set(['c.ts', 'd.ts']));
  });

  it("normalizes Windows paths before detecting cycles and styling nodes", () => {
    const result = buildReactFlowGraph({
      data: { nodes: ['C:/src/a.ts', 'C:/src/b.ts'], edges: [
        { source: 'C:\\src\\a.ts', target: 'C:/src/b.ts' },
        { source: 'C:\\src\\b.ts', target: 'C:/src/a.ts' },
      ] },
      currentFilePath: 'C:/src/a.ts', expandAll: false, expandedNodes: new Set(), showParents: false, callbacks: createMockCallbacks(),
    });
    expect(result.cycles).toEqual(new Set(['c:/src/a.ts', 'c:/src/b.ts']));
    expect(result.edges.every(e => e.label === 'cycle')).toBe(true);
    expect(result.nodes.every(n => 'isInCycle' in n.data && n.data.isInCycle)).toBe(true);
  });

  describe("nodeLabels fallback — path.pop()", () => {
    it("falls back to the last path segment when nodeLabels is undefined", () => {
      const data: GraphData = {
        nodes: ["src/utils/helper.ts"],
        edges: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "src/utils/helper.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const node = result.nodes[0];
      expect(node?.data.label).toBe("helper.ts");
    });
  });

  describe("communityId propagation", () => {
    it("passes communityId from nodeMetadata to FileNodeData", () => {
      const data = createBasicGraphData();
      data.nodeMetadata = { "root.ts": { hubScore: 0.5, communityId: 3 } };
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });
      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect((rootNode?.data as any).communityId).toBe(3);
    });

    it("passes undefined communityId when not in nodeMetadata", () => {
      const data = createBasicGraphData();
      data.nodeMetadata = { "root.ts": { hubScore: 0.5 } };
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });
      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect((rootNode?.data as any).communityId).toBeUndefined();
    });

    it("passes undefined communityId when nodeMetadata absent", () => {
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks: createMockCallbacks(),
      });
      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect((rootNode?.data as any).communityId).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Callback invocation — covers the inline arrow functions in createNodeData
  // These are created but never called unless we explicitly invoke them.
  // ---------------------------------------------------------------------------

  describe("file mode node callbacks", () => {
    it("onFindReferences callback calls the underlying callbacks.onFindReferences", () => {
      const callbacks = createMockCallbacks();
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks,
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      (rootNode?.data as any).onFindReferences?.();
      expect(callbacks.onFindReferences).toHaveBeenCalledWith("root.ts");
    });

    it("onToggleParents callback calls the underlying callbacks.onToggleParents", () => {
      const callbacks = createMockCallbacks();
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks,
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      (rootNode?.data as any).onToggleParents?.();
      expect(callbacks.onToggleParents).toHaveBeenCalledWith("root.ts");
    });

    it("onNodeClick (file mode) callback calls callbacks.onNodeClick", () => {
      const callbacks = createMockCallbacks();
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks,
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      (rootNode?.data as any).onNodeClick?.();
      expect(callbacks.onNodeClick).toHaveBeenCalledWith("root.ts");
    });

    it("onDrillDown (file mode) callback calls callbacks.onDrillDown", () => {
      const callbacks = createMockCallbacks();
      const data = createBasicGraphData();
      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks,
      });

      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      (rootNode?.data as any).onDrillDown?.();
      expect(callbacks.onDrillDown).toHaveBeenCalledWith("root.ts");
    });
  });

  describe("symbol mode external node callbacks", () => {
    it("onNodeClick on external symbol calls callbacks.onNodeClick with filePath", () => {
      const callbacks = createMockCallbacks();
      const data: GraphData = {
        nodes: ["file.ts:LocalFn", "external-lib:ExternalFn"],
        edges: [{ source: "file.ts:LocalFn", target: "external-lib:ExternalFn" }],
        nodeLabels: {
          "file.ts:LocalFn": "LocalFn",
          "external-lib:ExternalFn": "ExternalFn",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:LocalFn",
            name: "LocalFn",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: true,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:LocalFn",
        expandAll: true,
        expandedNodes: new Set(["file.ts:LocalFn"]),
        showParents: false,
        callbacks,
        mode: "symbol",
        symbolData,
      });

      const externalNode = result.nodes.find((n) => n.id.includes("ExternalFn"));
      (externalNode?.data as any).onNodeClick?.();
      expect(callbacks.onNodeClick).toHaveBeenCalledWith("external-lib", 0);
    });

    it("onDrillDown on external symbol calls callbacks.onDrillDown with path", () => {
      const callbacks = createMockCallbacks();
      const data: GraphData = {
        nodes: ["file.ts:LocalFn", "external-lib:ExternalFn"],
        edges: [{ source: "file.ts:LocalFn", target: "external-lib:ExternalFn" }],
        nodeLabels: {
          "file.ts:LocalFn": "LocalFn",
          "external-lib:ExternalFn": "ExternalFn",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:LocalFn",
            name: "LocalFn",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: true,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:LocalFn",
        expandAll: true,
        expandedNodes: new Set(["file.ts:LocalFn"]),
        showParents: false,
        callbacks,
        mode: "symbol",
        symbolData,
      });

      const externalNode = result.nodes.find((n) => n.id.includes("ExternalFn"));
      (externalNode?.data as any).onDrillDown?.();
      expect(callbacks.onDrillDown).toHaveBeenCalledWith("external-lib:ExternalFn");
    });

    it("onToggle on external symbol calls callbacks.onToggle with path", () => {
      const callbacks = createMockCallbacks();
      const data: GraphData = {
        nodes: ["file.ts:LocalFn", "external-lib:ExternalFn"],
        edges: [{ source: "file.ts:LocalFn", target: "external-lib:ExternalFn" }],
        nodeLabels: {
          "file.ts:LocalFn": "LocalFn",
          "external-lib:ExternalFn": "ExternalFn",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:LocalFn",
            name: "LocalFn",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: true,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:LocalFn",
        expandAll: true,
        expandedNodes: new Set(["file.ts:LocalFn"]),
        showParents: false,
        callbacks,
        mode: "symbol",
        symbolData,
      });

      const externalNode = result.nodes.find((n) => n.id.includes("ExternalFn"));
      (externalNode?.data as any).onToggle?.();
      expect(callbacks.onToggle).toHaveBeenCalledWith("external-lib:ExternalFn");
    });

    it("infers class category for uppercase external symbol", () => {
      const data: GraphData = {
        nodes: ["file.ts:LocalFn", "lib:MyClass"],
        edges: [{ source: "file.ts:LocalFn", target: "lib:MyClass" }],
        nodeLabels: {
          "file.ts:LocalFn": "LocalFn",
          "lib:MyClass": "MyClass",
        },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:LocalFn",
            name: "LocalFn",
            kind: "function",
            category: "function" as const,
            line: 1,
            isExported: false,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:LocalFn",
        expandAll: true,
        expandedNodes: new Set(["file.ts:LocalFn"]),
        showParents: false,
        callbacks: createMockCallbacks(),
        mode: "symbol",
        symbolData,
      });

      const classNode = result.nodes.find((n) => n.id.includes("MyClass"));
      expect(classNode).toBeDefined();
      // category should be 'class' (label starts with uppercase)
      expect((classNode?.data as any).category).toBe("class");
    });
  });

  describe("symbol mode known node callbacks", () => {
    it("onNodeClick on known symbol calls callbacks.onNodeClick with symbol.id and line", () => {
      const callbacks = createMockCallbacks();
      const data: GraphData = {
        nodes: ["file.ts:FnA"],
        edges: [],
        nodeLabels: { "file.ts:FnA": "FnA" },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:FnA",
            name: "FnA",
            kind: "function",
            category: "function" as const,
            line: 42,
            isExported: true,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:FnA",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks,
        mode: "symbol",
        symbolData,
      });

      const node = result.nodes.find((n) => n.id === "file.ts:FnA");
      (node?.data as any).onNodeClick?.();
      expect(callbacks.onNodeClick).toHaveBeenCalledWith("file.ts:FnA", 42);
    });

    it("onDrillDown on known symbol calls callbacks.onDrillDown", () => {
      const callbacks = createMockCallbacks();
      const data: GraphData = {
        nodes: ["file.ts:FnA"],
        edges: [],
        nodeLabels: { "file.ts:FnA": "FnA" },
      };

      const symbolData = {
        symbols: [
          {
            id: "file.ts:FnA",
            name: "FnA",
            kind: "function",
            category: "function" as const,
            line: 5,
            isExported: false,
          },
        ],
        dependencies: [],
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "file.ts:FnA",
        expandAll: false,
        expandedNodes: new Set(),
        showParents: false,
        callbacks,
        mode: "symbol",
        symbolData,
      });

      const node = result.nodes.find((n) => n.id === "file.ts:FnA");
      (node?.data as any).onDrillDown?.();
      expect(callbacks.onDrillDown).toHaveBeenCalledWith("file.ts:FnA");
    });
  });

  describe("F2: hubScore from nodeMetadata (ADR-F2-01)", () => {
    // AC3: nodeMetadata[path].hubScore = 0.42 → FileNodeData.hubScore = 42
    it("AC3: reads hubScore from nodeMetadata and converts [0-1] to [0-100]", () => {
      const data: GraphData = {
        nodes: ["root.ts", "hub.ts"],
        edges: [{ source: "root.ts", target: "hub.ts" }],
        nodeLabels: { "root.ts": "root.ts", "hub.ts": "hub.ts" },
        nodeMetadata: {
          "root.ts": { hubScore: 1.0 },
          "hub.ts": { hubScore: 0.42 },
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const hubNode = result.nodes.find((n) => n.id === "hub.ts");
      expect((hubNode?.data as any).hubScore).toBe(42);
      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect((rootNode?.data as any).hubScore).toBe(100);
    });

    // AC3 rounding: Math.round(0.425 * 100) = 43
    it("AC3: rounds hubScore correctly (0.425 → 43, 0.005 → 1)", () => {
      const data: GraphData = {
        nodes: ["root.ts", "a.ts", "b.ts"],
        edges: [
          { source: "root.ts", target: "a.ts" },
          { source: "root.ts", target: "b.ts" },
        ],
        nodeMetadata: {
          "root.ts": { hubScore: 1.0 },
          "a.ts": { hubScore: 0.425 },
          "b.ts": { hubScore: 0.005 },
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const aNode = result.nodes.find((n) => n.id === "a.ts");
      expect((aNode?.data as any).hubScore).toBe(43);
      const bNode = result.nodes.find((n) => n.id === "b.ts");
      expect((bNode?.data as any).hubScore).toBe(1);
    });

    // AC4: without nodeMetadata → fallback computeHubScores → same result as F1
    it("AC4: falls back to computeHubScores when nodeMetadata is absent", () => {
      const parentCounts = { "root.ts": 0, "hub.ts": 5 };
      const data: GraphData = {
        nodes: ["root.ts", "hub.ts"],
        edges: [{ source: "root.ts", target: "hub.ts" }],
        parentCounts,
        // no nodeMetadata
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // hub.ts has 5 parents, root.ts has 0 → hub.ts should get score 100, root.ts 0
      const hubNode = result.nodes.find((n) => n.id === "hub.ts");
      expect((hubNode?.data as any).hubScore).toBe(100);
      const rootNode = result.nodes.find((n) => n.id === "root.ts");
      expect((rootNode?.data as any).hubScore).toBe(0);
    });

    // AC4: nodeMetadata present but hubScore undefined on a node → falls back to 0
    it("AC4: nodeMetadata present but entry missing hubScore → returns 0", () => {
      const data: GraphData = {
        nodes: ["root.ts", "other.ts"],
        edges: [{ source: "root.ts", target: "other.ts" }],
        nodeMetadata: {
          "root.ts": { hubScore: 0.8 },
          // other.ts has no hubScore defined
          "other.ts": {},
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const otherNode = result.nodes.find((n) => n.id === "other.ts");
      expect((otherNode?.data as any).hubScore).toBe(0);
    });

    // AC7: lookup uses normalizePath — node not found in nodeMetadata due to no key → returns 0
    it("AC7: nodeMetadata lookup uses normalizePath — absent key returns 0 not undefined", () => {
      const data: GraphData = {
        nodes: ["src/root.ts", "src/hub.ts"],
        edges: [{ source: "src/root.ts", target: "src/hub.ts" }],
        nodeMetadata: {
          "src/root.ts": { hubScore: 1.0 },
          "src/hub.ts": { hubScore: 0.77 },
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "src/root.ts",
        expandAll: true,
        expandedNodes: new Set(["src/root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      // hub.ts score must be correctly read
      const hubNode = result.nodes.find((n) => n.id === "src/hub.ts");
      expect((hubNode?.data as any).hubScore).toBe(77);
    });

    // AC7: normalizePath applied — node absent from nodeMetadata returns 0 (not undefined)
    it("AC7: nodeMetadata absent for a node → hubScore is 0, not undefined", () => {
      const data: GraphData = {
        nodes: ["root.ts", "orphan.ts"],
        edges: [{ source: "root.ts", target: "orphan.ts" }],
        nodeMetadata: {
          "root.ts": { hubScore: 0.5 },
          // orphan.ts not in nodeMetadata at all
        },
      };

      const result = buildReactFlowGraph({
        data,
        currentFilePath: "root.ts",
        expandAll: true,
        expandedNodes: new Set(["root.ts"]),
        showParents: false,
        callbacks: createMockCallbacks(),
      });

      const orphanNode = result.nodes.find((n) => n.id === "orphan.ts");
      expect((orphanNode?.data as any).hubScore).toBe(0);
    });
  });

  describe("unexpanded nodes (#958)", () => {
    const build = (unexpandedNodes: string[] | undefined, expandedNodes = new Set(["/w/App.csproj"]), callbacks = createMockCallbacks()) => buildReactFlowGraph({
      data: { nodes: ["/w/App.csproj", "/w/Program.cs", "/w/Empty.cs"], edges: [{ source: "/w/App.csproj", target: "/w/Program.cs" }, { source: "/w/App.csproj", target: "/w/Empty.cs" }], unexpandedNodes },
      currentFilePath: "/w/App.csproj",
      expandAll: false,
      expandedNodes,
      showParents: false,
      callbacks,
    });
    const dataOf = (result: ReturnType<typeof build>, id: string) => result.nodes.find((node) => node.id === id)!.data as { hasChildren: boolean; isExpanded: boolean; isUnexpanded?: boolean; onExpandRequest: () => void };

    it("gives a leaf listed as unexpanded an expand control that requests its dependencies", () => {
      const callbacks = createMockCallbacks();
      const program = dataOf(build(["/w/Program.cs"], undefined, callbacks), "/w/Program.cs");
      expect(program).toMatchObject({ hasChildren: true, isExpanded: false, isUnexpanded: true });
      expect(dataOf(build(["/w/Program.cs"]), "/w/Empty.cs")).toMatchObject({ isUnexpanded: false });
      program.onExpandRequest();
      expect(callbacks.onExpandRequest).toHaveBeenCalledWith("/w/Program.cs");
    });

    it("gives a leaf analysed with no dependency no control", () => {
      expect(dataOf(build(["/w/Program.cs"]), "/w/Empty.cs").hasChildren).toBe(false);
      expect(dataOf(build(undefined), "/w/Program.cs").hasChildren).toBe(false);
    });

    it("offers Expand, never Collapse, on an unexpanded node already in the expanded set", () => {
      const program = dataOf(build(["/w/Program.cs"], new Set(["/w/App.csproj", "/w/Program.cs"])), "/w/Program.cs");
      expect(program).toMatchObject({ hasChildren: true, isExpanded: false });
    });
  });
});
