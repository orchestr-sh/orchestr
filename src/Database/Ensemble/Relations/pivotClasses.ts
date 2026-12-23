/**
 * Pivot Model Loader
 *
 * Pivot models extend the Ensemble base, but the relation classes that use
 * them are part of that base class's own import cycle - a static `extends`
 * edge here would evaluate `Pivot` before `Ensemble` exists. Loading the two
 * classes through this one dynamic import keeps the cycle acyclic at module
 * evaluation time while every relation still gets the real classes at runtime.
 */

import type { MorphPivot } from './MorphPivot';
import type { Pivot } from './Pivot';

export interface PivotBaseClasses {
  Pivot: typeof Pivot;
  MorphPivot: typeof MorphPivot;
}

let classes: PivotBaseClasses | null = null;

/**
 * The framework's pivot classes, fetched (once) on first use
 */
export async function pivotBaseClasses(): Promise<PivotBaseClasses> {
  if (!classes) {
    // Sequential on purpose: `MorphPivot` extends `Pivot`, and loading the
    // two concurrently can run the subclass body before its base finished
    // evaluating under module runners that interleave dynamic imports.
    const pivot = await import('./Pivot');
    const morphPivot = await import('./MorphPivot');

    classes = { Pivot: pivot.Pivot, MorphPivot: morphPivot.MorphPivot };
  }

  return classes;
}
