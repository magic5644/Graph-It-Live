import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ReverseIndex } from '../../src/analyzer/ReverseIndex';
import { Dependency, FileHash } from '../../src/analyzer/types';
import { normalizePath } from '../../src/shared/path';
import { countBigWalks } from './callgraph/bigWalkCounter';

describe('ReverseIndex', () => {
    const rootDir = '/test/project';
    let index: ReverseIndex;

    beforeEach(() => {
        index = new ReverseIndex(rootDir);
    });

    describe('addDependencies', () => {
        it('should add dependencies to the reverse index', () => {
            const sourcePath = '/test/project/src/a.ts';
            const dependencies: Dependency[] = [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
                { path: '/test/project/src/c.ts', type: 'import', line: 2, module: './c' },
            ];

            index.addDependencies(sourcePath, dependencies);

            // Check that b.ts knows it's referenced by a.ts
            const refsToB = index.getReferencingFiles('/test/project/src/b.ts');
            expect(refsToB).toHaveLength(1);
            expect(refsToB[0].path).toBe(sourcePath);
            expect(refsToB[0].type).toBe('import');
            expect(refsToB[0].line).toBe(1);

            // Check that c.ts knows it's referenced by a.ts
            const refsToC = index.getReferencingFiles('/test/project/src/c.ts');
            expect(refsToC).toHaveLength(1);
            expect(refsToC[0].path).toBe(sourcePath);
        });

        it('should handle multiple sources referencing the same target', () => {
            const depFromA: Dependency[] = [
                { path: '/test/project/src/shared.ts', type: 'import', line: 1, module: './shared' },
            ];
            const depFromB: Dependency[] = [
                { path: '/test/project/src/shared.ts', type: 'import', line: 5, module: '../shared' },
            ];

            index.addDependencies('/test/project/src/a.ts', depFromA);
            index.addDependencies('/test/project/src/b.ts', depFromB);

            const refs = index.getReferencingFiles('/test/project/src/shared.ts');
            expect(refs).toHaveLength(2);
            expect(refs.map(r => r.path).sort()).toEqual([
                '/test/project/src/a.ts',
                '/test/project/src/b.ts',
            ]);
        });

        it('should replace old dependencies when re-adding from same source', () => {
            const sourcePath = '/test/project/src/a.ts';
            
            // First add
            index.addDependencies(sourcePath, [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
                { path: '/test/project/src/c.ts', type: 'import', line: 2, module: './c' },
            ]);

            // Re-add with different deps (c.ts removed, d.ts added)
            index.addDependencies(sourcePath, [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
                { path: '/test/project/src/d.ts', type: 'import', line: 3, module: './d' },
            ]);

            // c.ts should no longer have reference from a.ts
            expect(index.getReferencingFiles('/test/project/src/c.ts')).toHaveLength(0);
            
            // d.ts should now have reference from a.ts
            expect(index.getReferencingFiles('/test/project/src/d.ts')).toHaveLength(1);
            
            // b.ts should still have reference from a.ts
            expect(index.getReferencingFiles('/test/project/src/b.ts')).toHaveLength(1);
        });

        it('should store file hash when provided', () => {
            const sourcePath = '/test/project/src/a.ts';
            const fileHash: FileHash = { mtime: 1234567890, size: 1024 };

            index.addDependencies(sourcePath, [], fileHash);

            expect(index.getFileHash(sourcePath)).toEqual(fileHash);
            expect(index.hasFile(sourcePath)).toBe(true);
        });
    });

    describe('removeDependenciesFromSource', () => {
        it('should remove all entries from a source file', () => {
            const sourcePath = '/test/project/src/a.ts';
            index.addDependencies(sourcePath, [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
                { path: '/test/project/src/c.ts', type: 'import', line: 2, module: './c' },
            ]);

            index.removeDependenciesFromSource(sourcePath);

            expect(index.getReferencingFiles('/test/project/src/b.ts')).toHaveLength(0);
            expect(index.getReferencingFiles('/test/project/src/c.ts')).toHaveLength(0);
            expect(index.hasFile(sourcePath)).toBe(false);
        });

        it('adds and drops a side-effect import as the source is re-indexed (#515)', () => {
            const source = '/test/project/src/main.ts';
            const side = '/test/project/src/side.ts';
            const bare: Dependency = { path: side, type: 'side-effect', line: 1, module: './side' };

            index.addDependencies(source, [bare]);
            expect(index.getReferencingFiles(side)).toEqual([
                { path: source, type: 'side-effect', line: 1, module: './side' },
            ]);

            // Watch mode: the bare import is deleted, the file is re-indexed with no dependency.
            index.removeDependenciesFromSource(source);
            index.addDependencies(source, []);
            expect(index.getReferencingFiles(side)).toHaveLength(0);

            // ...and added again.
            index.removeDependenciesFromSource(source);
            index.addDependencies(source, [bare]);
            expect(index.getReferencingFiles(side)).toHaveLength(1);
        });

        it('should not affect other sources', () => {
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/shared.ts', type: 'import', line: 1, module: './shared' },
            ]);
            index.addDependencies('/test/project/src/b.ts', [
                { path: '/test/project/src/shared.ts', type: 'import', line: 5, module: './shared' },
            ]);

            index.removeDependenciesFromSource('/test/project/src/a.ts');

            const refs = index.getReferencingFiles('/test/project/src/shared.ts');
            expect(refs).toHaveLength(1);
            expect(refs[0].path).toBe('/test/project/src/b.ts');
        });

        it('keeps empty target maps until getReferencingFiles evicts them lazily', () => {
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/shared.ts', type: 'import', line: 1, module: './shared' },
            ]);

            index.removeDependenciesFromSource('/test/project/src/a.ts');
            expect(index.getEmptyMapCount()).toBe(1);

            expect(index.getReferencingFiles('/test/project/src/shared.ts')).toEqual([]);
            expect(index.getEmptyMapCount()).toBe(0);
        });

        const sharedDep: Dependency = { path: 'C:\\proj\\src\\shared.ts', type: 'import', line: 1, module: './shared' };

        it('removes Windows-path sources whatever the separators and drive case', () => {
            index.addDependencies('C:\\proj\\src\\a.ts', [sharedDep]);

            index.removeDependenciesFromSource('c:/proj/src/a.ts');

            expect(index.getReferencingFiles('c:/proj/src/shared.ts')).toEqual([]);
        });

        it('re-adds a source after its empty target map was evicted', () => {
            index.addDependencies('/test/project/src/a.ts', [sharedDep]);
            index.removeDependenciesFromSource('/test/project/src/a.ts');
            expect(index.getReferencingFiles(sharedDep.path)).toEqual([]);

            index.addDependencies('/test/project/src/a.ts', [sharedDep]);
            index.removeDependenciesFromSource('/test/project/src/a.ts');

            expect(index.getCallerCount(sharedDep.path)).toBe(0);
        });

        it('removes entries restored by deserialize', () => {
            index.addDependencies('C:\\proj\\src\\a.ts', [sharedDep]);
            const restored = ReverseIndex.deserialize(index.serialize(), rootDir)!;

            restored.removeDependenciesFromSource('c:/proj/src/a.ts');

            expect(restored.getCallerCount(sharedDep.path)).toBe(0);
        });

        it('forgets sources dropped by clear', () => {
            index.addDependencies('/test/project/src/a.ts', [sharedDep]);
            index.clear();
            index.addDependencies('/test/project/src/b.ts', [sharedDep]);

            index.removeDependenciesFromSource('/test/project/src/a.ts');

            expect(index.getCallerCount(sharedDep.path)).toBe(1);
        });
    });

    describe('getReferencingFiles', () => {
        it('should return empty array for unknown targets', () => {
            const refs = index.getReferencingFiles('/test/project/src/unknown.ts');
            expect(refs).toEqual([]);
        });

        it('should return correct dependency info', () => {
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/b.ts', type: 'require', line: 10, module: './b' },
            ]);

            const refs = index.getReferencingFiles('/test/project/src/b.ts');
            expect(refs).toHaveLength(1);
            expect(refs[0]).toEqual({
                path: '/test/project/src/a.ts',
                type: 'require',
                line: 10,
                module: './b',
            });
        });
    });

    describe('isFileStale', () => {
        it('should return true for unknown files', () => {
            const hash: FileHash = { mtime: 1234567890, size: 1024 };
            expect(index.isFileStale('/test/project/src/unknown.ts', hash)).toBe(true);
        });

        it('should return false for unchanged files', () => {
            const hash: FileHash = { mtime: 1234567890, size: 1024 };
            index.addDependencies('/test/project/src/a.ts', [], hash);

            expect(index.isFileStale('/test/project/src/a.ts', hash)).toBe(false);
        });

        it('should return true when mtime changes', () => {
            const oldHash: FileHash = { mtime: 1234567890, size: 1024 };
            const newHash: FileHash = { mtime: 1234567999, size: 1024 };
            
            index.addDependencies('/test/project/src/a.ts', [], oldHash);
            
            expect(index.isFileStale('/test/project/src/a.ts', newHash)).toBe(true);
        });

        it('should return true when size changes', () => {
            const oldHash: FileHash = { mtime: 1234567890, size: 1024 };
            const newHash: FileHash = { mtime: 1234567890, size: 2048 };
            
            index.addDependencies('/test/project/src/a.ts', [], oldHash);
            
            expect(index.isFileStale('/test/project/src/a.ts', newHash)).toBe(true);
        });
    });

    describe('hasEntries / hasFile', () => {
        it('hasEntries should return false for empty index', () => {
            expect(index.hasEntries()).toBe(false);
        });

        it('hasEntries should return true when index has entries', () => {
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
            ]);
            expect(index.hasEntries()).toBe(true);
        });

        // A Python-only workspace whose files import nothing local failed the dead-code scan (#774).
        it('hasEntries is true once a file is indexed, even without any import edge', () => {
            index.addDependencies('/test/project/src/a.py', [], { mtime: 1, size: 1 });
            expect(index.hasEntries()).toBe(true);
        });

        it('hasFile should track indexed files', () => {
            expect(index.hasFile('/test/project/src/a.ts')).toBe(false);
            
            index.addDependencies('/test/project/src/a.ts', [], { mtime: 123, size: 100 });
            
            expect(index.hasFile('/test/project/src/a.ts')).toBe(true);
        });
    });

    describe('clear', () => {
        it('should remove all entries', () => {
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
            ], { mtime: 123, size: 100 });

            index.clear();

            expect(index.hasEntries()).toBe(false);
            expect(index.hasFile('/test/project/src/a.ts')).toBe(false);
            expect(index.indexedFileCount).toBe(0);
        });
    });

    describe('getStats', () => {
        it('should return correct statistics', () => {
            // Add some data
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/shared.ts', type: 'import', line: 1, module: './shared' },
            ], { mtime: 123, size: 100 });
            
            index.addDependencies('/test/project/src/b.ts', [
                { path: '/test/project/src/shared.ts', type: 'import', line: 1, module: './shared' },
                { path: '/test/project/src/utils.ts', type: 'import', line: 2, module: './utils' },
            ], { mtime: 456, size: 200 });

            const stats = index.getStats();
            
            expect(stats.indexedFiles).toBe(2); // a.ts and b.ts
            expect(stats.targetFiles).toBe(2); // shared.ts and utils.ts
            expect(stats.totalReferences).toBe(3); // 1 from a.ts + 2 from b.ts
        });
    });

    describe('serialize / deserialize', () => {
        it('omits orphaned target paths from persisted data after a rename', () => {
            const source = '/test/project/src/app.ts';
            const oldPath = '/test/project/src/old.ts';
            const newPath = '/test/project/src/new.ts';
            index.addDependencies(source, [{ path: oldPath, type: 'import', line: 1, module: './old' }]);
            index.addDependencies(source, [{ path: newPath, type: 'import', line: 1, module: './new' }]);

            const serialized = index.serialize();
            expect(serialized.reverseMap).not.toHaveProperty(oldPath);
            expect(serialized.reverseMap[newPath]).toHaveLength(1);
            const restored = ReverseIndex.deserialize(serialized, rootDir)!;
            expect(restored.getReferencingFiles(newPath)).toHaveLength(1);
            expect(restored.getReferencingFiles(oldPath)).toEqual([]);
            // Serialization must not eagerly delete maps used by in-flight indexing.
            expect(index.getEmptyMapCount()).toBe(1);
        });

        it('should serialize and deserialize correctly', () => {
            // Setup some data
            index.addDependencies('/test/project/src/a.ts', [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
                { path: '/test/project/src/c.ts', type: 'require', line: 5, module: './c' },
            ], { mtime: 1234567890, size: 1024 });

            index.addDependencies('/test/project/src/d.ts', [
                { path: '/test/project/src/b.ts', type: 'dynamic', line: 10, module: './b' },
            ], { mtime: 9876543210, size: 2048 });

            // Serialize
            const serialized = index.serialize();
            
            expect(serialized.version).toBe(12);
            expect(serialized.rootDir).toBe(rootDir);
            expect(serialized.timestamp).toBeGreaterThan(0);

            // Deserialize
            const restored = ReverseIndex.deserialize(serialized, rootDir);
            
            expect(restored).not.toBeNull();
            expect(restored!.indexedFileCount).toBe(2);
            
            // Check restored data
            const refsToB = restored!.getReferencingFiles('/test/project/src/b.ts');
            expect(refsToB).toHaveLength(2);
            
            const refsToC = restored!.getReferencingFiles('/test/project/src/c.ts');
            expect(refsToC).toHaveLength(1);
            expect(refsToC[0].type).toBe('require');

            // Check file hashes are restored
            expect(restored!.getFileHash('/test/project/src/a.ts')).toEqual({ mtime: 1234567890, size: 1024 });
        });

        it('AC16.3 rejects a version 9 file (1.26.x): C# edges were folder-based then (#886)', () => {
            const serialized = index.serialize();
            serialized.version = 9;

            expect(ReverseIndex.deserialize(serialized, rootDir)).toBeNull();
        });

        it('AC6 rejects a version 10 file: C# edges were bound workspace-wide, not per project (#898)', () => {
            const serialized = index.serialize();
            serialized.version = 10;

            expect(ReverseIndex.deserialize(serialized, rootDir)).toBeNull();
        });

        it('should reject wrong version', () => {
            const serialized = index.serialize();
            serialized.version = 999;

            const restored = ReverseIndex.deserialize(serialized, rootDir);
            expect(restored).toBeNull();
        });

        it('should reject wrong rootDir', () => {
            const serialized = index.serialize();

            const restored = ReverseIndex.deserialize(serialized, '/different/root');
            expect(restored).toBeNull();
        });
    });

    describe('getFileHashFromDisk', () => {
        it('should return null for non-existent files', async () => {
            const hash = await ReverseIndex.getFileHashFromDisk('/non/existent/file.ts');
            expect(hash).toBeNull();
        });

        // Note: Testing actual file hash would require file fixtures
        // which is done in integration tests
    });

    describe('validateIndex', () => {
        it('should return valid for empty index', async () => {
            const result = await index.validateIndex();
            
            expect(result.isValid).toBe(true);
            expect(result.staleFiles).toEqual([]);
            expect(result.missingFiles).toEqual([]);
            expect(result.stalePercentage).toBe(0);
        });

        it('should detect missing files', async () => {
            // Add a file that doesn't exist on disk
            index.addDependencies('/non/existent/file.ts', [
                { path: '/test/project/src/b.ts', type: 'import', line: 1, module: './b' },
            ], { mtime: 123, size: 100 });

            const result = await index.validateIndex();
            
            expect(result.missingFiles).toContain('/non/existent/file.ts');
            expect(result.stalePercentage).toBe(1); // 100% stale
        });

        // Branch Watch passes the paths a branch deletes in filesToCheck (#313).
        describe('deleted paths in filesToCheck', () => {
            let tmpDir: string;
            let kept: string;

            beforeEach(async () => {
                tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-deleted-'));
                kept = path.join(tmpDir, 'kept.ts');
                fs.writeFileSync(kept, 'export const x = 1;\n');
                index = new ReverseIndex(tmpDir);
                const hash = await ReverseIndex.getFileHashFromDisk(kept);
                index.addDependencies(kept, [], hash ?? undefined);
            });

            afterEach(() => {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            });

            it('does not report a deleted path that is no longer indexed as missing', async () => {
                const deleted = path.join(tmpDir, 'deleted.ts');

                const result = await index.validateIndex(0, [kept], [kept, deleted]);

                expect(result.missingFiles).toEqual([]);
                expect(result.staleFiles).toEqual([]);
                expect(result.isValid).toBe(true);
            });

            it('reports a deleted path that is still indexed as missing', async () => {
                const deleted = path.join(tmpDir, 'deleted.ts');
                index.addDependencies(deleted, [], { mtime: 1, size: 1 });

                const result = await index.validateIndex(0, [kept], [kept, deleted]);

                expect(result.missingFiles).toEqual([normalizePath(deleted)]);
                expect(result.isValid).toBe(false);
            });

            it('matches Windows-shaped deleted paths against normalized index keys', async () => {
                const winIndex = new ReverseIndex('C:\\proj');
                winIndex.addDependencies('C:\\proj\\src\\still.ts', [], { mtime: 1, size: 1 });

                const result = await winIndex.validateIndex(0, [], ['c:\\proj\\src\\still.ts', 'C:\\proj\\src\\gone.ts']);

                expect(result.missingFiles).toEqual(['c:/proj/src/still.ts']);
            });
        });
    });

    describe('performance characteristics', () => {
        it('getReferencingFiles should be O(1) lookup', () => {
            const targetPath = '/test/project/src/popular.ts';
            for (let i = 0; i < 1000; i++) {
                index.addDependencies(`/test/project/src/file${i}.ts`, [
                    { path: targetPath, type: 'import', line: 1, module: './popular' },
                    { path: `/test/project/src/other${i}.ts`, type: 'import', line: 2, module: `./other${i}` },
                ], { mtime: i, size: i * 10 });
            }

            // Work counter, not time: the per-target map holds 1000 entries, the index maps 1001+ ones; only the first may be walked.
            const { result: refs, walks } = countBigWalks(1001, () => index.getReferencingFiles(targetPath));

            expect(refs).toHaveLength(1000);
            expect(walks).toBe(0);
        });
    });

    // Regression tests for #264: imports dropped by the root boundary survive re-adds and the cache.
    describe('out-of-root imports', () => {
        const a = '/test/project/src/a.ts';
        const b = '/test/project/src/b.ts';
        const hash: FileHash = { mtime: 1, size: 1 };

        it('counts skipped imports per source and reports a few sorted examples', () => {
            index.addDependencies(a, [], hash, ['@core/x', '../../core/y']);
            index.addDependencies(b, [], hash, ['@core/x', 'f1', 'f2', 'f3', 'f4']);

            expect(index.getOutOfRootImports()).toEqual({
                count: 7,
                examples: ['../../core/y', '@core/x', 'f1', 'f2', 'f3'],
            });
        });

        it('keeps the recorded imports on a cached re-add and replaces them on a fresh analysis', () => {
            index.addDependencies(a, [], hash, ['@core/x']);
            index.addDependencies(a, []);
            expect(index.getOutOfRootImports().count).toBe(1);

            index.addDependencies(a, [], hash, []);
            expect(index.getOutOfRootImports()).toEqual({ count: 0, examples: [] });
        });

        it('forgets them when the source is removed or the index cleared', () => {
            index.addDependencies(a, [], hash, ['@core/x']);
            index.removeDependenciesFromSource(a);
            expect(index.getOutOfRootImports().count).toBe(0);

            index.addDependencies(b, [], hash, ['@core/x']);
            index.clear();
            expect(index.getOutOfRootImports().count).toBe(0);
        });

        it('round-trips through serialize/deserialize', () => {
            index.addDependencies(a, [], hash, ['@core/x']);

            const serialized = index.serialize();
            expect(serialized.outOfRootImports).toEqual({ [a]: ['@core/x'] });

            const restored = ReverseIndex.deserialize(serialized, rootDir);
            expect(restored?.getOutOfRootImports()).toEqual({ count: 1, examples: ['@core/x'] });
        });

        it('normalizes Windows source keys so a re-add replaces the restored entry', () => {
            const winIndex = new ReverseIndex('C:\\repo');
            winIndex.addDependencies('C:\\repo\\src\\a.ts', [], hash, ['@core/x']);
            const restored = ReverseIndex.deserialize(winIndex.serialize(), 'c:/repo');

            restored?.addDependencies('c:/repo/src/a.ts', [], hash, []);
            expect(restored?.getOutOfRootImports().count).toBe(0);
        });

        it('ignores malformed out-of-root entries read from disk', () => {
            const serialized = {
                ...index.serialize(),
                outOfRootImports: { [a]: 'not-an-array', [b]: ['@core/x', 42] },
            } as unknown as ReturnType<ReverseIndex['serialize']>;

            const restored = ReverseIndex.deserialize(serialized, rootDir);
            expect(restored?.getOutOfRootImports()).toEqual({ count: 1, examples: ['@core/x'] });
        });

        it('rejects a version-1 index, which carries no out-of-root data', () => {
            const serialized = { ...index.serialize(), version: 1 };
            expect(ReverseIndex.deserialize(serialized, rootDir)).toBeNull();
        });
    });

    // Regression tests for #387: creating an import target re-analyses its unchanged importers.
    describe('unresolved imports', () => {
        const a = '/test/project/src/a.ts';
        const b = '/test/project/src/b.ts';
        const hash: FileHash = { mtime: 1, size: 1 };

        it('finds the sources whose unresolved specifier names the created file', () => {
            index.addDependencies(a, [], hash, [], ['./feature/widget', 'react']);
            index.addDependencies(b, [], hash, [], ['@/other']);

            expect(index.getUnresolvedImportersOf('/test/project/src/feature/widget.tsx')).toEqual([a]);
            expect(index.getUnresolvedImportersOf('/test/project/src/feature/widget.d.ts')).toEqual([a]);
            expect(index.getUnresolvedImportersOf('/test/project/lib/gadget.ts')).toEqual([]);
        });

        it('ignores case, as macOS and Windows resolve `./widget` to `Widget.ts`', () => {
            index.addDependencies(a, [], hash, [], ['./feature/widget']);

            expect(index.getUnresolvedImportersOf('/test/project/src/feature/Widget.tsx')).toEqual([a]);
        });

        it('matches a new file through its folder, as Go imports name a package directory', () => {
            index.addDependencies(a, [], hash, [], ['example.com/app/internal/store']);

            expect(index.getUnresolvedImportersOf('/test/project/internal/store/memory.go')).toEqual([a]);
        });

        it('matches directory modules and dotted or Rust-style specifiers', () => {
            index.addDependencies(a, [], hash, [], ['./feature']);
            index.addDependencies(b, [], hash, [], ['pkg.sub.helpers', 'crate::net::client']);

            expect(index.getUnresolvedImportersOf('/test/project/src/feature/index.ts')).toEqual([a]);
            expect(index.getUnresolvedImportersOf('/test/project/pkg/sub/helpers.py')).toEqual([b]);
            expect(index.getUnresolvedImportersOf('/test/project/src/net/client/mod.rs')).toEqual([b]);
            // A file at the file-system root has no folder name to match `./x` with.
            expect(index.getUnresolvedImportersOf('/main.ts')).toEqual([]);
        });

        it('brings the sources with an import out of the workspace only for the first file of a folder', async () => {
            index.addDependencies(a, [], hash, ['@core'], ['./x']);
            const [first, second, known] = ['lib/x.ts', 'lib/other.ts', 'src/new.ts'].map((file) => `/test/project/${file}`);
            expect(index.getUnresolvedImportersOf(first)).toEqual([a]);
            expect(index.getUnresolvedImportersOf(known)).toEqual([]);
            index.addDependencies(first, [], hash);
            expect(index.getUnresolvedImportersOf(first)).toEqual([a]);
            expect(index.getUnresolvedImportersOf(second)).toEqual([]);
            // The files asked about together are not indexed yet: the first one stands for its folder.
            const folders = new Set<string>();
            expect(index.getUnresolvedImportersOf('/test/project/new/a.ts', folders)).toEqual([a]);
            expect(index.getUnresolvedImportersOf('/test/project/new/b.ts', folders)).toEqual([]);
        });

        it('knows the folder of a skipped file until the file is gone, analyzed or cleared', async () => {
            const [big, sibling] = ['odd/big.ts', 'odd/new.ts'].map((file) => normalizePath(`/test/project/${file}`));
            index.addDependencies(a, [], hash, ['@core'], []);
            index.addSkippedFile(big);
            const restored = ReverseIndex.deserialize(index.serialize(), '/test/project') as ReverseIndex;
            expect(restored.getUnresolvedImportersOf(sibling)).toEqual([]);
            expect((await restored.validateIndex(1, [a, big], [])).staleFiles).toEqual([big]);
            // Gone from the disk, for instance behind a link: its folder is new again once back.
            await restored.validateIndex(1, [a], []);
            expect(restored.serialize().skippedFiles).toBeUndefined();
            expect((await restored.validateIndex(1, [a, big], [])).staleFiles).toEqual([big, a]);

            index.addDependencies(big, [], hash);
            expect(index.serialize().skippedFiles).toBeUndefined();
            index.addSkippedFile(big);
            index.clear();
            expect(index.serialize().skippedFiles).toBeUndefined();
        });

        it('normalizes Windows paths and never returns the created file itself', () => {
            const winIndex = new ReverseIndex(String.raw`C:\repo`);
            winIndex.addDependencies(String.raw`C:\repo\src\a.ts`, [], hash, [], [String.raw`.\b`]);
            winIndex.addDependencies(String.raw`C:\repo\src\b.ts`, [], hash, [], ['./b']);

            expect(winIndex.getUnresolvedImportersOf('c:/repo/src/b.ts')).toEqual([normalizePath(String.raw`C:\repo\src\a.ts`)]);
        });

        it('keeps them on a cached re-add and forgets them on removal, a resolved re-add or clear', () => {
            index.addDependencies(a, [], hash, [], ['./widget']);
            index.addDependencies(a, [], hash);
            expect(index.getUnresolvedImportersOf('/test/project/src/widget.ts')).toEqual([a]);

            index.addDependencies(a, [], hash, [], []);
            expect(index.getUnresolvedImportersOf('/test/project/src/widget.ts')).toEqual([]);

            index.addDependencies(a, [], hash, [], ['./widget']);
            index.removeDependenciesFromSource(a);
            expect(index.getUnresolvedImportersOf('/test/project/src/widget.ts')).toEqual([]);

            index.addDependencies(b, [], hash, [], ['./widget']);
            index.clear();
            expect(index.getUnresolvedImportersOf('/test/project/src/widget.ts')).toEqual([]);
        });

        it('round-trips through serialize/deserialize, dropping malformed entries', () => {
            index.addDependencies(a, [], hash, [], ['./widget']);
            const serialized = index.serialize();
            expect(serialized.unresolvedImports).toEqual({ [a]: ['./widget'] });

            const restored = ReverseIndex.deserialize(
                { ...serialized, unresolvedImports: { ...serialized.unresolvedImports, [b]: 'bad' } } as unknown as typeof serialized,
                rootDir,
            );
            expect(restored?.getUnresolvedImportersOf('/test/project/src/widget.ts')).toEqual([a]);
        });

        it('rejects a version-2 index, which carries no unresolved-import data', () => {
            const serialized = { ...index.serialize(), version: 2 };
            expect(ReverseIndex.deserialize(serialized, rootDir)).toBeNull();
        });

        it('lists every unresolved import with its source, packages included (#774)', () => {
            index.addDependencies(a, [], hash, [], ['./gen', 'react']);
            index.addDependencies(b, [], hash, [], []);

            expect(index.getUnresolvedImports()).toEqual([
                { sourcePath: a, specifier: './gen' },
                { sourcePath: a, specifier: 'react' },
            ]);
        });

        it('lists the imports whose target was never indexed, with their specifier (#774)', () => {
            index.addDependencies(a, [{ path: b, type: 'import', line: 1, module: './b' }, { path: '/test/project/gen/x.ts', type: 'import', line: 2, module: '../gen/x' }], hash);
            index.addDependencies(b, [], hash);

            expect(index.getUnindexedTargets()).toEqual([{ sourcePath: a, specifier: '../gen/x', targetPath: '/test/project/gen/x.ts' }]);
        });

        // A warm run: the importer's mtime never moves when its target appears or disappears (#774).
        describe('validateIndex re-analyses unchanged importers', () => {
            let tmpDir: string;
            const file = (name: string) => normalizePath(path.join(tmpDir, name));

            beforeEach(async () => {
                tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-unresolved-')));
                index = new ReverseIndex(tmpDir);
                for (const name of ['loader.ts', 'other.ts', 'gen.ts']) fs.writeFileSync(path.join(tmpDir, name), 'export {};\n');
            });
            afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

            it('adds the importer whose unresolved import names a new file, once', async () => {
                index.addDependencies(file('loader.ts'), [], (await ReverseIndex.getFileHashFromDisk(file('loader.ts')))!, [], ['./gen']);
                index.addDependencies(file('other.ts'), [], (await ReverseIndex.getFileHashFromDisk(file('other.ts')))!, [], ['react']);

                const result = await index.validateIndex(1, [file('loader.ts'), file('other.ts'), file('gen.ts'), file('gen.ts')]);

                expect(result.staleFiles).toEqual([file('gen.ts'), file('loader.ts')]);
            });

            it('adds the importers of a deleted file, not the deleted file itself', async () => {
                const dep = { path: file('gen.ts'), type: 'import' as const, line: 1, module: './gen' };
                index.addDependencies(file('loader.ts'), [dep], (await ReverseIndex.getFileHashFromDisk(file('loader.ts')))!);
                index.addDependencies(file('gen.ts'), [], (await ReverseIndex.getFileHashFromDisk(file('gen.ts')))!);
                fs.rmSync(path.join(tmpDir, 'gen.ts'));

                const result = await index.validateIndex(1, [file('loader.ts'), file('other.ts')]);

                expect(result.missingFiles).toEqual([file('gen.ts')]);
                expect(result.staleFiles).toEqual([file('other.ts'), file('loader.ts')]);
            });
        });
    });

    // The architecture view reads indexed files from here instead of parsing them again (#383).
    describe('getFreshDependencies', () => {
        let tmpDir: string;
        let source: string;
        const target = (name: string) => normalizePath(path.join(tmpDir, name));

        beforeEach(async () => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-fresh-'));
            source = path.join(tmpDir, 'a.ts');
            fs.writeFileSync(source, "import './b';\n");
            index = new ReverseIndex(tmpDir);
            index.addDependencies(source, [
                { path: path.join(tmpDir, 'b.ts'), type: 'import', line: 1, module: './b' },
                { path: path.join(tmpDir, 'c.ts'), type: 'dynamic', line: 3, module: './c' },
            ], (await ReverseIndex.getFileHashFromDisk(source)) ?? undefined);
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('returns the recorded dependencies of an unchanged file', async () => {
            expect(await index.getFreshDependencies(source)).toEqual([
                { path: target('b.ts'), type: 'import', line: 1, module: './b' },
                { path: target('c.ts'), type: 'dynamic', line: 3, module: './c' },
            ]);
        });

        it('keeps the typeOnly flag in lookups and through a round trip (#740)', async () => {
            const typed = path.join(tmpDir, 't.ts');
            index.addDependencies(source, [
                { path: typed, type: 'import', line: 2, module: './t', typeOnly: true },
                { path: path.join(tmpDir, 'b.ts'), type: 'import', line: 1, module: './b' },
            ], (await ReverseIndex.getFileHashFromDisk(source)) ?? undefined);
            const expected = [
                { path: target('b.ts'), type: 'import', line: 1, module: './b' },
                { path: target('t.ts'), type: 'import', line: 2, module: './t', typeOnly: true },
            ];
            expect(await index.getFreshDependencies(source)).toEqual(expected);
            expect(index.getReferencingFiles(typed)).toEqual([{ path: normalizePath(source), type: 'import', line: 2, module: './t', typeOnly: true }]);
            const restored = ReverseIndex.deserialize(index.serialize(), tmpDir);
            expect(await restored?.getFreshDependencies(source)).toEqual(expected);
        });

        it('keeps the dependencies after a serialize/deserialize round trip', async () => {
            const restored = ReverseIndex.deserialize(index.serialize(), tmpDir);
            expect(await restored?.getFreshDependencies(source)).toEqual(await index.getFreshDependencies(source));
        });

        it('returns an empty list for an indexed file without dependencies', async () => {
            index.addDependencies(source, [], (await ReverseIndex.getFileHashFromDisk(source)) ?? undefined);
            expect(await index.getFreshDependencies(source)).toEqual([]);
        });

        it('returns undefined for a file that was never indexed', async () => {
            const other = path.join(tmpDir, 'other.ts');
            fs.writeFileSync(other, '');
            expect(await index.getFreshDependencies(other)).toBeUndefined();
        });

        it('returns undefined for a file changed since it was indexed', async () => {
            fs.writeFileSync(source, "import './b';\nimport './d';\n");
            expect(await index.getFreshDependencies(source)).toBeUndefined();
        });

        it('returns undefined for an indexed file deleted from disk', async () => {
            fs.rmSync(source);
            expect(await index.getFreshDependencies(source)).toBeUndefined();
        });

        it('lists the dependencies in import order after a serialize/deserialize round trip', async () => {
            // b.ts was a target before z.ts, so the restored index, grouped by target, lists it first.
            index.addDependencies(source, [
                { path: path.join(tmpDir, 'z.ts'), type: 'import', line: 1, module: './z' },
                { path: path.join(tmpDir, 'b.ts'), type: 'import', line: 2, module: './b' },
            ], (await ReverseIndex.getFileHashFromDisk(source)) ?? undefined);
            index.addDependencies(path.join(tmpDir, 'other.ts'), [
                { path: path.join(tmpDir, 'b.ts'), type: 'import', line: 1, module: './b' },
            ]);
            const restored = ReverseIndex.deserialize(index.serialize(), tmpDir);
            expect((await restored?.getFreshDependencies(source))?.map(dep => dep.module)).toEqual(['./z', './b']);
        });

        it('AC16.1 lists same-line targets by path, whatever order the index holds them in (#886)', async () => {
            // One C# name on one line resolves to several files; a restored index holds them in serialized order.
            index.addDependencies(source, [
                { path: path.join(tmpDir, 'z.cs'), type: 'import', line: 1, module: 'N.Z' },
                { path: path.join(tmpDir, 'b.cs'), type: 'import', line: 1, module: 'N.B' },
            ], (await ReverseIndex.getFileHashFromDisk(source)) ?? undefined);
            const restored = ReverseIndex.deserialize(index.serialize(), tmpDir);
            const files = (deps: { path: string }[] | undefined) => deps?.map(dep => path.basename(dep.path));
            expect(files(await index.getFreshDependencies(source))).toEqual(['b.cs', 'z.cs']);
            expect(files(await restored?.getFreshDependencies(source))).toEqual(['b.cs', 'z.cs']);
        });

        it('returns undefined when the file is removed from the index while its stat runs', async () => {
            const stat = ReverseIndex.getFileHashFromDisk;
            const spy = vi.spyOn(ReverseIndex, 'getFileHashFromDisk').mockImplementation(async (filePath) => {
                index.removeDependenciesFromSource(source);
                return stat(filePath);
            });
            try {
                expect(await index.getFreshDependencies(source)).toBeUndefined();
            } finally {
                spy.mockRestore();
            }
        });

        it('returns the new dependencies when the file is re-indexed while its stat runs', async () => {
            const stat = ReverseIndex.getFileHashFromDisk;
            const hash = await stat(source);
            const spy = vi.spyOn(ReverseIndex, 'getFileHashFromDisk').mockImplementation(async (filePath) => {
                index.addDependencies(source, [
                    { path: path.join(tmpDir, 'd.ts'), type: 'import', line: 1, module: './d' },
                ], hash ?? undefined);
                return stat(filePath);
            });
            try {
                expect(await index.getFreshDependencies(source)).toEqual([
                    { path: target('d.ts'), type: 'import', line: 1, module: './d' },
                ]);
            } finally {
                spy.mockRestore();
            }
        });

        it('returns undefined for a file removed from the index', async () => {
            index.removeDependenciesFromSource(source);
            expect(await index.getFreshDependencies(source)).toBeUndefined();
        });
    });
});
