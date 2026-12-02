/**
 * 打包前检查：pptx 渲染引擎的 pnpm 补丁真的进了**生产产物**（第 38 轮评审 P3-9）。
 *
 * 为什么要查产物、而不是只查 node_modules：
 *  - 补丁（patches/@aiden0z__pptx-renderer@*.patch）只在 `pnpm install` 时才会打到依赖上；用 npm / yarn 装出来的依赖是**没补丁的原版**，
 *    而线上跑的是 Next（webpack + SWC 压缩）打出来的包——node_modules 里对不对，不等于包里对不对。补丁防的是不可信 pptx 悬停即外联 / 悬停即执行脚本。
 *  - 生产产物里**注释会被压缩器删光**：补丁写在代码里的 `flowship-patch(...)` 标记在 `.next/static` 里一个都找不到，
 *    所以「grep flowship-patch」在生产产物上永远是 0（打没打补丁都一样），不能拿它当证据。能拿来认的是**代码本身的形状**（正则字面量、字符串字面量、调用结构），
 *    它们压缩后还在；变量 / 函数名会被改成 `er` / `tu` 之类，所以下面的匹配一律不依赖标识符的**名字**。
 * 标识符统一写成 `[\w$]+`（不要写回 `\w+`）：压缩器的短名字字符集里有 `$`（`$e` / `a$` 这类也会出现），
 * `\w+` 会把「补丁是好的、只是名字里带 `$`」误判成缺补丁、白白拦住发版；也别用 `\b` 当标识符边界（它把 `$` 当非单词字符，边界会错位）——
 * 需要边界就写 `(?![\w$])` / `(?<![\w$])`。tests/pptx-patch-bundle.test.ts 有「标识符带 `$` 仍判通过」的用例钉着。
 *
 * 做法：在 `.next/static` 里找「长得像引擎」的 chunk（有 `"sysClr"` / `"hslClr"` / `"scrgbClr"` 这几个只有引擎才会一起出现的字符串），
 * 逐个位点核对补丁后的代码形状。找不到引擎 chunk 也算失败（pptx 预览是随包功能；真的删了这个功能，连同这个检查一起删）。
 *
 * 位点清单对应补丁里的 6 处 hunk（见 tests/slides-viewer-contract.test.ts 的「引擎补丁」组）：
 *   Tm 读取处（srgbClr / sysClr 两个分支）+ flowshipHexOnly 定义、Ot、渐变色标的 sysClr 兜底、hc 出口、字体名 ef、气泡图 tooltip。
 * 匹配对**压缩前（dist 原文）和压缩后（生产产物）两种形状**都成立——tests/pptx-patch-bundle.test.ts 用真实生产产物里抠出来的片段
 * （tests/fixtures/pptx-engine-patched.min.txt）和 node_modules 里装出来的原文各验一遍。
 *
 * 升级 Next / 引擎之后压缩形状变了而补丁其实是好的 → 这里会误报：对着新产物更新下面的正则（不要直接删掉检查），并把夹具换成新抠的。
 */
import fs from "node:fs/promises";
import path from "node:path";

/** 引擎里「十六进制白名单」正则的主体（3 或 6 位） */
const HEX = String.raw`\[0-9a-fA-F\]\{3\}\|\[0-9a-fA-F\]\{6\}`;
/** 箭头函数的一个参数：`e` 或 `(e)`（压缩后没括号，dist 原文有） */
const PARAM = String.raw`\(?\s*[\w$]+\s*\)?`;

/**
 * 补丁位点。id 稳定（测试按它断言）；what 是失败时给人看的白话。
 * test(text) 为真 = 这一处补丁在。
 */
export const PPTX_PATCH_SITES = [
  {
    id: "hex-whitelist-literals",
    what: "十六进制白名单正则在引擎里出现了 3 次以上（flowshipHexOnly / Ot / 渐变 sysClr 兜底各一）",
    test: (text) => (text.match(new RegExp(HEX, "g")) ?? []).length >= 3,
  },
  {
    id: "ot-hex-only",
    what: "Ot：形状 / 文字 / 背景的色值只收 3 / 6 位十六进制，别的当黑色",
    test: (text) =>
      new RegExp(
        String.raw`\/\^#\?\(\?:${HEX}\)\$\/\.test\([\w$]+\)\s*\?\s*[\w$]+\s*:\s*"000000"\s*,\s*[\w$]+\s*=\s*1(?![\w$])`,
      ).test(text),
  },
  {
    id: "theme-hex-guard",
    what: "flowshipHexOnly：主题色槽位的白名单函数本身（没写值照旧 undefined，别的当黑色）",
    test: (text) =>
      new RegExp(
        String.raw`(?:"string"\s*==\s*typeof\s+[\w$]+|typeof\s+[\w$]+\s*==\s*"string")\s*&&\s*\/\^#\?\(\?:${HEX}\)\$\/\.test\([\w$]+\)\s*\?\s*[\w$]+\s*:\s*"000000"`,
      ).test(text),
  },
  {
    id: "theme-srgb-guarded",
    what: "Tm：主题色槽位的 srgbClr 分支过了白名单函数（图表默认配色走这里、不经 Ot）",
    test: (text) => /\.child\("srgbClr"\);\s*if\s*\(\s*[\w$]+\.exists\(\)\s*\)\s*return\s+[\w$]+\(\s*[\w$]+\.attr\("val"\)\s*\)/.test(text),
  },
  {
    id: "theme-sysclr-guarded",
    what: "Tm：主题色槽位的 sysClr 分支（lastClr ?? val 两条取值腿）过了白名单函数",
    test: (text) => /return\s+[\w$]+\(\s*[\w$]+\.attr\("lastClr"\)\s*\?\?\s*[\w$]+\.attr\("val"\)\s*\)/.test(text),
  },
  {
    id: "hc-exit-guarded",
    what: "hc：图表默认配色的出口再过一遍白名单",
    test: (text) =>
      new RegExp(
        String.raw`\.filter\(\s*${PARAM}\s*=>\s*!![\w$]+\s*\)\s*\.map\(\s*${PARAM}\s*=>\s*[\w$]+\(\s*[\w$]+\s*\)\s*\)\s*\.map\(\s*${PARAM}\s*=>\s*[\w$]+\.startsWith\("#"\)`,
      ).test(text),
  },
  {
    id: "gradient-sysclr-fallback",
    what: "渐变色标的 sysClr 兜底：lastClr 也只收十六进制",
    test: (text) => new RegExp(String.raw`if\s*\(\s*[\w$]+\s*&&\s*\/\^\(\?:${HEX}\)\$\/\.test\([\w$]+\)\s*\)`).test(text),
  },
  {
    id: "font-family-control-chars",
    what: "ef：字体名里的控制字符（换行 / 回车 / 换页…）换成空格后才加引号",
    test: (text) => /\.replace\(\s*\/\[\\u0000-\\u001f\\u007f\]\/g\s*,\s*" "\s*\)/.test(text),
  },
  {
    id: "bubble-tooltip-escape-fn",
    what: "气泡图 tooltip：HTML 转义函数在（& < > \" ' → 数字实体）",
    test: (text) => /"&#"\s*\+\s*[\w$]+\.charCodeAt\(0\)\s*\+\s*";"/.test(text),
  },
  {
    id: "bubble-tooltip-escape-applied",
    what: "气泡图 tooltip：系列名（pptx 原文）真的过了转义函数再拼进 HTML",
    test: (text) => /\$\{\s*[\w$]+\(\s*[\w$]+\.seriesName\s*\)\s*\}/.test(text),
  },
];

/** 一段 JS 文本是不是渲染引擎（pptx 的几种颜色元素名只有它会一起出现） */
export const isPptxEngineChunk = (text) => ['"sysClr"', '"hslClr"', '"scrgbClr"'].every((marker) => text.includes(marker));

/** 引擎文本里缺哪些补丁位点（返回 id 列表；空 = 全在） */
export const missingPptxPatchSites = (text) => PPTX_PATCH_SITES.filter((site) => !site.test(text)).map((site) => site.id);

const listJsFiles = async (dir) => {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listJsFiles(abs)));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(abs);
  }
  return out;
};

/**
 * 扫一个静态产物目录（`.next/static`）：每个引擎 chunk 都必须带全补丁。
 * 返回 `{ chunks: [{ file, missing }] }`；不抛（CLI 与测试用）。
 */
export const scanPptxPatchInBundle = async (staticDir) => {
  const chunks = [];
  for (const file of await listJsFiles(staticDir)) {
    const text = await fs.readFile(file, "utf8");
    if (!isPptxEngineChunk(text)) continue;
    chunks.push({ file, missing: missingPptxPatchSites(text) });
  }
  return { chunks };
};

/**
 * 打包时的闸：引擎 chunk 找不到 / 任何一个缺补丁位点 → 抛错、拒绝产出。
 * 错误信息里写明最常见的原因（没用 pnpm）和下一步，避免有人看到红字去注释掉检查。
 */
export const assertPptxPatchInBundle = async (staticDir) => {
  let scan;
  try {
    scan = await scanPptxPatchInBundle(staticDir);
  } catch (err) {
    if (err && err.code === "ENOENT") throw new Error(`[assemble] 缺 ${staticDir}——先跑 BUILD_STANDALONE=1 pnpm build`);
    throw err;
  }
  if (scan.chunks.length === 0) {
    throw new Error(
      `[assemble] ${staticDir} 里找不到 pptx 渲染引擎（@aiden0z/pptx-renderer）的 chunk、没法确认补丁进没进包，拒绝产出。` +
        "（pptx 预览是随包功能；如果这个功能真的删了，连同 scripts/lib/pptx-patch-bundle.mjs 的检查一起删。）",
    );
  }
  const bad = scan.chunks.filter((c) => c.missing.length > 0);
  if (bad.length > 0) {
    const detail = bad
      .map((c) => `${path.relative(staticDir, c.file)}：缺 ${c.missing.map((id) => PPTX_PATCH_SITES.find((s) => s.id === id)?.what ?? id).join("；")}`)
      .join("\n  ");
    throw new Error(
      "[assemble] pptx 渲染引擎的补丁没有进产物，拒绝产出——不可信的 pptx 可能悬停即外联 / 悬停即执行脚本。\n  " +
        detail +
        "\n  最常见的原因：不是用 pnpm 装的依赖 / 构建的（补丁只在 pnpm install 时打上；先 `pnpm install --frozen-lockfile` 再 `BUILD_STANDALONE=1 pnpm build`）。" +
        "\n  如果确认补丁是好的、只是升级 Next / 压缩器后产物里的代码形状变了：对着新产物更新 scripts/lib/pptx-patch-bundle.mjs 的 PPTX_PATCH_SITES（别直接删检查）。",
    );
  }
  return scan;
};
