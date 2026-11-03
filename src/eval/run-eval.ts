import { readFile } from "node:fs/promises";
import type { Judge } from "../judge.js";
import { runLint } from "../run.js";
import type { Rule } from "../types.js";
import { loadFixtureSet } from "./fixtures.js";
import { DEFAULT_SWEEP, precisionRecall } from "./metrics.js";
import type { PrecisionRecall } from "./metrics.js";

/** A setup defect (fixture paths, canonicalPath, an API skip), never a floor miss. */
export class EvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalError";
  }
}

export interface EvalRuleReport {
  slug: string;
  fixtureCount: number;
  atErrorFloor: PrecisionRecall & { floor: number };
  sweep: ({ floor: number } & PrecisionRecall)[];
  /**
   * The highest sweep floor that keeps precision at 1.0 with the best recall —
   * a starting point, not a verdict: floors are set by judgment over the
   * sweep, and re-measured whenever a question or the judge changes.
   */
  proposal?: ({ floor: number } & PrecisionRecall) | undefined;
}

export interface EvalSummary {
  perRule: EvalRuleReport[];
  totalCostMillicents: number;
  /**
   * True when any rule scores < `precisionBar` precision at its configured
   * error floor. A warn-only rule (error floor 1) is exempt — nothing it says
   * fails a build, so there is no error-floor precision to hold it to.
   */
  belowBar: boolean;
}

/**
 * The evidence for every rule's floors: lints each rule's fixtures under its
 * canonical paths, sweeps candidate floors, and measures precision/recall at
 * each. Floors are left at 0 and confirmation off on purpose — floors
 * calibrate the raw single-sample distribution; the min-of-two guard is a
 * runtime concern.
 */
export async function runEval(options: {
  judge: Judge;
  rules: readonly Rule[];
  /** Where a rule's `{compliant,violating}/` fixture directories live. */
  fixturesDir: (rule: Rule) => string;
  relatedSibling?: RegExp | undefined;
  /** Extensions a fixture may carry; other files in a fixture dir are ignored. */
  fixtureExtensions?: readonly string[] | undefined;
  sweep?: number[] | undefined;
  precisionBar?: number | undefined;
  concurrency?: number | undefined;
}): Promise<EvalSummary> {
  const { judge, rules, fixturesDir } = options;
  const sweep = options.sweep ?? DEFAULT_SWEEP;
  const precisionBar = options.precisionBar ?? 0.8;

  const perRule: EvalRuleReport[] = [];
  let totalCostMillicents = 0;
  let belowBar = false;

  for (const rule of rules) {
    let fixtures, relatedSources;
    try {
      ({ fixtures, relatedSources } = await loadFixtureSet({
        rule,
        dir: fixturesDir(rule),
        relatedSibling: options.relatedSibling,
        fixtureExtensions: options.fixtureExtensions,
      }));
    } catch (err) {
      throw new EvalError(err instanceof Error ? err.message : String(err));
    }
    if (fixtures.length === 0) continue;

    const summary = await runLint({
      judge,
      rules: [rule],
      files: fixtures.map(({ lintPath, content }) => ({ path: lintPath, content })),
      floorsOverride: { error: 0, warn: 0 },
      confirmNearFloor: false,
      concurrency: options.concurrency ?? 4,
      readRelated: async (canonicalPath) => {
        const source = relatedSources.get(canonicalPath);
        if (source === undefined) return undefined;
        return readFile(source, "utf8");
      },
    });
    totalCostMillicents += summary.totalCostMillicents;

    if (summary.filesLinted !== fixtures.length || summary.skips.length > 0) {
      throw new EvalError(
        `${rule.slug} linted ${summary.filesLinted}/${fixtures.length}` +
          ` (${summary.skips.length} skipped) — the canonical fixture paths no longer` +
          ` match appliesTo, or the judge failed` +
          (summary.skips[0] ? ` (first: ${summary.skips[0].reason})` : ""),
      );
    }

    const probabilities = new Map(
      summary.diagnostics.map((d) => [d.path, d.probability]),
    );

    const table = sweep.map((floor) => ({
      floor,
      ...precisionRecall(probabilities, fixtures, floor),
    }));
    const atErrorFloor = {
      floor: rule.floors.error,
      ...precisionRecall(probabilities, fixtures, rule.floors.error),
    };

    const warnOnly = rule.floors.error >= 1;
    if (!warnOnly && (atErrorFloor.precision === null || atErrorFloor.precision < precisionBar)) {
      belowBar = true;
    }

    const clean = table.filter((row) => row.precision === 1 && row.recall !== null);
    const bestRecall = Math.max(...clean.map((row) => row.recall ?? 0));
    const proposal = clean.filter((row) => row.recall === bestRecall).at(-1);

    perRule.push({
      slug: rule.slug,
      fixtureCount: fixtures.length,
      atErrorFloor,
      sweep: table,
      proposal,
    });
  }

  return { perRule, totalCostMillicents, belowBar };
}

function fmt(value: number | null): string {
  return value === null ? "  n/a" : value.toFixed(2);
}

export function formatEvalReport(summary: EvalSummary): string {
  const lines: string[] = [];
  for (const rule of summary.perRule) {
    lines.push(`${rule.slug} — ${rule.fixtureCount} fixtures`);
    lines.push(
      `  at error floor ${rule.atErrorFloor.floor}: precision ${fmt(rule.atErrorFloor.precision)}, recall ${fmt(rule.atErrorFloor.recall)}`,
    );
    lines.push("  floor  precision  recall");
    for (const row of rule.sweep) {
      lines.push(`  ${row.floor.toFixed(2).padEnd(7)}${fmt(row.precision).padEnd(11)}${fmt(row.recall)}`);
    }
    if (rule.proposal) {
      lines.push(
        `  suggested error floor: ${rule.proposal.floor} (precision ${fmt(rule.proposal.precision)}, recall ${fmt(rule.proposal.recall)})`,
      );
    }
    lines.push("");
  }
  lines.push(`total cost: ${(summary.totalCostMillicents / 1000).toFixed(1)}¢`);
  return lines.join("\n");
}
