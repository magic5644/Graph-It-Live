import type { Framework } from './graph-types';

// Extensions by language for type-safe language detection
export const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
export const JAVASCRIPT_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'] as const;
export const PYTHON_EXTENSIONS = ['.py', '.pyi'] as const;
export const RUST_EXTENSIONS = ['.rs'] as const;
export const VUE_EXTENSIONS = ['.vue'] as const;
export const SVELTE_EXTENSIONS = ['.svelte'] as const;
export const GRAPHQL_EXTENSIONS = ['.gql', '.graphql'] as const;
export const TOML_EXTENSIONS = ['.toml'] as const;
export const CSHARP_EXTENSIONS = ['.cs', '.csproj'] as const;
export const GO_EXTENSIONS = ['.go'] as const;
export const JAVA_EXTENSIONS = ['.java'] as const;

// Derived: All supported file extensions (deduced from language-specific constants)
export const SUPPORTED_FILE_EXTENSIONS = [
    ...TYPESCRIPT_EXTENSIONS,
    ...JAVASCRIPT_EXTENSIONS,
    ...VUE_EXTENSIONS,
    ...SVELTE_EXTENSIONS,
    ...GRAPHQL_EXTENSIONS,
    ...PYTHON_EXTENSIONS,
    ...RUST_EXTENSIONS,
    ...TOML_EXTENSIONS,
    ...CSHARP_EXTENSIONS,
    ...GO_EXTENSIONS,
    ...JAVA_EXTENSIONS,
];

// Derived: Extensions supported for AST symbol analysis (TypeScript, JavaScript, Vue/Svelte script blocks, Python, Rust)
export const SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS = [
    ...TYPESCRIPT_EXTENSIONS,
    ...JAVASCRIPT_EXTENSIONS,
    ...VUE_EXTENSIONS,
    ...SVELTE_EXTENSIONS,
    ...PYTHON_EXTENSIONS,
    ...RUST_EXTENSIONS,
    // The literal, never `...CSHARP_EXTENSIONS`: a `.csproj` has no symbols.
    '.cs',
];

// Extensions whose unused exports the dead-code scan reports: symbol analysis, plus the languages read by name (ADR-699)
export const DEAD_CODE_EXTENSIONS = [
    ...SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS,
    ...GO_EXTENSIONS,
    ...JAVA_EXTENSIONS,
];

// Unified regex for source files we analyze across extension/webview/mcp
// One list for the analyzer, the webview tip and package.json's editor-title menu (checked by a test).
export const SUPPORTED_SOURCE_EXTENSIONS = [
    'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'gql', 'graphql',
    'py', 'pyi', 'rs', 'cs', 'csproj', 'go', 'java',
] as const;
export const SUPPORTED_SOURCE_FILE_REGEX = new RegExp(String.raw`\.(${SUPPORTED_SOURCE_EXTENSIONS.join('|')})$`);

// .NET solution and project-family files (#958): indexed and viewable, never code (no symbols, no call graph, no architecture node).
export const DOTNET_PROJECT_FILE_EXTENSIONS = ['.sln', '.slnx', '.props', '.targets', '.projitems', '.shproj'] as const;
/** What the index walks: code plus the project-family files; code consumers keep `SUPPORTED_FILE_EXTENSIONS`. */
export const INDEXED_FILE_EXTENSIONS = [...SUPPORTED_FILE_EXTENSIONS, ...DOTNET_PROJECT_FILE_EXTENSIONS] as const;
/** Files a file graph can be opened on; `SUPPORTED_SOURCE_FILE_REGEX` stays code-only (the review gate reads it). */
export const VIEWABLE_SOURCE_EXTENSIONS = [...SUPPORTED_SOURCE_EXTENSIONS, 'sln', 'slnx', 'props', 'targets', 'projitems', 'shproj'] as const;
export const VIEWABLE_SOURCE_FILE_REGEX = new RegExp(String.raw`\.(${VIEWABLE_SOURCE_EXTENSIONS.join('|')})$`);
const PROJECT_FAMILY_FILE = /\.(?:csproj|sln|slnx|props|targets|projitems|shproj)$/i;
/** A `.csproj` or one of the six project-family extensions, any case. */
export const isProjectFamilyFile = (file: string): boolean => PROJECT_FAMILY_FILE.test(file);
/** Forward `contains` links one file returns; the rest is counted in a note. */
export const MAX_PROJECT_LINKS_SHOWN = 1000;
/** `contains` links of one project above which the file graph groups compiled files by folder (#960). */
export const CONTAINS_GROUP_THRESHOLD = 30;
/** Folder depth past which deeper folders merge into their ancestor group: bounds the grouping work (#960). */
export const CONTAINS_GROUP_MAX_DEPTH = 8;
/** Groups shown per level; the smallest folders past it merge into one "Other folders" group, never dropped (#960). */
export const MAX_GROUPS_PER_PROJECT = 100;
/** The List and Symbol views refuse a .NET project file; `name` is already escaped by the caller (#960). */
export const PROJECT_FILE_VIEW_TEXT = (name: string): string =>
  `Graph-It-Live: the List View and Symbol View list the symbols of source files. ${name} is a project file: the File View shows its project links.`;
/** Expansion progress message when expanding a node drew no new node and no new edge (#958). */
export const NO_DEPENDENCIES_FOUND = 'No dependencies found';
/** Nodes one crawl adds through project links. */
export const MAX_PROJECT_CRAWL_NODES = 5000;

export const IGNORED_DIRECTORIES = [
    'node_modules',
    '.git',
    'dist',
    'build',
    'out',
    'coverage',
    '.next',
    '.nuxt',
    '__pycache__',
    '.venv',
    'venv',
    'target',
];


// `html`: an external Vue `<template src>`, acted on only when the index knows a `.vue` reading it.
export const WATCH_GLOB = "**/*.{ts,tsx,js,jsx,mjs,cjs,vue,svelte,gql,graphql,py,pyi,rs,toml,cs,csproj,sln,slnx,props,targets,projitems,shproj,go,java,html}";
/** graphit.architecture.json and its baseline (architectureRules.ts); the view reads them at the root only, so a nested match changes nothing. */
export const ARCHITECTURE_RULES_GLOB = "**/graphit.architecture{,.baseline}.json";
/**
 * Files PathResolver reads: tsconfig `paths` / `baseUrl` (and their `extends` targets), package.json `imports`,
 * `aliases`, `name` / `source` / `main` / `module` and `file:` dependencies (PathResolver.readResolverInputs()); not `exports`.
 * Matches every JSON file: an `extends` target may be named anything and the set changes with the tsconfig, so
 * Spider.isResolverConfig() filters the events (#431). RESOLVER_CONFIG_FILE_REGEX is the fixed-name subset.
 */
export const RESOLVER_CONFIG_GLOB = "**/*.json";
export const RESOLVER_CONFIG_FILE_REGEX = /(?:^|[\\/])(?:package|tsconfig[^\\/]*)\.json$/;

// Language-specific colors for UI visualization
// Used in webview for syntax highlighting, borders, and icons
export const LANGUAGE_COLORS: Record<string, string> = {
    // TypeScript
    typescript: '#3178c6',
    // JavaScript
    javascript: '#f7df1e',
    // Python
    python: '#3776ab',
    // Rust
    rust: '#ce422b',
    // Vue
    vue: '#41b883',
    // Svelte
    svelte: '#ff3e00',
    // GraphQL
    graphql: '#e535ab',
    // TOML (Rust config)
    toml: '#9c4221',
    // C#
    csharp: '#9b4f96',
    // Go
    go: '#00acd7',
    // Java
    java: '#f8981d',
    // Unknown/default
    unknown: '#6b6b6b',
};

const REACT_COLOR = '#087e99';
/** Framework identity stays separate from the JavaScript/TypeScript language. */
export const REACT_IDENTITY = {
    label: 'React',
    color: REACT_COLOR,
    foreground: '#ffffff',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="3" fill="${REACT_COLOR}"/><g fill="none" stroke="#ffffff" stroke-width="1.5"><ellipse cx="16" cy="16" rx="14" ry="5.5"/><ellipse cx="16" cy="16" rx="14" ry="5.5" transform="rotate(60 16 16)"/><ellipse cx="16" cy="16" rx="14" ry="5.5" transform="rotate(120 16 16)"/></g><circle cx="16" cy="16" r="2.5" fill="#ffffff"/></svg>`,
} as const;

/** Vue green with dark text: white text on it fails WCAG contrast; the Vue logo the language icon already shows. */
export const VUE_IDENTITY = {
    label: 'Vue',
    color: LANGUAGE_COLORS.vue,
    foreground: '#000000',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="m0 0H512V512H0" fill="#fff"/><path fill="#42b883" d="m64 100h148l44 77 44-77h148L256 433"/><path fill="#35495e" d="m141 100h71l44 77 44-77h71L256 300"/></svg>',
} as const;

/** Each framework's identity: label (accessible name and legend), color, text color on it, icon. */
export const FRAMEWORK_IDENTITIES: Readonly<Record<Framework, { label: string; color: string; foreground: string; svg: string }>> = {
    react: REACT_IDENTITY,
    vue: VUE_IDENTITY,
};

/** True for a framework name the graphs know, e.g. read back from the call graph database. */
export function isFramework(value: unknown): value is Framework {
    return typeof value === 'string' && Object.hasOwn(FRAMEWORK_IDENTITIES, value);
}

// File extension to color mapping for border colors in graph visualization
// Maps file extensions to their respective language colors
export const EXTENSION_COLORS: Record<string, string> = {
    '.ts': LANGUAGE_COLORS.typescript,
    '.tsx': LANGUAGE_COLORS.typescript,
    '.mts': LANGUAGE_COLORS.typescript,
    '.cts': LANGUAGE_COLORS.typescript,
    '.js': LANGUAGE_COLORS.javascript,
    '.jsx': LANGUAGE_COLORS.javascript,
    '.mjs': LANGUAGE_COLORS.javascript,
    '.cjs': LANGUAGE_COLORS.javascript,
    '.py': LANGUAGE_COLORS.python,
    '.pyi': LANGUAGE_COLORS.python,
    '.rs': LANGUAGE_COLORS.rust,
    '.vue': LANGUAGE_COLORS.vue,
    '.svelte': LANGUAGE_COLORS.svelte,
    '.gql': LANGUAGE_COLORS.graphql,
    '.graphql': LANGUAGE_COLORS.graphql,
    '.toml': LANGUAGE_COLORS.toml,
    '.cs': LANGUAGE_COLORS.csharp,
    '.csproj': LANGUAGE_COLORS.csharp,
    '.sln': LANGUAGE_COLORS.csharp,
    '.slnx': LANGUAGE_COLORS.csharp,
    '.props': LANGUAGE_COLORS.csharp,
    '.targets': LANGUAGE_COLORS.csharp,
    '.projitems': LANGUAGE_COLORS.csharp,
    '.shproj': LANGUAGE_COLORS.csharp,
    '.go': LANGUAGE_COLORS.go,
    '.java': LANGUAGE_COLORS.java,
};
