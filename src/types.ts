import type { JudgeUsage } from "./judge.js";

export interface LintFile {
  /** Repo-relative path, forward slashes, e.g. "src/labels/create/index.ts". */
  path: string;
  content: string;
}

export interface Floors {
  /** Probability at or above which a finding fails the build. 1 = warn-only rule. */
  error: number;
  warn: number;
}

export interface Rule {
  /** Diagnostic id, kebab-case, unique. Also the question key sent to the judge. */
  slug: string;
  /** One-line human description shown in output. */
  title: string;
  /** Where the prose rule lives, e.g. "CONTRIBUTING.md §5". */
  docRef?: string | undefined;
  /** Verbatim excerpt of the documented convention. Human-facing; never sent. */
  context?: string | undefined;
  /** Decides whether this rule is asked about this file. Pure path-based predicate. */
  appliesTo: (path: string) => boolean;
  /**
   * Builds the yes/no question: the probability the judge returns is the
   * probability the file VIOLATES the rule. The question is the whole prompt —
   * floors calibrate exactly this text against exactly these fixtures, so a
   * question edit is a floor re-measurement.
   */
  question: (file: LintFile) => string;
  /**
   * Related files the judgment needs, as repo-relative paths derived from the
   * linted file's path (e.g. a component's sibling spec). At most 3 are read,
   * each capped at 8_000 chars; missing files are omitted silently.
   * Omit for single-file rules.
   */
  gathers?: ((path: string) => string[]) | undefined;
  /**
   * The path a fixture pretends to live at during eval — the judge sees the
   * layer the file claims, and appliesTo must accept it. Required once the
   * rule has fixtures. `stem` is the fixture's filename without extension.
   */
  canonicalPath?: ((stem: string) => string) | undefined;
  floors: Floors;
}

export interface Diagnostic {
  path: string;
  slug: string;
  title: string;
  docRef?: string | undefined;
  probability: number;
  severity: "error" | "warn";
}

/** A file the judge could not score (oversized, API error). Never counts toward exit code. */
export interface FileSkip {
  path: string;
  reason: string;
}

export interface LintSummary {
  diagnostics: Diagnostic[];
  skips: FileSkip[];
  filesLinted: number;
  totalCostMillicents: number;
  usage: JudgeUsage; // summed across calls; costMillicents summed separately above
}
