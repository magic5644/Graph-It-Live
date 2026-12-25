import * as path from 'node:path';
import { beforeAll, describe, it, expect, beforeEach } from 'vitest';
import {
  SignatureAnalyzer,
  SignatureInfo,
  splitLiterals,
  InterfaceMemberInfo,
} from '../../src/analyzer/SignatureAnalyzer';
import { initPythonSignatures, MAX_PYTHON_SOURCE_CHARS, PYTHON_SOURCE_LIMIT } from '@/analyzer/languages/pythonSignatureParser';
import { NOTE_PREFIX } from '@/analyzer/utils/csharpSignatures';
import { countArrayScans } from './csharpSignatureHarness';

beforeAll(() => initPythonSignatures(process.cwd()), 60_000);

describe('SignatureAnalyzer', () => {
  let analyzer: SignatureAnalyzer;

  beforeEach(() => {
    analyzer = new SignatureAnalyzer();
  });

  describe('extractSignatures', () => {
    it('should extract top-level function signatures', () => {
      const content = `
        export function greet(name: string): string {
          return 'Hello, ' + name;
        }
        
        export async function fetchData(url: string, timeout?: number): Promise<any> {
          return fetch(url);
        }
      `;

      const signatures = analyzer.extractSignatures('/test.ts', content);
      
      expect(signatures).toHaveLength(2);
      
      const greet = signatures.find(s => s.name === 'greet');
      expect(greet).toBeDefined();
      expect(greet!.kind).toBe('function');
      expect(greet!.isExported).toBe(true);
      expect(greet!.parameters).toHaveLength(1);
      expect(greet!.parameters[0].name).toBe('name');
      expect(greet!.parameters[0].type).toBe('string');
      expect(greet!.parameters[0].isOptional).toBe(false);
      expect(greet!.returnType).toBe('string');
      expect(greet!.isAsync).toBe(false);
      
      const fetchData = signatures.find(s => s.name === 'fetchData');
      expect(fetchData).toBeDefined();
      expect(fetchData!.isAsync).toBe(true);
      expect(fetchData!.parameters).toHaveLength(2);
      expect(fetchData!.parameters[1].isOptional).toBe(true);
    });

    it('should extract class method signatures', () => {
      const content = `
        export class UserService {
          private readonly cache: Map<string, any>;
          
          constructor(private db: Database) {}
          
          public async getUser(id: string): Promise<User> {
            return this.db.find(id);
          }
          
          private sanitize(input: string): string {
            return input.trim();
          }
          
          static fromConfig(config: Config): UserService {
            return new UserService(config.db);
          }
        }
      `;

      const signatures = analyzer.extractSignatures('/service.ts', content);
      
      // Constructor + 3 methods
      expect(signatures.length).toBeGreaterThanOrEqual(3);
      
      const ctor = signatures.find(s => s.name === 'UserService.constructor');
      expect(ctor).toBeDefined();
      expect(ctor!.kind).toBe('constructor');
      expect(ctor!.parameters).toHaveLength(1);
      
      const getUser = signatures.find(s => s.name === 'UserService.getUser');
      expect(getUser).toBeDefined();
      expect(getUser!.visibility).toBe('public');
      expect(getUser!.isAsync).toBe(true);
      
      const sanitize = signatures.find(s => s.name === 'UserService.sanitize');
      expect(sanitize).toBeDefined();
      // Note: visibility detection depends on ts-morph internals
      expect(sanitize!.visibility).toBeDefined();
      
      const fromConfig = signatures.find(s => s.name === 'UserService.fromConfig');
      expect(fromConfig).toBeDefined();
      expect(fromConfig!.isStatic).toBe(true);
    });

    it('should extract arrow function signatures', () => {
      const content = `
        export const add = (a: number, b: number): number => a + b;
        
        export const fetchAsync = async (url: string): Promise<Response> => {
          return fetch(url);
        };
      `;

      const signatures = analyzer.extractSignatures('/utils.ts', content);
      
      const add = signatures.find(s => s.name === 'add');
      expect(add).toBeDefined();
      expect(add!.kind).toBe('arrow');
      expect(add!.parameters).toHaveLength(2);
      
      const fetchAsync = signatures.find(s => s.name === 'fetchAsync');
      expect(fetchAsync).toBeDefined();
      expect(fetchAsync!.isAsync).toBe(true);
    });

    it('should handle parameters with default values', () => {
      const content = `
        export function format(value: string, uppercase = false): string {
          return uppercase ? value.toUpperCase() : value;
        }
      `;

      const signatures = analyzer.extractSignatures('/format.ts', content);
      
      expect(signatures).toHaveLength(1);
      const format = signatures[0];
      expect(format.parameters[1].hasDefault).toBe(true);
      expect(format.parameters[1].isOptional).toBe(true);
    });

    it('should handle rest parameters', () => {
      const content = `
        export function sum(...numbers: number[]): number {
          return numbers.reduce((a, b) => a + b, 0);
        }
      `;

      const signatures = analyzer.extractSignatures('/math.ts', content);
      
      expect(signatures).toHaveLength(1);
      expect(signatures[0].parameters[0].isRest).toBe(true);
    });
  });

  describe('extractInterfaceMembers', () => {
    it('should extract interface properties and methods', () => {
      const content = `
        export interface User {
          id: string;
          name: string;
          email?: string;
          readonly createdAt: Date;
          updateName(newName: string): void;
        }
      `;

      const interfaces = analyzer.extractInterfaceMembers('/types.ts', content);
      
      expect(interfaces.has('User')).toBe(true);
      const members = interfaces.get('User')!;
      
      const id = members.find(m => m.name === 'id');
      expect(id).toBeDefined();
      expect(id!.kind).toBe('property');
      expect(id!.type).toBe('string');
      expect(id!.isOptional).toBe(false);
      
      const email = members.find(m => m.name === 'email');
      expect(email).toBeDefined();
      expect(email!.isOptional).toBe(true);
      
      const createdAt = members.find(m => m.name === 'createdAt');
      expect(createdAt).toBeDefined();
      expect(createdAt!.isReadonly).toBe(true);
      
      const updateName = members.find(m => m.name === 'updateName');
      expect(updateName).toBeDefined();
      expect(updateName!.kind).toBe('method');
    });
  });

  describe('extractTypeAliases', () => {
    it('should extract type alias definitions', () => {
      const content = `
        export type UserId = string;
        export type Result<T, E> = { success: true; data: T } | { success: false; error: E };
      `;

      const types = analyzer.extractTypeAliases('/types.ts', content);
      
      expect(types).toHaveLength(2);
      
      const userId = types.find(t => t.name === 'UserId');
      expect(userId).toBeDefined();
      expect(userId!.type).toBe('string');
      
      const result = types.find(t => t.name === 'Result');
      expect(result).toBeDefined();
      expect(result!.typeParameters).toHaveLength(2);
    });
  });

  describe('compareSignatures', () => {
    it('should detect no changes for identical signatures', () => {
      const sig: SignatureInfo = {
        name: 'process',
        kind: 'function',
        parameters: [
          { name: 'data', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'string',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(sig, sig);
      
      expect(result.hasBreakingChanges).toBe(false);
      expect(result.breakingChanges).toHaveLength(0);
    });

    it('should detect added required parameter as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'greet',
        kind: 'function',
        parameters: [
          { name: 'name', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'string',
        isAsync: false,
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'greet',
        kind: 'function',
        parameters: [
          { name: 'name', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 },
          { name: 'formal', type: 'boolean', isOptional: false, hasDefault: false, isRest: false, position: 1 }
        ],
        returnType: 'string',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(true);
      const addedParam = result.breakingChanges.find(c => c.type === 'parameter-added-required');
      expect(addedParam).toBeDefined();
      expect(addedParam!.description).toContain('formal');
    });

    it('should not flag added optional parameter as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'greet',
        kind: 'function',
        parameters: [
          { name: 'name', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'string',
        isAsync: false,
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'greet',
        kind: 'function',
        parameters: [
          { name: 'name', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 },
          { name: 'formal', type: 'boolean', isOptional: true, hasDefault: false, isRest: false, position: 1 }
        ],
        returnType: 'string',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(false);
      expect(result.nonBreakingChanges.length).toBeGreaterThan(0);
    });

    it('should detect removed parameter as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'process',
        kind: 'function',
        parameters: [
          { name: 'input', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 },
          { name: 'options', type: 'Options', isOptional: false, hasDefault: false, isRest: false, position: 1 }
        ],
        returnType: 'void',
        isAsync: false,
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'process',
        kind: 'function',
        parameters: [
          { name: 'input', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'void',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(true);
      const removed = result.breakingChanges.find(c => c.type === 'parameter-removed');
      expect(removed).toBeDefined();
      expect(removed!.description).toContain('options');
    });

    it.each([
      ['optional', { isOptional: true, hasDefault: false, isRest: false }, 2],
      ['defaulted', { isOptional: false, hasDefault: true, isRest: false }, 2],
      ['rest', { isOptional: false, hasDefault: false, isRest: true }, 2],
      ['required', { isOptional: false, hasDefault: false, isRest: false }, undefined],
    ])('tells which calls break when a %s parameter is removed', (_label, flags, expected) => {
      const input = { name: 'input', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 };
      const sig = (parameters: SignatureInfo['parameters']): SignatureInfo => ({
        name: 'process', kind: 'function', parameters, returnType: 'void', isAsync: false, line: 1,
      });

      const result = analyzer.compareSignatures(
        sig([input, { name: 'extra', type: 'string', position: 1, ...flags }]),
        sig([input]),
      );

      const removed = result.breakingChanges.find(c => c.type === 'parameter-removed');
      expect(removed?.breaksCallsWithArgs).toBe(expected);
    });

    it('should detect parameter type change as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'setId',
        kind: 'function',
        parameters: [
          { name: 'id', type: 'string', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'void',
        isAsync: false,
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'setId',
        kind: 'function',
        parameters: [
          { name: 'id', type: 'number', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'void',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(true);
      const typeChange = result.breakingChanges.find(c => c.type === 'parameter-type-changed');
      expect(typeChange).toBeDefined();
      expect(typeChange!.oldValue).toBe('string');
      expect(typeChange!.newValue).toBe('number');
    });

    it('should detect return type change as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'getData',
        kind: 'function',
        parameters: [],
        returnType: 'string',
        isAsync: false,
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'getData',
        kind: 'function',
        parameters: [],
        returnType: 'string | null',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(true);
      const returnChange = result.breakingChanges.find(c => c.type === 'return-type-changed');
      expect(returnChange).toBeDefined();
    });

    it('treats a return annotation added to or dropped from an inferred return as non-breaking, in functions and methods (#776)', () => {
      const unannotated = 'export function level(a: string) { return { a }; }\nexport class C { m() { return 1; } }\n';
      const annotated = 'export function level(a: string): ReturnType<typeof make> { return make(a); }\nexport class C { m(): number { return 1; } }\n';
      for (const [before, after] of [[unannotated, annotated], [annotated, unannotated]]) {
        const results = analyzer.analyzeBreakingChanges('/x.ts', before, after);
        expect(results.flatMap(result => result.breakingChanges)).toEqual([]);
        expect(results.flatMap(result => result.nonBreakingChanges).filter(change => change.startsWith('Return type annotation'))).toHaveLength(2);
      }
      // Two annotations that differ still break.
      const changed = analyzer.analyzeBreakingChanges('/x.ts', annotated, annotated.replace('m(): number', 'm(): string'));
      expect(changed.flatMap(result => result.breakingChanges).map(change => change.type)).toEqual(['return-type-changed']);
    });

    it('should detect visibility reduction as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'MyClass.doSomething',
        kind: 'method',
        parameters: [],
        returnType: 'void',
        isAsync: false,
        visibility: 'public',
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'MyClass.doSomething',
        kind: 'method',
        parameters: [],
        returnType: 'void',
        isAsync: false,
        visibility: 'private',
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(true);
      const visibility = result.breakingChanges.find(c => c.type === 'visibility-reduced');
      expect(visibility).toBeDefined();
    });

    it('should detect optional to required parameter change as breaking', () => {
      const oldSig: SignatureInfo = {
        name: 'configure',
        kind: 'function',
        parameters: [
          { name: 'config', type: 'Config', isOptional: true, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'void',
        isAsync: false,
        line: 1,
      };

      const newSig: SignatureInfo = {
        name: 'configure',
        kind: 'function',
        parameters: [
          { name: 'config', type: 'Config', isOptional: false, hasDefault: false, isRest: false, position: 0 }
        ],
        returnType: 'void',
        isAsync: false,
        line: 1,
      };

      const result = analyzer.compareSignatures(oldSig, newSig);
      
      expect(result.hasBreakingChanges).toBe(true);
      const optionalChange = result.breakingChanges.find(c => c.type === 'parameter-optional-to-required');
      expect(optionalChange).toBeDefined();
    });
  });

  describe('compareInterfaces', () => {
    it('should detect removed member as breaking', () => {
      const oldMembers: InterfaceMemberInfo[] = [
        { name: 'id', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
        { name: 'name', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
      ];

      const newMembers: InterfaceMemberInfo[] = [
        { name: 'id', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
      ];

      const result = analyzer.compareInterfaces('User', oldMembers, newMembers);
      
      expect(result.hasBreakingChanges).toBe(true);
      const removed = result.breakingChanges.find(c => c.type === 'member-removed');
      expect(removed).toBeDefined();
      expect(removed!.description).toContain('name');
    });

    it('should detect member type change as breaking', () => {
      const oldMembers: InterfaceMemberInfo[] = [
        { name: 'count', kind: 'property', type: 'number', isOptional: false, isReadonly: false },
      ];

      const newMembers: InterfaceMemberInfo[] = [
        { name: 'count', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
      ];

      const result = analyzer.compareInterfaces('Stats', oldMembers, newMembers);
      
      expect(result.hasBreakingChanges).toBe(true);
      const typeChange = result.breakingChanges.find(c => c.type === 'member-type-changed');
      expect(typeChange).toBeDefined();
    });

    // #810: a member retyped to another spelling of the same literal set is not a change.
    it('compares a member whose type resolves to literals by those literals, not by its spelling', () => {
      const before = 'export const TABS = ["units", "flow"] as const;\ntype Tab = (typeof TABS)[number];\nexport interface Scope { tab: Exclude<Tab, "flow">; }\n';
      const after = 'export const TABS = ["units", "flow", "sequence"] as const;\ntype Tab = (typeof TABS)[number];\nexport type View = Extract<Tab, "flow" | "sequence">;\nexport interface Scope { tab: Exclude<Tab, View>; }\n';
      const breaking = (from: string, to: string) => analyzer.analyzeBreakingChanges('/x.ts', from, to).flatMap(result => result.breakingChanges).map(change => change.type);
      expect(breaking(before, after)).toEqual([]);
      // The literals differ: a change, both ways, even under one spelling (Tab gained "sequence"). Gaining a literal
      // keeps every value built for the member valid, so it is the union widening of #546 (#958: `Dependency.type`):
      // a warning that only exhaustive readers must act on, not a retype every consumer must act on.
      const widened = after.replace('Exclude<Tab, View>', 'Exclude<Tab, "flow">');
      expect(breaking(before, widened)).toEqual(['member-added']);
      const [same] = analyzer.analyzeBreakingChanges('/x.ts', before, widened).flatMap(result => result.breakingChanges);
      expect(same).toMatchObject({ symbolName: 'Scope.tab', severity: 'warning', oldValue: '"units"', newValue: '"sequence" | "units"' });
      expect(same.description).toBe(`Member 'Scope.tab' gained member(s) "sequence": consumers that handle every member (exhaustive switch, Record, mapped type) must handle them too`);
      // Losing a literal breaks every value built with it: a retype (and View leaves the exports).
      expect(breaking(widened, before)).toContain('member-type-changed');
      const narrowed = analyzer.analyzeBreakingChanges('/x.ts', widened, before).flatMap(result => result.breakingChanges).find(change => change.type === 'member-type-changed');
      expect(narrowed?.description).toBe(`Type of member 'tab' changed from 'Exclude<Tab, "flow"> ("sequence" | "units")' to 'Exclude<Tab, "flow"> ("units")'`);
      // A swap (one literal gone, one added) is no widening.
      const swap = (values: string) => `export interface Scope { tab: ${values}; }\n`;
      expect(breaking(swap('"a" | "b"'), swap('"a" | "c"'))).toEqual(['member-type-changed']);
      expect(breaking(swap('"a"'), swap('"a" | "b" | undefined'))).toEqual(['member-added']);
      // An imported type resolves to nothing in the analyzer's project: compared by its text, never assumed equal.
      const imported = (name: string) => `import type { ${name} } from "./tabs";\nexport interface Scope { tab: ${name}; }\n`;
      expect(breaking(imported('A'), imported('B'))).toEqual(['member-type-changed']);
    });

    it('should detect new required member as breaking', () => {
      const oldMembers: InterfaceMemberInfo[] = [
        { name: 'id', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
      ];

      const newMembers: InterfaceMemberInfo[] = [
        { name: 'id', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
        { name: 'version', kind: 'property', type: 'number', isOptional: false, isReadonly: false },
      ];

      const result = analyzer.compareInterfaces('Entity', oldMembers, newMembers);
      
      expect(result.hasBreakingChanges).toBe(true);
    });

    it('should not flag new optional member as breaking', () => {
      const oldMembers: InterfaceMemberInfo[] = [
        { name: 'id', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
      ];

      const newMembers: InterfaceMemberInfo[] = [
        { name: 'id', kind: 'property', type: 'string', isOptional: false, isReadonly: false },
        { name: 'metadata', kind: 'property', type: 'Record<string, any>', isOptional: true, isReadonly: false },
      ];

      const result = analyzer.compareInterfaces('Entity', oldMembers, newMembers);
      
      expect(result.hasBreakingChanges).toBe(false);
      expect(result.nonBreakingChanges.length).toBeGreaterThan(0);
    });
  });

  describe('analyzeBreakingChanges', () => {
    it('compares declared signatures without resolving unavailable imported types', () => {
      const oldContent = `
        import type { MissingType } from './missing';
        export function configure(value: MissingType): MissingType { return value; }
      `;
      const newContent = `
        import type { MissingType } from './missing';
        export function configure(value: MissingType, strict: boolean): MissingType { return value; }
      `;

      const results = analyzer.analyzeBreakingChanges('/unresolved.ts', oldContent, newContent);

      expect(results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          symbolName: 'configure',
          breakingChanges: expect.arrayContaining([
            expect.objectContaining({ type: 'parameter-added-required' }),
          ]),
        }),
      ]));
    });

    it('should detect removed functions', () => {
      const oldContent = `
        export function helperA(): void {}
        export function helperB(): void {}
      `;

      const newContent = `
        export function helperA(): void {}
      `;

      const results = analyzer.analyzeBreakingChanges('/helpers.ts', oldContent, newContent);
      
      const removed = results.find(r => r.symbolName === 'helperB' && r.hasBreakingChanges);
      expect(removed).toBeDefined();
    });

    it('ignores removed private methods from an exported class API', () => {
      const oldContent = `
        export class Service {
          public execute(): void {}
          private internalOnly(): void {}
        }
      `;
      const newContent = `
        export class Service {
          public execute(): void {}
        }
      `;

      expect(analyzer.analyzeBreakingChanges('/service.ts', oldContent, newContent)).toEqual([]);
    });

    it('should detect interface changes', () => {
      const oldContent = `
        export interface Config {
          host: string;
          port: number;
        }
      `;

      const newContent = `
        export interface Config {
          host: string;
          port: number;
          secure: boolean;
        }
      `;

      const results = analyzer.analyzeBreakingChanges('/config.ts', oldContent, newContent);
      
      const configResult = results.find(r => r.symbolName === 'Config');
      expect(configResult).toBeDefined();
      // New required member is breaking
      expect(configResult!.hasBreakingChanges).toBe(true);
    });

    it('detects a new required Vue defineProps member', () => {
      const oldContent = '<script setup lang="ts">const props = defineProps<{ label: string }>();</script><template />';
      const newContent = '<script setup lang="ts">const props = defineProps<{ label: string; count: number }>();</script><template />';

      const result = analyzer.analyzeBreakingChanges('/components/Counter.vue', oldContent, newContent)
        .find(item => item.symbolName === 'Counter.props');

      expect(result?.breakingChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'member-optional-to-required',
          symbolName: 'Counter.props.count',
        }),
      ]));
    });

    it('extracts Vue scripts when the closing tag contains tolerated trailing text', () => {
      const oldContent = '<script lang="ts">defineProps<{ label: string }>();</script\t\n data="ignored">\n<template />';
      const newContent = '<script lang="ts">defineProps<{ label: string; count: number }>();</script\t\n data="ignored">\n<template />';

      const result = analyzer.analyzeBreakingChanges('/components/Counter.vue', oldContent, newContent)
        .find(item => item.symbolName === 'Counter.props');

      expect(result?.breakingChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({ symbolName: 'Counter.props.count' }),
      ]));
    });

    it('detects required changes in runtime Vue props', () => {
      const oldContent = '<script setup>defineProps({ label: { type: String, required: true } });</script><template />';
      const newContent = '<script setup>defineProps({ label: { type: String, required: true }, count: { type: Number, required: true } });</script><template />';

      const result = analyzer.analyzeBreakingChanges('/components/Counter.vue', oldContent, newContent)
        .find(item => item.symbolName === 'Counter.props');

      expect(result?.breakingChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'member-optional-to-required',
          symbolName: 'Counter.props.count',
        }),
      ]));
    });

    it('detects breaking changes in class-based Vue decorators', () => {
      const oldContent = '<script lang="ts">import { Prop, Model } from "vue-facing-decorator"; export class CreateDeposit extends Vue { @Prop() invoice: InvoiceDTO; @Model({ required: true }) depositIsValid: boolean; }</script><template />';
      const newContent = '<script lang="ts">import { Prop, Model } from "vue-facing-decorator"; export class CreateDeposit extends Vue { @Prop() invoiceData: InvoiceDTO; @Model({ required: true }) depositIsValid: boolean; }</script><template />';

      const result = analyzer.analyzeBreakingChanges('/components/CreateDeposit.vue', oldContent, newContent)
        .find(item => item.symbolName === 'CreateDeposit.props');

      expect(result?.breakingChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'member-renamed',
          symbolName: 'CreateDeposit.props.invoiceData',
        }),
      ]));
    });
  });

  describe('object-literal member types', () => {
    const member = (oldType: string, newType: string) => analyzer.analyzeBreakingChanges(
      '/report.ts',
      `export interface Report {\n  evidence: ${oldType};\n}\n`,
      `export interface Report {\n  evidence: ${newType};\n}\n`,
    ).find(result => result.symbolName === 'Report');

    it('treats a member object type that gains an optional property as compatible', () => {
      const result = member('{ total: number; pairs: string[] }', '{ total: number; pairs: string[]; declaredRow?: string }');
      expect(result?.breakingChanges ?? []).toEqual([]);
      expect(result?.nonBreakingChanges).toContain("Member 'evidence' gained optional properties");
    });

    it.each([
      ['an added required property', '{ total: number }', '{ total: number; declaredRow: string }'],
      ['a removed property', '{ total: number; pairs: string[] }', '{ total: number }'],
      ['a retyped property', '{ total: number }', '{ total: string }'],
      ['a non-object type', 'string', 'string | number'],
    ])('keeps %s as a member type change', (_case, oldType, newType) => {
      expect(member(oldType, newType)?.breakingChanges).toEqual([expect.objectContaining({ type: 'member-type-changed', symbolName: 'Report.evidence' })]);
    });
  });

  describe('object-literal parameter types', () => {
    const scan = (oldType: string, newType: string) => analyzer.analyzeBreakingChanges(
      '/options.ts',
      `export function scan(options: ${oldType}): void {}\n`,
      `export function scan(options: ${newType}): void {}\n`,
    ).find(result => result.symbolName === 'scan');

    it('treats an added optional property as compatible', () => {
      const result = scan('{ maxFiles?: number; strict: boolean }', '{ maxFiles?: number; strict: boolean; signal?: AbortSignal }');

      expect(result?.breakingChanges ?? []).toEqual([]);
      expect(result?.nonBreakingChanges).toContain("Parameter 'options' gained optional properties");
    });

    it.each([
      ['an added required property', '{ maxFiles?: number }', '{ maxFiles?: number; signal: AbortSignal }'],
      ['a removed property', '{ maxFiles?: number; strict?: boolean }', '{ maxFiles?: number }'],
      ['a retyped property', '{ maxFiles?: number }', '{ maxFiles?: string }'],
      ['a property made required', '{ maxFiles?: number }', '{ maxFiles: number }'],
      ['a method member', '{ run(): void }', '{ run(): void; stop?: number }'],
      ['a non-literal type', 'Options', 'Options & { signal?: AbortSignal }'],
    ])('keeps %s as a parameter type change', (_case, oldType, newType) => {
      expect(scan(oldType, newType)?.breakingChanges).toEqual([
        expect.objectContaining({ type: 'parameter-type-changed' }),
      ]);
    });

    it('treats Readonly<{…}> on both sides that gains an optional property as compatible', () => {
      const result = scan('Readonly<{ unitCap: number; cycle: number }>', 'Readonly<{ unitCap: number; declared?: { drawn: number }; cycle: number }>');
      expect(result?.breakingChanges ?? []).toEqual([]);
      expect(result?.nonBreakingChanges).toContain("Parameter 'options' gained optional properties");
    });

    it.each([
      ['Readonly on one side only', '{ unitCap: number }', 'Readonly<{ unitCap: number; declared?: number }>'],
      ['a required property inside Readonly', 'Readonly<{ unitCap: number }>', 'Readonly<{ unitCap: number; declared: number }>'],
    ])('keeps %s as a parameter type change', (_case, oldType, newType) => {
      expect(scan(oldType, newType)?.breakingChanges).toEqual([expect.objectContaining({ type: 'parameter-type-changed' })]);
    });

    const declared = (declarations: string, oldType: string, newType: string) => analyzer.analyzeBreakingChanges(
      '/declared.ts',
      `${declarations}\nexport function scan(options: ${oldType}): void {}\n`,
      `${declarations}\nexport function scan(options: ${newType}): void {}\n`,
    ).find(result => result.symbolName === 'scan');
    const OPTIONS = 'interface Options { maxFiles?: number; signal?: AbortSignal }\ntype Base = { strict: boolean };';

    it.each([
      ['an object literal to an interface of the file', '{ maxFiles?: number }', 'Options'],
      ['a known intersection part kept, an optional literal added', 'Base', 'Base & { signal?: AbortSignal }'],
      ['an alias of the file kept, an interface of the file added', 'Base & { maxFiles?: number }', 'Base & Options'],
    ])('treats %s as compatible', (_case, oldType, newType) => {
      const result = declared(OPTIONS, oldType, newType);
      expect(result?.breakingChanges ?? []).toEqual([]);
      expect(result?.nonBreakingChanges).toContain("Parameter 'options' gained optional properties");
    });

    it.each([
      ['a retyped property behind an interface', '{ maxFiles?: string }', 'Options'],
      ['a kept part that already has the added property', 'Base', 'Base & { strict?: boolean }'],
      ['an interface with extends', '{ maxFiles?: number }', 'Wide'],
      ['a generic interface', '{ maxFiles?: number }', 'Boxed<number>'],
      ['a mapped type kept', 'Partial<Base>', 'Partial<Base> & { signal?: AbortSignal }'],
    ])('keeps %s as a parameter type change', (_case, oldType, newType) => {
      const declarations = `${OPTIONS}\ninterface Wide extends Base { maxFiles?: number }\ninterface Boxed<T> { maxFiles?: T }`;
      expect(declared(declarations, oldType, newType)?.breakingChanges).toEqual([
        expect.objectContaining({ type: 'parameter-type-changed' }),
      ]);
    });
  });

  describe('destructured parameters (#585)', () => {
    const compare = (file: string, oldParams: string, newParams: string) => analyzer.analyzeBreakingChanges(
      file,
      `export function Legend(${oldParams}) {}\n`,
      `export function Legend(${newParams}) {}\n`,
    ).find(result => result.symbolName === 'Legend');
    const types = (file: string, oldParams: string, newParams: string) =>
      (compare(file, oldParams, newParams)?.breakingChanges ?? []).map(change => change.type);

    it.each([
      ['TS object', '/legend.tsx', '{ items, onToggle }: Readonly<LegendProps>', '{ items, onToggle, compact = false }: Readonly<LegendProps>'],
      ['TS object without default', '/legend.ts', '{ items }: Props, flag?: boolean', '{ items, compact }: Props, flag?: boolean'],
      ['JS object', '/legend.js', '{ items, onToggle }', '{ items, onToggle, compact }'],
      ['TS array', '/legend.ts', '[first]: string[]', '[first, second = "b"]: string[]'],
      ['JS array', '/legend.js', '[first]', '[first, second]'],
    ])('treats a field added to a %s pattern as compatible', (_case, file, oldParams, newParams) => {
      const result = compare(file, oldParams, newParams);

      expect(result?.breakingChanges ?? []).toEqual([]);
      expect(result?.nonBreakingChanges.some(change => change.includes('gained field'))).toBe(true);
      expect(result?.nonBreakingChanges.some(change => change.startsWith('Parameter order changed'))).toBe(false);
    });

    it.each([
      ['TS object', '/legend.ts', '{ items, onToggle }: Props', '{ items, onSelect }: Props'],
      ['JS object', '/legend.js', '{ items, onToggle }', '{ items, onSelect }'],
      ['JS object key kept by its local alias only', '/legend.js', '{ items: list }', '{ entries: list }'],
      ['TS array', '/legend.ts', '[first, second]: string[]', '[first]: string[]'],
      ['JS array', '/legend.js', '[first, second]', '[first]'],
    ])('reports a renamed or removed field of a %s pattern', (_case, file, oldParams, newParams) => {
      expect(types(file, oldParams, newParams)).toEqual(['parameter-removed']);
    });

    it('keeps local renames and array element renames compatible', () => {
      expect(types('/legend.js', '{ items: list }', '{ items: entries }')).toEqual([]);
      expect(types('/legend.js', '[first, second]', '[a, b]')).toEqual([]);
    });

    it('reports a changed type annotation and a removed pattern parameter', () => {
      expect(types('/legend.ts', '{ items }: Props', '{ items }: OtherProps')).toEqual(['parameter-type-changed']);
      expect(types('/legend.ts', 'id: string, { items }: Props', 'id: string')).toEqual(['parameter-removed']);
    });

    it.each([
      ['a nested field added', '{ a: { b } }', '{ a: { b, d } }'],
      ['a renamed rest element', '{ a, ...rest }', '{ a, ...others }'],
      ['a renamed array rest element', '[a, ...rest]', '[a, ...others]'],
      ['an array hole filled', '[, b]', '[a, b]'],
      ['a quoted key', "{ 'a': c, 'x-y': d }", "{ a: c, 'x-y': d }"],
      ['a computed literal key', "{ ['x']: y, 1: z }", "{ 'x': y, '1': z }"],
      ['a field added to an empty pattern', '{}', '{ a }'],
      ['a plain parameter inserted before a pattern', 'id, { a }', 'id, flag = false, { a }'],
    ])('treats %s as compatible', (_case, oldParams, newParams) => {
      expect(types('/legend.js', oldParams, newParams)).toEqual([]);
    });

    it.each([
      ['a renamed nested field', '{ a: { b } }', '{ a: { c } }', "Field 'a.b'"],
      ['a removed field after a hole', '[, b]', '[, ]', "Field '1'"],
      ['a removed computed key', '{ [key]: y }', '{}', "Field 'key'"],
      ['a removed empty nested object', '{ a: {} }', '{}', "Field 'a'"],
      ['a removed empty nested array', '{ a: [] }', '{}', "Field 'a'"],
    ])('reports %s', (_case, oldParams, newParams, description) => {
      expect(compare('/legend.js', oldParams, newParams)?.breakingChanges).toEqual([
        expect.objectContaining({ type: 'parameter-removed', description: expect.stringContaining(description) }),
      ]);
    });

    it('reports a removed leading pattern as breaking, shifting the next pattern onto its rank', () => {
      expect(types('/legend.ts', '{ a }: A, { b }: B', '{ b }: B')).toEqual(['parameter-removed', 'parameter-removed', 'parameter-type-changed']);
    });

    it('reads a pattern turned into a plain parameter as removed + added (shortcut)', () => {
      expect(types('/legend.ts', '{ a }: Props', 'props: Props')).toEqual(['parameter-removed', 'parameter-added-required']);
    });
  });

  describe('analyzeBreakingChanges with symbolName (#260)', () => {
    const oldContent = 'export function createUser(name: string): string { return name; }\n';
    const newContent = 'export function createUser(name: string, role: string): string { return name + role; }\n';

    it('keeps a valid comparison unchanged', () => {
      const results = analyzer.analyzeBreakingChanges('/src/api.ts', oldContent, newContent, 'createUser');

      expect(results).toHaveLength(1);
      expect(results[0].breakingChanges).toEqual([
        expect.objectContaining({ type: 'parameter-added-required', severity: 'error' }),
      ]);
    });

    it('rejects a placeholder oldContent instead of reporting no breaking change', () => {
      expect(() => analyzer.analyzeBreakingChanges('/src/api.ts', 'PLACEHOLDER', newContent, 'createUser'))
        .toThrow("Symbol 'createUser' is not declared in oldContent; cannot compare. Pass the full previous file content.");
    });

    it('rejects a misspelled symbolName with a suggestion', () => {
      expect(() => analyzer.analyzeBreakingChanges('/src/api.ts', oldContent, newContent, 'createUsr'))
        .toThrow("Symbol 'createUsr' not found in oldContent or newContent. Did you mean: createUser?");
    });

    it('rejects an unknown symbolName without suggestions when nothing is close', () => {
      expect(() => analyzer.analyzeBreakingChanges('/src/api.ts', oldContent, newContent, 'zzz'))
        .toThrow("Symbol 'zzz' not found in oldContent or newContent. No symbol with a similar name is declared in this file.");
    });

    it('reports a symbol removed from newContent as member-removed', () => {
      const results = analyzer.analyzeBreakingChanges('/src/api.ts', oldContent, '', 'createUser');

      expect(results[0].breakingChanges).toEqual([expect.objectContaining({ type: 'member-removed' })]);
    });

    it('reports a new export as a non-breaking addition when oldContent is a real baseline', () => {
      const added = `${oldContent}export function deleteUser(id: string): void {}\n`;

      const results = analyzer.analyzeBreakingChanges('/src/api.ts', oldContent, added, 'deleteUser');

      expect(results).toEqual([{
        symbolName: 'deleteUser',
        hasBreakingChanges: false,
        breakingChanges: [],
        nonBreakingChanges: ["'deleteUser' is new: it is not declared in oldContent, so no existing caller can break"],
      }]);
    });

    it('treats a blank oldContent as a new file, not a placeholder', () => {
      const results = analyzer.analyzeBreakingChanges('/src/api.ts', '  \n', newContent, 'createUser');

      expect(results[0].hasBreakingChanges).toBe(false);
      expect(results[0].nonBreakingChanges).toHaveLength(1);
    });

    it('returns no change for an unchanged signature', () => {
      expect(analyzer.analyzeBreakingChanges('/src/api.ts', oldContent, oldContent, 'createUser')).toEqual([]);
    });

    it('matches a class by name and a method by member name', () => {
      const oldClass = 'export class Repo { save(id: string): void {} }';
      const newClass = 'export class Repo { save(id: string, force: boolean): void {} }';

      for (const symbolName of ['Repo', 'save', 'Repo.save']) {
        const results = analyzer.analyzeBreakingChanges('/src/repo.ts', oldClass, newClass, symbolName);
        expect(results.map((r) => r.symbolName)).toEqual(['Repo.save']);
      }
    });

    it('finds interfaces, type aliases and Vue props by name', () => {
      const types = 'export interface Options { a: string }\nexport type Id = string;\n';
      expect(analyzer.analyzeBreakingChanges('/src/types.ts', types, types, 'Options')).toEqual([]);
      expect(analyzer.analyzeBreakingChanges('/src/types.ts', types, types, 'Id')).toEqual([]);

      const vue = '<script setup lang="ts">defineProps<{ label: string }>();</script><template />';
      expect(analyzer.analyzeBreakingChanges('/components/Counter.vue', vue, vue, 'Counter.props')).toEqual([]);
    });

    it('accepts declared symbols that have nothing to compare: classes without methods, enums, constants', () => {
      const old = 'export class Config { port = 1 }\nexport enum Mode { A }\nexport const LIMIT = 3;\n';

      for (const symbolName of ['Config', 'Mode', 'LIMIT']) {
        expect(analyzer.analyzeBreakingChanges('/src/config.ts', old, old, symbolName)).toEqual([]);
      }
      const added = `${old}export const MAX = 4;\n`;
      expect(analyzer.analyzeBreakingChanges('/src/config.ts', old, added, 'MAX')[0].hasBreakingChanges).toBe(false);
    });

    it('accepts Windows paths for the analyzed file', () => {
      expect(() => analyzer.analyzeBreakingChanges(String.raw`C:\repo\src\api.ts`, 'PLACEHOLDER', newContent, 'createUser'))
        .toThrow('is not declared in oldContent');
      // The props name must be the one the comparison reports, whatever the separator handling.
      const vuePath = String.raw`C:\repo\components\Counter.vue`;
      const oldVue = '<script setup lang="ts">defineProps<{ label: string }>();</script><template />';
      const newVue = '<script setup lang="ts">defineProps<{ label: number }>();</script><template />';
      const [all] = analyzer.analyzeBreakingChanges(vuePath, oldVue, newVue);
      expect(analyzer.analyzeBreakingChanges(vuePath, oldVue, newVue, all.symbolName)).toEqual([all]);
    });
  });

  /** Regression (#363): a declaration moved behind a re-export was reported as removed. */
  describe('resolveReexportedRemovals', () => {
    const root = path.join(path.sep, 'workspace', 'src');
    const filePath = path.join(root, 'helpers.ts');
    const OLD_HELPERS = [
      'export function moved(a: string): string { return a; }',
      'export interface Shape { size: number }',
      'export type Id = string;',
      'export class Store { get(key: string): string { return key; } }',
    ].join('\n');
    const MOVED = [
      'export function moved(a: string): string { return a; }',
      'export interface Shape { size: number }',
      'export type Id = string;',
      'export class Store { get(key: string): string { return key; } }',
    ].join('\n');

    const loaderFor = (modules: Record<string, string>) => {
      const requested: string[] = [];
      const load = (fromFile: string, specifier: string) => {
        requested.push(fromFile);
        const target = path.join(path.dirname(fromFile), `${specifier}.ts`);
        const content = modules[target];
        return Promise.resolve(content === undefined ? null : { filePath: target, content });
      };
      return { load, requested };
    };

    const resolve = (newContent: string, modules: Record<string, string>, oldContent = OLD_HELPERS) => {
      const { load } = loaderFor(modules);
      const results = analyzer.analyzeBreakingChanges(filePath, oldContent, newContent);
      return analyzer.resolveReexportedRemovals(filePath, oldContent, newContent, results, load);
    };

    const elsewhere = { [path.join(root, 'elsewhere.ts')]: MOVED };

    it.each([
      ['export { ... } from', 'export { moved, Store } from "./elsewhere";\nexport type { Shape, Id } from "./elsewhere";'],
      ['import then export', 'import { moved, Store, type Shape, type Id } from "./elsewhere";\nexport { moved, Store, type Shape, type Id };'],
      ['export *', 'export * from "./elsewhere";'],
    ])('drops removals re-exported with %s', async (_form, newContent) => {
      const before = analyzer.analyzeBreakingChanges(filePath, OLD_HELPERS, newContent);
      expect(before.map((r) => r.symbolName).sort()).toEqual(['Id', 'Shape', 'Store.get', 'moved']);

      expect(await resolve(newContent, elsewhere)).toEqual({ results: [], limitations: [] });
    });

    it('follows a barrel chain and skips an export * that does not declare the name', async () => {
      const modules = {
        [path.join(root, 'empty.ts')]: 'export const unrelated = 1;',
        [path.join(root, 'barrel.ts')]: 'export * from "./empty";\nexport * from "./elsewhere";',
        ...elsewhere,
      };
      expect(await resolve('export * from "./barrel";', modules)).toEqual({ results: [], limitations: [] });
    });

    it('stops on a re-export cycle and keeps the removal', async () => {
      const modules = {
        [path.join(root, 'a.ts')]: 'export * from "./b";',
        [path.join(root, 'b.ts')]: 'export * from "./a";',
      };
      const { results } = await resolve('export * from "./a";', modules);
      expect(results.map((r) => r.symbolName).sort()).toEqual(['Id', 'Shape', 'Store.get', 'moved']);
    });

    it('still reports a name only exported under an alias', async () => {
      const { results } = await resolve('export { moved as renamed } from "./elsewhere";', elsewhere, 'export function moved(a: string): string { return a; }');
      expect(results).toHaveLength(1);
      expect(results[0].breakingChanges[0]).toMatchObject({ type: 'member-removed', symbolName: 'moved' });
    });

    it('compares a re-export alias with the declaration it points to', async () => {
      const modules = { [path.join(root, 'elsewhere.ts')]: 'export function original(a: string): string { return a; }' };
      const oldContent = 'export function moved(a: string): string { return a; }';
      expect(await resolve('export { original as moved } from "./elsewhere";', modules, oldContent)).toEqual({ results: [], limitations: [] });
    });

    it('reports a signature change when the moved declaration changed', async () => {
      const modules = {
        [path.join(root, 'elsewhere.ts')]: [
          'export function moved(a: string, b: number): string { return a; }',
          'export interface Shape { size: string }',
          'export type Id = number;',
          'export class Store { get(key: number): string { return String(key); } }',
        ].join('\n'),
      };
      const { results } = await resolve('export * from "./elsewhere";', modules);
      const types = Object.fromEntries(results.map((r) => [r.symbolName, r.breakingChanges[0].type]));
      expect(types).toEqual({
        moved: 'parameter-added-required',
        Shape: 'member-type-changed',
        Id: 'type-alias-changed',
        'Store.get': 'parameter-type-changed',
      });
    });

    it('keeps the removal when the target no longer declares the member', async () => {
      const modules = { [path.join(root, 'elsewhere.ts')]: 'export class Store {}\nexport const moved = 1;\nexport interface Other {}' };
      const { results } = await resolve('export * from "./elsewhere";', modules);
      expect(results.map((r) => r.symbolName).sort()).toEqual(['Id', 'Shape', 'Store.get', 'moved']);
    });

    it('keeps the removal and lists a limitation when the target cannot be resolved', async () => {
      const oldContent = 'export function moved(a: string): string { return a; }';
      const { results, limitations } = await resolve('export { moved } from "./missing";', {}, oldContent);
      expect(results[0].breakingChanges[0]).toMatchObject({ type: 'member-removed', symbolName: 'moved' });
      expect(limitations).toEqual(["Re-export of 'moved' from './missing' could not be resolved; its removal is unverified."]);
    });

    it('reports an unresolvable export * once for every removal behind it', async () => {
      const { results, limitations } = await resolve('export * from "./missing";', {});
      expect(results).toHaveLength(4);
      expect(limitations).toEqual(["Re-exports from './missing' could not be resolved; removals behind them are unverified."]);
    });

    it('keeps the removal when export * as ns only exports a namespace', async () => {
      const oldContent = 'export function moved(a: string): string { return a; }';
      const { results } = await resolve('export * as moved from "./elsewhere";', elsewhere, oldContent);
      expect(results[0].breakingChanges[0]).toMatchObject({ type: 'member-removed', symbolName: 'moved' });
    });

    it('keeps the removal with a limitation when the loader rejects', async () => {
      const oldContent = 'export function moved(a: string): string { return a; }';
      const newContent = 'export { moved } from "./elsewhere";';
      const results = analyzer.analyzeBreakingChanges(filePath, oldContent, newContent);
      const resolved = await analyzer.resolveReexportedRemovals(filePath, oldContent, newContent, results, () => Promise.reject(new Error('git failed')));
      expect(resolved.results).toEqual(results);
      expect(resolved.limitations).toHaveLength(1);
    });

    it('detects a cycle when the loader spells one Windows path two ways', async () => {
      const winFile = String.raw`C:\ws\src\helpers.ts`;
      const oldContent = 'export function moved(a: string): string { return a; }';
      const newContent = 'export * from "./a";';
      const spellings = [String.raw`C:\ws\src\a.ts`, 'c:/ws/src/a.ts'];
      let calls = 0;
      const load = () => {
        const filePath = spellings[calls % 2];
        calls++;
        return Promise.resolve(calls > 4 ? null : { filePath, content: 'export * from "./a";' });
      };
      const results = analyzer.analyzeBreakingChanges(winFile, oldContent, newContent);
      const resolved = await analyzer.resolveReexportedRemovals(winFile, oldContent, newContent, results, load);
      expect(calls).toBe(2);
      expect(resolved.results).toEqual(results);
    });

    it('leaves non-removal results and unexported locals untouched', async () => {
      const oldContent = 'export function kept(a: string): string { return a; }';
      const newContent = 'export function kept(a: number): string { return String(a); }';
      const { load, requested } = loaderFor({});
      const results = analyzer.analyzeBreakingChanges(filePath, oldContent, newContent);
      const resolved = await analyzer.resolveReexportedRemovals(filePath, oldContent, newContent, results, load);
      expect(resolved.results).toEqual(results);
      expect(requested).toEqual([]);
    });
  });

  describe('dropped exports (#517)', () => {
    const filePath = path.join(path.parse(process.cwd()).root, 'ws', 'src', 'lib.ts');
    const removed = (oldContent: string, newContent: string) =>
      analyzer.analyzeBreakingChanges(filePath, oldContent, newContent)
        .filter((result) => result.hasBreakingChanges)
        .map((result) => result.symbolName);

    it.each([
      ['function', 'export function lib(a: number): number { return a; }', 'function lib(a: number): number { return a; }', 'lib'],
      ['const', 'export const cst = 1;', 'const cst = 1;', 'cst'],
      ['arrow function', 'export const run = (a: number) => a;', 'const run = (a: number) => a;', 'run'],
      ['class', 'export class Box {}', 'class Box {}', 'Box'],
      ['interface', 'export interface Opts { a: string }', 'interface Opts { a: string }', 'Opts'],
      ['type', 'export type Id = string;', 'type Id = string;', 'Id'],
      ['enum', 'export enum Mode { A }', 'enum Mode { A }', 'Mode'],
      ['export list entry', 'function listed() {}\nexport { listed };', 'function listed() {}', 'listed'],
      ['alias removed', 'const a = 1;\nexport { a as b };', 'const a = 1;', 'b'],
      ['alias renamed', 'const a = 1;\nexport { a as b };', 'const a = 1;\nexport { a as c };', 'b'],
      ['default turned named', 'export default function dflt() {}', 'export function dflt() {}', 'default'],
      ['named turned default', 'export function dflt() {}', 'export default function dflt() {}', 'dflt'],
      ['export =', 'const x = 1;\nexport = x;', 'const x = 1;', 'export='],
      ['export * removed from a barrel', "export * from './a';", "export * from './b';", "* from './a'"],
      ['re-export removed from a barrel', "export { a } from './a';\nexport { b } from './b';", "export { b } from './b';", 'a'],
    ])('reports %s', (_label, oldContent, newContent, name) => {
      expect(removed(oldContent, newContent)).toContain(name);
    });

    it('reports a symbol removed entirely once', () => {
      expect(removed('export function gone() {}', '')).toEqual(['gone']);
    });

    it.each([
      ['kept export', 'export function a() {}', 'export function a() {}'],
      ['export list kept', 'const a = 1;\nexport { a };', 'const a = 1;\nexport { a };'],
      ['export moved to an export list', 'export const a = 1;', 'const a = 1;\nexport { a };'],
      ['re-exported through export *', "export * from './a';", "export * from './a';"],
      ['named re-export replaced by export * from the same module', "export { lib } from './lib';", "export * from './lib';"],
      ['non-exported helper removed', 'function helper() {}', ''],
      ['non-exported helper renamed', 'function helper() {}', 'function other() {}'],
    ])('does not report %s', (_label, oldContent, newContent) => {
      expect(removed(oldContent, newContent)).toEqual([]);
    });

    it.each([
      ['a destructured export', 'export const { p, q: r } = obj;', 'const { p, q: r } = obj;', ['p', 'r']],
      ['an emptied file (left to the deletion path)', 'export { a as b };\nexport default 2;', '', []],
      ['a new file', '', 'export const a = 1;', []],
    ])('reports %s', (_label, oldContent, newContent, names) => {
      expect(removed(oldContent, newContent)).toEqual(names);
    });

    it('keeps reporting a declaration that moved behind a re-export; review-pr resolves it with resolveReexportedRemovals', () => {
      expect(removed('export function f() {}', "export { f } from './impl';")).toEqual(['f']);
    });

    it('does not throw on malformed content', () => {
      expect(() => removed('export const a = 1;', 'export {')).not.toThrow();
    });

    it('accepts an alias or default name as symbolName', () => {
      const results = analyzer.analyzeBreakingChanges(filePath, 'const a = 1;\nexport { a as b };\nexport default 2;', 'const a = 1;', 'b');
      expect(results.map((result) => result.symbolName)).toEqual(['b']);
      expect(analyzer.analyzeBreakingChanges(filePath, 'export default 2;', 'const z = 1;', 'default')).toHaveLength(1);
    });
  });
});

describe('SignatureAnalyzer - Python modules (#524)', () => {
  const analyzer = new SignatureAnalyzer();
  const file = path.join('/repo', 'pkg', 'lib.py');
  const changes = (oldContent: string, newContent: string, filePath = file) =>
    analyzer.analyzeBreakingChanges(filePath, oldContent, newContent)
      .map((result) => [result.symbolName, result.breakingChanges.map((change) => change.type)]);

  it.each([
    ['a renamed function', 'def pfn(a): return a + 1\n', 'def pfn_renamed(a): return a + 1\n', [['pfn', ['member-removed']]]],
    ['a required parameter added', 'def pfn(a): return a\n', 'def pfn(a, b): return a\n', [['pfn', ['parameter-added-required']]]],
    ['a parameter removed', 'def pfn(a, b): return a\n', 'def pfn(a): return a\n', [['pfn', ['parameter-removed']]]],
    ['a default dropped', 'def pfn(a=1): return a\n', 'def pfn(a): return a\n', [['pfn', ['parameter-optional-to-required']]]],
    ['an annotation changed', 'def pfn(a: int) -> int: return a\n', 'def pfn(a: str) -> str: return a\n', [['pfn', ['parameter-type-changed', 'return-type-changed']]]],
    ['a function made async', 'def pfn(a): return a\n', 'async def pfn(a): return a\n', [['pfn', ['return-type-changed']]]],
    ['an async function made sync', 'async def pfn(a): return a\n', 'def pfn(a): return a\n', [['pfn', ['return-type-changed']]]],
    ['a removed class', 'class Box: pass\n', 'class Crate: pass\n', [['Box', ['member-removed']]]],
    ['a removed module constant', 'LIMIT = 3\n', 'OTHER = 3\n', [['LIMIT', ['member-removed']]]],
  ])('reports %s', (_label, oldContent, newContent, expected) => {
    expect(changes(oldContent, newContent)).toEqual(expected);
  });

  it.each([
    ['an optional parameter added', 'def pfn(a): return a\n', 'def pfn(a, b=None): return a\n'],
    ['an annotation added', 'def pfn(a): return a\n', 'def pfn(a: int) -> int: return a\n'],
    ['a function turned into a class of the same name', 'def pfn(a): return a\n', 'class pfn:\n    pass\n'],
  ])('reports %s as non-breaking', (_label, oldContent, newContent) => {
    expect(analyzer.analyzeBreakingChanges(file, oldContent, newContent).flatMap((result) => result.breakingChanges)).toEqual([]);
  });

  it('notes an added annotation and an added optional parameter as non-breaking changes', () => {
    const [result] = analyzer.analyzeBreakingChanges(file, 'def pfn(a): return a\n', 'def pfn(a: int, b=1): return a\n');
    expect(result.nonBreakingChanges).toEqual([
      "New optional parameter 'b' added",
      "Type of parameter 'a' changed from '' to 'int' (annotation added or removed)",
    ]);
  });

  it('marks a removed defaulted parameter as breaking only calls that pass it', () => {
    const [result] = analyzer.analyzeBreakingChanges(file, 'def pfn(a, b=1): return a\n', 'def pfn(a): return a\n');
    expect(result.breakingChanges[0]).toMatchObject({ type: 'parameter-removed', breaksCallsWithArgs: 2 });
  });

  it('ignores private names and unchanged modules', () => {
    expect(changes('def _helper(a): pass\n_CACHE = {}\n', 'def _helper(a, b): pass\n')).toEqual([]);
    expect(changes('def pfn(a): pass\n', 'def pfn(a): pass\n')).toEqual([]);
  });

  it.each([
    ['upper-case extension', path.join('/repo', 'LIB.PY')],
    ['Windows path', String.raw`C:\repo\pkg\lib.py`],
  ])('treats a %s as Python', (_label, filePath) => {
    expect(changes('def pfn(a): pass\n', 'def other(a): pass\n', filePath)).toEqual([['pfn', ['member-removed']]]);
  });

  it('filters by symbol name, and tells a new symbol from an unknown one', () => {
    expect(analyzer.analyzeBreakingChanges(file, 'def a(x): pass\ndef b(x): pass\n', 'def a(x, y): pass\n', 'b')
      .map((result) => result.symbolName)).toEqual(['b']);
    expect(analyzer.analyzeBreakingChanges(file, 'def a(x): pass\n', 'def a(x): pass\ndef c(): pass\n', 'c')[0].nonBreakingChanges[0])
      .toContain("'c' is new");
    expect(() => analyzer.analyzeBreakingChanges(file, 'def a(x): pass\n', 'def a(x): pass\n', 'zzz')).toThrow(/zzz/);
  });

  it('lists public top-level names as exported declarations, and function signatures', () => {
    const content = 'X = 1\n_y = 2\ndef run(a): pass\nclass Box: pass\n';
    expect([...analyzer.exportedDeclarationNames(file, content)]).toEqual(['X', 'run', 'Box']);
    expect(analyzer.extractSignatures(file, content).map((signature) => signature.name)).toEqual(['run']);
  });

  it.each([
    ['a named import of the name (or of a submodule so named)', 'from .lib import pfn\n', 'pfn', ['.lib', '.lib.pfn']],
    ['an aliased import', 'from .lib import pfn as p\n', 'pfn', ['.lib', '.lib.pfn']],
    ['a module import, whose use is not followed', 'import pkg.lib\n', 'pfn', ['pkg.lib']],
    ['a star import', 'from .lib import *\n', 'pfn', ['.lib']],
    ['an import of another name, which may still be a submodule', 'from .lib import other\n', 'pfn', ['.lib.other']],
    ['a submodule import from the package', 'from . import lib\n', 'pfn', ['.lib']],
    ['any import when no name is given', 'from .lib import other\nimport os\n', undefined, ['.lib', 'os', '.lib.other']],
  ])('lists the specifiers that may import a Python name: %s', (_label, content, name, expected) => {
    expect(analyzer.specifiersThatMayImport(path.join('/repo', 'pkg', 'use.py'), content, name)).toEqual(expected);
  });

  describe('resolveReexportedRemovals', () => {
    const impl = { filePath: path.join('/repo', 'pkg', 'impl.py'), content: 'def pfn(a, b): return a\nclass Box: pass\n' };
    const resolve = (newContent: string, oldContent = 'def pfn(a): return a\nclass Box: pass\n') => {
      const results = analyzer.analyzeBreakingChanges(file, oldContent, newContent);
      return analyzer.resolveReexportedRemovals(file, oldContent, newContent, results, async (_from, specifier) => (specifier === '.impl' ? impl : null));
    };

    it('compares a function moved behind `from .impl import name` with its new declaration', async () => {
      const { results } = await resolve('from .impl import pfn, Box\n');
      expect(results.map((result) => [result.symbolName, result.breakingChanges.map((change) => change.type)])).toEqual([['pfn', ['parameter-added-required']]]);
    });

    it('follows a star import, but keeps the removal when the target does not declare the name', async () => {
      expect((await resolve('from .impl import *\n')).results.map((result) => result.symbolName)).toEqual(['pfn']);
      const { results, limitations } = await resolve('from .missing import *\n');
      expect(results.map((result) => result.symbolName).sort((a, b) => a.localeCompare(b))).toEqual(['Box', 'pfn']);
      expect(limitations).toEqual(["Re-exports from '.missing' could not be resolved; removals behind them are unverified."]);
    });

    it('keeps a removal behind a star import whose target leaves the name out of `__all__`', async () => {
      const results = analyzer.analyzeBreakingChanges(file, 'def pfn(a): return a\n', 'from .impl import *\n');
      const hidden = { filePath: impl.filePath, content: '__all__ = ["other"]\ndef pfn(a): return a\n' };
      const resolved = await analyzer.resolveReexportedRemovals(file, 'def pfn(a): return a\n', 'from .impl import *\n', results, async () => hidden);
      expect(resolved.results.map((result) => result.breakingChanges[0].type)).toEqual(['member-removed']);
    });

    it('keeps a removal re-imported under another name', async () => {
      const { results } = await resolve('from .impl import pfn as other, Box\n');
      expect(results.map((result) => result.symbolName)).toEqual(['pfn']);
    });
  });

  it('compares a Python symbol moved to another file, and finds no comparison when the target lacks it', () => {
    const moved = { filePath: path.join('/repo', 'pkg', 'impl.py'), content: 'def pfn(a): return a\nclass Box: pass\n' };
    const old = 'def pfn(a): return a\nclass Box: pass\nLIMIT = 1\n';
    expect(analyzer.compareMovedRemoval(file, old, 'pfn', moved)?.breakingChanges).toEqual([]);
    expect(analyzer.compareMovedRemoval(file, old, 'Box', moved)).toEqual({ symbolName: 'Box', hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: [] });
    expect(analyzer.compareMovedRemoval(file, old, 'LIMIT', moved)).toBeUndefined();
  });
});

describe('SignatureAnalyzer - Python methods (#984)', () => {
  const file = path.join('/repo', 'pkg', 'shapes.py');
  let analyzer: SignatureAnalyzer;
  beforeEach(() => { analyzer = new SignatureAnalyzer('/repo'); });

  /** One line per result: `name: change types`, or `NOTE names` for what was not compared. */
  const summary = (before: string, after: string, symbolName?: string) =>
    analyzer.analyzeBreakingChanges(file, before, after, symbolName).map(({ symbolName: name, breakingChanges, nonBreakingChanges }) => {
      const note = nonBreakingChanges.find((text) => text.startsWith(NOTE_PREFIX));
      if (!note) return `${name}: ${breakingChanges.map((change) => change.type).join()}`;
      expect(name).toBe('shapes.py');
      return `NOTE ${note.slice(NOTE_PREFIX.length).replace(/ \(defined conditionally.*?parameters\)/, '')}`;
    });
  const OLD = 'def init(self): pass';
  const NEW = 'def init(self, force): pass';
  const ADDED = 'S.init: parameter-added-required';
  const UNREAD = 'NOTE code that could not be read (syntax error) and that is not the same in the two versions';

  it('reports a required parameter added to a method, with its line', () => {
    const [result] = analyzer.analyzeBreakingChanges(file, `class S:\n    ${OLD}\n`, `class S:\n    ${NEW}\n`);
    expect(result).toMatchObject({ symbolName: 'S.init', hasBreakingChanges: true, breakingChanges: [{ type: 'parameter-added-required', line: 2 }] });
  });

  // `#` stands for the method that gains a parameter.
  it.each([
    ['9: tabs', 'class S:\n\t#\n', 2],
    ['9: two spaces', 'class S:\n  #\n', 2],
    ['9: CRLF', 'class S:\r\n    x = 1\r\n    #\r\n', 3],
    ['9: a blank and a comment line at column 0', 'class S:\n\n# note\n    #\n', 4],
    ['11: a byte order mark', '\uFEFFclass S:\n    #\n', 2],
    ['12: a form feed before the class', '\fclass S:\n    #\n', 2],
    ['14: a string that ends at column 0', 'class S:\n    X = """\n""".strip()\n    #\n', 4],
    ['15: a line continued at column 0', 'class S:\n    Y = 1 + \\\n2\n    #\n', 4],
    ['19: definitions in comments and strings', 'class S:\n    # def init(self, a, b)\n    """\n    def init(self, c): pass\n    """\n    #\n', 6],
    ['45: beside a method named `props`', 'class S:\n    def props(self): pass\n    #\n', 3],
  ])('row %s: is reported', (_row, source, line) => {
    const at = source.lastIndexOf('#');
    const [before, after] = [OLD, NEW].map((method) => source.slice(0, at) + method + source.slice(at + 1));
    const results = analyzer.analyzeBreakingChanges(file, before, after);
    expect(results.map((result) => [result.symbolName, result.breakingChanges.map((change) => [change.type, change.line])]))
      .toEqual([['S.init', [['parameter-added-required', line]]]]);
  });

  const inClass = (body: string) => `class S:\n    ${body.replaceAll('\n', '\n    ')}\n`;
  const accessors = (getter: string, setter = 'self, v', deleter = 'self') =>
    inClass(`@property\ndef size(${getter}): pass\n@size.setter\ndef size(${setter}): pass\n@size.deleter\ndef size(${deleter}): pass`);
  const overloads = (header: string, last: string) => inClass(`@overload\ndef init(${header}): ...\n@overload\ndef init(self, a: str): ...\ndef init(${last}): pass`);

  it.each([
    ['10: tab and 8 spaces mixed', `class S:\n\tdef a(self): pass\n        ${OLD}\n`, `class S:\n\tdef a(self): pass\n        ${NEW}\n`, [ADDED]],
    ['13: a lone CR ends a line', '# note\rdef f(a): pass\n', '# note\rdef f(a, b): pass\n', ['f: parameter-added-required']],
    ['16: `def` continued on the next line', inClass('def \\\n  init(self): pass'), inClass('def \\\n  init(self, force): pass'), [ADDED]],
    ['23: type parameters', 'class S[T]:\n    def init[U](self): pass\n', 'class S[T]:\n    def init[U](self, a: U): pass\n', [ADDED]],
    ['24: a lambda default', 'def f(a=lambda x, y: x): pass\n', 'def f(a=lambda x, y: x, b=1): pass\n', ['f: ']],
    ['27: a static method keeps its first parameter', inClass('@builtins.staticmethod\n# why\ndef f(a): pass'), inClass('@builtins.staticmethod\n# why\ndef f(): pass'), ['S.f: parameter-removed']],
    ['28: a class on one line', 'class S: pass\ndef init(a): pass\n', 'class S: pass\ndef init(a, b): pass\n', ['init: parameter-added-required']],
    ['35: the implementation of an overload set', overloads('self', 'self'), overloads('self', 'self, b'), ['S.init: parameter-added-required']],
    ['35: a changed getter', accessors('self'), accessors('self, b'), ['S.size: parameter-added-required']],

    ['39: accented names', inClass('def café(self, a): pass\ndef cafà(self): pass'), inClass('def café(self, a, b): pass\ndef cafà(self): pass'), ['S.café: parameter-added-required']],
    ['removed method', inClass(`${OLD}\nx = 1`), inClass('x = 1'), ['S.init: member-removed']],
    ['removed class, reported once', `${inClass(OLD)}def f(): pass\n`, 'def f(): pass\n', ['S: member-removed']],
    ['removed nested class, reported once', inClass(`class In:\n    ${OLD}\nx = 1`), inClass('x = 1'), ['S.In: member-removed']],
    ['45: a method named `props`', inClass('def props(self): pass'), inClass('def props(self, a): pass'), ['S.props: parameter-added-required']],
  ])('row %s: is reported once', (_row, before, after, expected) => {
    expect(summary(before, after)).toEqual(expected);
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', '__class__'])('row 38: %s is a plain name, for a method and for a class', (name) => {
    const at = (parameters: string) => `class S:\n    def ${name}(${parameters}): pass\nclass ${name}:\n    def m(${parameters}): pass\n`;
    expect(summary(at('self'), at('self, a')).sort((a, b) => a.localeCompare(b)))
      .toEqual([`S.${name}: parameter-added-required`, `${name}.m: parameter-added-required`].sort((a, b) => a.localeCompare(b)));
  });

  const block = (opening: string, closing = ''): [string, string, string] =>
    [`30: ${opening} in a module`, `${opening}\n    def f(a): pass\n${closing}`, `${opening}\n    def f(a, b): pass\n${closing}`];
  it.each([
    block('if X:'),
    block('if X:\n    pass\nelse:'),
    block('try:', 'except E:\n    pass\n'),
    block('try:\n    pass\nexcept E:'),
    block('with x:'),
    block('for x in y:'),
    ['30: match in a module', 'match x:\n    case 1:\n        def f(a): pass\n', 'match x:\n    case 1:\n        def f(a, b): pass\n'],
  ])('row %s: is a note when it changed, nothing when it did not', (_row, before, after) => {
    expect(summary(before, after)).toEqual(["NOTE 'f'"]);
    expect(summary(before, before)).toEqual([]);
  });

  it.each([
    ['3: nesting over the limit', `${Array.from({ length: 120 }, (_, i) => `${' '.repeat(i)}class C${i}:`).join('\n')}\n${' '.repeat(120)}${OLD}\n`, `${Array.from({ length: 120 }, (_, i) => `${' '.repeat(i)}class C${i}:`).join('\n')}\n${' '.repeat(120)}${NEW}\n`, [expect.stringMatching(/^NOTE /)]],
    ['4: a qualified name over the limit', `class ${'S'.repeat(600)}:\n    ${OLD}\n`, `class ${'S'.repeat(600)}:\n    ${NEW}\n`, [expect.stringMatching(/^NOTE /)]],
    ['18: an unclosed bracket in the class body', inClass(`x = (\n${OLD}`), inClass(`x = (\n${NEW}`), [UNREAD]],
    ['22: a string never closed, new version', inClass(OLD), `x = """\n${inClass(OLD)}`, ['S: member-removed', UNREAD]],
    ['22: a string never closed, old version', `x = """\n${inClass(OLD)}`, inClass(OLD), ['x: member-removed', UNREAD]],
    ['26: the receiver dropped', inClass(OLD), inClass('def init(): pass'), ["NOTE 'S.init'"]],
    ['29: a header unreadable on one side', inClass(OLD), inClass('def init(self, 1 +): pass'), [expect.stringMatching(/^NOTE /)]],
    ['29: a header unreadable on both sides', inClass('def init(self, 1 +): pass'), inClass('def init(self, 2 +): pass'), [expect.stringMatching(/^NOTE /)]],
    ['30: in a class', inClass(`if X:\n    ${OLD}`), inClass(`if X:\n    ${NEW}`), ["NOTE 'S.init'"]],
    ['31: the method of a conditional class', `if X:\n    class S:\n        ${OLD}\n`, `if X:\n    class S:\n        ${NEW}\n`, [expect.stringContaining("'S.init'")]],
    ['32: also defined in a condition', inClass(OLD), inClass(`${OLD}\nif X:\n    ${NEW}`), ["NOTE 'S.init'"]],
    ['32: also assigned', inClass(OLD), inClass(`${OLD}\ninit = other`), ["NOTE 'S.init'"]],
    ['35: an `@overload` line alone', overloads('self', 'self, a=None'), overloads('self, b', 'self, a=None'), ["NOTE 'S.init'"]],
    ['35: a setter', accessors('self'), accessors('self', 'self, v, w'), ["NOTE 'S.size'"]],
    ['37: a private base class', `class _Base:\n    ${OLD}\nclass S(_Base): pass\n`, `class _Base:\n    ${NEW}\nclass S(_Base): pass\n`, ["NOTE '_Base.init'"]],
    ['new constructor with a required parameter', inClass('x = 1'), inClass('x = 1\ndef __init__(self, a): pass'), ["NOTE 'S.__init__'"]],
  ])('row %s: is one note', (_row, before, after, expected) => {
    expect(summary(before, after)).toEqual(expected);
    expect(summary(before, before)).toEqual([]);
  });

  describe('row 59: a side that was not read', () => {
    const MARKS = `# a${'\u0301'.repeat(40)}\n`;
    const CAP = `#${'x'.repeat(MAX_PYTHON_SOURCE_CHARS)}\n`;
    const BROKEN = 'def (:\n';
    const F = 'def f(a): pass\n';
    const G = 'def f(a, b): pass\n';
    const KEEP = 'def keep(): pass\n';
    const NOTE = expect.stringMatching(/^NOTE /);

    it.each([['marks', MARKS], ['the size cap', CAP], ['a syntax error', BROKEN], ['syntax the grammar lacks', 'a = 1\nb = t"{a}"\n']])('keeps what changed at the top level: %s', (_case, unread) => {
      expect(summary(F + KEEP, KEEP + unread)).toEqual(['f: member-removed', NOTE]);
      expect(summary(F + KEEP, G + KEEP + unread)).toEqual(['f: parameter-added-required', NOTE]);
      expect(summary(F + KEEP + unread, KEEP)).toEqual(expect.arrayContaining(['f: member-removed', NOTE]));
      expect(summary(F + KEEP, F + KEEP + unread)).toEqual([NOTE]);
      expect(summary(`def _f(a): pass\n${KEEP}`, KEEP + unread)).toEqual([NOTE]);
    });

    it.each([
      ['a definition moved into `if`', F, `if X:\n    ${F}`],
      ['an unchanged overload', `@overload\n${F}${G}`, `@overload\n${F}${G}`],
    ])('leaves to the parser what it read: %s', (_case, before, after) => {
      expect(summary(before, after + BROKEN)).toEqual([NOTE]);
    });

    it.each([
      ['parameters', 'def f(a, x=t"{y}"): pass\n', 'def f(a, b, x=t"{y}"): pass\n'],
      ['a decorator', `@d(t"{y}")\n${F}`, `@d(t"{y}")\n${G}`],
    ])('reads by text a header the parser could not: %s', (_case, before, after) => {
      expect(summary(before + KEEP, after + KEEP)).toEqual(['f: parameter-added-required', NOTE]);
      expect(summary(before + KEEP, KEEP)).toEqual(expect.arrayContaining(['f: member-removed']));
      // Once each: the parser reports `g`, the text scan sees it too.
      expect(summary(`${before}def g(): pass\n`, before)).toEqual(['g: member-removed']);
    });

    it('does not follow a star import for a function still declared in the part that was not read', async () => {
      const after = `${MARKS}from .other import *\n${G}`;
      const changes = analyzer.analyzeBreakingChanges(file, F, after);
      const { results } = await analyzer.resolveReexportedRemovals(file, F, after, changes, async () => ({ filePath: path.join('/repo', 'pkg', 'other.py'), content: F }));
      expect(results).toEqual(changes);
      expect(results[0].breakingChanges.map((change) => change.type)).toEqual(['parameter-added-required']);
    });

    it.each([
      ['a new parameter', 'def f(a, b, x=t"{y}"): pass\n', ['parameter-added-required']],
      ['no change', '@d(t"{y}")\ndef f(a): pass\n', []],
    ])('compares by text a moved function whose header the parser could not read, not a namesake behind it: %s', async (_case, moved, expected) => {
      const modules: Record<string, string> = { '.mid': `from .other import *\n${moved}`, '.other': 'def f(a, z): pass\n' };
      const after = 'from .mid import *\n';
      const { results, limitations } = await analyzer.resolveReexportedRemovals(file, F, after, analyzer.analyzeBreakingChanges(file, F, after),
        async (_from, specifier) => ({ filePath: path.join('/repo', 'pkg', `${specifier.slice(1)}.py`), content: modules[specifier] }));
      expect(results.flatMap((result) => result.breakingChanges.map((change) => change.type))).toEqual(expected);
      expect(limitations).toEqual([expect.stringContaining('compared by text')]);
    });

    it('says that a symbol asked for may be in the part that was not read, instead of calling it unknown', () => {
      const [only, ...others] = analyzer.analyzeBreakingChanges(file, `${KEEP}def (:\n`, `${KEEP}def (:\n`, 'missing');
      expect(others).toEqual([]);
      expect(only.hasBreakingChanges).toBe(false);
      expect(JSON.stringify(only)).toContain("'missing' was not found in the code that could be read");
    });

    it('reports only the symbol asked for, with the note', () => {
      const ask = (symbol: string) => analyzer.analyzeBreakingChanges(file, `${F}def g(): pass\n${KEEP}`, KEEP + MARKS, symbol);
      const note = expect.stringMatching(/^Not compared: .*combining marks/);
      expect(ask('f')).toMatchObject([{ symbolName: 'f', breakingChanges: [{ type: 'member-removed' }], nonBreakingChanges: [note] }]);
      expect(ask('keep')).toMatchObject([{ breakingChanges: [], nonBreakingChanges: [note] }]);
    });

    it('finds the symbol asked for when only the old version was not read', () => {
      expect(analyzer.analyzeBreakingChanges(file, F + KEEP + MARKS, KEEP, 'f'))
        .toMatchObject([{ symbolName: 'f', breakingChanges: [{ type: 'member-removed' }], nonBreakingChanges: [expect.stringContaining('combining marks')] }]);
    });

    it.each(['missing', 'new'])('gives only the note for %s, that the old version of a file over a limit does not have', (symbol) => {
      const [only, ...others] = analyzer.analyzeBreakingChanges(file, KEEP, `${KEEP}def new(a): pass\n${MARKS}`, symbol);
      expect(others).toEqual([]);
      expect(only).toMatchObject({ breakingChanges: [], nonBreakingChanges: [expect.stringMatching(/^Not compared: .*combining marks/)] });
    });

    it.each([
      ['a stub', 'def f(a): pass\n', 't"x"', 't"x"'],
      ['a class', 'class f: pass\n', 't"x"', 't"x"'],
      ['a stub, once the header is unreadable', 'def f(a): pass\n', '1', 't"x"'],
    ])('compares by text a header the parser could not read, not the definition it replaces: %s', (_case, first, before, after) => {
      const results = analyzer.analyzeBreakingChanges(file, `${first}def f(a, x=${before}): pass\n`, `${first}def f(a, b, x=${after}): pass\n`);
      expect(results.flatMap((result) => result.breakingChanges.map((change) => change.type))).toContain('parameter-added-required');
      expect(JSON.stringify(results)).toContain("Not compared: 'f'");
    });

    it.each([
      ['an earlier definition changed, the unreadable header that replaces it did not', 'def f(a): pass\ndef f(a, x=t"x"): pass\n', 'def f(a, b): pass\ndef f(a, x=t"x"): pass\n'],
      ['an unreadable header changed, the definition that replaces it did not', 'def f(a, x=t"x"): pass\ndef f(a): pass\n', 'def f(a, b, x=t"x"): pass\ndef f(a): pass\n'],
    ])('reports no change of a function when only a replaced definition changed: %s', (_case, old, now) => {
      expect(analyzer.analyzeBreakingChanges(file, old, now).flatMap((result) => result.breakingChanges)).toEqual([]);
    });

    it('reports nothing on a function that a variable replaces in both versions', () => {
      const [old, now] = ['def f(): pass\nf = 1\n', 'def f(a, x=t"x"): pass\nf = 1\n'];
      expect(analyzer.analyzeBreakingChanges(file, old, now).flatMap((result) => result.breakingChanges)).toEqual([]);
    });

    it.each([
      ['alone', 'def f(a, x=t"x"): pass\n', ''],
      ['after an earlier definition', 'def f(a, c=1): pass\ndef f(a, x=t"x"): pass\n', ''],
      ['before another function', 'def f(a, x=t"x"): pass\n', 'def k(): pass\n'],
    ])('reports a definition added after an unchanged unreadable header: %s', (_case, head, tail) => {
      const breaking = analyzer.analyzeBreakingChanges(file, head + tail, `${head}def f(): pass\n${tail}`).flatMap((result) => result.breakingChanges);
      expect(breaking).toContainEqual(expect.objectContaining({ type: 'parameter-removed' }));
    });

    const T_HEADER = 'def f(a, x=t"x"): pass\n';
    const GETTER = 'class K:\n    @property\n    def p(self) -> int: pass\n    @p.setter\n    def p(self, v=t"x"): pass\n';
    it.each([
      ['a generic function added after it', 'f', `def f(a, b): pass\n${T_HEADER}`, `def f(a, b): pass\n${T_HEADER}def f[T](): pass\n`],
      ['a header split after `def` added after it', 'f', `def f(a, b): pass\n${T_HEADER}`, `def f(a, b): pass\n${T_HEADER}def \\\nf(): pass\n`],
      ['a decorated generic function added after it', 'f', T_HEADER, `${T_HEADER}@d\ndef f[T](a, *, k): pass\n`],
      ['a function that replaces the variable after it', 'f', `${T_HEADER}f = 2\n`, `${T_HEADER}f = 2\ndef f(): pass\n`],
      ['a method added after it', 'K.m', 'class K:\n    def m(self, a, x=t"x"): pass\n', 'class K:\n    def m(self, a, x=t"x"): pass\n    def m(self): pass\n'],
      ['the return type of the getter before it', 'K.p', GETTER, GETTER.replace('int', 'str')],
      ['the getter before it is no longer a property', 'K.p', GETTER, GETTER.replace('    @property\n', '')],
    ])('says that a name with an unreadable header is not compared when its definitions changed: %s', (_case, name, old, now) => {
      expect(JSON.stringify(analyzer.analyzeBreakingChanges(file, old, now))).toContain(`Not compared: '${name}'`);
      // Another name changed: nothing to say about this one.
      for (const source of [old, now]) expect(analyzer.analyzeBreakingChanges(file, source, `${source}z = 1\n`)).toEqual([]);
    });

    it('says nothing when a readable function replaces a variable', () => {
      expect(analyzer.analyzeBreakingChanges(file, 'f = 2\n', 'f = 2\ndef f(): pass\n')).toEqual([]);
    });

    // The grammar drops the decorator there, and `a` would be taken for `self`.
    it.each([
      ['first in the class', '', '@staticmethod\n# c\n'],
      ['after another member', '    x = 1\n', '@staticmethod\n  # c\n'],
      ['between two decorators', '', '@staticmethod\n# c\n    @keep\n'],
    ])('does not compare a method cut off from its decorator by a comment: %s', (_case, start, cut) => {
      const source = (decorators: string) => `class K:\n${start}    ${decorators}    def m(a, b): pass\n    def n(self): pass\n`;
      const whole = source(cut.replace(/ *# c\n/, ''));
      for (const [old, now] of [[whole, source(cut)], [source(cut), whole]]) {
        const results = analyzer.analyzeBreakingChanges(file, old, now);
        expect(results.flatMap((result) => result.breakingChanges)).toEqual([]);
        expect(JSON.stringify(results)).toContain("Not compared: 'K.m'");
      }
      expect(analyzer.analyzeBreakingChanges(file, source(cut), source(cut))).toEqual([]);
    });

    it.each([
      ['a stray bracket above its decorator', ')\n  @a\n'],
      ['a class whose body is lost above it', 'class C:\n)\n  @a\n'],
    ])('compares a module function with %s', (_case, broken) => {
      const results = analyzer.analyzeBreakingChanges(file, `${broken}def f(a): pass\n`, `${broken}def f(a, b): pass\n`);
      expect(results.flatMap((result) => result.breakingChanges.map((change) => change.type))).toEqual(['parameter-added-required']);
    });

    it('keeps a function when a definition in a block, with a header the parser could not read, has its name', () => {
      const source = (parameters: string) => `def f(${parameters}): pass\nif x:\n    def f(a, x=t"x"): pass\n`;
      const results = analyzer.analyzeBreakingChanges(file, source('a'), source('a, b'));
      expect(results.flatMap((result) => result.breakingChanges.map((change) => change.type))).toEqual(['parameter-added-required']);
    });

    it('still compares the methods around the one cut off from its decorator', () => {
      const source = (parameters: string) => `class K:\n    @staticmethod\n# c\n    def m(a, b): pass\n    def n(${parameters}): pass\n`;
      expect(analyzer.analyzeBreakingChanges(file, source('self'), source('self, z')))
        .toContainEqual(expect.objectContaining({ breakingChanges: [expect.objectContaining({ type: 'parameter-added-required' })] }));
    });

    it('compares a function moved out of a file that was not read', () => {
      const target = { filePath: path.join('/repo', 'pkg', 'impl.py'), importedName: 'f' };
      expect(analyzer.compareMovedRemoval(file, F + MARKS, 'f', { ...target, content: G })?.breakingChanges.map((change) => change.type)).toEqual(['parameter-added-required']);
      expect(analyzer.compareMovedRemoval(file, F + MARKS, 'f', { ...target, content: F })?.breakingChanges).toEqual([]);
    });
  });

  it('row 33: a method lost to a second class of the same name is never silent', () => {
    const results = summary(inClass(OLD), `${inClass(OLD)}class S:\n    x = 1\n`);
    expect(results.join()).toContain('S.init');
  });

  it.each([
    ['17: a keyword argument at column 0', 'x = dict(\nfoo=2)\n', 'x = dict(\nbar=2)\n'],
    ['20: a string continued over CRLF', 'x = "a\\\r\ndef f(x):"\r\n', 'x = "a\\\r\ndef f(x, y):"\r\n'],
    ['34: overloads', overloads('self', 'self, a=None'), `${overloads('self', 'self, a=None')}# more\n`],
    ['34: property accessors', accessors('self'), `${accessors('self')}# more\n`],
    ['34: a wrapper and an async method', inClass(`@functools.wraps(f)\n${OLD}\nasync def g(self): pass`), inClass(`@functools.wraps(f)\ndef init(self): return 1\nasync def g(self): return 2`)],
    ['36: a function and a class in a function', 'def f():\n    def g(a): pass\n    class C:\n        def m(self): pass\n', 'def f():\n    def g(a, b): pass\n    class C:\n        def m(self, a): pass\n'],
    ['40: a ligature', inClass('def ﬁx(self): pass'), inClass('def fix(self): pass')],
    ['40: an accent composed or not', inClass('def caf\u00e9(self): pass'), inClass('def cafe\u0301(self): pass')],
    ['a private method', inClass(`def _init(self): pass`), inClass(`def _init(self, a): pass`)],
    ['a private class nobody inherits', `class _S:\n    ${OLD}\n`, `class _S:\n    ${NEW}\n`],
  ])('row %s: gives nothing', (_row, before, after) => {
    expect(summary(before, after)).toEqual([]);
  });

  it('row 21: nested quotes in an f-string hide nothing after them', () => {
    const at = (method: string) => `A = f"{'''\n'''}"\n${inClass(method)}`;
    expect(summary(at(OLD), at(NEW))).not.toEqual([]);
  });

  it('row 2: a name defined many times gives at most one note', () => {
    const at = (last: string) => inClass(OLD).repeat(2_000) + inClass(last);
    expect(summary(at(OLD), at(NEW))).toEqual([ADDED]);
  });

  it('row 5: a file over the limit gives one note, not a removal', () => {
    const results = summary(inClass(OLD), `${inClass(OLD)}#${'x'.repeat(MAX_PYTHON_SOURCE_CHARS)}`);
    expect(results).toEqual([`NOTE the new version: ${PYTHON_SOURCE_LIMIT}`]);
    expect(summary(inClass(OLD), `${inClass(OLD)}#${'x'.repeat(MAX_PYTHON_SOURCE_CHARS)}`, 'S.init')).toEqual(results);
  });

  it('row 41: names three definitions, then counts the others', () => {
    const at = (parameters: string) => `if X:\n${Array.from({ length: 5_000 }, (_, i) => `    def f${i}(${parameters}): pass\n`).join('')}`;
    expect(summary(at('a'), at('a, b'))).toEqual(["NOTE 'f0', 'f1', 'f2' and 4997 more"]);
  });

  it('row 42: a note holds names, never the text of a header', () => {
    const at = (hostile: string) => inClass(`if X:\n    def init(self, a='${hostile}'): pass`);
    const [note] = analyzer.analyzeBreakingChanges(file, at('x'), at('<b>`|@user](http://x)\u202E'))[0].nonBreakingChanges;
    expect(note).toContain("'S.init'");
    expect(note).not.toMatch(/<b>|@user|http|\u202E|`|\|/);
  });

  it('row 43: a note stays with a filter on another name, without an absolute path', () => {
    const at = (method: string) => `def g(a): pass\nif X:\n    ${method}\n`;
    const results = analyzer.analyzeBreakingChanges(file, at(OLD), at(NEW), 'g');
    expect(results.map((result) => result.symbolName)).toEqual(['shapes.py']);
    expect(JSON.stringify(results)).not.toContain('/repo');
  });

  describe('with a symbol filter', () => {
    const before = `${inClass(OLD)}def g(a): pass\n`;

    it.each([
      ['the qualified name', `${inClass(NEW)}def g(a): pass\n`, 'S.init', [ADDED]],
      ['the method name alone', `${inClass(NEW)}def g(a): pass\n`, 'init', [ADDED]],
      ['the class', `${inClass(NEW)}def g(a): pass\n`, 'S', [ADDED]],
      ['another name', `${inClass(NEW)}def g(a): pass\n`, 'g', []],
      ['a method of a removed class', 'def g(a): pass\n', 'S.init', ['S: member-removed']],
      ['a name in code that cannot be read', `${before}x = (\n`, 'lost', [expect.stringContaining("'lost' was not found")]],
    ])('answers for %s', (_case, after, name, expected) => {
      const results = summary(before, after, name);
      expect(results).toEqual(expected);
    });

    it('says that a name is new, and refuses an unknown one', () => {
      const [result] = analyzer.analyzeBreakingChanges(file, before, `${before}def h(): pass\n`, 'h');
      expect(result.nonBreakingChanges[0]).toContain("'h' is new");
      expect(() => analyzer.analyzeBreakingChanges(file, before, before, 'nope')).toThrow(/nope/);
      expect(() => analyzer.analyzeBreakingChanges(file, 'print(1)\n', before, 'g')).toThrow('not declared in oldContent');
    });
  });

  describe('row 49: a class moved to another module', () => {
    const old = `class S:\n    def init(self, a, force=None): pass\n`;
    const moved = (content: string) => ({ filePath: path.join('/repo', 'pkg', 'impl.py'), content });
    const changed = 'class S:\n    def init(self, a): pass\n';

    it('is compared with its members, in one result without an argument count', () => {
      const result = analyzer.compareMovedRemoval(file, old, 'S', moved(changed));
      expect(result).toMatchObject({ symbolName: 'S', hasBreakingChanges: true, breakingChanges: [{ type: 'parameter-removed' }] });
      expect(result?.breakingChanges[0]).not.toHaveProperty('breaksCallsWithArgs');
    });

    it('is compared through a re-export', async () => {
      const after = 'from .impl import S\n';
      const removals = analyzer.analyzeBreakingChanges(file, old, after);
      const { results } = await analyzer.resolveReexportedRemovals(file, old, after, removals, async () => moved(changed));
      expect(results.map((result) => [result.symbolName, result.breakingChanges.map((change) => change.type)])).toEqual([['S', ['parameter-removed']]]);
    });

    it('keeps the removal of a method whose class stays', async () => {
      const after = 'from .impl import init\nclass S: pass\n';
      const { results } = await analyzer.resolveReexportedRemovals(file, old, after, analyzer.analyzeBreakingChanges(file, old, after), async () => moved('def init(self, a, force=None): pass\n'));
      expect(results.map((result) => result.breakingChanges.map((change) => change.type))).toEqual([['member-removed']]);
    });

    it('is followed past a re-export that was not read to one that was', async () => {
      const after = 'from .big import *\nfrom .impl import *\n';
      const unread = { filePath: path.join('/repo', 'pkg', 'big.py'), content: `# a${'\u0301'.repeat(40)}\n` };
      const { results } = await analyzer.resolveReexportedRemovals(file, old, after, analyzer.analyzeBreakingChanges(file, old, after),
        async (_from, specifier) => (specifier.endsWith('big') ? unread : moved(changed)));
      expect(results.map((result) => result.breakingChanges.map((change) => change.type))).toEqual([['parameter-removed']]);
    });

    it('has no comparison when the target lacks the class', () => {
      expect(analyzer.compareMovedRemoval(file, old, 'S', moved('x = 1\n'))).toBeUndefined();
    });

    it.each([
      ['named, over the size cap', 'from .impl import S\n', `#${'x'.repeat(MAX_PYTHON_SOURCE_CHARS)}`, 'longer than'],
      ['star, over the size cap', 'from .impl import *\n', `#${'x'.repeat(MAX_PYTHON_SOURCE_CHARS)}`, 'longer than'],
      ['named, with too many marks', 'from .impl import S\n', `# a${'\u0301'.repeat(40)}`, 'combining marks'],
      ['star, with too many marks', 'from .impl import *\n', `# a${'\u0301'.repeat(40)}`, 'combining marks'],
    ])('keeps the removal behind a re-export that was not read: %s (row 56)', async (_case, after, unread, why) => {
      const removals = analyzer.analyzeBreakingChanges(file, old, after);
      const { results, limitations } = await analyzer.resolveReexportedRemovals(file, old, after, removals, async () => moved(`${old}${unread}\n`));
      expect(results).toEqual(removals);
      expect(results.flatMap((result) => result.breakingChanges.map((change) => change.type))).toEqual(['member-removed']);
      expect(limitations).toEqual([expect.stringMatching(new RegExp(`could not be read, because .*${why}`))]);
    });
  });

  it.each([
    ['changed methods (row 1)', (n: number, parameters: string) => `class S:\n${Array.from({ length: n }, (_, i) => `    def m${i}(${parameters}): pass\n`).join('')}`],
    ['conditional definitions', (n: number, parameters: string) => `if X:\n${Array.from({ length: n }, (_, i) => `    def f${i}(${parameters}): pass\n`).join('')}`],
    ['accessors of one property', (n: number, parameters: string) => `class S:\n${`    @p.setter\n    def p(${parameters}): pass\n`.repeat(n)}`],
    ['classes that gain a constructor', (n: number, parameters: string) => Array.from({ length: n }, (_, i) => `class C${i}:\n    def ${parameters === 'self' ? 'a' : '__init__'}(self, b): pass\n`).join('')],
  ])('work grows with the size of the file: %s', (_case, source) => {
    const work = (n: number) => {
      const [before, after] = [source(n, 'self'), source(n, 'self, a')];
      return countArrayScans(() => analyzer.analyzeBreakingChanges(file, before, after));
    };
    // Four times the source: at most twice the linear growth.
    expect(work(2_000) / Math.max(work(500), 1)).toBeLessThan(8);
  }, 60_000);
});

describe('splitLiterals (#958)', () => {
  it.each([
    ['plain literals', '"a" | "b" | 1 | null', ['"a"', '"b"', '1', 'null']],
    ['a pipe inside a string', '"x" | "x | y" | "y"', ['"x"', '"x | y"', '"y"']],
    ['an escaped quote that does not close', '"a\\" | b" | \'c | d\'', ['"a\\" | b"', "'c | d'"]],
    ['a template literal', '`a | b` | "c"', ['`a | b`', '"c"']],
    ['one literal', '"a"', ['"a"']],
  ])('splits %s', (_case, text, parts) => {
    expect(splitLiterals(text)).toEqual(parts);
  });

  it('reports the literal holding a pipe as one added member', () => {
    const [result] = new SignatureAnalyzer().analyzeBreakingChanges('/src/d.ts', 'export interface D { k: "x" | "y"; }', 'export interface D { k: "x" | "x | y" | "y"; }');
    expect(result.breakingChanges).toEqual([expect.objectContaining({ type: 'member-added', description: expect.stringContaining('gained member(s) "x | y":') })]);
  });
});

describe('SignatureAnalyzer - members added to unions and enums (#546)', () => {
  const analyzer = new SignatureAnalyzer();
  const changesOf = (oldContent: string, newContent: string) =>
    analyzer.analyzeBreakingChanges('/src/lang.ts', oldContent, newContent)
      .flatMap((result) => result.breakingChanges.map(({ type, symbolName, severity }) => ({ type, symbolName, severity })));

  it.each([
    ['a member appended', 'export type Lang = "a" | "b";', 'export type Lang = "a" | "b" | "c";', '"c"'],
    ['a lone type widened to a union', 'export type Lang = "a";', 'export type Lang = "a" | "b";', '"b"'],
    ['a member inserted with a leading pipe', 'export type Lang =\n  | "a"\n  | "b";', 'export type Lang =\n  | "a"\n  | "x"\n  | "b";', '"x"'],
    ['object members', 'export type Msg = { t: "i" };', 'export type Msg = { t: "i" } | { t: "c" };', '{ t: "c" }'],
  ])('reports %s as member-added, a warning', (_case, oldContent, newContent, added) => {
    const [result] = analyzer.analyzeBreakingChanges('/src/lang.ts', oldContent, newContent);
    expect(result.breakingChanges).toEqual([expect.objectContaining({ type: 'member-added', severity: 'warning', description: expect.stringContaining(`gained member(s) ${added}`) })]);
  });

  it.each([
    ['a member removed', 'export type Lang = "a" | "b";', 'export type Lang = "a";'],
    ['a member replaced', 'export type Lang = "a" | "b";', 'export type Lang = "a" | "c";'],
    ['a union turned into another type', 'export type Lang = "a" | "b";', 'export type Lang = string;'],
  ])('keeps %s a type-alias-changed warning', (_case, oldContent, newContent) => {
    expect(changesOf(oldContent, newContent)).toEqual([{ type: 'type-alias-changed', symbolName: 'Lang', severity: 'warning' }]);
  });

  it('reports nothing for an unchanged union', () => {
    expect(changesOf('export type Lang = "a" | "b";', 'export type Lang = "a" | "b";')).toEqual([]);
  });

  it.each([
    ['a member appended', 'export enum Color { Red, Green }', 'export enum Color { Red, Green, Blue }',
      [{ type: 'member-added', symbolName: 'Color', severity: 'warning' }]],
    ['a member removed', 'export enum Color { Red = "r", Green = "g" }', 'export enum Color { Red = "r" }',
      [{ type: 'member-removed', symbolName: 'Color.Green', severity: 'error' }]],
    ['a member inserted before implicit values, which shift', 'export enum Color { Red, Green }', 'export enum Color { Red, Blue, Green }',
      [{ type: 'member-type-changed', symbolName: 'Color.Green', severity: 'warning' }, { type: 'member-added', symbolName: 'Color', severity: 'warning' }]],
    ['a string value changed', 'export enum Color { Red = "r" }', 'export enum Color { Red = "red" }',
      [{ type: 'member-type-changed', symbolName: 'Color.Red', severity: 'warning' }]],
    ['implicit values after an explicit number kept', 'export enum Level { Low = 10, High }', 'export enum Level { Low = 10, High = 11 }', []],
    ['a member after a computed one, whose value is unknown both times', 'export const enum Flag { A = 1 << 0, B }', 'export const enum Flag { A = 1 << 0, B }', []],
    ['an enum that is not exported', 'enum Color { Red }', 'enum Color { Red, Blue }', []],
  ])('compares enum members: %s', (_case, oldContent, newContent, expected) => {
    expect(changesOf(oldContent, newContent)).toEqual(expected);
  });

  it('describes the shifted value and leaves a removed enum to the export comparison', () => {
    const [shifted] = analyzer.analyzeBreakingChanges('/src/c.ts', 'export enum Color { Red, Green }', 'export enum Color { Red, Blue, Green }');
    expect(shifted.breakingChanges[0]).toMatchObject({ description: "Value of enum member 'Color.Green' changed from 1 to 2", oldValue: '1', newValue: '2' });
    expect(changesOf('export enum Color { Red }\nexport const x = 1;', 'export const x = 1;')).toEqual([{ type: 'member-removed', symbolName: 'Color', severity: 'error' }]);
  });

  it('keeps union members in extractTypeAliases, and none for other types', () => {
    expect(analyzer.extractTypeAliases('/src/t.ts', 'export type A = "a" | "b";\nexport type B = string;')).toEqual([
      { name: 'A', type: '"a" | "b"', typeParameters: [], unionMembers: ['"a"', '"b"'] },
      { name: 'B', type: 'string', typeParameters: [] },
    ]);
  });

  describe('type text compared in canonical form (#607)', () => {
    const changes = (oldSource: string, newSource: string) => new SignatureAnalyzer().analyzeBreakingChanges('/x/a.ts', oldSource, newSource)
      .flatMap((result) => result.breakingChanges.map((change) => `${change.type}: ${change.description}`));
    const longType = `{ ${Array.from({ length: 12 }, (_, i) => `field${i}?: ReadonlySet<string>`).join('; ')} }`;

    it('sees an optional property that takes a type past 200 characters as non-breaking', () => {
      const shortType = longType.replace(/; field(?:[5-9]|1[01])\?: ReadonlySet<string>/g, '');
      expect(shortType.length).toBeLessThanOrEqual(200);
      expect(changes(`export function f(options: ${shortType}): void {}\n`, `export function f(options: ${longType}): void {}\n`)).toEqual([]);
    });

    it('sees no change in a type longer than 200 characters', () => {
      expect(longType.length).toBeGreaterThan(200);
      const source = `export function f(options: ${longType}): void {}\n`;
      expect(changes(source, source.replace('(options', '(\n  options'))).toEqual([]);
    });

    it('sees no change when a type is only reformatted or commented', () => {
      const before = 'export function f(options: { a?: string; b?: number }): void {}\n';
      const after = 'export function f(options: {\n  /** The a. */\n  a?: string;\n  b?: number; // the b\n}): void {}\n';
      expect(changes(before, after)).toEqual([]);
    });

    it('reports a real change in a long type with its full text, never as unknown', () => {
      const before = `export function f(options: ${longType}): void {}\n`;
      const after = `export function f(options: ${longType.replace('field0?: ReadonlySet<string>', 'field0: number')}): void {}\n`;
      const reported = changes(before, after);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toContain('parameter-type-changed');
      expect(reported[0]).toContain('field0: number');
      expect(reported[0]).not.toContain("'unknown'");
    });

    it('keeps an optional option added to a commented, multi-line destructured parameter non-breaking', () => {
      const before = 'export function f(root: string, { a = 1, b = 2 }: { a?: number; b?: number } = {}): void {}\n';
      const comment = '/** A new option, shared by every call of one pass; its comment alone pushes the declared type text past the two hundred characters the analyzer once read as unknown. */';
      const after = `export function f(root: string, { a = 1, b = 2, c = 3 }: {\n  a?: number; b?: number;\n  ${comment}\n  c?: number;\n} = {}): void {}\n`;
      expect(after.slice(after.indexOf(': {') + 2, after.indexOf('} =') + 1).length).toBeGreaterThan(200);
      expect(changes(before, after)).toEqual([]);
      const nonBreaking = new SignatureAnalyzer().analyzeBreakingChanges('/x/a.ts', before, after).flatMap((result) => result.nonBreakingChanges);
      expect(nonBreaking).toEqual(expect.arrayContaining([expect.stringContaining("gained field 'c'"), expect.stringContaining('gained optional properties')]));
    });
  });
});
