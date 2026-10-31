/**
 * The allowed-root check moved to `src/core/paths.ts` once tools outside this
 * adapter needed it. Re-exported so the adapters that reach it from here keep
 * working unchanged.
 */

export type { PathCheckOptions } from '../../core/paths.js';
export { isInside, resolveInsideRoots } from '../../core/paths.js';
