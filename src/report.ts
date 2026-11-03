import type { LintSummary } from "./types.js";

/**
 * Groups diagnostics by file, lists skips per file, and closes with the
 * footer that carries the run's cost in cents.
 */
export function formatStylish(summary: LintSummary): string {
  const byPath = new Map<string, LintSummary["diagnostics"]>();
  for (const diagnostic of summary.diagnostics) {
    const list = byPath.get(diagnostic.path) ?? [];
    list.push(diagnostic);
    byPath.set(diagnostic.path, list);
  }
  const skipsByPath = new Map<string, string[]>();
  for (const skip of summary.skips) {
    const list = skipsByPath.get(skip.path) ?? [];
    list.push(skip.reason);
    skipsByPath.set(skip.path, list);
  }

  const lines: string[] = [];
  const paths = [...new Set([...byPath.keys(), ...skipsByPath.keys()])].sort();
  for (const path of paths) {
    lines.push(path);
    for (const diagnostic of byPath.get(path) ?? []) {
      lines.push(
        `  ${diagnostic.severity.padEnd(5)}  ${diagnostic.slug} ` +
          `(p=${diagnostic.probability})  ${diagnostic.title}` +
          (diagnostic.docRef ? `  ${diagnostic.docRef}` : ""),
      );
    }
    for (const reason of skipsByPath.get(path) ?? []) {
      lines.push(`  skipped: ${reason}`);
    }
    lines.push("");
  }

  const errors = summary.diagnostics.filter((d) => d.severity === "error").length;
  const warns = summary.diagnostics.length - errors;
  const cents = (summary.totalCostMillicents / 1000).toFixed(1);
  lines.push(
    `${summary.filesLinted} files linted, ${summary.skips.length} skipped, ` +
      `${summary.diagnostics.length} diagnostics (${errors} error, ${warns} warn) — ${cents}¢`,
  );

  return lines.join("\n");
}

export function formatJson(summary: LintSummary): string {
  return JSON.stringify(summary, null, 2);
}
