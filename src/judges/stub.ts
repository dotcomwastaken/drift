import type { Judge, JudgeRequest, JudgeUsage } from "../judge.js";

export type StubAnswerer = (
  request: JudgeRequest,
  call: number,
) => Record<string, number>;

/**
 * Deterministic, no network. Default: every question answered 1. The answerer
 * may throw (a `JudgeError`, say) to exercise retry and skip paths; `call`
 * counts from 1 so a test can answer the confirm re-ask differently.
 */
export function createStubJudge(
  answer?: StubAnswerer,
  options?: {
    usagePerCall?: JudgeUsage | undefined;
    costMillicentsPerCall?: number | undefined;
    maxStateChars?: number | undefined;
  },
): Judge {
  let calls = 0;
  const usage = options?.usagePerCall ?? { inputTokens: 1, outputTokens: 0 };

  return {
    maxStateChars: options?.maxStateChars ?? 70_000,
    async judge(request: JudgeRequest) {
      calls += 1;
      const probabilities =
        answer?.(request, calls) ??
        Object.fromEntries(Object.keys(request.questions).map((id) => [id, 1]));
      return {
        model: "stub",
        probabilities,
        usage: { ...usage },
        costMillicents: options?.costMillicentsPerCall ?? 0,
      };
    },
  };
}
