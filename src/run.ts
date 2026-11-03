import { JudgeError, RETRYABLE_JUDGE_CODES, toJudgeError } from "./judge.js";
import type { Judge, JudgeState, JudgeVerdict } from "./judge.js";
import type {
  Diagnostic,
  FileSkip,
  Floors,
  LintFile,
  LintSummary,
  Rule,
} from "./types.js";

const TRUNCATION_NOTE = "\n/* …truncated for lint… */";

/**
 * A judge samples — a borderline score moves run to run, the flicker that
 * promotes a judged false positive to error one day and drops it the next. A
 * score within this band of a floor is re-asked once in a single follow-up
 * call and keeps the LOWER of the two samples: a shaky error demotes, a stable
 * one survives. The eval harness opts out — floors calibrate the raw
 * single-sample distribution.
 */
const CONFIRM_BAND = 0.1;

const RELATED_CAP = 8_000;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function toSkip(path: string, err: unknown): FileSkip {
  const e = toJudgeError(err);
  return { path, reason: `${e.code}: ${e.message}` };
}

/** Truncate rather than refuse (the engine never chunks). */
function capContent(content: string, max: number): string {
  if (content.length <= max) return content;
  return content.slice(0, max) + TRUNCATION_NOTE;
}

/**
 * Lints files against rules: one judge call per file carrying every applicable
 * rule as a question, probabilities mapped to diagnostics through per-rule
 * floors. A file the judge could not score becomes a skip, never a throw and
 * never an exit-code hit.
 */
export async function runLint(options: {
  judge: Judge;
  rules: readonly Rule[];
  files: LintFile[];
  floorsOverride?: Floors | undefined;
  concurrency?: number | undefined;
  readRelated?: ((path: string) => Promise<string | undefined>) | undefined;
  confirmNearFloor?: boolean | undefined;
}): Promise<LintSummary> {
  const { judge, rules, files, floorsOverride, readRelated } = options;
  const concurrency = options.concurrency ?? 4;
  const confirmNearFloor = options.confirmNearFloor ?? true;

  const targets = files
    .map((file) => ({
      file,
      applicable: rules.filter((rule) => rule.appliesTo(file.path)),
    }))
    .filter((target) => target.applicable.length > 0);

  const diagnostics: Diagnostic[] = [];
  const skips: FileSkip[] = [];
  let filesLinted = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalCostMillicents = 0;

  let next = 0;
  const workerCount = Math.min(concurrency, targets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next++;
      const target = targets[index];
      if (!target) break;
      const { file, applicable } = target;

      const relatedPaths = [
        ...new Set(applicable.flatMap((rule) => rule.gathers?.(file.path) ?? [])),
      ]
        .filter((p) => p !== file.path)
        .slice(0, 3);
      const related: { path: string; content: string }[] = [];
      if (readRelated) {
        for (const p of relatedPaths) {
          const content = await readRelated(p);
          if (content !== undefined) {
            related.push({
              path: p,
              content: content.length > RELATED_CAP ? content.slice(0, RELATED_CAP) : content,
            });
          }
        }
      }

      const questions: Record<string, string> = {};
      for (const rule of applicable) {
        questions[rule.slug] = rule.question(file);
      }
      const state: JudgeState =
        related.length > 0
          ? { path: file.path, content: capContent(file.content, judge.maxStateChars), related }
          : { path: file.path, content: capContent(file.content, judge.maxStateChars) };
      const request = { state, questions };

      let verdict: JudgeVerdict;
      try {
        verdict = await judge.judge(request);
      } catch (err) {
        if (err instanceof JudgeError && RETRYABLE_JUDGE_CODES.has(err.code)) {
          await delay(err.retryAfterMs ?? 1000);
          try {
            verdict = await judge.judge(request);
          } catch (retryErr) {
            skips.push(toSkip(file.path, retryErr));
            continue;
          }
        } else {
          skips.push(toSkip(file.path, err));
          continue;
        }
      }

      filesLinted += 1;
      inputTokens += verdict.usage.inputTokens;
      outputTokens += verdict.usage.outputTokens;
      totalCostMillicents += verdict.costMillicents;

      const scored: { rule: Rule; p: number }[] = [];
      for (const rule of applicable) {
        const p = verdict.probabilities[rule.slug];
        if (p === undefined) continue;
        scored.push({ rule, p });
      }

      if (confirmNearFloor && scored.length > 0) {
        const borderline = scored.filter(({ rule, p }) => {
          const floors = floorsOverride ?? rule.floors;
          return (
            Math.abs(p - floors.error) <= CONFIRM_BAND ||
            Math.abs(p - floors.warn) <= CONFIRM_BAND
          );
        });
        if (borderline.length > 0) {
          const confirmQuestions: Record<string, string> = {};
          for (const { rule } of borderline) {
            confirmQuestions[rule.slug] = questions[rule.slug]!;
          }
          try {
            const second = await judge.judge({ state, questions: confirmQuestions });
            inputTokens += second.usage.inputTokens;
            outputTokens += second.usage.outputTokens;
            totalCostMillicents += second.costMillicents;
            for (const entry of borderline) {
              const p = second.probabilities[entry.rule.slug];
              if (p !== undefined) {
                entry.p = Math.min(entry.p, p);
              }
            }
          } catch {
            // One unconfirmed sample beats none: the first answer stands.
          }
        }
      }

      for (const { rule, p } of scored) {
        const floors = floorsOverride ?? rule.floors;
        let severity: "error" | "warn";
        if (p >= floors.error) severity = "error";
        else if (p >= floors.warn) severity = "warn";
        else continue;
        diagnostics.push({
          path: file.path,
          slug: rule.slug,
          title: rule.title,
          docRef: rule.docRef,
          probability: p,
          severity,
        });
      }
    }
  });
  await Promise.all(workers);

  return {
    diagnostics,
    skips,
    filesLinted,
    totalCostMillicents,
    usage: { inputTokens, outputTokens },
  };
}
