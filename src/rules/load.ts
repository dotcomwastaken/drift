import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import type { Floors, Rule } from "../types.js";

/** A rule read from disk; `dir` is where its fixtures live (`<dir>/fixtures`). */
export interface LoadedRule extends Rule {
  dir: string;
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const QUESTION_HEADING = /^##\s+Question\s*$/m;

interface GathersReplace {
  find: string;
  replace: string;
}

interface Frontmatter {
  title: string;
  docRef?: string | undefined;
  include: string[];
  exclude?: string[] | undefined;
  floors: Floors;
  canonicalPath?: string | undefined;
  gathers?: (string | GathersReplace)[] | undefined;
}

function fail(where: string, message: string): never {
  throw new Error(`drift: ${where}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(where: string, key: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length === 0)) {
    fail(where, `\`${key}\` must be a list of non-empty strings`);
  }
  return value as string[];
}

function parseFrontmatter(where: string, raw: unknown): Frontmatter {
  if (!isRecord(raw)) fail(where, "frontmatter is not a map");

  const title = raw["title"];
  if (typeof title !== "string" || title.length === 0) {
    fail(where, "`title` is required");
  }

  const docRef = raw["docRef"];
  if (docRef !== undefined && typeof docRef !== "string") {
    fail(where, "`docRef` must be a string");
  }

  const include = stringArray(where, "include", raw["include"] ?? []);
  if (include.length === 0) fail(where, "`include` needs at least one glob");
  const exclude =
    raw["exclude"] === undefined ? undefined : stringArray(where, "exclude", raw["exclude"]);

  const floors = raw["floors"];
  if (
    !isRecord(floors) ||
    typeof floors["error"] !== "number" ||
    typeof floors["warn"] !== "number"
  ) {
    fail(where, "`floors` must carry numeric `error` and `warn`");
  }
  const error = floors["error"];
  const warn = floors["warn"];
  if (!(warn > 0 && warn <= error && error <= 1)) {
    fail(where, `floors must satisfy 0 < warn <= error <= 1 (got error ${error}, warn ${warn})`);
  }

  const canonicalPath = raw["canonicalPath"];
  if (canonicalPath !== undefined) {
    if (typeof canonicalPath !== "string" || !canonicalPath.includes("{stem}")) {
      fail(where, "`canonicalPath` must be a string containing {stem}");
    }
  }

  const gathersRaw = raw["gathers"];
  let gathers: (string | GathersReplace)[] | undefined;
  if (gathersRaw !== undefined) {
    if (!Array.isArray(gathersRaw)) fail(where, "`gathers` must be a list");
    gathers = gathersRaw.map((entry, i) => {
      if (typeof entry === "string" && entry.length > 0) return entry;
      if (
        isRecord(entry) &&
        typeof entry["find"] === "string" &&
        typeof entry["replace"] === "string"
      ) {
        return { find: entry["find"], replace: entry["replace"] };
      }
      fail(where, `gathers[${i}] must be a template string or { find, replace }`);
    });
  }

  return { title, docRef, include, exclude, floors: { error, warn }, canonicalPath, gathers };
}

function applyPathTokens(template: string, path: string): string {
  const base = basename(path);
  const ext = extname(base);
  const dir = dirname(path);
  return template
    .replaceAll("{path}", path)
    .replaceAll("{dir}", dir === "." ? "" : dir)
    .replaceAll("{stem}", base.slice(0, base.length - ext.length))
    .replaceAll("{ext}", ext)
    .replace(/^\//, "");
}

function buildGathers(
  where: string,
  entries: (string | GathersReplace)[],
): (path: string) => string[] {
  const compiled = entries.map((entry) => {
    if (typeof entry === "string") {
      return (path: string) => applyPathTokens(entry, path);
    }
    let find: RegExp;
    try {
      find = new RegExp(entry.find);
    } catch {
      fail(where, `gathers find \`${entry.find}\` is not a valid regular expression`);
    }
    return (path: string) => path.replace(find, entry.replace);
  });
  // A replace that did not match returns the path unchanged; the engine
  // filters the file's own path out, so a miss gathers nothing.
  return (path) => compiled.map((fn) => fn(path));
}

async function parseRuleFile(dir: string, slug: string): Promise<LoadedRule> {
  const file = join(dir, "rule.md");
  const where = `${slug}/rule.md`;
  const text = await readFile(file, "utf8");

  if (!text.startsWith("---\n")) fail(where, "must start with `---` frontmatter");
  // The close is a line that is exactly `---` — a longer dash run (a
  // horizontal rule) or a trailing-newline-less final `---` must not confuse it.
  const close = /\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!close) fail(where, "frontmatter is never closed");
  let raw: unknown;
  try {
    raw = parseYaml(text.slice(4, close.index));
  } catch (err) {
    fail(where, `frontmatter is not YAML (${err instanceof Error ? err.message : String(err)})`);
  }
  const meta = parseFrontmatter(where, raw);

  const body = text.slice(close.index + close[0].length);
  const headingMatch = QUESTION_HEADING.exec(body);
  if (!headingMatch) fail(where, "body needs a `## Question` section");
  const context = body.slice(0, headingMatch.index).trim();
  const questionTemplate = body
    .slice(headingMatch.index + headingMatch[0].length)
    .trim();
  if (questionTemplate.length === 0) fail(where, "the `## Question` section is empty");

  const included = picomatch(meta.include, { dot: true });
  const excluded = meta.exclude ? picomatch(meta.exclude, { dot: true }) : () => false;

  const rule: LoadedRule = {
    slug,
    title: meta.title,
    docRef: meta.docRef,
    context: context.length > 0 ? context : undefined,
    appliesTo: (path) => included(path) && !excluded(path),
    question: (f) => questionTemplate.replaceAll("{path}", f.path),
    gathers: meta.gathers ? buildGathers(where, meta.gathers) : undefined,
    canonicalPath: meta.canonicalPath
      ? (stem) => meta.canonicalPath!.replaceAll("{stem}", stem)
      : undefined,
    floors: meta.floors,
    dir,
  };

  if (rule.canonicalPath && !rule.appliesTo(rule.canonicalPath("example"))) {
    fail(where, "`canonicalPath` does not satisfy the rule's own include/exclude globs");
  }

  return rule;
}

/**
 * Loads every rule under `rulesDir`: one directory per rule, named by slug,
 * holding `rule.md` (frontmatter + context prose + a `## Question` section)
 * and optionally `fixtures/{compliant,violating}/`. The question template may
 * use `{path}`; `gathers` templates may use `{path}`, `{dir}`, `{stem}`,
 * `{ext}` or be `{ find, replace }` regex rewrites of the linted path.
 */
export async function loadRules(rulesDir: string): Promise<LoadedRule[]> {
  let entries;
  try {
    entries = await readdir(rulesDir, { withFileTypes: true });
  } catch {
    fail(rulesDir, "not a readable directory");
  }

  const rules: LoadedRule[] = [];
  for (const entry of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const slug = entry.name;
    if (!SLUG.test(slug)) {
      fail(slug, "rule directory names must be kebab-case (they become the slug)");
    }
    rules.push(await parseRuleFile(join(rulesDir, slug), slug));
  }

  const slugs = new Set(rules.map((r) => r.slug));
  if (slugs.size !== rules.length) fail(rulesDir, "duplicate rule slugs");
  return rules;
}
