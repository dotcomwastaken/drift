import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { JudgeError } from "../judge.js";
import type { Judge, JudgeRequest, JudgeVerdict } from "../judge.js";
import { buildJudgePrompt, parseProbabilities } from "./chat.js";
import { isFiniteNumber, isRecord } from "./http.js";

/**
 * The keyless judge: the developer's own signed-in `claude` CLI, asked the
 * chat judge's question in print mode. It exists so a machine with no gateway
 * key still gets a signal before a push. Its scores are a chat model's —
 * written down, not measured — so nothing calibrated against another judge's
 * floors may gate on them: a caller reports its findings as advisory.
 */
export interface ClaudeCliJudgeConfig {
  /** The binary to run. Default `claude`, found on the PATH. */
  command?: string | undefined;
  /** A model alias or id the CLI accepts. Default `sonnet`. */
  model?: string | undefined;
  timeoutMs?: number | undefined;
  maxStateChars?: number | undefined;
  /** The seam a test replaces: runs the CLI, resolves its stdout. */
  run?: ClaudeCliRunner | undefined;
}

export type ClaudeCliRunner = (invocation: {
  command: string;
  args: string[];
  stdin: string;
  timeoutMs: number;
}) => Promise<string>;

const DEFAULT_COMMAND = "claude";
const DEFAULT_MODEL = "sonnet";
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_STATE_CHARS = 180_000;

const SYSTEM_PROMPT =
  "You are a lint judge. You answer with a single JSON object and nothing else.";

function badResponse(message: string): JudgeError {
  return new JudgeError("BAD_RESPONSE", message, null);
}

/**
 * Runs from the temp directory with no tools, no settings, no MCP and no
 * session: the repo's own instruction files and hooks must not reach the
 * judge, and the judge must not be able to act.
 */
const spawnRunner: ClaudeCliRunner = ({ command, args, stdin, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new JudgeError("NETWORK", `${command} gave no answer in ${timeoutMs}ms`, null));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (cause) => {
      clearTimeout(timer);
      reject(new JudgeError("UNAVAILABLE", `could not run ${command}`, null, null, cause));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout);
      const detail = (stderr || stdout).trim().slice(0, 300);
      reject(new JudgeError("UNAVAILABLE", `${command} exited ${code}: ${detail}`, null));
    });
    // A closed pipe is reported by `close`; an EPIPE here must not crash the run.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });

/** True when the CLI answers `--version`: the caller's check before falling back to it. */
export async function claudeCliAvailable(command: string = DEFAULT_COMMAND): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, ["--version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export function createClaudeCliJudge(config: ClaudeCliJudgeConfig = {}): Judge {
  const command = config.command ?? DEFAULT_COMMAND;
  const model = config.model ?? DEFAULT_MODEL;
  const run = config.run ?? spawnRunner;

  return {
    maxStateChars: config.maxStateChars ?? DEFAULT_MAX_STATE_CHARS,

    async judge(request: JudgeRequest): Promise<JudgeVerdict> {
      const stdout = await run({
        command,
        args: [
          "-p",
          "--output-format", "json",
          "--model", model,
          "--tools", "",
          "--setting-sources", "",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
          "--system-prompt", SYSTEM_PROMPT,
        ],
        stdin: buildJudgePrompt(request),
        timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });

      let payload: unknown;
      try {
        payload = JSON.parse(stdout);
      } catch {
        throw badResponse("the CLI's output is not JSON");
      }
      if (!isRecord(payload)) throw badResponse("the CLI's output is not an object");
      if (payload["is_error"] === true) {
        const detail = typeof payload["result"] === "string" ? payload["result"].slice(0, 300) : "";
        throw new JudgeError("UNAVAILABLE", `the CLI reported an error: ${detail}`, null);
      }
      const content = payload["result"];
      if (typeof content !== "string" || content.length === 0) {
        throw badResponse("the CLI's output carries no result");
      }
      const probabilities = parseProbabilities(content, request);

      const usage = isRecord(payload["usage"]) ? payload["usage"] : {};
      const count = (key: string): number => (isFiniteNumber(usage[key]) ? usage[key] : 0);
      const modelUsage = isRecord(payload["modelUsage"]) ? Object.keys(payload["modelUsage"]) : [];

      return {
        // The versioned id that answered, marked as the local path.
        model: `claude-cli:${modelUsage[0] ?? model}`,
        probabilities,
        usage: {
          inputTokens:
            count("input_tokens") +
            count("cache_creation_input_tokens") +
            count("cache_read_input_tokens"),
          outputTokens: count("output_tokens"),
        },
        // Billed to a subscription, not a meter: unknown, never claimed free.
        costMillicents: 0,
      };
    },
  };
}
