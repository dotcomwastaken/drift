import { JudgeError } from "../judge.js";
import type { JudgeErrorCode } from "../judge.js";

export function classifyStatus(status: number): JudgeErrorCode {
  if (status === 401) return "AUTH";
  if (status === 402) return "NO_CREDIT";
  if (status === 422 || status === 400) return "BAD_REQUEST";
  if (status === 429) return "RATE_LIMIT";
  // Before the 5xx rung: 529 is the vendor saying "overloaded", not "broken".
  if (status === 529) return "OVERLOADED";
  if (status >= 500) return "UNAVAILABLE";
  return "UNKNOWN";
}

/** `retry-after` is either a count of seconds or an HTTP-date. */
function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;

  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));

  const at = Date.parse(header);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - Date.now());
}

async function readBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text ? ` ${text.slice(0, 200)}` : "";
  } catch {
    return "";
  }
}

export async function postJson(options: {
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  timeoutMs: number;
}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(options.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (err) {
    // DNS, a reset, or the timeout firing: nobody answered, so there is no
    // status to carry.
    throw new JudgeError(
      "NETWORK",
      err instanceof Error ? err.message : String(err),
      null,
      null,
      err,
    );
  }

  if (!response.ok) {
    const code = classifyStatus(response.status);
    const retryAfterMs =
      code === "RATE_LIMIT" || code === "OVERLOADED"
        ? parseRetryAfter(response.headers.get("retry-after"))
        : null;
    throw new JudgeError(
      code,
      `judge API error: ${response.status}${await readBody(response)}`,
      response.status,
      retryAfterMs,
    );
  }

  try {
    return await response.json();
  } catch (err) {
    throw new JudgeError(
      "BAD_RESPONSE",
      `judge returned a ${response.status} body that is not JSON`,
      response.status,
      null,
      err,
    );
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
