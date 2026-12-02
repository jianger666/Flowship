#!/usr/bin/env node
/**
 * 确认 pptx 渲染引擎的 pnpm 补丁真的进了生产产物（`next build` 之后、打包之前随时可跑；打包链 assemble-server 里也会自动跑一遍）。
 *
 * 用法：node scripts/verify-pptx-patch-bundle.mjs [静态产物目录，默认 .next/static]
 * 退出码：0 = 引擎 chunk 找到且补丁位点齐；1 = 缺位点 / 找不到引擎 chunk。
 *
 * 为什么不能直接 grep `flowship-patch`：生产产物里注释已经被压缩器删光，那串标记永远是 0——见 scripts/lib/pptx-patch-bundle.mjs 头注释。
 */
import path from "node:path";

import { PPTX_PATCH_SITES, scanPptxPatchInBundle } from "./lib/pptx-patch-bundle.mjs";

const dir = path.resolve(process.argv[2] ?? path.join(process.cwd(), ".next", "static"));
let scan;
try {
  scan = await scanPptxPatchInBundle(dir);
} catch (err) {
  console.error(`读不了 ${dir}：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
if (scan.chunks.length === 0) {
  console.error(`✗ ${dir} 里找不到 pptx 渲染引擎的 chunk（先 pnpm build？）`);
  process.exit(1);
}
let failed = false;
for (const chunk of scan.chunks) {
  console.log(`${chunk.missing.length === 0 ? "✓" : "✗"} ${path.relative(dir, chunk.file)}（${PPTX_PATCH_SITES.length - chunk.missing.length}/${PPTX_PATCH_SITES.length} 个补丁位点）`);
  for (const id of chunk.missing) {
    failed = true;
    console.log(`    缺：${PPTX_PATCH_SITES.find((s) => s.id === id)?.what ?? id}`);
  }
}
process.exit(failed ? 1 : 0);
