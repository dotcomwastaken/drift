import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectFiles } from "./collect.js";

async function writeTree(entries: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "drift-collect-"));
  for (const rel of entries) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, "x");
  }
  return dir;
}

describe("collectFiles", () => {
  it("walks directories, excludes build output, and applies the filter", async () => {
    const dir = await writeTree([
      "src/routes/a.ts",
      "src/routes/b.md",
      "src/dist/ignored.ts",
      "node_modules/pkg/index.ts",
      ".turbo/cache.ts",
    ]);

    const files = await collectFiles({
      paths: ["src", "node_modules", ".turbo"],
      changed: false,
      staged: false,
      cwd: dir,
      filter: (path) => path.endsWith(".ts"),
    });

    expect(files).toEqual(["src/routes/a.ts"]);
  });

  it("accepts explicit files and silently drops missing paths", async () => {
    const dir = await writeTree(["src/one.ts"]);

    const files = await collectFiles({
      paths: ["src/one.ts", "src/never-existed.ts"],
      changed: false,
      staged: false,
      cwd: dir,
    });

    expect(files).toEqual(["src/one.ts"]);
  });
});
