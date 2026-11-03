import type { Fixture } from "./fixtures.js";

export const DEFAULT_SWEEP = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95];

export interface PrecisionRecall {
  /** null when nothing fired (precision undefined). */
  precision: number | null;
  /** null when the rule has no violating fixtures. */
  recall: number | null;
}

export function precisionRecall(
  probabilities: Map<string, number>,
  fixtures: Fixture[],
  floor: number,
): PrecisionRecall {
  let truePositive = 0;
  let falsePositive = 0;
  let violating = 0;
  for (const fixture of fixtures) {
    const p = probabilities.get(fixture.lintPath) ?? 0;
    const fired = p >= floor;
    if (fixture.violating) {
      violating += 1;
      if (fired) truePositive += 1;
    } else if (fired) {
      falsePositive += 1;
    }
  }
  const fired = truePositive + falsePositive;
  return {
    precision: fired === 0 ? null : truePositive / fired,
    recall: violating === 0 ? null : truePositive / violating,
  };
}
