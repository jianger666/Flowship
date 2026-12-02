/**
 * pptx 查看器（slides-viewer.tsx）的源码接线契约
 *
 * 没有 jsdom / 浏览器：下面证明的是「安全 / 隔离相关的接线还在线上、没被改回去」，**不证明**真实渲染
 * （版式是否走样、窗口化挂载、翻页、文件更新时不闪屏、加宽预览后滚动位置——见 scripts/browser-e2e/r22-slides-viewer.cjs，真 Chromium 里跑）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { SLIDES_SHADOW_CSS } from "@/components/preview/slides-viewer";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf-8");
/** 去掉块注释与行注释（`://` 不算）：「不许出现 X」类断言只看代码，注释里解释「为什么不能用 X」是正常的 */
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const VIEWER = "src/components/preview/slides-viewer.tsx";
const viewer = stripComments(read(VIEWER));
const body = read("src/components/ui/local-file-preview-body.tsx");

/** 读 make-test-pptx.cjs 自己造的 zip（一律 deflate、末尾是 22 字节的 EOCD、不写注释）里的一个条目的正文 */
const readZipEntry = (zip: Buffer, name: string): string => {
  const eocd = zip.length - 22;
  let p = zip.readUInt32LE(eocd + 16); // 中央目录起点
  for (let left = zip.readUInt16LE(eocd + 10); left > 0; left--) {
    const compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const local = zip.readUInt32LE(p + 42);
    if (zip.toString("utf8", p + 46, p + 46 + nameLen) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      return inflateRawSync(zip.subarray(start, start + compSize)).toString("utf8");
    }
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  throw new Error(`zip 里没有 ${name}`);
};

/**
 * HTML 汇点（第 40 轮评审 P3-9）：「把字符串当 HTML 解析 / 写进文档」的写法。此前这条契约只认 `.innerHTML =`——`innerHTML +=`、`outerHTML`、`insertAdjacentHTML`、
 * `document.write`、`srcdoc` 这类新汇点一出现不会红，而「引擎里 HTML 汇点只有一处、且先转义」正是 viewer 头注释里「文本不经 HTML 解析」的依据。
 * 现行引擎 dist 与 viewer 的基线：除「`.innerHTML =` 赋值」（引擎内、见 `engineHtmlSinkViolations`）之外一个都没有。
 */
const HTML_SINK_NAMES = [
  "dangerouslySetInnerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "createContextualFragment",
  "setHTMLUnsafe",
  "parseHTMLUnsafe",
  "srcdoc",
  "srcDoc", // React 属性写法
] as const;
const INNER_HTML = /(?<![\w$])innerHTML(?![\w$])/g;
/** 零基线的 HTML 汇点：名字一出现就算（含读取——读取不是汇点，但出现了就该有人看一眼）；DOMParser 只许解析 XML。返回人看得懂的描述，空数组 = 干净 */
const zeroBaselineSinks = (code: string): string[] => {
  const hits: string[] = [];
  for (const name of HTML_SINK_NAMES) {
    const n = [...code.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g"))].length;
    if (n > 0) hits.push(`${name} ×${n}`);
  }
  for (const [label, re] of [
    ["document.write(ln)", /(?<![\w$])document\s*\.\s*write(?:ln)?\s*\(/g],
    [".setHTML(", /\.\s*setHTML\s*\(/g],
    ["text/html", /text\/html/g],
  ] as const) {
    const n = [...code.matchAll(re)].length;
    if (n > 0) hits.push(`${label} ×${n}`);
  }
  // DOMParser：每一处 parseFromString 的第二个参数都得是 XML（pptx 的 OOXML 就是 XML；解析成 HTML / SVG 文档再插进 DOM 就是新汇点）
  const parses = [...code.matchAll(/parseFromString\s*\(/g)].length;
  const xmlParses = [...code.matchAll(/parseFromString\s*\(\s*[\w$.]+\s*,\s*"(?:application\/xml|text\/xml)"\s*\)/g)].length;
  if (parses !== xmlParses) hits.push(`parseFromString 的第二个参数不是 XML ×${parses - xmlParses}`);
  return hits;
};
/**
 * 引擎 dist（任何一份引擎 JS 文本）的 HTML 汇点契约，返回违规描述（空数组 = 契约成立）：
 *  - 零基线汇点（`zeroBaselineSinks`）一个都没有；
 *  - `innerHTML` 只有「赋值」一种写法（`+=` / 读取 / 解构 / `["innerHTML"]` / 对象字面量都不行）；
 *  - 非空赋值恰好一处（`= ""` 是清空容器，不算），且右值是个变量、正是「文本先转义 & < >」得到的那个（按形状认、不钉变量名：升级 / 压缩器重命名都会改名）。
 * 补丁（patches/@aiden0z__pptx-renderer@*.patch）写进引擎源码的、以 `flowship-patch(` 打头的**整行块注释**是我们自己的说明（提 innerHTML 是在解释为什么要转义），不是引擎代码：只豁免这种整行注释。
 */
const engineHtmlSinkViolations = (built: string): string[] => {
  const code = built
    .split("\n")
    .filter((line) => !/^\s*\/\*\s*flowship-patch\(.*\*\/\s*$/.test(line))
    .join("\n");
  const out = zeroBaselineSinks(code);
  const assigns = [...code.matchAll(/\.innerHTML\s*=(?!=)\s*([^,;\n)]+)/g)].map((m) => (m[1] as string).trim());
  const all = [...code.matchAll(INNER_HTML)].length;
  if (all !== assigns.length) out.push(`innerHTML 有赋值之外的写法 ×${all - assigns.length}（+= / 读取 / 解构 / 括号 / 对象字面量）`);
  const nonEmpty = assigns.filter((rhs) => rhs !== '""');
  if (nonEmpty.length !== 1) {
    out.push(`非空 innerHTML 赋值 ×${nonEmpty.length}（该恰好 1 处）`);
  } else {
    const sink = nonEmpty[0] as string;
    const escaped = code.match(/(?:const|let|var) ([\w$]+) = [\w$]+\.text\.replace\(\/&\/g, "&amp;"\)\.replace\(\/<\/g, "&lt;"\)\.replace\(\/>\/g, "&gt;"\)/);
    if (!/^[\w$]+$/.test(sink)) out.push(`innerHTML 的右值 ${sink} 不是个变量名（是内联表达式）`);
    else if (escaped?.[1] !== sink) out.push(`innerHTML 的右值 ${sink} 不是「文本先转义 & < >」得到的那个变量`);
  }
  return out;
};
/** viewer 自己的源码（去注释后）里的 HTML 汇点：零基线汇点 + `innerHTML` 的任何写法（viewer 里一个 innerHTML 都不该有） */
const viewerHtmlSinks = (code: string): string[] => {
  const inner = [...code.matchAll(INNER_HTML)].length;
  return [...zeroBaselineSinks(code), ...(inner > 0 ? [`innerHTML ×${inner}`] : [])];
};
/** 读 node_modules 里装出来的引擎入口（应用实际加载的那份：package.json exports 根入口的 import 条件） */
const readInstalledEngine = (): string => {
  const installed = path.join(ROOT, "node_modules", "@aiden0z", "pptx-renderer");
  const manifest = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf-8")) as {
    exports: Record<string, { import?: { default?: string } }>;
  };
  return readFileSync(path.join(installed, manifest.exports["."].import?.default as string), "utf-8");
};
/**
 * 对 ~2MB 的引擎文本反复做全文正则检查的用例（「区分力」那条要扫三十几次）的显式超时：vitest 默认 5 秒，本机跑得过、慢 CI（共享 CPU / 冷缓存）的余量没人量过——
 * 这类是「慢」不是「错」，超时红了只会让人以为契约坏了（第 41 轮评审 P3-6）。
 */
const ENGINE_SCAN_TIMEOUT_MS = 30_000;
/** P3-9 之前的口径（「引擎自己的 innerHTML」那条用例的数法）：只数「非空的 `.innerHTML =` 赋值」（`= ""` 清空不算）。留一份副本，用来证明新口径比它宽 */
const legacyInnerHtmlAssigns = (text: string): string[] =>
  [...text.matchAll(/\.innerHTML\s*=\s*([^,;\n)]+)/g)].map((m) => (m[1] as string).trim()).filter((rhs) => rhs !== '""');

describe("渲染引擎的加载与依赖", () => {
  it("引擎只动态加载（~2MB，首次打开 pptx 才拉）：模块顶层只有 type import，没有静态的值导入", () => {
    expect(viewer).toContain('import("@aiden0z/pptx-renderer")');
    expect(viewer).toMatch(/import type \{ PptxViewer \} from "@aiden0z\/pptx-renderer";/);
    expect(viewer).not.toMatch(/^import (?!type\b)[^;]*from "@aiden0z\/pptx-renderer"/m);
  });

  it("依赖是精确版本（第三方 zip / XML 解析库：升级要有意识地过一遍，不随 ^ 漂移）", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@aiden0z/pptx-renderer"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("body 把「字节通道地址 + mtime 版本号」交给查看器：文件被改写 → src 变 → 重新渲染", () => {
    expect(body).toContain("<SlidesViewer src={withVersion(data.mediaPath, data.mtimeMs)} />");
    // 没有 mediaPath 就退回通用不可预览提示，不渲染空壳
    expect(body).toMatch(/case "pptx":\s*if \(!data\.mediaPath\) break;/);
  });
});

describe("安全选项（pptx 是不可信输入）", () => {
  it("外部媒体一律拦掉、EMF 内嵌 PDF 的回退渲染关掉、zip 限额用引擎推荐值——三项都在 `new PptxViewer(stage, {…})` 的选项对象里", () => {
    // 只证明「这几行字在正确的位置」；externalMedia 真的拦得住外链，由 r22 的 12c 节行为级验证
    // （外链图片 / 填充 / 背景的样本 + 探针 + 「allow 下同一份文件会发请求」的对照组），不靠这里的文本
    const start = viewer.indexOf("new mod.PptxViewer(");
    const end = viewer.indexOf("building = {");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const options = viewer.slice(start, end);
    expect(options).toContain('externalMedia: "block"');
    expect(options).toContain("pdfjs: false");
    expect(options).toContain("zipLimits: mod.RECOMMENDED_ZIP_LIMITS");
    // 全文件里 externalMedia 只出现这一处（不会另有一个「allow」的实例绕过去）
    expect(viewer.match(/externalMedia/g)).toHaveLength(1);
  });

  it("r22 的 12c 节（外链媒体）与它的对照组还在：样本 / 探针断言 / allow 对照，缺一都会让「零请求」失去意义", () => {
    const e2e = read("scripts/browser-e2e/r22-slides-viewer.cjs");
    for (const id of ["sv-extmedia-renders", "sv-extmedia-no-egress", "sv-extmedia-no-dom-ref", "sv-extmedia-control-egress"]) {
      expect(e2e, id).toContain(`"${id}"`);
    }
    // 对照组确实是 allow（不是又一份 block）
    expect(read("scripts/browser-e2e/fixtures/slides-viewer-entry.mjs")).toContain('externalMedia: "allow"');
    // 样本里四种外链位置都写成了 TargetMode="External" 的关系
    const maker = read("scripts/browser-e2e/lib/make-test-pptx.cjs");
    expect(maker).toContain('TargetMode="External"');
    expect(e2e).toMatch(/blipFill\("rId93", "link"\)/); // r:link 写法
    for (const tag of ["ext-bg", "ext-pic", "ext-fill", "ext-link"]) expect(e2e, tag).toContain(`${tag}.png`);
  });

  it("查看器自己的源码（去注释后）里没有任何 HTML 汇点：innerHTML（任何写法）/ dangerouslySetInnerHTML / outerHTML / insertAdjacentHTML / document.write / srcdoc / createContextualFragment / setHTMLUnsafe / 解析 HTML 的 DOMParser", () => {
    // 范围只有 slides-viewer.tsx 这一个文件（去注释后）；引擎内部不在这条里——引擎自己有一处 innerHTML 赋值，
    // 由下面「引擎补丁」组里「引擎自己的 innerHTML」与「引擎里除这一处 innerHTML 赋值之外没有别的 HTML 汇点」两条钉住。
    // 第 40 轮评审 P3-9：此前只拦 dangerouslySetInnerHTML / innerHTML / outerHTML / insertAdjacentHTML 四个名字，document.write / srcdoc / createContextualFragment 等新汇点不会红
    expect(viewerHtmlSinks(viewer)).toEqual([]);
  });

  it("区分力：查看器里新写任何一种 HTML 汇点 → 上一条红；注释里解释「为什么不能用它们」不红（先去注释再扫）", () => {
    expect(viewerHtmlSinks(viewer), "前提：没改的 viewer 本身是干净的").toEqual([]);
    for (const snippet of [
      "el.innerHTML = x;",
      "el.innerHTML += x;",
      "const h = el.innerHTML;",
      "el.outerHTML = x;",
      'el.insertAdjacentHTML("beforeend", x);',
      "document.write(x);",
      "frame.srcdoc = x;",
      "<iframe srcDoc={x} />",
      "range.createContextualFragment(x);",
      "el.setHTMLUnsafe(x);",
      'new DOMParser().parseFromString(x, "text/html");',
      "<div dangerouslySetInnerHTML={{ __html: x }} />",
    ]) {
      expect(viewerHtmlSinks(stripComments(`${read(VIEWER)}\n${snippet}\n`)).length, snippet).toBeGreaterThan(0);
    }
    expect(viewerHtmlSinks(stripComments(`${read(VIEWER)}\n// 不用 innerHTML / outerHTML / document.write：见头注释\n/* srcdoc 也不行 */\n`))).toEqual([]);
  });

  it("字节只来自本机字节通道（同源 fetch），没有别的取数入口", () => {
    expect(viewer.match(/\bfetch\(/g)).toHaveLength(1);
    expect(viewer).toContain("fetch(src, { signal })");
  });
});

/**
 * 引擎补丁：`externalMedia:"block"` 只拦关系里的外部媒体，拦不住引擎自己的几个洞——
 *  - 形状 / 文字 / 背景的色值（srgbClr@val 等）原样拼进渐变 / background：夹带 `),url(https://…),` 就是一个会自动发请求的外联（补在 `Ot`）；
 *  - **主题色槽位**（theme 的 accent1..6 / dk / lt / hlink）不经过 `Ot`：图表默认配色直接取它，echarts 把它原样拼进 tooltip 的
 *    `style.cssText`（`border-color:…`），夹带 `;background-image:url(…)` 就是悬停即外联（补在读取处 `Tm`，出口 `hc` 再过一遍）；
 *  - 图例 / 文字的**字体名**做成 CSS font-family，柱形图 / 折线图的 tooltip 把它拼进 cssText 的 `font:`：名字里的换行会让 CSS 字符串
 *    提前结束，后面的内容变成新的声明（补在加引号处 `ef`：控制字符换成空格）；
 *  - 气泡图 tooltip 的 formatter 返回 HTML 字符串，echarts 直接 innerHTML，系列名（pptx 原文）里的标签会执行。
 * 修法是 pnpm patch（patches/@aiden0z__pptx-renderer@<版本>.patch）。这里只证明「补丁登记没丢、装出来的产物确实打上了」；
 * 补丁**行为**（真渲染 + 真悬停 + 探针收不到请求）见 scripts/browser-e2e/r22-slides-viewer.cjs 的「不可信内容」两节。
 *
 * 覆盖范围是怎么确定的（别再写「所有色值都经过同一个 Ot」——那句话错过一次）：顺着引擎里每个「来自 XML 的字符串最终落到 CSS / HTML」的汇点
 * 往回查来源，一共这几个入口：Ot（所有 srgbClr / sysClr / schemeClr 变换）、ey 的 sysClr 兜底（渐变色标）、Tm（主题色槽位的唯一来源）、
 * ef（所有 font-family 的唯一出口）、气泡图 formatter；echarts 的 valueFormatter / 名称都会 encodeHTML，不在其列；
 * 超链接（只收 http / https / mailto）与外部媒体（只收 http / https；线上 block 时全拦）的协议白名单是引擎自带的，也不在其列。
 * 这是对**已知入口**的审计，不是引擎无洞的证明；升级引擎版本必须重做这份审计。
 * 外链媒体（关系里的网络图片 / 填充 / 背景）不靠补丁，靠 `externalMedia:"block"`：行为级验证是 r22 的 12c 节（样本 + 探针 + allow 对照组）。
 */
describe("引擎补丁（不可信 pptx：色值 / 主题色 / 字体名夹带 CSS 外联、气泡图系列名当 HTML）", () => {
  const pkg = JSON.parse(read("package.json")) as {
    dependencies: Record<string, string>;
    pnpm: { patchedDependencies?: Record<string, string> };
  };
  const version = pkg.dependencies["@aiden0z/pptx-renderer"];
  const key = `@aiden0z/pptx-renderer@${version}`;
  const patchRel = pkg.pnpm.patchedDependencies?.[key];

  it("补丁登记在 pnpm.patchedDependencies，键里的版本 = 依赖的精确版本（升级依赖会让登记对不上，逼人重做补丁而不是悄悄丢）", () => {
    expect(patchRel, `package.json 的 pnpm.patchedDependencies 里没有 ${key}`).toBeTruthy();
    expect(existsSync(path.join(ROOT, patchRel as string))).toBe(true);
  });

  it("补丁文件里六处 hunk 都在：颜色只收十六进制（四个汇点：Ot 主路径 / 渐变 sysClr 兜底 / 主题色槽位读取处 Tm / 图表默认配色出口 hc）、字体名去控制字符、气泡图 tooltip 转义", () => {
    const patch = read(patchRel as string);
    // 「几处」只有一个说法：@@ hunk 的个数（此前文档里「五处修复」「6 处 hunk」并存、互相对不上，第 38 轮评审 P3-9）。
    // 改补丁（加 / 删一处）必须同步改这个数和 HANDOFF 的描述，也是一次「入口审计」的提醒
    expect(patch.match(/^@@ /gm)).toHaveLength(6);
    expect(patch.match(/flowship-patch\(/g)).toHaveLength(6); // 每个 hunk 一条标记（四条 color-hex-only + font + bubble）
    expect(patch).toContain("flowship-patch(color-hex-only)");
    expect(patch).toMatch(/\+\s+let n = \/\^#\?\(\?:\[0-9a-fA-F\]\{3\}\|\[0-9a-fA-F\]\{6\}\)\$\/\.test\(e\) \? e : "000000", i = 1;/);
    expect(patch).toMatch(/\+\s+if \(r && \/\^\(\?:\[0-9a-fA-F\]\{3\}\|\[0-9a-fA-F\]\{6\}\)\$\/\.test\(r\)\)/);
    // 主题色槽位：读取处（srgbClr / sysClr 两个分支）都过白名单函数，默认配色的出口（hc）再过一遍
    expect(patch).toContain("+function flowshipHexOnly(e) {");
    expect(patch).toMatch(/\+\s+return e === void 0 \? e : typeof e == "string" && \/\^#\?\(\?:\[0-9a-fA-F\]\{3\}\|\[0-9a-fA-F\]\{6\}\)\$\/\.test\(e\) \? e : "000000";/);
    expect(patch).toContain('+    return flowshipHexOnly(t.attr("val"));');
    expect(patch).toContain('+    return flowshipHexOnly(n.attr("lastClr") ?? n.attr("val"));');
    expect(patch).toContain(".map((t) => flowshipHexOnly(t)).map((t) => t.startsWith(");
    // 字体名：控制字符（换行 / 回车 / 换页…）换成空格后才加引号
    expect(patch).toContain("flowship-patch(font-family-no-control-chars)");
    expect(patch).toContain('e.trim().replace(/[\\u0000-\\u001f\\u007f]/g, " ")');
    expect(patch).toContain("flowship-patch(bubble-tooltip-escape)");
    expect(patch).toContain("${E(C.seriesName)}");
    // 补丁只动 dist 里的一个文件：不许夹带删除 / 改名别的文件（pnpm patch-commit 曾多塞进一段删 README 的无关改动）
    expect(patch.match(/^diff --git /gm)).toHaveLength(1);
    expect(patch).not.toMatch(/^deleted file mode/m);
  });

  it("锁文件里补丁的哈希 = 补丁文件内容的 sha256（改了补丁不重新 pnpm install 会对不上）", () => {
    const lock = read("pnpm-lock.yaml");
    const block = lock.match(/patchedDependencies:\n {2}'([^']+)':\n {4}hash: ([0-9a-f]{64})\n {4}path: (\S+)/);
    expect(block, "pnpm-lock.yaml 顶部没有 patchedDependencies").not.toBeNull();
    expect(block?.[1]).toBe(key);
    expect(block?.[3]).toBe(patchRel);
    const hash = createHash("sha256").update(read(patchRel as string).replace(/\r\n/g, "\n")).digest("hex");
    expect(block?.[2]).toBe(hash);
  });

  it("装出来的产物（应用实际加载的那份入口）已打上补丁——没有说明装依赖的人跳过了补丁", () => {
    const installed = path.join(ROOT, "node_modules", "@aiden0z", "pptx-renderer");
    const manifest = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf-8")) as {
      exports: Record<string, { import?: { default?: string } }>;
    };
    // 根入口的 import 条件 = 打包器（Next / vite）解析到的那份
    const entry = manifest.exports["."].import?.default;
    expect(entry).toBeTruthy();
    const built = readFileSync(path.join(installed, entry as string), "utf-8");
    expect(built).toContain("flowship-patch(color-hex-only)");
    expect(built).toContain("flowship-patch(font-family-no-control-chars)");
    expect(built).toContain("flowship-patch(bubble-tooltip-escape)");
    // 主题色槽位 / 字体名两处是真的接进了读取 / 出口（不是只定义了函数没人调）
    expect(built).toContain('return flowshipHexOnly(t.attr("val"));');
    expect(built).toContain('return flowshipHexOnly(n.attr("lastClr") ?? n.attr("val"));');
    expect(built).toContain(".map((t) => flowshipHexOnly(t)).map((t) => t.startsWith(");
    expect(built).toContain('e.trim().replace(/[\\u0000-\\u001f\\u007f]/g, " ")');
    expect(built.match(/flowship-patch\(/g)).toHaveLength(6);
    // 修之前的原文不该还在（防止只在注释里留了标记）
    expect(built).not.toContain("let n = e, i = 1;\n  for (const a of t)\n    switch (a.name.startsWith");
    expect(built).not.toContain("return `${C.seriesName}<br/>");
    expect(built).not.toContain('if (t.exists())\n    return t.attr("val");\n  const n = e.child("sysClr");');
    expect(built).not.toContain('return n.attr("lastClr") ?? n.attr("val");');
    expect(built).not.toContain('.filter((t) => !!t).map((t) => t.startsWith("#") ? t : `#${t}`)');
    expect(built).not.toContain('return qh.has(t) ? t : `"${e.trim().replace(/\\\\/g, "\\\\\\\\")');
  });

  it("引擎自己的 innerHTML：非空赋值只有一处（文本含连续两个空格时保留空格用），且赋值前先转义 & < >——viewer 头注释里「文本不经 HTML 解析」的例外就是它", () => {
    const installed = path.join(ROOT, "node_modules", "@aiden0z", "pptx-renderer");
    const manifest = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf-8")) as {
      exports: Record<string, { import?: { default?: string } }>;
    };
    const built = readFileSync(path.join(installed, manifest.exports["."].import?.default as string), "utf-8");
    // 非空的 innerHTML 赋值（`= ""` 是清空容器，不算）
    const sinks = [...built.matchAll(/\.innerHTML\s*=\s*([^,;\n)]+)/g)].map((m) => (m[1] as string).trim()).filter((rhs) => rhs !== '""');
    expect(sinks, "引擎里出现了新的非空 innerHTML 赋值：按「来源是不是 pptx 文本、转义没有」重审，并更新 slides-viewer.tsx 头注释").toHaveLength(1);
    // 按形状认、不钉变量名（升级引擎 / 压缩器重命名都会改名；此前钉死 `Q` / `te`，会无谓变红）：
    // 赋给 innerHTML 的是个变量，且那个变量正是「文本先转义 & < >」的结果
    const sink = sinks[0] as string;
    expect(sink, "innerHTML 的右值该是个变量名（不是内联表达式）").toMatch(/^[\w$]+$/);
    const escaped = built.match(/(?:const|let|var) ([\w$]+) = [\w$]+\.text\.replace\(\/&\/g, "&amp;"\)\.replace\(\/<\/g, "&lt;"\)\.replace\(\/>\/g, "&gt;"\)/);
    expect(escaped?.[1], "赋给 innerHTML 的变量该是「文本先转义 & < >」得到的那个").toBe(sink);
  });

  // 第 40 轮评审 P3-9：上面那条只认 `.innerHTML =`，别的 HTML 汇点出现不会红。下面把「汇点只有这一处」补成全口径（现行引擎 dist 里确实一个都没有：核实过）
  it("引擎里除这一处 innerHTML 赋值之外没有别的 HTML 汇点：`innerHTML +=` / outerHTML / insertAdjacentHTML / document.write / srcdoc / createContextualFragment / setHTMLUnsafe / 解析 HTML 的 DOMParser 一个都没有", () => {
    const built = readInstalledEngine();
    expect(
      engineHtmlSinkViolations(built),
      "引擎里出现了新的 HTML 汇点：按「来源是不是 pptx 文本、转义没有」重审（升级引擎必须重做汇点审计），并更新 slides-viewer.tsx 头注释与这条契约",
    ).toEqual([]);
    // 新口径与上一条用例对「非空 innerHTML 赋值」的数法一致（不是两套互不相干的口径）
    expect(legacyInnerHtmlAssigns(built)).toHaveLength(1);
  });

  it("区分力：往引擎文本里追加任何一种新汇点 → 这条契约红；而旧口径（只认 `.innerHTML =` 的非空赋值）对它们大多是盲的；清空 / textContent / 解析 XML / 补丁的整行注释这类良性写法不红", () => {
    const built = readInstalledEngine();
    expect(engineHtmlSinkViolations(built), "前提：没改的引擎本身是干净的").toEqual([]);
    // [label, 追加的片段, 旧口径也看得见吗]：旧口径只数「非空的 .innerHTML = 赋值」，其余它都看不见
    const NEW_SINKS: ReadonlyArray<readonly [string, string, boolean]> = [
      ["innerHTML +=", "e.innerHTML += x;", false],
      ["innerHTML 读取", "const h = e.innerHTML;", false],
      ["innerHTML 比较（旧口径的正则把 `===` 的第一个 `=` 误当成赋值，碰巧也红）", "if (e.innerHTML === x) y();", true],
      ["解构取 innerHTML", "const { innerHTML: h } = e;", false],
      ["括号写法赋值", 'e["innerHTML"] = x;', false],
      ["对象字面量里的 innerHTML", "Object.assign(e, { innerHTML: x });", false],
      ["第二处非空 innerHTML 赋值", "e.innerHTML = x + y;", true],
      ["outerHTML 赋值", "e.outerHTML = x;", false],
      ["outerHTML 读取", "const h = e.outerHTML;", false],
      ["insertAdjacentHTML", 'e.insertAdjacentHTML("beforeend", x);', false],
      ["document.write", "document.write(x);", false],
      ["document.writeln（点两边有空白）", "document . writeln(x);", false],
      ["srcdoc 赋值", "f.srcdoc = x;", false],
      ["React 的 srcDoc 属性", "h('iframe', { srcDoc: x });", false],
      ["createContextualFragment", "document.createRange().createContextualFragment(x);", false],
      ["setHTMLUnsafe", "e.setHTMLUnsafe(x);", false],
      ["parseHTMLUnsafe", "Document.parseHTMLUnsafe(x);", false],
      ["setHTML（Sanitizer API）", "e.setHTML(x);", false],
      ["DOMParser 解析 HTML", 'new DOMParser().parseFromString(x, "text/html");', false],
      ["DOMParser 解析 SVG", 'new DOMParser().parseFromString(x, "image/svg+xml");', false],
      ["dangerouslySetInnerHTML", "h('div', { dangerouslySetInnerHTML: { __html: x } });", false],
    ];
    for (const [label, snippet, oldSees] of NEW_SINKS) {
      const shadow = `${built}\n${snippet}\n`;
      expect(engineHtmlSinkViolations(shadow).length, `${label}：新汇点应当让契约红`).toBeGreaterThan(0);
      // 旧口径的盲区是真实存在的：这一条在旧口径上看不出差别（除了「第二处非空赋值」）——这就是这条契约要补的缺口
      expect(legacyInnerHtmlAssigns(shadow).length > legacyInnerHtmlAssigns(built).length, `${label}：旧口径${oldSees ? "看得见" : "看不见"}`).toBe(oldSees);
    }
    // 良性写法：清空容器、textContent、解析 XML、补丁自己的整行注释（里面提到 innerHTML / outerHTML）——不能红
    for (const [label, snippet] of [
      ["清空容器", 'e.innerHTML = "";'],
      ["清空容器（链式，同引擎里的写法）", 'this.container.innerHTML = "", this.activeRenderMode = null;'],
      ["textContent", "e.textContent = x;"],
      ["解析 XML", 'new DOMParser().parseFromString(x, "application/xml");'],
      ["解析 text/xml", 'new DOMParser().parseFromString(x, "text/xml");'],
      ["补丁的整行块注释", "/* flowship-patch(demo): 这里提到 innerHTML / outerHTML / insertAdjacentHTML 只是解释为什么要转义 */"],
    ] as const) {
      expect(engineHtmlSinkViolations(`${built}\n${snippet}\n`), `${label}：良性写法不该红`).toEqual([]);
    }
    // 引擎里那唯一一处非空赋值被动了：没了（升级引擎后消失，头注释的例外说明就过期了）/ 右值变成内联表达式 / 换成另一个不是「先转义」得到的变量 → 同样红
    const swapSink = (rhs: string): string => built.replace(/(\.innerHTML\s*=\s*)(?!"")[^,;\n)]+/, (_m, head: string) => `${head}${rhs}`);
    const currentRhs = (built.match(/\.innerHTML\s*=\s*(?!"")([^,;\n)]+)/)?.[1] ?? "").trim();
    expect(currentRhs, "前提：引擎里确实有那一处非空赋值").not.toBe("");
    expect(engineHtmlSinkViolations(swapSink(currentRhs)), "前提：把它写回原值仍然是干净的（替换函数定位对了、没改坏别处）").toEqual([]);
    for (const [label, rhs] of [
      ["没了（变成清空）", '""'],
      ["内联表达式", `${currentRhs} + x`],
      ["另一个变量（不是先转义得到的那个）", `${currentRhs}_other`],
    ] as const) {
      expect(engineHtmlSinkViolations(swapSink(rhs)).length, label).toBeGreaterThan(0);
    }
    // 豁免只给「整行」的补丁注释：代码行尾的注释、不以 flowship-patch( 打头的注释都不豁免
    expect(engineHtmlSinkViolations(`${built}\ne.outerHTML = x; /* flowship-patch(demo) */\n`).length).toBeGreaterThan(0);
    expect(engineHtmlSinkViolations(`${built}\n/* 别的注释：e.outerHTML = x */\n`).length).toBeGreaterThan(0);
  }, ENGINE_SCAN_TIMEOUT_MS);

  it("r22 的 12b 节：主题色槽位的 sysClr 写法（lastClr / val 两条取值腿）与「合法 lastClr 照常生效」的对照组还在", () => {
    const e2e = read("scripts/browser-e2e/r22-slides-viewer.cjs");
    // 12b 的循环体按 `sv-evil-${key}-…` 生成断言：两个 sysClr 样本都在 chartCases 里，每个都要过这五条
    expect(e2e).toMatch(/key: "sysclr", src: "\/deck\/evil-theme-sys\.pptx"/);
    expect(e2e).toMatch(/key: "sysval", src: "\/deck\/evil-theme-sysval\.pptx"/);
    for (const suffix of ["renders", "no-egress-render", "tooltip-shown", "no-egress", "no-bg-image"]) {
      expect(e2e, suffix).toContain(`sv-evil-\${c.key}-${suffix}`);
    }
    // 对照组：合法 lastClr 照常生效（气泡取到纯红）+ 自己也没外联
    expect(e2e).toContain('"sv-sysclr-control-red"');
    expect(e2e).toContain('"sv-sysclr-control-no-egress"');
    // 样本真的写成 sysClr：lastClr 腿带 payload，val 腿不写 lastClr（引擎取 `lastClr ?? val`，不写才会落到 val）
    expect(e2e).toContain("EVIL_SYS_LASTCLR");
    expect(e2e).toMatch(/EVIL_SYS_VAL = [^\n]*sysClr: null, val:/);
    expect(e2e).toContain('{ sysClr: "FF0000" }'); // 对照组：合法的 sysClr
    // 构造器真的会把这些输入写成 sysClr：见下一条行为用例。此前这里对 make-test-pptx.cjs 的源码做 `<a:sysClr val=…lastClr=` 文本匹配，
    // 但 buildTheme 里 dk1 / lt1 本来就是 `<a:sysClr val="windowText" lastClr="000000"/>` 这样的常量，删掉 sysClr 处理它照样绿——空转，已换掉
    // hc 出口（第二道白名单）没有独立输入入口——colorScheme 的唯一写入者是 Tm、已校验：行为上摸不到，靠本组文本契约 + 变异验证；别在 e2e 里假装测了
    expect(e2e).toContain("没有独立的输入入口");
  });

  it("e2e 的 pptx 构造器真能写出 sysClr 主题色槽位：输入的 lastClr / val 原样进 theme1.xml（输入值与 dk1 / lt1 的常量不同，常量满足不了）", () => {
    const { makePptx } = createRequire(import.meta.url)("../scripts/browser-e2e/lib/make-test-pptx.cjs") as {
      makePptx: (opts: { slides: { shapes: string[] }[]; accents?: (string | { sysClr: string | null; val?: string })[] }) => Buffer;
    };
    // accent1 = lastClr 腿（lastClr 是输入值）；accent2 = val 腿（sysClr: null → 不写 lastClr 属性，val 是输入值）。
    // 取值特意避开 buildTheme 里 dk1 / lt1 的常量（lastClr 000000 / FFFFFF），否则「出现了 sysClr」不能证明样本被写成了 sysClr
    const deck = makePptx({ slides: [{ shapes: [] }], accents: [{ sysClr: "ABCDEF" }, { sysClr: null, val: "SYSVAL1" }] });
    const theme = readZipEntry(deck, "ppt/theme/theme1.xml");
    expect(theme).toContain('<a:accent1><a:sysClr val="windowText" lastClr="ABCDEF"/></a:accent1>');
    expect(theme).toContain('<a:accent2><a:sysClr val="SYSVAL1"/></a:accent2>');
  });

  it("应用只经根入口加载引擎：/browser 与 cjs 变体没打补丁，谁也不许引用", () => {
    // 查看器（动态 import + type import）之外，src / scripts / electron-app 里不该有任何指向引擎的别的写法
    const bad = /@aiden0z\/pptx-renderer\/(?!types)/;
    expect(read(VIEWER)).not.toMatch(bad);
    expect(read("scripts/browser-e2e/fixtures/slides-viewer-entry.mjs")).not.toMatch(bad);
    expect(read("next.config.mjs")).not.toMatch(bad);
  });
});

describe("Shadow DOM 隔离（宿主页的全局样式会让同一份 DOM 的盒模型 / 行高 / 颜色变样，真浏览器对照见 r22）", () => {
  it("渲染进 open 的 shadowRoot，宿主 div 里 React 不放任何子节点", () => {
    expect(viewer).toContain('attachShadow({ mode: "open" })');
    expect(viewer).toMatch(/<div ref=\{hostRef\} \/>/);
  });

  it(":host 切断继承（all: initial 写在最前，后面的 display / position 才不被它重置）", () => {
    expect(SLIDES_SHADOW_CSS).toMatch(/:host\s*\{\s*all:\s*initial;\s*display:\s*block;\s*position:\s*relative;\s*\}/);
  });

  it("留白在舞台外面一层（引擎按舞台的 clientWidth 适配宽度，舞台自己不能带 padding）", () => {
    expect(SLIDES_SHADOW_CSS).toMatch(/\.pad\s*\{[^}]*box-sizing:\s*border-box;[^}]*padding:/);
    expect(viewer).toMatch(/pad\.append\(stage\)/);
    expect(viewer).toMatch(/new mod\.PptxViewer\(stage,/);
  });

  it("翻页对齐：幻灯片项带 scroll-margin-top，与首页的上边距一致（scrollIntoView 不让幻灯片贴着滚动区上沿）", () => {
    expect(SLIDES_SHADOW_CSS).toMatch(/\[data-slide-index\]\s*\{\s*scroll-margin-top:\s*16px;\s*\}/);
  });

  it("后台排版层（文件更新时新实例的临时位置）：不可见、不接收点击，但仍参与布局（display:none 会让引擎量到宽度 0）", () => {
    const pending = SLIDES_SHADOW_CSS.match(/\.pad\[data-pending\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(pending).toContain("visibility: hidden");
    expect(pending).toContain("pointer-events: none");
    expect(pending).not.toContain("display");
  });
});

describe("生命周期（不泄漏 blob URL / 图表实例 / 观察器）", () => {
  it("自己 new 引擎、不用静态 open()：失败或被中止时手里有实例，才 destroy 得掉", () => {
    expect(viewer).toContain("new mod.PptxViewer(");
    expect(viewer).not.toContain("PptxViewer.open(");
  });

  it("换文件内容：新实例就绪后才替换旧的；中止 / 失败 / 卸载都 destroy", () => {
    // dispose = engine.destroy + 摘掉那层 DOM；就绪后拆旧、失败拆新、卸载拆当前。
    // destroy 抛了不能挡住后面的事：DOM 在 finally 里摘、异常不外抛（否则「新实例上屏」会被截断，页面停在加载中 / 误报新内容无法渲染）
    expect(viewer).toMatch(
      /const dispose = \(live: Live\): void => \{\s*try \{\s*live\.viewer\.destroy\(\);\s*\} catch \{[^}]*\} finally \{\s*live\.pad\.remove\(\);\s*\}\s*\};/,
    );
    expect(viewer).toContain("if (prev) dispose(prev);");
    expect(viewer.match(/if \(building\) dispose\(building\);/g)).toHaveLength(2); // 失败路径 + effect cleanup
    expect(viewer).toMatch(/if \(live\) dispose\(live\);/); // 卸载
    expect(viewer).toContain("ctrl.abort();");
  });

  it("上屏前先等两帧：引擎按可见性挂载页靠 IntersectionObserver，首批通知送达、视口附近的页画好之后才替换（否则露出白色占位）；等完再确认没被中止", () => {
    expect(viewer).toMatch(/await nextFrames\(2\);\s*if \(signal\.aborted\) return;/);
    // 且发生在「就绪：先让新的上屏」之前
    expect(viewer.indexOf("await nextFrames(2)")).toBeLessThan(viewer.indexOf("liveRef.current = { viewer, pad }"));
  });

  it("窗口化挂载 + 分批创建页占位（几百页也不卡）", () => {
    expect(viewer).toContain("windowed: true");
    expect(viewer).toMatch(/initialSlides: INITIAL_SLIDES, batchSize: BATCH_SIZE/);
  });

  it("页码指示只认「已上屏」的实例：后台排版的新实例不许动它；旧实例在被换下之前（含刷新失败后一直留着）仍算数——不能拿创建它的 effect 的 signal.aborted 当门；上屏那一刻补读一次当前页", () => {
    // 真行为（后台排版期间滚动 / 刷新失败后滚动，页码都要继续走）在 r22：sv-page-indicator-*
    expect(viewer).toContain("if (liveRef.current?.viewer === viewer) setCurrent(index);");
    expect(viewer).not.toMatch(/onSlideChange:[^}]*signal\.aborted/);
    expect(viewer).toContain("setCurrent(viewer.currentSlideIndex);");
  });

  it("预览区变宽 / 变窄引擎会整列重排：重排期间不记滚动位置，只有已上屏的实例才恢复", () => {
    expect(viewer).toContain("viewer.isRendering");
    expect(viewer).toContain("if (liveRef.current?.viewer !== viewer) return;");
  });
});
