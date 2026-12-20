type Patchable = Record<string | symbol, unknown>;

/**
 * Runs `fn` and counts every iteration of a Map, Set or Array holding at least `threshold` entries: the iteration methods and
 * `Symbol.iterator` (so for...of and spread are seen too). Plain property replacement, no vi.spyOn: a spy on Symbol.iterator
 * recurses. A patch reads only `size`/`length` and never iterates, so it cannot re-enter itself.
 * With `failFast` the first big walk throws. Everything is restored in a `finally`, also when `fn` throws.
 */
export function countBigWalks<T>(threshold: number, fn: () => T, failFast = false): { result: T; walks: number } {
  let walks = 0;
  const restore: Array<() => void> = [];
  const patch = (proto: object, key: string | symbol, sizeKey: "size" | "length") => {
    const target = proto as Patchable;
    const orig = target[key] as (...a: unknown[]) => unknown;
    target[key] = function (this: Record<string, number>, ...a: unknown[]) {
      if (this[sizeKey] >= threshold) {
        walks += 1;
        if (failFast) throw new Error("a big collection was walked");
      }
      return orig.apply(this, a);
    };
    restore.push(() => { target[key] = orig; });
  };
  try {
    for (const key of ["entries", "values", "keys", "forEach", Symbol.iterator]) {
      patch(Map.prototype, key, "size");
      if (key !== "entries" && key !== "keys") patch(Set.prototype, key, "size");
    }
    for (const key of ["filter", "find", "some", "forEach", "values", "map", "reduce", Symbol.iterator]) patch(Array.prototype, key, "length");
    return { result: fn(), walks };
  } finally {
    restore.reverse();
    restore.forEach((r) => r());
  }
}
