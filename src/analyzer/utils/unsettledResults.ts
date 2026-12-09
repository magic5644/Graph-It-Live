import type { Dependency } from '../types';

const unsettled = new WeakSet<Dependency[]>();

/** Marks the result of a file analysed outside the index: its dependents are re-resolved, so ask again to read them. */
export function markUnsettled(dependencies: Dependency[]): Dependency[] {
  const copy = [...dependencies];
  unsettled.add(copy);
  return copy;
}

export const isUnsettled = (dependencies: Dependency[]): boolean => unsettled.has(dependencies);
