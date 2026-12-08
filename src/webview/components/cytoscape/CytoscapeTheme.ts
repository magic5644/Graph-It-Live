/**
 * CytoscapeTheme — Cytoscape.js CSS-like style objects for the call graph webview.
 *
 * Colors are derived exclusively from LANGUAGE_COLORS (no hardcoded hex values for
 * language colors). Shape and edge styles implement the SBGN-inspired subset from
 * research.md Decision 5.
 *
 * SPEC: specs/001-live-call-graph/research.md — Decision 5
 * DATA MODEL: specs/001-live-call-graph/data-model.md
 */

import cytoscape from "cytoscape";
import { FRAMEWORK_IDENTITIES, LANGUAGE_COLORS } from "../../../shared/constants";
import { ARCHITECTURE_FONT_SIZE } from "../architecture/architectureElements";
import { type ThemeKind, unitTone } from "../architecture/unitColors";

// cytoscape uses `export =` so we access types via namespace
type CyStylesheet = cytoscape.StylesheetStyle | cytoscape.StylesheetCSS;

/** Cycle highlight color — red accent aligned with ReactFlow cycle color (#ff4d4d) */
const CYCLE_COLOR = "#ff4d4d";

/**
 * Root (focal) node highlight color.
 * Chosen to be clearly distinct from all language colors — particularly Java
 * orange (#f8981d). Lime-green (hue ~84°) is not used by any supported language.
 */
const ROOT_COLOR = "#b2ff59";

/** Fallback node color when language is unrecognised */
const UNKNOWN_COLOR = LANGUAGE_COLORS.unknown ?? "#6b6b6b";

/** Compound (folder group) background opacity */
const COMPOUND_BG_OPACITY = 0.08;

// ---------------------------------------------------------------------------
// Theme-aware color palettes
// ---------------------------------------------------------------------------

interface ThemeColors {
  /** Node label text */
  nodeText: string;
  /** Text outline on nodes (helps readability against node fill) */
  nodeTextOutline: string;
  /** Parent compound label color */
  parentLabel: string;
  /** Folder compound label color */
  folderLabel: string;
  /** File compound label color */
  fileLabel: string;
  /** Compound background base color */
  compoundBg: string;
  /** Compound border color */
  compoundBorder: string;
  /** Folder compound border color */
  folderBorder: string;
  /** Selection/root border highlight */
  selectionBorder: string;
  /** Default edge color */
  edgeColor: string;
  /** Lateral edge color */
  lateralEdge: string;
}

const DARK_THEME: ThemeColors = {
  nodeText: "#ffffff",
  nodeTextOutline: UNKNOWN_COLOR,
  parentLabel: "#cccccc",
  folderLabel: "#e0e0e0",
  fileLabel: "#b0b0b0",
  compoundBg: "#ffffff",
  compoundBorder: "#888888",
  folderBorder: "#aaaaaa",
  selectionBorder: "#ffffff",
  edgeColor: "#d4d4d4",
  lateralEdge: "#aaaaaa",
};

const LIGHT_THEME: ThemeColors = {
  nodeText: "#1a1a1a",
  nodeTextOutline: "#e0e0e0",
  parentLabel: "#555555",
  folderLabel: "#333333",
  fileLabel: "#555555",
  compoundBg: "#000000",
  compoundBorder: "#999999",
  folderBorder: "#777777",
  selectionBorder: "#333333",
  edgeColor: "#666666",
  lateralEdge: "#888888",
};

// ---------------------------------------------------------------------------
// Node shape per symbol type
// ---------------------------------------------------------------------------

const SYMBOL_SHAPES: ReadonlyArray<[string, string]> = [
  ["class", "ellipse"],
  ["function", "round-rectangle"],
  ["method", "round-rectangle"],
  ["variable", "diamond"],
  ["interface", "hexagon"],
  ["type", "parallelogram"],
];

// ---------------------------------------------------------------------------
// Language entries: [langKey, fillColor]
// ---------------------------------------------------------------------------

const LANG_COLORS: ReadonlyArray<[string, string]> = [
  ["typescript", LANGUAGE_COLORS.typescript ?? UNKNOWN_COLOR],
  ["javascript", LANGUAGE_COLORS.javascript ?? UNKNOWN_COLOR],
  ["python", LANGUAGE_COLORS.python ?? UNKNOWN_COLOR],
  ["rust", LANGUAGE_COLORS.rust ?? UNKNOWN_COLOR],
  ["csharp", LANGUAGE_COLORS.csharp ?? UNKNOWN_COLOR],
  ["go", LANGUAGE_COLORS.go ?? UNKNOWN_COLOR],
  ["java", LANGUAGE_COLORS.java ?? UNKNOWN_COLOR],
  ["graphql", LANGUAGE_COLORS.graphql ?? UNKNOWN_COLOR],
];

// ---------------------------------------------------------------------------
// Stylesheet builder
// ---------------------------------------------------------------------------

/**
 * Build the full Cytoscape stylesheet for the call graph.
 *
 * @param isDark — `true` for dark/high-contrast themes, `false` for light themes.
 *                 Defaults to `true` (dark theme).
 *
 * The returned array should be passed directly to `cytoscape({ style: ... })`.
 */
export function buildCallGraphStylesheet(isDark = true): CyStylesheet[] {
  const t = isDark ? DARK_THEME : LIGHT_THEME;
  const shapeStyles = SYMBOL_SHAPES.map(([symbolType, shape]) => ({
    selector: `node[type="${symbolType}"]`,
    style: { shape },
  }));

  const langStyles = LANG_COLORS.flatMap(([lang, color]) => {
    const colorStyle = {
      selector: `node[lang="${lang}"]`,
      style: { "background-color": color, "border-color": color },
    };
    if (lang !== "javascript") {
      return [colorStyle];
    }
    return [
      colorStyle,
      {
        selector: `node[lang="${lang}"]`,
        style: { color: "#333333", "text-outline-color": color },
      },
    ];
  });

  return [
    // Base node style — use default z-ordering (auto compound depth).
    // Edges use z-index-compare:manual so they render AFTER all auto-depth
    // elements (i.e. on top of compound backgrounds).
    {
      selector: "node",
      style: {
        label: "data(name)",
        "text-valign": "center",
        "text-halign": "center",
        "font-size": "13px",
        "font-weight": "bold",
        "font-family":
          "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        color: t.nodeText,
        "text-outline-width": 2,
        "text-outline-color": isDark ? UNKNOWN_COLOR : t.nodeTextOutline,
        width: "label",
        height: "label",
        padding: "10px",
        "border-width": 2,
        "border-color": UNKNOWN_COLOR,
        "background-color": UNKNOWN_COLOR,
      },
    },
    {
      selector: `node[type="interface"], node[type="type"]`,
      style: { "background-opacity": 0.15 },
    },
    {
      selector: ":parent",
      style: {
        shape: "round-rectangle",
        "background-opacity": COMPOUND_BG_OPACITY,
        "background-color": t.compoundBg,
        "border-style": "dashed",
        "border-color": t.compoundBorder,
        "border-width": 1,
        "text-valign": "top",
        "text-halign": "center",
        "font-size": "11px",
        "font-weight": "bold",
        color: t.parentLabel,
        label: "data(label)",
        padding: "20px",
      } as Record<string, unknown>,
    },
    // Folder-level compound: prominent label with full path
    {
      selector: `node[type="compound"][compoundLevel="folder"]`,
      style: {
        "border-width": 2,
        "border-color": t.folderBorder,
        "border-style": "dashed",
        "font-size": "13px",
        "font-weight": "bold",
        "font-style": "italic",
        color: t.folderLabel,
        "text-outline-width": 0,
        "text-margin-y": -8,
        padding: "28px",
      },
    },
    // File-level compound: clear filename label
    {
      selector: `node[type="compound"][compoundLevel="file"]`,
      style: {
        "border-width": 1,
        "border-color": t.compoundBorder,
        "border-style": "solid",
        "background-opacity": 0.08,
        "font-size": "12px",
        "font-weight": "bold",
        color: t.fileLabel,
        "text-outline-width": 0,
        "text-margin-y": -4,
        padding: "18px",
      },
    },
    {
      selector: "edge",
      style: {
        width: 2,
        "line-color": t.edgeColor,
        "target-arrow-color": t.edgeColor,
        "target-arrow-shape": "triangle",
        "arrow-scale": 1.1,
        "curve-style": "bezier",
        opacity: 1,
        // Use manual z-index so compound depth doesn't push edges behind
        // parent backgrounds. Combined with orphan z-compound-depth on
        // :parent, edges always render above compound backgrounds.
        "z-index": 999,
        "z-index-compare": "manual",
      },
    },
    // Call order label on CALLS edges — shows the sequence number
    {
      selector: "edge[callOrder]",
      style: {
        label: "data(callOrder)",
        "font-size": "10px",
        "font-weight": "bold",
        "font-family":
          "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        color: isDark ? "#e0e0e0" : "#444444",
        "text-background-color": isDark ? "#1e1e1e" : "#ffffff",
        "text-background-opacity": 0.85,
        "text-background-padding": "3px",
        "text-background-shape": "roundrectangle",
        "text-margin-y": -10,
        "text-rotation": "autorotate",
      } as Record<string, unknown>,
    },
    // T037: directional edge colouring relative to root node
    {
      selector: `edge[direction="outgoing"]`,
      style: {
        "line-color": "#4fc3f7",
        "target-arrow-color": "#4fc3f7",
        width: 2.5,
      },
    },
    {
      selector: `edge[direction="incoming"]`,
      style: {
        "line-color": "#ffb74d",
        "target-arrow-color": "#ffb74d",
        width: 2.5,
      },
    },
    {
      selector: `edge[direction="lateral"]`,
      style: {
        "line-color": t.lateralEdge,
        "target-arrow-color": t.lateralEdge,
        "line-style": "dashed",
        width: 2,
      },
    },
    {
      selector: `edge[typeRelation="CALLS"]`,
      style: { "line-style": "solid", "target-arrow-shape": "triangle" },
    },
    {
      selector: `edge[typeRelation="INHERITS"]`,
      style: {
        "line-style": "solid",
        "target-arrow-shape": "triangle",
        "target-arrow-fill": "filled",
        "line-color": "#5a9cf8",
        "target-arrow-color": "#5a9cf8",
      },
    },
    {
      selector: `edge[typeRelation="IMPLEMENTS"]`,
      style: {
        "line-style": "dashed",
        "target-arrow-shape": "triangle",
        "target-arrow-fill": "open",
        "line-color": "#9b59b6",
        "target-arrow-color": "#9b59b6",
      },
    },
    {
      // A runtime reference that is not a call there: `<Card />`, `onClick={save}`.
      selector: `edge[typeRelation="REFERENCES"]`,
      style: {
        "line-style": "dashed",
        "target-arrow-shape": "triangle",
        "target-arrow-fill": "open",
        "line-color": "#26a69a",
        "target-arrow-color": "#26a69a",
      },
    },
    {
      selector: `edge[typeRelation="USES"]`,
      style: {
        "line-style": "dotted",
        "target-arrow-shape": "none",
        "line-color": "#888888",
      },
    },
    {
      selector: `edge[?isCyclic]`,
      style: {
        "line-style": "dashed",
        "line-color": CYCLE_COLOR,
        "target-arrow-color": CYCLE_COLOR,
        width: 2,
        // Cyclic overrides direction colours
        "z-index": 1000,
      },
    },
    // T036: drag cursor feedback
    {
      selector: "node[type != 'compound']",
      style: { cursor: "pointer" } as Record<string, unknown>,
    },
    {
      selector: "node:selected",
      style: {
        "border-width": 3,
        "border-color": t.selectionBorder,
        "border-style": "solid",
      },
    },
    {
      selector: "edge:selected",
      style: { width: 3 },
    },
    ...shapeStyles,
    ...langStyles,
    // Root override MUST come after langStyles — same CSS specificity,
    // so later position wins. This ensures the focal node is always
    // visually distinct regardless of its language color.
    {
      selector: "node[?isRoot]",
      style: {
        "background-color": ROOT_COLOR,
        "border-width": 4,
        "border-style": "solid",
        "border-color": t.selectionBorder,
        "font-weight": "bold",
        color: "#1a1a1a",
        "text-outline-color": ROOT_COLOR,
        "text-outline-width": 2,
        // Glow effect
        "shadow-blur": 18,
        "shadow-color": ROOT_COLOR,
        "shadow-opacity": 0.85,
        "shadow-offset-x": 0,
        "shadow-offset-y": 0,
      },
    },
    ...Object.entries(FRAMEWORK_IDENTITIES).flatMap(([framework, identity]) => [
      {
        selector: `node[framework="${framework}"]`,
        style: {
          "background-color": identity.color,
          "border-color": identity.color,
          color: identity.foreground,
          "text-outline-color": identity.color,
          "background-image": `data:image/svg+xml,${encodeURIComponent(identity.svg)}`,
          "background-width": 16,
          "background-height": 16,
          "background-position-x": 4,
          "background-position-y": 4,
          padding: "18px",
        },
      },
      {
        selector: `node[framework="${framework}"][?isRoot], node[framework="${framework}"]:selected`,
        style: { "border-color": t.selectionBorder, "border-width": 4 },
      },
    ]),
  ];
}

/** Colors read from the `--vscode-*` variables, so light, dark and high-contrast themes all apply. */
export interface ArchitectureThemeColors {
  foreground: string;
  background: string;
  border: string;
  edge: string;
  accent: string;
  /** Upward and cycle unit edges. */
  error: string;
  /** Undeclared C# project edges (#898). */
  warning: string;
  /** Behind Find matches (`--vscode-editor-findMatchHighlightBackground`), and its opacity. */
  findMatch: string;
  findMatchOpacity: number;
  /** High-contrast themes' outline (`--vscode-contrastBorder`). */
  contrastBorder: string;
}

const isHighContrast = (kind: ThemeKind) => kind === "vscode-high-contrast" || kind === "vscode-high-contrast-light";

/**
 * A unit's hue in the theme's tone: a light fill under the label, or, on high-contrast themes,
 * no fill and a 2px border outlined with the contrast border.
 */
function unitStyle(kind: ThemeKind, colors: ArchitectureThemeColors): CyStylesheet {
  const tone = (ele: cytoscape.NodeSingular) => unitTone(Number(ele.data("hue")), kind).color;
  const { opacity } = unitTone(0, kind);
  const outline = isHighContrast(kind) ? { "outline-width": 1, "outline-color": colors.contrastBorder, "outline-offset": 1 } : {};
  return {
    selector: "node[hue]",
    style: { "border-color": tone, "background-color": tone, "background-opacity": opacity, ...outline } as cytoscape.Css.Node,
  };
}

/** Stylesheet for the architecture view's group nodes and group edges, in the theme of `kind`. */
export function buildArchitectureStylesheet(colors: ArchitectureThemeColors, kind: ThemeKind = "vscode-dark"): CyStylesheet[] {
  return [
    {
      selector: "node",
      style: {
        label: "data(label)",
        "text-wrap": "wrap",
        // Box sizes come from toArchitectureElements so the wrapped label stays inside.
        "text-max-width": "data(textWidth)",
        "text-overflow-wrap": "anywhere",
        "text-valign": "center",
        "text-halign": "center",
        "font-size": ARCHITECTURE_FONT_SIZE,
        "min-zoomed-font-size": 6,
        color: colors.foreground,
        shape: "round-rectangle",
        width: "data(width)",
        height: "data(height)",
        "background-color": colors.background,
        "border-width": 2,
        "border-color": colors.accent,
      },
    },
    // A unit's colour, kept by its folder groups once entered; the light fill keeps labels readable.
    unitStyle(kind, colors),
    // A role inferred from evidence, not declared: the dash pattern tells it apart, never the colour alone.
    { selector: "node[?inferredRole]", style: { "border-style": "dashed", "border-width": 3 } },
    {
      selector: "node[?unassigned]",
      style: { "border-style": "dashed", "border-color": colors.border },
    },
    // A folder holding sub-folders: a double-click enters its level instead of expanding its files.
    { selector: "node[folder]", style: { "border-style": "double", "border-width": 4 } },
    // An expanded group: a compound around its files, titled above them.
    {
      selector: "node:parent",
      style: { "text-valign": "top", "background-opacity": 0.4, padding: "12px" },
    },
    { selector: "node[?file]", style: { "border-width": 1 } },
    { selector: "node[?more]", style: { "border-style": "dotted", "border-color": colors.border } },
    // A cycle: its units inside one dashed red block, titled with their count.
    {
      selector: "node[?cycle]",
      style: {
        "background-opacity": 0, "border-style": "dashed", "border-width": 2, "border-color": colors.error,
        "text-valign": "top", "text-halign": "center", "font-weight": "bold", padding: "12px",
      },
    },
    // Selected (click, arrow keys) or found: a focus ring that is never the unit's colour.
    // Dependents by group: the focus colour again, thicker for direct importers; the seed outlined twice.
    { selector: "node.dependent", style: { "border-width": 3, "border-style": "dashed", "border-color": colors.accent } },
    { selector: "node.dependent-direct", style: { "border-width": 6, "border-style": "solid", "border-color": colors.accent } },
    { selector: "node.dependents-seed", style: { "border-width": 6, "border-style": "double", "border-color": colors.accent } },
    { selector: "node.selected", style: { "border-width": 4, "border-style": "solid", "border-color": colors.accent } },
    {
      selector: "node.found",
      style: {
        "border-width": 4, "border-style": "solid", "border-color": colors.accent,
        "underlay-color": colors.findMatch, "underlay-opacity": colors.findMatchOpacity, "underlay-padding": 6, "underlay-shape": "round-rectangle",
      },
    },
    {
      selector: "edge",
      style: {
        width: "data(width)",
        "font-size": "10px",
        color: colors.foreground,
        "text-background-color": colors.background,
        "text-background-opacity": 1,
        "curve-style": "bezier",
        "line-color": colors.edge,
        "target-arrow-color": colors.edge,
        "target-arrow-shape": "triangle",
      },
    },
    // An ELK route (elkLayout.applyRoutes): orthogonal segments between ELK's own endpoints.
    {
      selector: "edge[?routed]",
      style: {
        "curve-style": "segments",
        "edge-distances": "endpoints",
        "source-endpoint": "data(sourceEndpoint)",
        "target-endpoint": "data(targetEndpoint)",
        "segment-weights": "data(segmentWeights)",
        "segment-distances": "data(segmentDistances)",
      },
    },
    // Count labels only on highlighted edges: on every edge they bury the central groups.
    {
      selector: "edge.highlighted",
      style: { label: "data(label)", "line-color": colors.accent, "target-arrow-color": colors.accent },
    },
    // A ProjectReference no code use backs: dotted with the word `ref` (never colour alone); a violation (dashed) or cycle (red) still wins below.
    { selector: "edge[?declared]", style: { label: "data(label)", "line-style": "dotted" } },
    // A C# project using another it does not reference: thick and solid, labelled `! N · undeclared` (never colour alone); a violation or cycle still wins below.
    { selector: "edge[?undeclared]", style: { label: "data(label)", width: 4, "line-color": colors.warning, "target-arrow-color": colors.warning } },
    // Upward and cycle edges are what an architect acts on: their count is always written.
    {
      selector: 'edge[kind = "upward"], edge[kind = "cycle"]',
      style: { label: "data(label)", "line-color": colors.error, "target-arrow-color": colors.error },
    },
    // A cycle erased at runtime, or closing only through import(): drawn apart, never as a runtime one (#745).
    {
      selector: 'edge[kind = "cycle"][cycleKind = "type-only"]',
      style: { "line-color": colors.edge, "target-arrow-color": colors.edge, "line-style": "dotted" },
    },
    {
      selector: 'edge[kind = "cycle"][cycleKind = "lazy"]',
      style: { "line-color": colors.accent, "target-arrow-color": colors.accent, "line-style": "dashed", "line-dash-pattern": [8, 4] },
    },
    // Every file pair of the edge is type-only.
    { selector: 'edge[kind = "down"][?typeOnly]', style: { "line-style": "dotted" } },
    // Breaks a declared architecture rule: red and dashed, apart from the upward and cycle edges.
    { selector: "edge[?violation]", style: { "line-color": colors.error, "target-arrow-color": colors.error, "line-style": "dashed" } },
    // A new violation of a declared rule on a unit edge names the rule in words.
    { selector: "edge[?violation][ruleLabel]", style: { label: "data(ruleLabel)" } },
    // Unrelated to the dependents: dimmed less than a hover fade, which still applies over it.
    { selector: ".dependents-dimmed", style: { opacity: 0.35 } },
    { selector: ".faded", style: { opacity: 0.15 } },
    // File edges show for the hovered or selected file only (it highlights them).
    { selector: "edge[?fileEdge]", style: { display: "none" } },
    { selector: "edge[?fileEdge].highlighted", style: { display: "element" } },
    { selector: "edge.weak", style: { display: "none" } },
    // Outside the focused group.
    { selector: ".hidden", style: { display: "none" } },
    // Units of another role than the legend's filter.
    { selector: ".filtered", style: { display: "none" } },
  ];
}
