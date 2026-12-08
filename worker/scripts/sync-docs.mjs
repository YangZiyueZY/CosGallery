/**
 * 把仓库根目录的 docs/API.md 同步进 Worker 源码。
 *
 * 背景：Worker 里没有文件系统，/api/docs.md 需要把整份文档打进包里。
 * 这个脚本在 deploy 前自动执行，保证线上文档与仓库文档同源、不漂移。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const source = path.join(repoRoot, "docs/API.md");
const outDir = path.join(here, "../src/generated");
const target = path.join(outDir, "api-doc.ts");

const markdown = fs.readFileSync(source, "utf8");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(
  target,
  "// 自动生成：scripts/sync-docs.mjs（源：docs/API.md），请勿手改\n" +
    `export const API_DOC_MD = ${JSON.stringify(markdown)};\n`,
  "utf8"
);
console.log(`[sync-docs] docs/API.md -> src/generated/api-doc.ts (${markdown.length} 字符)`);
