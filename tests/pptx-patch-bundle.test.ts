/**
 * 打包闸：pptx 渲染引擎的补丁真的进了生产产物（第 38 轮评审 P3-9）。
 *
 * 被测的是 `scripts/lib/pptx-patch-bundle.mjs`：补丁只在 `pnpm install` 时打到依赖上，而线上跑的是 Next（webpack + SWC 压缩）的产物——
 * node_modules 里对不对不等于包里对不对；产物里注释又被压缩器删光，grep `flowship-patch` 永远是 0。所以按压缩后仍在的**代码形状**核对。
 *
 * 夹具 `tests/fixtures/pptx-engine-patched.min.txt` 是**真实生产产物里原样抠出来的片段**（2026-12-02 在 /tmp 的构建副本里 `next build`——webpack + SWC 压缩——
 * 之后，从引擎 chunk 里按位点截的，一个字符没改；标识符已被压缩成 `er` / `tu` / `re` 这类）。形状变了（升级 Next / 压缩器）要重新抠一份、对着更新正则。
 * 另外再对 node_modules 里装出来的 dist 原文（压缩前的形状）验一遍：同一组正则两种形状都要认。
 *
 * 第 39 轮评审 P3-7 补的三件事：
 *  - 标识符带 `$` 照样认得出：压缩器的短名字字符集里有 `$`（`e$` / `$e` / 单独一个 `$`），`\w+` 会把好补丁误拦成缺补丁，所以位点里统一写 `[\w$]+`；
 *  - 负例除了「把夹具改回去」，还有一份**真·未打补丁的原版**：已装 dist 反向应用补丁得到（哈希与补丁头 index 行记录的原版一致、不依赖 pnpm store），
 *    十个位点逐个判缺——证明没有哪个位点宽到「原版也能过」。它是压缩**前**的形状；压缩后的真·未打补丁产物只有真跑一遍 `next build` 才有，成本太高、不做；
 *  - 读 node_modules 里引擎的动作不在收集阶段（describe 体）做：缺包时只让依赖它的两组用例红、报错写明「先 pnpm install」，
 *    而不是整个文件收集失败。仍然不跳过——CI 缺依赖就该红（同 desktop-win-helper-pwsh.test.ts 对 pwsh 的口径）。
 *
 * 第 40 轮评审 P3-9 补的两件事：
 *  - 夹具来源说明 + 钉住：夹具旁新增 `tests/fixtures/pptx-engine-patched.min.README.md`（来源 / 8 段各对应哪些位点 / 有意重抠的步骤 / SWC 复现的评估）；
 *    夹具的长度、sha256 与 8 段各自的 sha256 钉在 `FIXTURE_PIN`——位点正则对「改了一个标识符名 / 调换了两段」的夹具照样认得出，
 *    没有钉子的话夹具被手滑改了，这份测试就悄悄在验一份不是真产物的东西；
 *  - 压缩器现场复现（近似）：用 Next 自带的 SWC `minify`（选项同生产构建压缩客户端 chunk 的那份）把已装 dist 与「真·未打补丁原版」各压缩一遍再验。
 *    此前负例只有「压缩前的原版」与「手写的压缩后还原」，现在多了一份压缩器真的产出的、压缩后的负例；而夹具是静态的，Next / SWC 升级后形状变了它不会红、这组会先红。
 *    它**不是夹具的替代品**：输入是引擎 dist 单文件、不是 webpack 并入 chunk 之后的样子（顶层函数名按整个 chunk 分配，与真产物会不同），所以夹具照留。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { assembleServerLayout } from "../scripts/lib/assemble-server.mjs";
import {
  PPTX_PATCH_SITES,
  assertPptxPatchInBundle,
  isPptxEngineChunk,
  missingPptxPatchSites,
  scanPptxPatchInBundle,
} from "../scripts/lib/pptx-patch-bundle.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE = readFileSync(path.join(ROOT, "tests/fixtures/pptx-engine-patched.min.txt"), "utf-8");
const DIST = path.join(ROOT, "node_modules/@aiden0z/pptx-renderer/dist/aiden0z-pptx-renderer.es.js");

/**
 * 夹具钉住（第 40 轮评审 P3-9）：夹具是从真实生产产物里**原样抠出来**的，一个字符都不许改。
 * 位点正则对改过的夹具照样「认得出」（改个标识符名、调换两段它都看不出来），没有这个钉子，夹具被手滑改了 / 被编辑器动了，闸就悄悄在验一份不是真产物的东西。
 * 有意重抠（升级 Next / SWC / 引擎）时：同步改这里的数、`tests/fixtures/pptx-engine-patched.min.README.md` 里的长度与 sha256、`UNPATCH_MIN`（README 里有步骤与算数的命令）。
 * 哈希按 LF 归一后算：Windows 的 autocrlf 会把夹具检出成 CRLF，行尾不算夹具内容。长度是字节数（夹具是纯 ASCII，等于 `wc -c`）。
 */
const FIXTURE_SEPARATOR = "\n/* ---- */\n";
const FIXTURE_PIN = {
  length: 1315,
  sha256: "331d695a938c0727104f1c85534becfe82bfb13752c57756e8377d252ac95eb0",
  segmentSha256: [
    "71a545b831a2e0bab3468b0db3027a684d5b91a7a590843a12c5fdef978c1cbf", // 1 引擎特征串
    "2eaa505ebf7ae83086e6670a40c598e19a830790cbd95ae7e6e5b4e361ff8f0c", // 2 theme-hex-guard
    "5202659731b1779bc4566d17b8c4b0d3f3addf50f04c1245e5ed7ee1799e013a", // 3 theme-srgb-guarded / theme-sysclr-guarded
    "d0b0bc4f515157c0ff940efce4c0b28404f42fa0801233131b7ab69616d36df9", // 4 ot-hex-only
    "6d5282442a5b47657d90a364b7dd7ff28c3b38a2078aeaba7a5af0ead29cac0a", // 5 hc-exit-guarded
    "fab03fdd47ab8c47c1fcdc97a9a905dc7b5ab930d3bbd6ec21f44ab6253e3bf7", // 6 font-family-control-chars
    "8721461a645c7a14ec36a7316149b6f56c26c18120d1b9cce64d02b33a633094", // 7 bubble-tooltip-escape-fn / -applied
    "288ffed29fb65dc3fc2d10757dc5b5a41288fde27c8b31ebad94ff73e6d1bc1c", // 8 gradient-sysclr-fallback
  ],
} as const;
const sha256Of = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** 夹具相对钉住的值漂了什么（空数组 = 没漂）：整体字节数 / 整体哈希 / 段数 / 逐段哈希——逐段是为了漂了能指出是哪一段 */
const fixtureDrift = (raw: string): string[] => {
  const text = raw.replace(/\r\n/g, "\n");
  const drift: string[] = [];
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes !== FIXTURE_PIN.length) drift.push(`字节数 ${bytes}（钉的是 ${FIXTURE_PIN.length}）`);
  if (sha256Of(text) !== FIXTURE_PIN.sha256) drift.push("整体 sha256 变了");
  const segments = text.split(FIXTURE_SEPARATOR);
  if (segments.length !== FIXTURE_PIN.segmentSha256.length) drift.push(`段数 ${segments.length}（钉的是 ${FIXTURE_PIN.segmentSha256.length}）`);
  segments.forEach((seg, i) => {
    if (i < FIXTURE_PIN.segmentSha256.length && sha256Of(seg) !== FIXTURE_PIN.segmentSha256[i]) {
      drift.push(`第 ${i + 1} 段（共 ${FIXTURE_PIN.segmentSha256.length} 段）的 sha256 变了：${JSON.stringify(seg.slice(0, 40))}…`);
    }
  });
  return drift;
};

/**
 * 读 node_modules 里装出来的引擎 dist（只在 beforeAll / 用例里调用，不在收集阶段）。
 * 缺包 = 没 pnpm install：抛带指引的错（CI 里就是红），不静默跳过——否则「装出来的引擎打没打补丁」会悄悄变成什么都没验。
 */
const readInstalledDist = (distPath: string = DIST): string => {
  if (!existsSync(distPath)) {
    throw new Error(
      `缺 ${path.relative(ROOT, distPath)}：pptx 渲染引擎没装（先 pnpm install）。这组用例不跳过——CI 缺依赖就该红，` +
        "否则「装出来的引擎打没打补丁」会静默变成什么都没验。",
    );
  }
  return readFileSync(distPath, "utf-8");
};

/** 引擎补丁文件的正文（package.json 的 pnpm.patchedDependencies 登记的那份；键里的版本 = 依赖的精确版本） */
const readEnginePatch = (): string => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8")) as {
    dependencies: Record<string, string>;
    pnpm: { patchedDependencies?: Record<string, string> };
  };
  const key = `@aiden0z/pptx-renderer@${pkg.dependencies["@aiden0z/pptx-renderer"]}`;
  const rel = pkg.pnpm.patchedDependencies?.[key];
  if (!rel) throw new Error(`package.json 的 pnpm.patchedDependencies 里没有 ${key}`);
  return readFileSync(path.join(ROOT, rel), "utf-8").replace(/\r\n/g, "\n");
};

/**
 * 把单文件 unified diff 反向应用到 text：每个 hunk 里「上下文 + 新增行」换回「上下文 + 删除行」（按内容找、要求恰好命中一次，不依赖行号）。
 * 只服务这一份 pnpm 补丁（一个文件、hunk 互不重叠）；形状不符就抛错、不猜。
 */
const revertPatch = (text: string, patch: string): string => {
  let out = text;
  for (const hunk of patch.split(/^@@ .*$/m).slice(1)) {
    const lines = hunk.split("\n");
    if (lines[0] === "") lines.shift();
    if (lines[lines.length - 1] === "") lines.pop();
    const pick = (drop: "+" | "-"): string => lines.filter((l) => l[0] !== drop).map((l) => l.slice(1)).join("\n");
    const patched = pick("-"); // 补丁后的样子：上下文 + 新增行
    const original = pick("+"); // 补丁前的样子：上下文 + 删除行
    const hits = out.split(patched).length - 1;
    if (hits !== 1) {
      throw new Error(`补丁的一个 hunk 在已装 dist 里命中 ${hits} 次（该恰好 1 次）——已装的引擎不是这份补丁的产物？\n${patched.slice(0, 160)}`);
    }
    out = out.replace(patched, () => original);
  }
  return out;
};

/** git 的 blob 哈希（补丁头 `index <旧>..<新>` 记的就是它）：sha1("blob <字节数>\0" + 内容) */
const gitBlobSha1 = (text: string): string =>
  createHash("sha1").update(`blob ${Buffer.byteLength(text, "utf8")}\0`).update(text, "utf8").digest("hex");

const nodeRequire = createRequire(path.join(ROOT, "package.json"));
/**
 * Next 自带的 SWC 压缩（生产构建压缩客户端 chunk 用的那一份，第 40 轮评审 P3-9）。选项抄自
 * next/dist/build/webpack/plugins/minify-webpack-plugin/src/index.js 与 next/dist/build/webpack-config.js 里 MinifyPlugin 的参数
 * （客户端 chunk：mangle 开、disableCharFreq=false）。加载不了（缺依赖 / 平台没有对应的 @next/swc-* 原生包）→ 抛带指引的错，不静默跳过（同读 dist 的口径）。
 */
const swcMinify = async (code: string): Promise<string> => {
  let swc: { minify: (code: string, options: unknown) => Promise<{ code: string }> };
  try {
    swc = nodeRequire("next/dist/build/swc");
  } catch (err) {
    throw new Error(`加载不了 Next 自带的 SWC（先 pnpm install；平台没有对应的 @next/swc-* 原生包也会这样）：${(err as Error).message}`);
  }
  const out = await swc.minify(code, {
    compress: { inline: 2, global_defs: { "process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE": false } },
    mangle: { reserved: ["AbortSignal"], disableCharFreq: false },
    module: "unknown",
    output: { comments: false },
  });
  return out.code;
};

/** 把某一位点「还原成没打补丁的样子」（压缩后的形状）：[原文, 还原后] */
const UNPATCH_MIN: Record<string, readonly [string, string]> = {
  "ot-hex-only": ['let i=/^#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(e)?e:"000000",n=1;', "let i=e,n=1;"],
  "theme-hex-guard": ['return void 0===e||"string"==typeof e&&/^#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(e)?e:"000000"', "return e"],
  "theme-srgb-guarded": ['return er(t.attr("val"))', 'return t.attr("val")'],
  "theme-sysclr-guarded": ['return er(i.attr("lastClr")??i.attr("val"))', 'return i.attr("lastClr")??i.attr("val")'],
  "hc-exit-guarded": [".map(e=>er(e)).map(", ".map("],
  "gradient-sysclr-fallback": ['if(e&&/^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(e)){', "if(e){"],
  "font-family-control-chars": ['.replace(/[\\u0000-\\u001f\\u007f]/g," ")', ""],
  "bubble-tooltip-escape-fn": ['let t=e=>String(e).replace(/[&<>"\']/g,e=>"&#"+e.charCodeAt(0)+";");', "let t=e=>String(e);"],
  "bubble-tooltip-escape-applied": ["${t(e.seriesName)}", "${e.seriesName}"],
};

const unpatch = (text: string, id: string): string => {
  const [from, to] = UNPATCH_MIN[id]!;
  expect(text.split(from).length - 1, `夹具里 ${id} 的原文该恰好出现一次`).toBe(1);
  return text.replace(from, () => to);
};

/**
 * 压缩器的短名字字符集里有 `$`：把片段里的压缩标识符改成带 `$` 的名字（后缀 / 前缀 / 两端 / 单独一个 `$`）。
 * 不动属性名（前面有 `.`）、不动更长的词（let / return / test / "string" 里的字母）。
 */
const DOLLAR_NAMES: Record<string, string> = { er: "$e", e: "e$", i: "$", n: "$n$", t: "t$" };
const withDollarIds = (snippet: string): string =>
  snippet.replace(/(?<![\w$.])(er|e|i|n|t)(?![\w$])/g, (_m, id: string) => DOLLAR_NAMES[id] as string);

const tmpDirs: string[] = [];
const mkTmp = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), "fs-pptx-bundle-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 造一个静态产物目录：chunks/ 下放若干 js */
const makeStatic = (files: Record<string, string>): string => {
  const root = mkTmp();
  const staticDir = path.join(root, ".next", "static");
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(staticDir, "chunks", name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return staticDir;
};

describe("夹具钉住：它是真实产物里原样抠出来的，一个字符都不许改（第 40 轮评审 P3-9）", () => {
  it("夹具的字节数 / sha256 / 8 段各自的 sha256 与钉住的一致——有意重抠要连同 README 与 FIXTURE_PIN 一起改", () => {
    expect(fixtureDrift(FIXTURE), "夹具被改动了：不是有意重抠就把它还原（README 里有重抠的步骤与重新算数的命令）").toEqual([]);
  });

  it("README 写着夹具现在的字节数与整体 sha256（说明与夹具同步：只改夹具、不改说明会红）", () => {
    const readme = readFileSync(path.join(ROOT, "tests/fixtures/pptx-engine-patched.min.README.md"), "utf-8");
    expect(readme).toContain(FIXTURE_PIN.sha256);
    expect(readme).toContain(`${FIXTURE_PIN.length} 字节`);
  });

  it("行尾不是夹具内容：整份换成 CRLF（Windows 的 autocrlf）与原样判得一样（夹具没漂就是没漂；漂了也只让上一条红、不连带这一条）", () => {
    expect(fixtureDrift(FIXTURE.replace(/\r?\n/g, "\r\n"))).toEqual(fixtureDrift(FIXTURE));
  });

  it("区分力：位点正则认不出的改动（改一个标识符名 / 调换两段）钉子认得出、并指出是哪一段；删段 / 加段 / 空文本 / 尾换行不对 / 分隔符写法不对也都判漂", () => {
    expect(fixtureDrift(FIXTURE), "前提：夹具本身没漂（先看第一条用例）").toEqual([]);
    const text = FIXTURE.replace(/\r\n/g, "\n");
    const segments = text.split(FIXTURE_SEPARATOR);
    expect(segments).toHaveLength(FIXTURE_PIN.segmentSha256.length);
    for (const [label, tampered, where] of [
      ["改了一个标识符名（第 4 段 tu → tx）", text.replace("function tu(e,t){", "function tx(e,t){"), "第 4 段"],
      ["调换第 2、3 段", [segments[0], segments[2], segments[1], ...segments.slice(3)].join(FIXTURE_SEPARATOR), "第 2 段"],
    ] as const) {
      expect(tampered, `${label}：确实改到了东西`).not.toBe(text);
      expect(missingPptxPatchSites(tampered), `${label}：前提——位点正则对这种改动是盲的（所以才需要钉子）`).toEqual([]);
      expect(fixtureDrift(tampered).join("\n"), label).toContain(where);
    }
    for (const [label, tampered] of [
      ["删掉最后一段", segments.slice(0, -1).join(FIXTURE_SEPARATOR)],
      ["多一段", `${text}${FIXTURE_SEPARATOR.slice(1)}let x=1;\n`],
      ["空文本", ""],
      ["少一个尾换行", text.replace(/\n$/, "")],
      ["多一个尾换行", `${text}\n`],
      ["分隔符换了写法", segments.join("\n/* ----- */\n")],
    ] as const) {
      expect(fixtureDrift(tampered).length, label).toBeGreaterThan(0);
    }
  });
});

describe("补丁位点的识别（真实生产产物里抠出来的压缩后片段）", () => {
  it("夹具被认成引擎 chunk，十个位点一个不缺", () => {
    expect(isPptxEngineChunk(FIXTURE)).toBe(true);
    expect(missingPptxPatchSites(FIXTURE)).toEqual([]);
  });

  it("位点清单没有被悄悄删减：夹具覆盖了清单里的每一项，且每个位点都有对应的『还原』用例（改清单要同步改这里）", () => {
    const ids = PPTX_PATCH_SITES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    // hex-whitelist-literals 是计数型（≥3），另有专门用例；其余位点各有一条还原
    expect(ids.filter((id) => id !== "hex-whitelist-literals").sort()).toEqual(Object.keys(UNPATCH_MIN).sort());
  });

  it.each(Object.keys(UNPATCH_MIN))("把 %s 还原成没打补丁的样子 → 恰好这一处被认出缺失（不是『反正会红』）", (id) => {
    const missing = missingPptxPatchSites(unpatch(FIXTURE, id));
    expect(missing).toContain(id);
    // 其余位点不受牵连（hex-whitelist-literals 是计数型：还原一处正则字面量会让计数少 1，3 → 2 才算缺——下一条用例专测）
    expect(missing.filter((m) => m !== id && m !== "hex-whitelist-literals")).toEqual([]);
  });

  it("白名单正则字面量不足 3 处（只剩 1 处）→ 计数位点红", () => {
    const text = unpatch(unpatch(FIXTURE, "ot-hex-only"), "gradient-sysclr-fallback");
    expect(missingPptxPatchSites(text)).toContain("hex-whitelist-literals");
  });

  it("没打补丁的原版（引擎的特征串在、补丁位点全无）→ 每个位点都报缺", () => {
    const bare = 'let l9=new Set(["srgbClr","schemeClr","sysClr","prstClr","hslClr","scrgbClr"]);function x(e){return e}';
    expect(isPptxEngineChunk(bare)).toBe(true);
    expect(missingPptxPatchSites(bare).sort()).toEqual(PPTX_PATCH_SITES.map((s) => s.id).sort());
  });

  it("不是引擎的 chunk 不被当成引擎（别的库里也有颜色串、但没有这几个一起出现）", () => {
    expect(isPptxEngineChunk('const a = "sysClr"; const b = "hslClr";')).toBe(false);
    expect(isPptxEngineChunk("function f(){}")).toBe(false);
  });
});

describe("压缩后的标识符带 `$`（e$ / $e / 单独一个 $）：补丁是好的就不能被误拦", () => {
  // 只对「片段里真有标识符」的位点逐个改名；font-family-control-chars 的片段是纯字面量（正则 + 字符串）、没有标识符可改
  const DOLLAR_SITES = Object.keys(UNPATCH_MIN).filter((id) => withDollarIds(UNPATCH_MIN[id]![0]) !== UNPATCH_MIN[id]![0]);

  it("有标识符可改的位点是除 font-family-control-chars 之外的全部（清单变了要同步这里）", () => {
    expect([...DOLLAR_SITES].sort()).toEqual(Object.keys(UNPATCH_MIN).filter((id) => id !== "font-family-control-chars").sort());
  });

  it.each(DOLLAR_SITES)("%s：该位点片段里的标识符改成带 $ 的名字 → 仍认得出（十个位点一个不缺）", (id) => {
    const [from] = UNPATCH_MIN[id]!;
    expect(FIXTURE.split(from).length - 1, `夹具里 ${id} 的原文该恰好出现一次`).toBe(1);
    const renamed = withDollarIds(from);
    expect(renamed).toContain("$");
    expect(missingPptxPatchSites(FIXTURE.replace(from, () => renamed))).toEqual([]);
  });

  it("整份夹具里的压缩标识符都换成带 $ 的名字（含片段之外的接收者，如 `$.exists()`）→ 十个位点一个不缺", () => {
    const text = withDollarIds(FIXTURE);
    expect(text).not.toBe(FIXTURE);
    expect(missingPptxPatchSites(text)).toEqual([]);
  });

  it("边界没丢：`n=1` 后面紧跟数字（`n=10`）不算 Ot 的出口形状——换成 (?![\\w$]) 之后数字边界照旧", () => {
    const [from] = UNPATCH_MIN["ot-hex-only"]!;
    expect(from).toContain("n=1;");
    const missing = missingPptxPatchSites(FIXTURE.replace(from, () => from.replace("n=1;", "n=10;")));
    expect(missing).toContain("ot-hex-only");
    expect(missing.filter((m) => m !== "ot-hex-only" && m !== "hex-whitelist-literals")).toEqual([]);
  });
});

describe("读装出来的引擎：缺包时报错写明原因（读取不在收集阶段）", () => {
  it("引擎没装 → 抛『先 pnpm install』的错：不是静默跳过、也不是裸 ENOENT", () => {
    expect(() => readInstalledDist(path.join(os.tmpdir(), "no-such-pptx-engine", "x.es.js"))).toThrow(/先 pnpm install/);
  });
});

describe("同一组正则也认 node_modules 里装出来的 dist 原文（压缩前的形状：有空格、有 const、标识符是 flowshipHexOnly）", () => {
  let dist = "";
  beforeAll(() => {
    dist = readInstalledDist();
  });

  it("装出来的引擎打了补丁：十个位点一个不缺", () => {
    expect(isPptxEngineChunk(dist)).toBe(true);
    expect(missingPptxPatchSites(dist)).toEqual([]);
  });

  it("把装出来的原文改回没打补丁（Ot 一处）→ 认得出", () => {
    const from = 'let n = /^#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(e) ? e : "000000", i = 1;';
    expect(dist.split(from).length - 1).toBe(1);
    expect(missingPptxPatchSites(dist.replace(from, () => "let n = e, i = 1;"))).toContain("ot-hex-only");
  });
});

describe("真·未打补丁的原版（已装 dist 反向应用补丁得到）：十个位点都判缺——没有哪个位点宽到原版也能过", () => {
  let patch = "";
  let original = "";
  beforeAll(() => {
    patch = readEnginePatch();
    original = revertPatch(readInstalledDist(), patch);
  });

  it("反推出来的就是补丁头 index 行记录的那份原版（git blob 哈希一致）——不是手写的近似", () => {
    const head = patch.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/m);
    expect(head, "补丁文件里没有 `index <旧>..<新>` 行").not.toBeNull();
    expect(gitBlobSha1(original)).toMatch(new RegExp(`^${head![1]}`));
    expect(original).not.toContain("flowship-patch(");
  });

  it("引擎的特征串在（它确实是引擎）、十个位点一个都不在", () => {
    expect(isPptxEngineChunk(original)).toBe(true);
    expect(missingPptxPatchSites(original).sort()).toEqual(PPTX_PATCH_SITES.map((s) => s.id).sort());
  });

  it("放进静态产物目录 → 闸拒绝产出，错误里十个位点逐条写明", async () => {
    const err = await assertPptxPatchInBundle(makeStatic({ "engine.js": original })).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("补丁没有进产物");
    for (const site of PPTX_PATCH_SITES) expect(err!.message, site.id).toContain(site.what);
  });
});

describe("压缩器现场复现：Next 自带 SWC 压缩已装 dist 与真·未打补丁原版 → 位点形状回归（近似，不替代夹具）", () => {
  let dist = "";
  let patchedMin = "";
  let originalMin = "";
  beforeAll(async () => {
    dist = readInstalledDist();
    patchedMin = await swcMinify(dist);
    originalMin = await swcMinify(revertPatch(dist, readEnginePatch()));
  }, 120_000);

  it("压缩确实发生了：注释被删光（所以 grep flowship-patch 在产物上永远是 0）、引擎特征串还在、体积变小", () => {
    expect(dist).toContain("flowship-patch(");
    expect(patchedMin).not.toContain("flowship-patch");
    expect(isPptxEngineChunk(patchedMin)).toBe(true);
    expect(patchedMin.length).toBeLessThan(dist.length);
  });

  it("压缩后的已装 dist：十个位点一个不缺（升级 Next / SWC / 引擎后形状变了这里先红 → 重抠夹具、对着新形状更新正则）", () => {
    expect(missingPptxPatchSites(patchedMin)).toEqual([]);
  });

  it("压缩后的真·未打补丁原版：十个位点全判缺——没有哪个位点宽到「压缩后的原版也能过」；放进静态产物目录 → 闸拒绝，换成压缩后的已装 dist → 放行", async () => {
    expect(isPptxEngineChunk(originalMin)).toBe(true);
    expect(missingPptxPatchSites(originalMin).sort()).toEqual(PPTX_PATCH_SITES.map((s) => s.id).sort());
    await expect(assertPptxPatchInBundle(makeStatic({ "engine.js": originalMin }))).rejects.toThrow(/补丁没有进产物/);
    const scan = await assertPptxPatchInBundle(makeStatic({ "engine.js": patchedMin }));
    expect(scan.chunks.map((c) => c.missing)).toEqual([[]]);
  });
});

describe("assertPptxPatchInBundle / scanPptxPatchInBundle：扫静态产物目录", () => {
  it("引擎 chunk 带全补丁 → 通过；与它同目录的无关 chunk 被忽略", async () => {
    const dir = makeStatic({ "engine.abc.js": FIXTURE, "other.js": "console.log(1)", "big-lib.js": '"sysClr"' });
    const scan = await assertPptxPatchInBundle(dir);
    expect(scan.chunks.map((c) => path.basename(c.file))).toEqual(["engine.abc.js"]);
    expect(scan.chunks[0]!.missing).toEqual([]);
  });

  it("引擎 chunk 缺补丁位点 → 抛错、写明缺哪一处与最常见的原因（没用 pnpm）", async () => {
    const dir = makeStatic({ "engine.js": unpatch(FIXTURE, "font-family-control-chars") });
    const err = await assertPptxPatchInBundle(dir).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("补丁没有进产物");
    expect(err!.message).toContain("ef：字体名里的控制字符");
    expect(err!.message).toContain("pnpm install");
    expect(err!.message).toContain("engine.js");
  });

  it("一个引擎 chunk 好、另一个缺 → 照样拒绝（逐个核对，不是『有一个好的就行』）", async () => {
    const dir = makeStatic({ "a.js": FIXTURE, "b.js": unpatch(FIXTURE, "ot-hex-only") });
    await expect(assertPptxPatchInBundle(dir)).rejects.toThrow(/补丁没有进产物/);
    const scan = await scanPptxPatchInBundle(dir);
    expect(scan.chunks.map((c) => [path.basename(c.file), c.missing.length > 0]).sort()).toEqual([
      ["a.js", false],
      ["b.js", true],
    ]);
  });

  it("找不到引擎 chunk → 拒绝（确认不了就不放行）", async () => {
    const dir = makeStatic({ "app.js": "console.log('no engine here')" });
    await expect(assertPptxPatchInBundle(dir)).rejects.toThrow(/找不到 pptx 渲染引擎/);
  });

  it("静态目录不存在 → 抛带指引的错（不是裸 ENOENT）", async () => {
    await expect(assertPptxPatchInBundle(path.join(mkTmp(), ".next", "static"))).rejects.toThrow(/BUILD_STANDALONE=1 pnpm build/);
  });
});

describe("assembleServerLayout 的第一道闸：补丁没进产物就不动 destDir", () => {
  const makeRoot = (files: Record<string, string>): { root: string; dest: string } => {
    const staticDir = makeStatic(files);
    const root = path.resolve(staticDir, "..", "..");
    mkdirSync(path.join(root, ".next", "standalone"), { recursive: true });
    return { root, dest: path.join(root, "dist", "app-server") };
  };

  it("引擎缺补丁 → 抛错，destDir 一个文件都没建（闸在任何拷贝之前）", async () => {
    const { root, dest } = makeRoot({ "engine.js": unpatch(FIXTURE, "ot-hex-only") });
    await expect(assembleServerLayout(root, dest)).rejects.toThrow(/补丁没有进产物/);
    expect(existsSync(dest)).toBe(false);
  });

  it("没有引擎 chunk → 同样拒绝产出", async () => {
    const { root, dest } = makeRoot({ "app.js": "1" });
    await expect(assembleServerLayout(root, dest)).rejects.toThrow(/找不到 pptx 渲染引擎/);
    expect(existsSync(dest)).toBe(false);
  });

  it("补丁齐全 → 闸放行（后面因为夹具里没有 prompts / skills 等随包目录而失败，但不是这道闸的错）", async () => {
    const { root, dest } = makeRoot({ "engine.js": FIXTURE });
    const err = await assembleServerLayout(root, dest).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).not.toMatch(/补丁没有进产物|找不到 pptx 渲染引擎/);
  });
});
