import { JudgeError } from "../judge.js";
import type { Judge, JudgeRequest, JudgeVerdict } from "../judge.js";
import { isFiniteNumber, isRecord, postJson } from "./http.js";

/**
 * A System One model answers typed questions about a state with calibrated
 * probabilities and no prose — the cheap default judge. OpenRouter fronts it
 * on a dedicated endpoint (`POST /v1/systemone`), the same `state` +
 * `questions` body TypeSafe serves directly, so reaching it is a base URL and
 * a key. TypeSafe direct (`https://api.typesafe.ai`) is a one-line override.
 */
export interface SystemOneJudgeConfig {
  apiKey: string;
  /** Alias or versioned id. Pin once floors are calibrated against it. */
  model?: string | undefined;
  baseUrl?: string | undefined;
  timeoutMs?: number | undefined;
  /** Fallback rate when the gateway does not price the call itself. */
  usdPerBtokInput?: number | undefined;
}

const DEFAULT_BASE_URL = "https://openrouter.ai/api";
const DEFAULT_MODEL = "jev-1.13";
const DEFAULT_TIMEOUT_MS = 30_000;
/** Dollars per billion input tokens for the default model. Output is free. */
const DEFAULT_USD_PER_BTOK = 42;

/** ~3 chars/token, conservative: a state past this is refused by the API. */
const STATE_CHARS_LIMIT = 90_000;
/** Reserve for the questions and related files riding beside the content. */
const STATE_CHARS_RESERVE = 20_000;

function badResponse(message: string): JudgeError {
  // The model answered — the body is what we could not use — so a 200 travels
  // rather than the null that means "never reached them".
  return new JudgeError("BAD_RESPONSE", message, 200);
}

export function createSystemOneJudge(config: SystemOneJudgeConfig): Judge {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = config.model ?? DEFAULT_MODEL;
  const usdPerBtok = config.usdPerBtokInput ?? DEFAULT_USD_PER_BTOK;

  return {
    maxStateChars: STATE_CHARS_LIMIT - STATE_CHARS_RESERVE,

    async judge(request: JudgeRequest): Promise<JudgeVerdict> {
      const chars = JSON.stringify(request.state).length;
      if (chars > STATE_CHARS_LIMIT) {
        // Refused locally rather than paid for: a request that cannot be
        // answered costs nothing and is never sent.
        throw new JudgeError(
          "BAD_REQUEST",
          `state is ${chars} characters; the limit is ${STATE_CHARS_LIMIT}`,
        );
      }

      const questions: Record<string, unknown> = {};
      for (const [id, text] of Object.entries(request.questions)) {
        questions[id] = { type: "noul", instructions: text };
      }

      const payload = await postJson({
        url: `${baseUrl}/v1/systemone`,
        apiKey: config.apiKey,
        body: { model, state: request.state, questions },
        timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });

      if (!isRecord(payload)) throw badResponse("response body is not an object");
      const answeredModel = payload["model"];
      if (typeof answeredModel !== "string" || answeredModel.length === 0) {
        throw badResponse("response carries no model id");
      }

      const usage = payload["usage"];
      if (!isRecord(usage)) throw badResponse("response carries no usage object");
      const inputTokens = usage["input_tokens"];
      const outputTokens = usage["output_tokens"] ?? 0;
      if (!isFiniteNumber(inputTokens) || !isFiniteNumber(outputTokens)) {
        throw badResponse("usage token counts are not finite numbers");
      }

      const wire = payload["answers"];
      if (!isRecord(wire)) throw badResponse("response carries no answers object");
      const probabilities: Record<string, number> = {};
      for (const id of Object.keys(request.questions)) {
        const answer = wire[id];
        if (!isRecord(answer) || answer["type"] !== "noul") {
          throw badResponse(`answer \`${id}\` is missing or is not a noul`);
        }
        const p = answer["noul"];
        if (!isFiniteNumber(p)) throw badResponse(`answer \`${id}\` carries no finite noul`);
        probabilities[id] = p;
      }

      // What the gateway charged, when it says (OpenRouter returns dollars);
      // otherwise the rate table. Ceil, and floor at 1 millicent, so a caller
      // metering spend always sees that a call happened. Never under-bill.
      const cost = usage["cost"];
      const costMillicents =
        isFiniteNumber(cost) && cost >= 0
          ? Math.max(1, Math.ceil(cost * 100 * 1000))
          : Math.max(1, Math.ceil((inputTokens * usdPerBtok * 100 * 1000) / 1e9));

      return {
        model: answeredModel,
        probabilities,
        usage: { inputTokens, outputTokens },
        costMillicents,
      };
    },
  };
}
