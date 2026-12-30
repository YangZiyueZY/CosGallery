
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

describe("Worker 运行时 fetch redirect 兼容性守护", () => {
  it("src/ 内所有 fetch 不得使用 redirect: 'error'（Cloudflare 默认兼容性下会抛 Invalid redirect value）", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(path.join(dir, entry.name)) : path.join(dir, entry.name)
      );
    for (const file of walk(srcDir)) {
      if (!file.endsWith(".ts")) continue;
      const text = readFileSync(file, "utf8");
      expect(text.includes('redirect: "error"') || text.includes("redirect: 'error'"), file).toBe(false);
    }
  });
});
