import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Rule } from "../types.js";

export interface Fixture {
  /** On-disk source path. */
  path: string;
  /** The canonical path it lints under — the layer the file pretends to live in. */
  lintPath: string;
  content: string;
  violating: boolean;
}

export interface FixtureSet {
  fixtures: Fixture[];
  /**
   * Canonical lint path → on-disk source path, for runLint's readRelated.
   * Covers the primary fixtures and any related sibling a gathers rule reads
   * (its canonical path is the rule's own gathers applied to the fixture's).
   */
  relatedSources: Map<string, string>;
}

/** Default convention: `<stem>-related.<ext>` beside a fixture is its gathers source. */
export const DEFAULT_RELATED_SIBLING = /-related\.[^.]+$/;

/**
 * Loads a rule's fixtures from `<dir>/{compliant,violating}/`. Every fixture
 * lints under the rule's `canonicalPath` — the on-disk location must be
 * excluded by every rule's `appliesTo` (keep fixtures outside the globs), and
 * the judge should see the layer the file pretends to live in, because the
 * path is part of the state it judges.
 */
export async function loadFixtureSet(options: {
  rule: Rule;
  dir: string;
  relatedSibling?: RegExp | undefined;
  /**
   * Extensions a fixture may carry (with the dot). Anything else — a README,
   * an editor backup — is ignored rather than silently scored as a fixture
   * and skewing the floors.
   */
  fixtureExtensions?: readonly string[] | undefined;
}): Promise<FixtureSet> {
  const { rule, dir, fixtureExtensions } = options;
  const relatedSibling = options.relatedSibling ?? DEFAULT_RELATED_SIBLING;

  const fixtures: Fixture[] = [];
  const relatedSources = new Map<string, string>();
  for (const label of ["violating", "compliant"] as const) {
    const sub = join(dir, label);
    let names: string[];
    try {
      names = await readdir(sub);
    } catch {
      continue; // no fixtures for this polarity
    }
    for (const name of names
      .filter(
        (n) =>
          !n.startsWith(".") &&
          !n.endsWith(".d.ts") &&
          (fixtureExtensions === undefined ||
            fixtureExtensions.some((ext) => n.endsWith(ext))),
      )
      .sort()) {
      const canonical = rule.canonicalPath;
      if (!canonical) {
        throw new Error(
          `drift eval: rule "${rule.slug}" has fixtures but no canonicalPath`,
        );
      }
      const path = join(sub, name);
      if (relatedSibling.test(name)) {
        const stem = name.replace(relatedSibling, "");
        const target = rule.gathers?.(canonical(stem))[0];
        if (target === undefined) {
          throw new Error(
            `drift eval: rule "${rule.slug}" has related fixture ${name} but no gathers`,
          );
        }
        relatedSources.set(target, path);
        continue;
      }
      const stem = name.replace(/\.[^.]+$/, "");
      const lintPath = canonical(stem);
      relatedSources.set(lintPath, path);
      fixtures.push({
        path,
        lintPath,
        content: await readFile(path, "utf8"),
        violating: label === "violating",
      });
    }
  }
  return { fixtures, relatedSources };
}
