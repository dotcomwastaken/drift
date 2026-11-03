/**
 * The judge seam: everything the engine knows about a model. A judge takes a
 * file (plus related files a rule gathered) and a set of yes/no questions, and
 * returns the probability each statement is TRUE of that file. Floors are
 * calibrated per judge — switching judges means re-running the eval harness,
 * never editing rules.
 */

export type JudgeErrorCode =
  | "AUTH" // 401
  | "NO_CREDIT" // 402 — the gateway account is out of credit; retrying cannot succeed
  | "BAD_REQUEST" // 422, or a local limit violation — the request itself is wrong
  | "RATE_LIMIT" // 429 — retryAfterMs from the header when present
  | "OVERLOADED" // 529
  | "UNAVAILABLE" // any other 5xx
  | "NETWORK" // fetch threw: DNS, reset, the timeout
  | "BAD_RESPONSE" // 2xx we could not parse or validate
  | "UNKNOWN";

export class JudgeError extends Error {
  constructor(
    public readonly code: JudgeErrorCode,
    message: string,
    /** null when the model never answered. */
    public readonly httpStatus: number | null = null,
    public readonly retryAfterMs: number | null = null,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "JudgeError";
  }
}

/** Transient by nature: the engine retries these once, everything else skips. */
export const RETRYABLE_JUDGE_CODES: ReadonlySet<JudgeErrorCode> = new Set([
  "RATE_LIMIT",
  "OVERLOADED",
  "NETWORK",
]);

export interface RelatedFile {
  path: string;
  content: string;
}

export interface JudgeState {
  path: string;
  content: string;
  related?: RelatedFile[] | undefined;
}

export interface JudgeRequest {
  state: JudgeState;
  /** Question id (the rule slug) → the question text. */
  questions: Record<string, string>;
}

export interface JudgeUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface JudgeVerdict {
  /** The versioned id that answered. Book this, not an alias. */
  model: string;
  /** Question id → probability in [0, 1] that the statement is true. */
  probabilities: Record<string, number>;
  usage: JudgeUsage;
  /** What the call cost. 0 means unknown, never free. */
  costMillicents: number;
}

export interface Judge {
  /**
   * Content longer than this is truncated by the engine before asking, so an
   * adapter declares a figure that already leaves room for its own overhead.
   */
  maxStateChars: number;
  judge(request: JudgeRequest): Promise<JudgeVerdict>;
}

export function toJudgeError(err: unknown): JudgeError {
  if (err instanceof JudgeError) return err;
  return new JudgeError(
    "UNKNOWN",
    err instanceof Error ? err.message : String(err),
    null,
    null,
    err,
  );
}
