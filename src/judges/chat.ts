import { JudgeError } from "../judge.js";
import type { Judge, JudgeRequest, JudgeVerdict } from "../judge.js";
import { isFiniteNumber, isRecord, postJson } from "./http.js";

/**
 * The BYOK judge: any OpenAI-compatible chat endpoint, asked for a JSON object
 * of probabilities. A chat model's scores are noisier than a System One
 * model's — which is exactly why floors are per-judge and the eval harness is
 * the recalibration tool, not a one-time setup step.
 */
export interface ChatJudgeConfig {
  apiKey: string;
  model: string;
  baseUrl?: string | undefined;
  timeoutMs?: number | undefined;
  maxStateChars?: number | undefined;
  /** Fallback rates when the gateway does not price the call itself. */
  usdPerMtokInput?: number | undefined;
  usdPerMtokOutput?: number | undefined;
}

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_STATE_CHARS = 180_000;

function badResponse(message: string): JudgeError {
  return new JudgeError("BAD_RESPONSE", message, 200);
}

/** The one prompt every completion-shaped judge asks; the local CLI judge shares it. */
export function buildJudgePrompt(request: JudgeRequest): string {
  const lines: string[] = [
    "You are a lint judge. For each question below, estimate the probability",
    "(0 to 1) that the answer is YES for the file given as the state. Be",
    "calibrated: 0 means certainly no, 1 means certainly yes, and use the",
    "middle of the range when the file is genuinely ambiguous.",
    "",
    "Respond with ONLY a JSON object mapping every question id to its",
    "probability. Every id must be present. No prose, no code fence.",
    "",
    `FILE: ${request.state.path}`,
    "--- BEGIN FILE CONTENT ---",
    request.state.content,
    "--- END FILE CONTENT ---",
  ];
  for (const related of request.state.related ?? []) {
    lines.push(
      "",
      `RELATED FILE: ${related.path}`,
      "--- BEGIN RELATED CONTENT ---",
      related.content,
      "--- END RELATED CONTENT ---",
    );
  }
  lines.push("", "QUESTIONS:");
  for (const [id, text] of Object.entries(request.questions)) {
    lines.push(`- "${id}": ${text}`);
  }
  return lines.join("\n");
}

/** Tolerates a fenced or prose-wrapped answer: the first `{` to the last `}`. */
function extractJson(content: string): unknown {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw badResponse("completion carries no JSON object");
  }
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    throw badResponse("completion's JSON object does not parse");
  }
}

/** A completion's text → one clamped probability per question, or a loud `BAD_RESPONSE`. */
export function parseProbabilities(
  content: string,
  request: JudgeRequest,
): Record<string, number> {
  const parsed = extractJson(content);
  if (!isRecord(parsed)) throw badResponse("completion's JSON is not an object");
  const probabilities: Record<string, number> = {};
  for (const id of Object.keys(request.questions)) {
    const p = parsed[id];
    // A silent miss on a question would let a violation through unscored;
    // a loud skip is the honest failure.
    if (!isFiniteNumber(p)) {
      throw badResponse(`completion answers no finite probability for \`${id}\``);
    }
    probabilities[id] = Math.min(1, Math.max(0, p));
  }
  return probabilities;
}

export function createChatJudge(config: ChatJudgeConfig): Judge {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  // OpenRouter prices the call itself when asked; other OpenAI-compatible
  // hosts reject the unknown parameter, so it rides only to OpenRouter.
  const openRouter = baseUrl.includes("openrouter.ai");

  return {
    maxStateChars: config.maxStateChars ?? DEFAULT_MAX_STATE_CHARS,

    async judge(request: JudgeRequest): Promise<JudgeVerdict> {
      const body: Record<string, unknown> = {
        model: config.model,
        temperature: 0,
        messages: [{ role: "user", content: buildJudgePrompt(request) }],
      };
      if (openRouter) body["usage"] = { include: true };

      const payload = await postJson({
        url: `${baseUrl}/chat/completions`,
        apiKey: config.apiKey,
        body,
        timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });

      if (!isRecord(payload)) throw badResponse("response body is not an object");
      const model = typeof payload["model"] === "string" ? payload["model"] : config.model;

      const choices = payload["choices"];
      const first = Array.isArray(choices) ? choices[0] : undefined;
      const message = isRecord(first) ? first["message"] : undefined;
      const content = isRecord(message) ? message["content"] : undefined;
      if (typeof content !== "string" || content.length === 0) {
        throw badResponse("response carries no completion content");
      }

      const probabilities = parseProbabilities(content, request);

      const usage = isRecord(payload["usage"]) ? payload["usage"] : {};
      const inputTokens = isFiniteNumber(usage["prompt_tokens"]) ? usage["prompt_tokens"] : 0;
      const outputTokens = isFiniteNumber(usage["completion_tokens"])
        ? usage["completion_tokens"]
        : 0;

      // The gateway's own figure (OpenRouter returns dollars) beats the rate
      // config; with neither, cost is 0 — unknown, never claimed free.
      const cost = usage["cost"];
      let costMillicents: number;
      if (isFiniteNumber(cost) && cost >= 0) {
        costMillicents = Math.max(1, Math.ceil(cost * 100 * 1000));
      } else if (config.usdPerMtokInput !== undefined || config.usdPerMtokOutput !== undefined) {
        const usd =
          (inputTokens * (config.usdPerMtokInput ?? 0)) / 1e6 +
          (outputTokens * (config.usdPerMtokOutput ?? 0)) / 1e6;
        costMillicents = Math.max(1, Math.ceil(usd * 100 * 1000));
      } else {
        costMillicents = 0;
      }

      return { model, probabilities, usage: { inputTokens, outputTokens }, costMillicents };
    },
  };
}
