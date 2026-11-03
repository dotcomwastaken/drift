import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Matches the directory at any depth, including repo/cwd root. */
function inBuildDir(path: string, dir: string): boolean {
  return path.includes(`/${dir}/`) || path.startsWith(`${dir}/`);
}

function isCollectable(path: string): boolean {
  return (
    !inBuildDir(path, "dist") &&
    !inBuildDir(path, "node_modules") &&
    !inBuildDir(path, ".turbo") &&
    !inBuildDir(path, ".git")
  );
}

function toRepoRelative(cwd: string, path: string): string {
  const abs = isAbsolute(path) ? path : resolve(cwd, path);
  return relative(cwd, abs).replaceAll("\\", "/");
}

export async function gitDiffFiles(cwd: string, args: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["diff", "--name-only", "--diff-filter=d", ...args],
    { cwd },
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replaceAll("\\", "/"));
}

/**
 * Collects repo-relative paths from explicit paths (files or walked
 * directories) and/or git diffs. Build output is always excluded; `filter`
 * narrows further — the natural one is "some rule applies", which keeps
 * the engine from reading files nothing will ever be asked about.
 */
export async function collectFiles(options: {
  paths: string[];
  changed: boolean;
  staged: boolean;
  cwd: string;
  filter?: ((path: string) => boolean) | undefined;
}): Promise<string[]> {
  const { paths, changed, staged, cwd } = options;
  const filter = options.filter ?? (() => true);
  const collected = new Set<string>();

  if (changed) {
    for (const path of await gitDiffFiles(cwd, ["origin/main...HEAD"])) {
      collected.add(path);
    }
  }

  if (staged) {
    for (const path of await gitDiffFiles(cwd, ["--staged"])) {
      collected.add(path);
    }
  }

  for (const path of paths) {
    const rel = toRepoRelative(cwd, path);
    const abs = resolve(cwd, path);
    let info;
    try {
      info = await stat(abs);
    } catch {
      continue; // a named path that does not exist is not lintable
    }
    if (info.isFile()) {
      collected.add(rel);
      continue;
    }
    if (info.isDirectory()) {
      const entries = await readdir(abs, { recursive: true });
      for (const entry of entries) {
        const entryRel = toRepoRelative(cwd, join(rel, String(entry)));
        collected.add(entryRel);
      }
    }
  }

  return [...collected].filter(isCollectable).filter(filter).sort();
}
