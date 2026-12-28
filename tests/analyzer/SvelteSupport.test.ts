import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { PathResolver } from '../../src/analyzer/utils/PathResolver';
import { normalizePath } from '../../src/analyzer/types';
import * as fs from 'node:fs/promises';
import { Parser } from '@/analyzer/Parser';
import { analyzeSvelteMarkup } from '@/analyzer/sfc/svelteMarkup';
import { SymbolAnalyzer } from '@/analyzer/SymbolAnalyzer';

// Mock fs
vi.mock('node:fs/promises');

const rootDir = path.resolve(process.cwd(), 'temp-test-root');
const np = (p: string) => normalizePath(p);

describe('PathResolver - Svelte Support', () => {
    let resolver: PathResolver;

    beforeEach(() => {
        vi.clearAllMocks();
        resolver = new PathResolver();
    });

    it('should resolve .svelte extension explicitly', async () => {
        // Mock file existence
        vi.mocked(fs.stat).mockResolvedValue({ isFile: () => true } as any);

        const mainFile = path.join(rootDir, 'src', 'main.ts');
        const expectedPath = path.join(rootDir, 'src', 'components', 'Button.svelte');
        const result = await resolver.resolve(mainFile, './components/Button.svelte');
        
        expect(np(result!)).toBe(np(expectedPath));
    });

    it('should resolve .svelte extension implicitly', async () => {
        // Mock file existence logic
        vi.mocked(fs.stat).mockImplementation(async (filePath) => {
            if (np(filePath.toString()).endsWith('Button.svelte')) {
                return { isFile: () => true } as any; // File exists
            }
            throw new Error('File not found');
        });

        const mainFile = path.join(rootDir, 'src', 'main.ts');
        const expectedPath = path.join(rootDir, 'src', 'components', 'Button.svelte');
        const result = await resolver.resolve(mainFile, './components/Button');
        
        expect(np(result!)).toBe(np(expectedPath));
    });
});

// The SFC helper is shared with Vue (#644): Svelte keeps its block regex, gains the original positions.
describe('Svelte SFC analysis (regression)', () => {
    // Call graph positions: tests/analyzer/sfc/vueSfcPositions.test.ts (this file mocks node:fs/promises).
    const svelte = [
        '<script context="module" lang="ts">',
        '  export const prerender = true;',
        '</script>',
        '',
        '<h1>{title}</h1>',
        '',
        '<script lang="ts">',
        "  import { format } from './format';",
        '  export let title: string;',
        '  function shout(): string {',
        '    return format(title);',
        '  }',
        '</script>',
        '',
        '{#if title}<p>{shout()}</p>{/if}',
    ].join('\n');

    it('reports import lines of the .svelte file, CRLF included', () => {
        expect(new Parser().parse(svelte, '/w/Page.svelte').map((i) => [i.module, i.line])).toEqual([['./format', 8]]);
        expect(new Parser().parse(svelte.replaceAll('\n', '\r\n'), '/w/Page.svelte').map((i) => i.line)).toEqual([8]);
    });

    it('lists script symbols of both blocks at their .svelte lines', () => {
        const { symbols } = new SymbolAnalyzer().analyzeFileContent('/w/Page.svelte', svelte);
        expect(symbols.map((s) => [s.name, s.line, s.isExported])).toEqual([['prerender', 2, true], ['title', 9, true], ['shout', 10, false]]);
    });
});

// #1022: `review-pr` counts a file as a consumer of an export only when the symbol graph shows a use.
describe('Svelte markup uses', () => {
    const uses = (markup: string, eol = '\n') => {
        const content = ['<script lang="ts">', "  import { fmt } from './lib';", '</script>', markup].join('\n').replaceAll('\n', eol);
        return new SymbolAnalyzer().analyzeFileContent('/w/U.svelte', content).dependencies
            .filter((d) => d.targetSymbolId.endsWith(':fmt')).map((d) => d.line);
    };

    it.each([
        ['call', '<p>{fmt("a")}</p>'],
        ['attribute', '<p title="x {fmt(1)}">a</p>'],
        ['shorthand and handler', '<p on:click={fmt}>a</p>'],
        ['spread', '<p {...fmt}>a</p>'],
        ['block', '{#if fmt(1)}a{/if}'],
        ['html tag', '{@html fmt("a")}'],
        ['store', '<p>{$fmt}</p>'],
        ['use', '<p use:fmt>a</p>'],
        ['use with argument', '<p use:fmt={{ a: 1 }}>a</p>'],
        ['use of a member', '<p use:fmt.tip>a</p>'],
        ['transition', '<p transition:fmt>a</p>'],
        ['in', '<p in:fmt>a</p>'],
        ['out', '<p out:fmt|local>a</p>'],
        ['animate', '<p animate:fmt>a</p>'],
        ['class shorthand', '<p class:fmt>a</p>'],
        ['style shorthand', '<p style:fmt|important>a</p>'],
        ['regex with a quote after an arrow', `<p>{xs.map(x => /"/.test(x) ? fmt(1) : "")}</p>`],
        ['style tag in an expression', '{@html `<style>${fmt(1)}</style>`}'],
        ['unclosed tag in a string before', "{@html '<style>'}{fmt(1)}"],
        ['content of a component named Style', '<Style>{fmt(1)}</Style>'],
        ['after a style block', '<style>p{a:1}</style ><p>{fmt(1)}</p>'],
        ['member component', '<fmt.Card />'],
        ['apostrophe in text before', "<p>don't {fmt(1)}</p>"],
        ['brace in a string before', '<p>{"}" + fmt(1)}</p>'],
        ['template literal', "<p>{`don't // ${fmt(1)}`}</p>"],
        ['regex literal with a quote', String.raw`<p>{s.replace(/'/g, "") + fmt('a')}</p>`],
        ['comment with an apostrophe', "<p>{/* don't */ fmt('a')}</p>"],
    ])('counts a use: %s', (_name, markup) => {
        expect(uses(markup)).toEqual([4]);
        expect(uses(`\n${markup}`, '\r\n')).toEqual([5]);
    });

    it.each([
        ['no markup', ''],
        ['plain text', '<p>fmt</p>'],
        ['attribute text', '<p class="fmt">a</p>'],
        ['string', '<p>{t("fmt")}</p>'],
        ['member', '<p>{x.fmt} {x?.fmt()}</p>'],
        ['class directive with a value', '<p class:fmt={x}>a</p>'],
        ['longer name', '<p>{fmtAll(1)}</p>'],
        ['html comment', '<!-- {fmt(1)} -->'],
        ['style', '<style>p{fmt:1}</style>'],
        ['text after an expression', '<p>{x} fmt</p>'],
        ['unclosed expression elsewhere', '<p>{x'],
    ])('counts no use: %s', (_name, markup) => {
        expect(uses(markup)).toEqual([]);
    });

    it.each([
        ['expression', "{ns.fmt('a')}"],
        ['optional', "{ns?.fmt('a')}"],
        ['directive', '<p use:ns.fmt>a</p>'],
        ['component', '<ns.fmt />'],
    ])('names the export used through a namespace import: %s', (_name, markup) => {
        const content = `<script>\nimport * as ns from './lib';\n</script>\n${markup}`;
        const { dependencies } = new SymbolAnalyzer().analyzeFileContent('/w/U.svelte', content);
        expect(dependencies.map((d) => [d.targetSymbolId.split(':').at(-1), d.line])).toEqual([['fmt', 4]]);
    });

    it.each(['<!--', '<script', '<style>', "'\\"])('reads a file of unclosed %s in linear time', (open) => {
        const start = performance.now();
        expect(analyzeSvelteMarkup(`{${open.repeat(100_000)}`, new Set(['fmt']))).toEqual([]);
        expect(performance.now() - start).toBeLessThan(5_000);
    });
});
