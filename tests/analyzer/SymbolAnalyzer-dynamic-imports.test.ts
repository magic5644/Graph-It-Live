import { describe, it, expect } from 'vitest';
import { SymbolAnalyzer } from '../../src/analyzer/SymbolAnalyzer';

describe('SymbolAnalyzer - Dynamic Imports', () => {
    const analyzer = new SymbolAnalyzer();

    it('should detect dynamic import in arrow function', () => {
        const content = `
export const routes = [
    {
        path: "home",
        component: () => import("./views/Home.vue"),
    }
];
`;
        const result = analyzer.analyzeFileContent('/test/router.ts', content);
        
        // Should have the routes export
        expect(result.symbols).toHaveLength(1);
        expect(result.symbols[0].name).toBe('routes');
        
        // Should have a dependency to Home.vue
        const deps = result.dependencies.filter(d => d.targetFilePath === './views/Home.vue');
        expect(deps.length).toBeGreaterThan(0);
        expect(deps[0].isTypeOnly).toBe(false);
    });

    it('should detect multiple dynamic imports in router config', () => {
        const content = `
export const routes = [
    {
        path: "infos-about",
        name: "info-about-table",
        component: () => import("./views/about/info.vue"),
    },
    {
        path: "home",
        component: () => import("./views/Home.vue"),
    }
];
`;
        const result = analyzer.analyzeFileContent('/test/router.ts', content);
        
        // Should detect both dynamic imports
        const infoAboutDeps = result.dependencies.filter(
            d => d.targetFilePath === './views/about/info.vue'
        );
        const homeDeps = result.dependencies.filter(
            d => d.targetFilePath === './views/Home.vue'
        );
        
        expect(infoAboutDeps.length).toBeGreaterThan(0);
        expect(homeDeps.length).toBeGreaterThan(0);
    });

    it('should handle dynamic imports in nested structures', () => {
        const content = `
export const config = {
    routes: [
        {
            children: [
                {
                    component: () => import("./views/Nested.vue")
                }
            ]
        }
    ]
};
`;
        const result = analyzer.analyzeFileContent('/test/config.ts', content);
        
        const nestedDeps = result.dependencies.filter(
            d => d.targetFilePath === './views/Nested.vue'
        );
        
        expect(nestedDeps.length).toBeGreaterThan(0);
    });

    it('should handle both static and dynamic imports', () => {
        const content = `
import { Router } from 'vue-router';

export const router = new Router({
    routes: [
        {
            component: () => import("./views/Home.vue")
        }
    ]
});
`;
        const result = analyzer.analyzeFileContent('/test/router-mixed.ts', content);
        
        // Should have dependency on vue-router (static import)
        const routerDeps = result.dependencies.filter(
            d => d.targetFilePath === 'vue-router'
        );
        expect(routerDeps.length).toBeGreaterThan(0);
        
        // Should have dependency on Home.vue (dynamic import)
        const homeDeps = result.dependencies.filter(
            d => d.targetFilePath === './views/Home.vue'
        );
        expect(homeDeps.length).toBeGreaterThan(0);
    });

    it('should handle dynamic imports in functions', () => {
        const content = `
export async function loadComponent(name: string) {
    if (name === 'home') {
        return import("./views/Home.vue");
    }
    return import("./views/Fallback.vue");
}
`;
        const result = analyzer.analyzeFileContent('/test/loader.ts', content);
        
        const homeDeps = result.dependencies.filter(
            d => d.targetFilePath === './views/Home.vue'
        );
        const fallbackDeps = result.dependencies.filter(
            d => d.targetFilePath === './views/Fallback.vue'
        );
        
        expect(homeDeps.length).toBeGreaterThan(0);
        expect(fallbackDeps.length).toBeGreaterThan(0);
    });

    it('should record names destructured from await import()', () => {
        const content = `
export async function main() {
    const { run, getHelp: help } = await import("./commands.js");
    return help() + run();
}
`;
        const result = analyzer.analyzeFileContent('/test/index.ts', content);

        const targets = result.dependencies.map(d => d.targetSymbolId).sort();
        expect(targets).toEqual(['./commands.js:getHelp', './commands.js:run']);
    });

    it('should record names destructured in import().then() callbacks', () => {
        const content = `
export function lazy() {
    return import("./lazy").then(({ load }) => load());
}
export function lazyFn() {
    return import("./other").then(function ({ other }) { return other(); });
}
`;
        const result = analyzer.analyzeFileContent('/test/index.ts', content);

        const targets = result.dependencies.map(d => d.targetSymbolId).sort();
        expect(targets).toEqual(['./lazy:load', './other:other']);
    });

    it('reads a rest element or a module object used as a whole as every export (*)', () => {
        const content = `
export async function main() {
    const { run, ...rest } = await import("./a");
    const mod = await import("./b");
    return [run, rest, mod];
}
`;
        const result = analyzer.analyzeFileContent('/test/index.ts', content);

        const targets = result.dependencies.map(d => d.targetSymbolId).sort();
        expect(targets).toEqual(['./a:*', './a:run', './b:*']);
    });

    it('reads a whole-module import type as every export, and a qualified one as its name', () => {
        const content = `
export type Whole = typeof import("./m");
export type One = import("./n").Item.Sub;
`;
        const result = analyzer.analyzeFileContent('/test/index.ts', content);

        expect(result.dependencies.map(d => [d.targetSymbolId, d.isTypeOnly]).sort()).toEqual([['./m:*', true], ['./n:Item', true]]);
    });

    it('reads only the members accessed on a module object, and default when it is unused', () => {
        const content = `
export async function main() {
    const mod = await import("./b");
    const other = { mod: 1 };
    await import("./c").then((unused) => 0);
    return mod.run() + mod.stop + other.mod;
}
export async function idle() {
    const lone = await import("./d");
}
`;
        const result = analyzer.analyzeFileContent('/test/index.ts', content);

        expect(result.dependencies.map(d => d.targetSymbolId).sort()).toEqual(['./b:run', './b:stop', './c:default', './d:default']);
    });

    describe('require() with a literal path (#696)', () => {
        const targets = (content: string): string[] =>
            analyzer.analyzeFileContent('/test/user.ts', content).dependencies
                .filter((d) => d.targetFilePath === './m')
                .map((d) => d.targetSymbolId.slice('./m:'.length))
                .sort((a, b) => a.localeCompare(b));

        it('reads destructured names, renamed and rest', () => {
            expect(targets("export function f() { const { a, b: c } = require('./m'); return a + c; }")).toEqual(['a', 'b']);
            expect(targets("export function f() { const { a, ...rest } = require('./m'); return rest; }")).toEqual(['*', 'a']);
        });

        it('reads a member read on the call or on its binding', () => {
            expect(targets("export const v = require('./m').run();")).toEqual(['run']);
            expect(targets("export function f() { const m = require('./m'); return m.go(); }")).toEqual(['go']);
            expect(targets('export function f() { return require(`./m`).tpl; }')).toEqual(['tpl']);
        });

        it('counts every export when the module object escapes', () => {
            expect(targets("export const load = () => require('./m');")).toEqual(['*']);
            expect(targets("export function f() { register(require('./m')); }")).toEqual(['*']);
            expect(targets("export function f() { const m = require('./m'); return use(m); }")).toEqual(['*']);
        });

        it('ignores a side-effect require, a computed path and another function named like require', () => {
            expect(targets("export function f() { require('./m'); }")).toEqual(['default']);
            expect(targets("export function f(name: string) { return require(name); }")).toEqual([]);
            expect(targets("export function f() { return my.require('./m'); }")).toEqual([]);
        });
    });
    describe('import() whose module object leaves the call (#757)', () => {
        const targets = (content: string): string[] =>
            analyzer.analyzeFileContent('/test/user.ts', content).dependencies
                .filter((d) => d.targetFilePath === './m')
                .map((d) => d.targetSymbolId.slice('./m:'.length))
                .sort((a, b) => a.localeCompare(b));

        it('counts every export when a loader returns it, a call takes it or a variable stores it', () => {
            expect(targets('export const load = () => import("./m");')).toEqual(['*']);
            expect(targets('export const r = lazy(() => import("./m"), "AResolver", "Query", ["x"]);')).toEqual(['*']);
            expect(targets('export function f() { register(import("./m")); }')).toEqual(['*']);
            expect(targets('export function f() { return import("./m").then(register); }')).toEqual(['*']);
            expect(targets('export function f() { const pending = import("./m"); return pending; }')).toEqual(['*']);
            expect(targets('export async function f() { return await import("./m"); }')).toEqual(['*']);
            expect(targets('export async function f() { return (await import("./m")).run(); }')).toEqual(['run']);
        });

        it('reads default for a one-argument lazy, defineAsyncComponent or loadable, and a side-effect import', () => {
            expect(targets('export const A = lazy(() => import("./m"));')).toEqual(['default']);
            expect(targets('export const A = React.lazy(() => import("./m"));')).toEqual(['default']);
            expect(targets('export const A = defineAsyncComponent(() => import("./m"));')).toEqual(['default']);
            expect(targets('export const A = loadable(() => import("./m"));')).toEqual(['default']);
            expect(targets('export async function f() { await import("./m"); import("./m"); }')).toEqual(['default']);
        });
    });
});

// sec127 C6a: bounded work per binding, and the over-deep guard.
describe('SymbolAnalyzer - namespace members and nesting caps', () => {
    const analyzer = new SymbolAnalyzer();
    const required = (deps: Array<{ targetSymbolId: string }>) => deps.map((d) => d.targetSymbolId.split(':').pop()).sort((a, b) => String(a).localeCompare(String(b)));

    it('lists the members read on a namespace binding', () => {
        const { dependencies } = analyzer.analyzeFileContent('/t/a.ts', 'const m = require("./x");\nm.a(); m.b();\n');
        expect(required(dependencies.filter((d) => d.targetFilePath === './x'))).toEqual(['a', 'b']);
    });

    it('collapses to * once the list (the binding own * included) passes 256, and keeps the exact list below', () => {
        const reads = (n: number) => `const m = require("./x");\n${Array.from({ length: n }, (_, i) => `m.r${i}();`).join('\n')}\n`;
        const at = analyzer.analyzeFileContent('/t/a.ts', reads(255)).dependencies.filter((d) => d.targetFilePath === './x');
        expect(at).toHaveLength(255);
        expect(at.some((d) => d.targetSymbolId.endsWith(':*'))).toBe(false);
        const over = analyzer.analyzeFileContent('/t/a.ts', reads(256)).dependencies.filter((d) => d.targetFilePath === './x');
        expect(required(over)).toEqual(['*']);
    });

    it('records a name bound twice to one module once, with the members of the first read', () => {
        const source = 'function f() { const m = require("./a"); m.r0(); const g = () => { const m = require("./a"); m.r1(); }; }\n';
        const deps = analyzer.analyzeFileContent('/t/a.ts', source).dependencies.filter((d) => d.targetFilePath === './a');
        expect(required(deps)).toEqual(['*', 'r0', 'r1']);
        expect(new Set(deps.map((d) => d.targetSymbolId)).size).toBe(deps.length);
    });

    it('still reads a single awaited import binding', () => {
        const { dependencies } = analyzer.analyzeFileContent('/t/a.ts', 'async function f() { const m = await import("./x"); m.run(); }\n');
        expect(required(dependencies.filter((d) => d.targetFilePath === './x'))).toEqual(['run']);
    });

    const deep = (n: number) => `import { foo } from "./lib";\nexport const r = ${'foo('.repeat(n)}1${')'.repeat(n)};\n`;

    it('analyzes bracket nesting at the cap and refuses it one level past, as a limit error naming nesting', () => {
        expect(() => analyzer.analyzeFileContent('/t/a.ts', deep(256))).not.toThrow();
        expect(() => analyzer.analyzeFileContent('/t/a.ts', deep(257))).toThrow(/nested too deep \(more than 256 levels/);
        try {
            analyzer.analyzeFileContent('/t/a.ts', deep(257));
        } catch (error) {
            expect((error as { code?: string }).code).toBe('ANALYSIS_LIMIT_EXCEEDED');
        }
    });

    it('refuses nesting that is not made of brackets when it overflows the stack', () => {
        expect(() => analyzer.analyzeFileContent('/t/a.ts', `export const r = ${'!'.repeat(40_000)}a;\n`)).toThrow(/nested too deep/);
    });
});
