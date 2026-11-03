#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { collectFiles } from "./collect.js";
import { EvalError, formatEvalReport, runEval } from "./eval/run-eval.js";
import type { Judge } from "./judge.js";
import { createChatJudge } from "./judges/chat.js";
import { createSystemOneJudge } from "./judges/system-one.js";
import { formatJson, formatStylish } from "./report.js";
import { loadRules } from "./rules/load.js";
import type { LoadedRule } from "./rules/load.js";
import { runLint } from "./run.js";

function usage(): string {
  return `drift [paths...]            lint (default: --changed when no paths are given)
drift eval                  measure every rule's floors against its fixtures
drift rules                 list the loaded rules

  --rules <dir>             rule directory (default: drift/rules, then .drift/rules)
  --rule <slug>             restrict to a rule; repeatable
  --changed                 lint files changed vs origin/main
  --staged                  lint staged files
  --format stylish|json     default stylish
  --error-floor <n>         override all error floors
  --warn-floor <n>          override all warn floors
  --concurrency <n>         default 4
  --judge system-one|chat   default system-one (env DRIFT_JUDGE)
  --model <id>              judge model (env DRIFT_MODEL; required for chat)
  --base-url <url>          judge endpoint (env DRIFT_BASE_URL)

  key: DRIFT_API_KEY, or OPENROUTER_API_KEY, or AI_DEFAULT_API_KEY`;
}

function fail(message: string): never {
  process.stderr.write(`drift: ${message}\n${usage()}\n`);
  process.exit(2);
}

function parseFloor(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    fail(`${flag} must be a number between 0 and 1`);
  }
  return value;
}

function resolveRulesDir(flag: string | undefined, cwd: string): string {
  for (const candidate of [flag, process.env["DRIFT_RULES"], "drift/rules", ".drift/rules"]) {
    if (candidate === undefined) continue;
    const dir = resolve(cwd, candidate);
    if (existsSync(dir)) return dir;
    if (flag !== undefined || process.env["DRIFT_RULES"] !== undefined) {
      fail(`rules directory ${candidate} does not exist`);
    }
  }
  fail("no rules directory — create drift/rules/<slug>/rule.md or pass --rules <dir>");
}

function buildJudge(values: { judge?: string | undefined; model?: string | undefined; "base-url"?: string | undefined }): Judge {
  const apiKey =
    process.env["DRIFT_API_KEY"] ??
    process.env["OPENROUTER_API_KEY"] ??
    process.env["AI_DEFAULT_API_KEY"];
  if (!apiKey) fail("set DRIFT_API_KEY (or OPENROUTER_API_KEY / AI_DEFAULT_API_KEY)");

  const kind = values.judge ?? process.env["DRIFT_JUDGE"] ?? "system-one";
  const model = values.model ?? process.env["DRIFT_MODEL"];
  const baseUrl = values["base-url"] ?? process.env["DRIFT_BASE_URL"];

  if (kind === "system-one") {
    return createSystemOneJudge({ apiKey, model, baseUrl });
  }
  if (kind === "chat") {
    if (!model) fail("the chat judge needs --model (or DRIFT_MODEL)");
    return createChatJudge({ apiKey, model, baseUrl });
  }
  fail(`unknown judge "${kind}" — system-one or chat`);
}

function selectRules(rules: LoadedRule[], slugs: string[]): LoadedRule[] {
  if (slugs.length === 0) return rules;
  const unknown = slugs.filter((slug) => !rules.some((r) => r.slug === slug));
  if (unknown.length > 0) {
    fail(
      `unknown rule${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}\n` +
        `known rules:\n${rules.map((r) => `  ${r.slug}`).join("\n")}`,
    );
  }
  return rules.filter((r) => slugs.includes(r.slug));
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0] === "eval" || argv[0] === "rules" ? argv[0] : "run";
  const rest = command === "run" ? argv : argv.slice(1);

  let args;
  try {
    args = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        rules: { type: "string" },
        rule: { type: "string", multiple: true },
        changed: { type: "boolean" },
        staged: { type: "boolean" },
        format: { type: "string", default: "stylish" },
        "error-floor": { type: "string" },
        "warn-floor": { type: "string" },
        concurrency: { type: "string" },
        judge: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
      },
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const cwd = process.cwd();
  const rulesDir = resolveRulesDir(args.values.rules, cwd);
  const allRules = await loadRules(rulesDir);
  if (allRules.length === 0) fail(`no rules under ${rulesDir}`);
  const selected = selectRules(allRules, args.values.rule ?? []);

  if (command === "rules") {
    for (const rule of selected) {
      console.log(`${rule.slug}  ${rule.title}${rule.docRef ? `  (${rule.docRef})` : ""}`);
    }
    return 0;
  }

  if (command === "eval") {
    const judge = buildJudge(args.values);
    try {
      const summary = await runEval({
        judge,
        rules: selected,
        fixturesDir: (rule) => join((rule as LoadedRule).dir, "fixtures"),
      });
      console.log(formatEvalReport(summary));
      return summary.belowBar ? 1 : 0;
    } catch (err) {
      if (err instanceof EvalError) {
        process.stderr.write(`drift eval: ${err.message}\n`);
        return 2;
      }
      throw err;
    }
  }

  const format = args.values.format;
  if (format !== "stylish" && format !== "json") fail(`unknown format "${format}"`);

  const errorFloor = parseFloor(args.values["error-floor"], "--error-floor");
  const warnFloor = parseFloor(args.values["warn-floor"], "--warn-floor");
  const linted =
    errorFloor !== undefined || warnFloor !== undefined
      ? selected.map((rule) => ({
          ...rule,
          floors: {
            error: errorFloor ?? rule.floors.error,
            warn: warnFloor ?? rule.floors.warn,
          },
        }))
      : selected;

  const concurrency = args.values.concurrency ? Number(args.values.concurrency) : 4;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    fail("--concurrency must be a positive integer");
  }

  const paths = await collectFiles({
    paths: args.positionals,
    changed: (args.values.changed ?? false) || args.positionals.length === 0,
    staged: args.values.staged ?? false,
    cwd,
    filter: (path) => linted.some((rule) => rule.appliesTo(path)),
  });
  const files = [];
  for (const path of paths) {
    files.push({ path, content: await readFile(join(cwd, path), "utf8") });
  }
  if (files.length === 0) {
    console.log("no files to lint");
    return 0;
  }

  const judge = buildJudge(args.values);
  const summary = await runLint({
    judge,
    rules: linted,
    files,
    concurrency,
    readRelated: async (p) => {
      try {
        return await readFile(join(cwd, p), "utf8");
      } catch {
        return undefined;
      }
    },
  });

  console.log(format === "json" ? formatJson(summary) : formatStylish(summary));
  return summary.diagnostics.some((d) => d.severity === "error") ? 1 : 0;
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err) => {
    process.stderr.write(`drift: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  },
);
