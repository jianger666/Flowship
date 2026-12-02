/**
 * 收藏夹 UI：
 * - SSR 渲染（星标、收藏列表、对话框正文各状态、空白页快捷列表）——对话框本体在 Portal 里服务端是空的，所以正文拆成了纯展示组件；
 * - 源码契约：星标画在地址栏 <form> 里并在窄面板让位、菜单入口、对话框 / 空白页接线；
 *   收藏刻意**不是 AI 工具**（AI 侧 / 主进程侧 / prompts / skills 里不出现收藏）；UI 模块只会请求收藏接口、不碰桥、不渲染 HTML。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { BOOKMARK_QUICK_LIMIT } from "@/components/browser/bookmark-flow";
import { BookmarkStar } from "@/components/browser/bookmark-star";
import {
  BookmarkList,
  BookmarkQuickList,
  BookmarkQuickListView,
  BookmarksBody,
  BookmarksDialog,
} from "@/components/browser/bookmarks-dialog";
import { displayBookmarkUrl, type Bookmark } from "@/lib/browser-bookmarks";

import { bm } from "./helpers/bookmarks-fake-fetch";

const noop = () => {};

/** 模型看得到的那几类 token：标识符、字符串、模板文本（无替换的 / `${}` 的头中尾）、正则字面量、JSX 文字——注释不在其中 */
const isModelVisibleToken = (node: ts.Node): boolean =>
  ts.isIdentifier(node) ||
  ts.isPrivateIdentifier(node) ||
  ts.isStringLiteral(node) ||
  ts.isTemplateLiteralToken(node) ||
  ts.isRegularExpressionLiteral(node) ||
  ts.isJsxText(node);

/**
 * 「解析出语法错误」专用的错误类型：第三方依赖的降级（见 {@link modelVisibleText}）只接这一种——
 * 别的异常（TypeScript 自己出 bug、传进来的不是字符串……）不能被当成「第三方文件解析不了」悄悄吞掉（第 41 轮评审 P3-4）。
 */
class ScanSyntaxError extends Error {}

/**
 * 只留代码里的 token（标识符 / 字符串 / 模板文本……），丢掉注释。
 * 「收藏不是 AI 工具」要防的是模型看得到的东西：prompts / skills 的 md 是它直接读的文字（仍扫原文）；代码里模型看得到的只有标识符和字符串（工具描述就是字符串）。
 * 注释不会进模型的视野——此前扫含注释的原文，一句解释性的注释就能把全量测试打红，只能绕着写「另一份用户数据文件」（第 38 轮评审 P3-7）。
 * 用 TypeScript 的 parser（createSourceFile + 遍历节点）：既不能用正则剥注释（字符串里的网址 `//` 会被误当成注释起点），
 * 也不能用独立的 scanner 逐个 token 扫——scanner 不带语法上下文，认不出 `${}` 之后的模板尾和正则字面量：含 `${}` 的模板、含 `//` / `/*` / 引号 / 反引号的正则一出现就失步，
 * 之后的注释被当成 token（潜伏的误拦），代码被当成注释（漏拦）（第 39 轮评审 P3-5；仓库里 boot-diag.mjs / app-origin.mjs 等文件的扫描早已失步，只是注释里碰巧没写收藏）。
 * parser 按语法定位每个 token：字符串 / 模板 / 正则 / JSX 文字里的 `//` 天然不是注释；注释（含 JSDoc）不在 forEachChild 的遍历里，取文本用 getText（不含前导注释）。
 * 解析出语法错误的文件直接抛错：恢复出来的 AST 可能丢 token，「没扫全」不能悄悄当成「没提到收藏」（第三方依赖除外：由 `modelVisibleText` 降级成原文扫描）。
 */
const codeTokensOf = (rel: string, text: string): string => {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, /* setParentNodes */ false); // 脚本类型按扩展名推断：.tsx / .js 按 JSX 解析
  // parseDiagnostics 不在公开类型里；读不到就当没有——「解析出语法错误就报错」那条用例会把这个依赖钉住（属性没了它会红）
  const syntaxErrors = (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (syntaxErrors.length > 0) throw new ScanSyntaxError(`${rel} 解析出语法错误（${ts.flattenDiagnosticMessageText(syntaxErrors[0]!.messageText, "\n")}）：扫描结果不可信`);
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    if (isModelVisibleToken(node)) tokens.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return tokens.join("\n");
};
/** 第三方依赖里的文件：路径里有 `node_modules` 这**一整段**（目录 / 文件名只是包含这几个字的不算——那是我们自己的代码） */
const isThirdParty = (rel: string): boolean => rel.split("/").includes("node_modules");
/**
 * 一份文件里「模型看得到的文字」：代码文件只取 token（不含注释），md 等原样。
 * 第三方依赖（node_modules 下，如 electron-app/node_modules 里数百份）解析不了就**降级成原文扫描**，不抛（第 40 轮评审 P3-10）：
 * 它们不归我们管，一份第三方文件的语法错误不该让整条「收藏不暴露给 AI」用例变红（升级一次依赖就可能踩到——仓库根 node_modules 里随机抽 6109 份 js / ts 有 1 份报错）；
 * 原文扫描比 token 扫描更保守（注释里的词也算命中），覆盖面不缩、也不会把「没解析成」当成「没提到收藏」。我们自己的源码照旧：解析出语法错误就抛。
 * 「解析不了」只指**解析出语法错误**（{@link ScanSyntaxError}）；别的异常（TypeScript 自己出 bug 等）第三方文件上也照抛（第 41 轮评审 P3-4）。
 */
const modelVisibleText = (rel: string, text: string): string => {
  if (!/\.(mjs|cjs|js|ts|tsx)$/.test(rel)) return text;
  if (!isThirdParty(rel)) return codeTokensOf(rel, text);
  try {
    return codeTokensOf(rel, text);
  } catch (err) {
    if (err instanceof ScanSyntaxError) return text; // 只接「解析出语法错误」；别的异常照抛（第 41 轮评审 P3-4）
    throw err;
  }
};
const MENTIONS_BOOKMARKS = /bookmark|收藏/i;
/** 这份文件里「模型看得到的文字」提没提到收藏（扫描口径的用例直接拿它造输入） */
const hits = (rel: string, text: string): boolean => MENTIONS_BOOKMARKS.test(modelVisibleText(rel, text));

describe("BookmarkStar", () => {
  const render = (props: Partial<Parameters<typeof BookmarkStar>[0]> = {}) =>
    renderToStaticMarkup(createElement(BookmarkStar, { starred: false, onToggle: noop, ...props }));

  it("没收藏：「收藏此页」、aria-pressed=false、不填色", () => {
    const html = render();
    expect(html).toContain('aria-label="收藏此页"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain("fill-warning");
    expect(html).not.toMatch(/\sdisabled(=|\s|>)/);
  });

  it("已收藏：「取消收藏」、aria-pressed=true、星形填色", () => {
    const html = render({ starred: true });
    expect(html).toContain('aria-label="取消收藏"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("fill-warning");
  });

  it("切换进行中（busy）置灰，防连点", () => {
    expect(render({ busy: true })).toMatch(/\sdisabled(=|\s|>)/);
  });

  it("必须是 type=button（它在地址栏的 <form> 里，不能触发提交导航）；绝对定位在输入框右端；className 可由调用方追加", () => {
    const html = render({ className: "@max-[360px]:hidden" });
    expect(html).toMatch(/^<button type="button"/);
    expect(html).toContain("absolute");
    expect(html).toContain("right-1");
    expect(html).toContain("@max-[360px]:hidden");
  });
});

describe("BookmarkList / BookmarkRow", () => {
  const render = (bookmarks: Bookmark[]) => renderToStaticMarkup(createElement(BookmarkList, { bookmarks, onOpen: noop, onRemove: noop }));

  it("每行：标题、去协议的地址；右侧「新标签页打开 / 删除」带引用标题的 aria-label", () => {
    const html = render([bm(1, { title: "示例站点", url: "https://example.com/docs/" })]);
    expect(html).toContain('aria-label="收藏列表"');
    expect(html).toContain("示例站点");
    expect(html).toContain(">example.com/docs<"); // displayBookmarkUrl：去协议、去末尾斜杠
    expect(displayBookmarkUrl("https://example.com/docs/")).toBe("example.com/docs");
    expect(html).toContain('aria-label="在新标签页打开「示例站点」"');
    expect(html).toContain('aria-label="删除收藏「示例站点」"');
  });

  it("标题是页面可控的文字：按纯文本转义渲染，绝不出现可执行的标签 / 属性", () => {
    const evil = `<img src=x onerror=alert(1)>"><script>alert(2)</script>`;
    const html = render([bm(1, { title: evil })]);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // aria-label 里引用标题同样被转义
    expect(html).toMatch(/aria-label="在新标签页打开「&lt;img/);
  });

  it("aria-label 里引用的标题被截断（完整标题在行内）", () => {
    const html = render([bm(1, { title: "长".repeat(100) })]);
    const m = html.match(/aria-label="删除收藏「([^」]*)」"/);
    expect(m).not.toBeNull();
    expect(m![1]).toBe(`${"长".repeat(40)}…`);
  });

  it("悬停 / 键盘聚焦才露出右侧按钮（隐藏只是视觉上的，按钮始终在 Tab 序里）", () => {
    const html = render([bm(1)]);
    expect(html).toContain("opacity-0");
    expect(html).toContain("group-hover/row:opacity-100");
    expect(html).toContain("group-focus-within/row:opacity-100");
    expect(html).not.toContain("hidden"); // 不能用 display:none / hidden 把按钮摘出 Tab 序
  });

  it("按给定顺序渲染（排序由 store 负责，视图不重排）", () => {
    const html = render([bm(3), bm(1), bm(2)]);
    const at = (t: string) => html.indexOf(t);
    expect(at("title 3")).toBeLessThan(at("title 1"));
    expect(at("title 1")).toBeLessThan(at("title 2"));
  });
});

describe("BookmarksBody：对话框正文的各状态", () => {
  const render = (over: Partial<Parameters<typeof BookmarksBody>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(BookmarksBody, {
        total: 0,
        visible: [],
        query: "",
        status: "ready",
        error: null,
        onReload: noop,
        onOpen: noop,
        onRemove: noop,
        ...over,
      }),
    );

  it("首次加载失败（还没有任何数据）：alert + 原因 + 重试按钮", () => {
    const html = render({ status: "error", error: "读取收藏夹失败：磁盘不可读" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("读取收藏夹失败：磁盘不可读");
    expect(html).toContain("重试");
    expect(html).not.toContain('aria-label="收藏列表"');
  });

  it("首次加载失败但没有原因文字 → 兜底「读取收藏夹失败」", () => {
    expect(render({ status: "error", error: null })).toContain("读取收藏夹失败");
  });

  it("已经有数据时（后台刷新出过错也一样）不显示错误态：照常显示列表", () => {
    const list = [bm(1), bm(2)];
    const html = render({ status: "error", error: "boom", total: 2, visible: list });
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('aria-label="收藏列表"');
  });

  it.each(["idle", "loading"] as const)("首次加载中（%s、还没有数据）：role=status +「加载中…」，不闪「还没有收藏」", (status) => {
    const html = render({ status });
    expect(html).toContain('role="status"');
    expect(html).toContain("加载中…");
    expect(html).not.toContain("还没有收藏");
  });

  it("加载成功且确实没有收藏：给出怎么收藏的提示", () => {
    const html = render();
    expect(html).toContain("还没有收藏");
    expect(html).toContain("星标");
    expect(html).not.toContain("加载中");
    expect(html).not.toContain('role="alert"');
  });

  it("过滤后没有匹配：提示里带过滤词（过长的词被截断）", () => {
    const html = render({ total: 3, visible: [], query: "不存在的词" });
    expect(html).toContain("没有匹配「不存在的词」的收藏");
    const long = render({ total: 3, visible: [], query: "词".repeat(80) });
    expect(long).toContain(`没有匹配「${"词".repeat(30)}…」的收藏`);
  });

  it("过滤词按纯文本转义", () => {
    const html = render({ total: 3, visible: [], query: "<b>x</b>" });
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });

  it("有数据（哪怕刷新中）：列表", () => {
    const html = render({ status: "loading", total: 2, visible: [bm(1), bm(2)] });
    expect(html).toContain('aria-label="收藏列表"');
    expect(html).toContain("title 1");
    expect(html).not.toContain("加载中");
  });
});

describe("BookmarkQuickListView：空白页（没有会话）上的快捷列表", () => {
  const render = (bookmarks: Bookmark[]) =>
    renderToStaticMarkup(createElement(BookmarkQuickListView, { bookmarks, onOpen: noop, onManage: noop }));

  it("没有收藏：整块不渲染", () => {
    expect(render([])).toBe("");
  });

  it("不超过快捷上限：全部列出，按钮叫「管理」", () => {
    const html = render([bm(3), bm(2), bm(1)]);
    expect(html).toContain('aria-label="收藏"');
    for (const t of ["title 3", "title 2", "title 1"]) expect(html).toContain(t);
    expect(html).toContain("管理");
    expect(html).not.toContain("全部");
    expect(html).toContain("example.com/p3"); // 地址去协议
  });

  it("超过快捷上限：只露最近的几条，按钮叫「全部 N 个」", () => {
    const total = BOOKMARK_QUICK_LIMIT + 3;
    const list = Array.from({ length: total }, (_, i) => bm(total - i)); // 最新的在前
    const html = render(list);
    expect(html).toContain(`全部 ${total} 个`);
    for (let i = 0; i < BOOKMARK_QUICK_LIMIT; i++) expect(html, `第 ${i + 1} 条应显示`).toContain(`>${list[i]!.title}<`);
    for (let i = BOOKMARK_QUICK_LIMIT; i < total; i++) expect(html, `第 ${i + 1} 条不应显示`).not.toContain(`>${list[i]!.title}<`);
  });

  it("整行是一个 type=button 的按钮；标题按纯文本转义", () => {
    const html = render([bm(1, { title: "<script>alert(1)</script>" })]);
    expect(html).toContain('type="button"');
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
  });

  it("BookmarkQuickList（取 store 数据的那层）与 BookmarksDialog 在服务端渲染都是空的：数据只在水合后才有，不造成水合不一致", () => {
    expect(renderToStaticMarkup(createElement(BookmarkQuickList, { onOpen: noop, onManage: noop }))).toBe("");
    expect(renderToStaticMarkup(createElement(BookmarksDialog, { open: true, onOpenChange: noop, onOpen: noop }))).toBe("");
  });
});

// ───────────── 源码契约 ─────────────
describe("接线（源码契约）", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
  // 剥注释（块注释 + 行注释，保留 URL 里的 ://）；.tsx 里的 JSX 文本含 // 的极少，本文件只断言代码结构
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const panel = () => strip(read("src/components/browser/browser-panel.tsx"));

  const addressForm = () => {
    const src = panel();
    const start = src.indexOf("<form onSubmit={onSubmitAddress}");
    expect(start, "地址栏 <form onSubmit={onSubmitAddress}> 应存在").toBeGreaterThan(0);
    const end = src.indexOf("</form>", start);
    expect(end).toBeGreaterThan(start);
    return src.slice(start, end);
  };

  it("星标只有一个，画在地址栏 <form> 里面（不往工具栏里再加按钮），只在能收藏的页面上画，窄于 360px 让位", () => {
    const src = panel();
    expect(src.match(/<BookmarkStar\b/g)).toHaveLength(1);
    const form = addressForm();
    expect(form).toContain("<BookmarkStar");
    expect(form).toMatch(/\{bookmarkTarget && \(\s*<BookmarkStar/);
    expect(form).toMatch(/starred=\{starred\}/);
    expect(form).toMatch(/busy=\{bookmarkApi\.busy\}/);
    expect(form).toMatch(/onToggle=\{toggleBookmark\}/);
    expect(form).toMatch(/className="@max-\[360px\]:hidden"/);
  });

  it("地址栏 <form> 是星标的定位参照（relative）：星标是绝对定位，缺了它会飘到面板别的角落", () => {
    const opening = addressForm().match(/^<form\b[^>]*>/)?.[0] ?? "";
    expect(opening).toMatch(/className="[^"]*\brelative\b/);
  });

  it("地址输入框给星标留右内边距，星标让位时一并收回（窄面板的工具栏宽度不变）", () => {
    const form = addressForm();
    expect(form).toMatch(/bookmarkTarget && "pr-8 @max-\[360px\]:pr-2\.5"/);
  });

  it("能不能收藏只看活动标签：没有会话 → 没有目标", () => {
    expect(panel()).toMatch(/const bookmarkTarget = exists \? bookmarkTargetOf\(activeTab\) : null;/);
  });

  it("「更多」菜单里有同样的入口：收藏此页 / 取消收藏（没有目标或切换进行中置灰）+ 收藏夹…（带数量）", () => {
    const src = panel();
    expect(src).toMatch(/<DropdownMenuItem onClick=\{toggleBookmark\} disabled=\{!bookmarkTarget \|\| bookmarkApi\.busy\}>/);
    expect(src).toContain("bookmarkToggleLabel(starred)");
    expect(src).toMatch(/<DropdownMenuItem onClick=\{\(\) => setBookmarksOpen\(true\)\}>[\s\S]*?收藏夹…/);
    expect(src).toContain("bookmarkApi.bookmarks.length");
  });

  it("收藏夹对话框挂在面板上；空白页（没有会话）的快捷列表接同一套打开方式", () => {
    const src = panel();
    expect(src).toMatch(/<BookmarksDialog open=\{bookmarksOpen\} onOpenChange=\{setBookmarksOpen\} onOpen=\{openBookmark\} \/>/);
    expect(src).toMatch(/<EmptyState onOpenBookmark=\{openBookmark\} onManageBookmarks=\{\(\) => setBookmarksOpen\(true\)\} \/>/);
    expect(src).toMatch(/<BookmarkQuickList onOpen=\{onOpenBookmark\} onManage=\{onManageBookmarks\} \/>/);
  });

  it("打开方式：「新标签页打开」只在会话已存在时走 openInNewTab，否则 navigate（navigate 会启动会话）", () => {
    const src = panel();
    expect(src).toMatch(
      /resolveBookmarkOpen\(\{ newTab, sessionExists: stateRef\.current\?\.exists === true \}\) === "new-tab"\) void openInNewTab\(url\);\s*else navigate\(url\);/,
    );
  });

  it("收藏的 UI 模块只请求收藏接口：不碰 window.__browser 桥、不开窗口、不渲染 HTML", () => {
    const files = [
      "bookmark-flow.ts",
      "bookmark-star.tsx",
      "bookmarks-dialog.tsx",
      "bookmarks-store.ts",
      "use-bookmark-actions.ts",
      "use-bookmarks.ts",
    ].map((f) => [f, strip(read(`src/components/browser/${f}`))] as const);
    for (const [name, src] of files) {
      expect(src, `${name} 不应碰桥`).not.toMatch(/window\.__browser|__browser/);
      expect(src, `${name} 不应开窗口`).not.toMatch(/window\.open\b/);
      expect(src, `${name} 不应渲染 HTML`).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/);
      expect(src, `${name} 不应直接发起导航`).not.toMatch(/location\.(href|assign|replace)\s*=|\bwindow\.location\b/);
    }
    const store = files.find(([n]) => n === "bookmarks-store.ts")![1];
    expect(store.match(/doFetch\(/g)?.length, "store 里每个请求都应带着 BOOKMARKS_API").toBeGreaterThan(0);
    for (const m of store.matchAll(/doFetch\(([^,)]*)/g)) expect(m[1], m[0]).toMatch(/BOOKMARKS_API/);
  });

  it("flow 模块不依赖 React / window / sonner（纯逻辑，可在 node 里测）", () => {
    const flow = strip(read("src/components/browser/bookmark-flow.ts"));
    expect(flow).not.toMatch(/from "react"|from "sonner"|\bwindow\b|document\./);
  });

  it("收藏刻意不是 AI 工具：AI 侧 / 主进程 / prompts / skills 里不出现收藏（服务端只有它自己的存储模块与接口）", () => {
    const walk = (dir: string): string[] =>
      readdirSync(path.join(root, dir)).flatMap((name) => {
        const rel = `${dir}/${name}`;
        return statSync(path.join(root, rel)).isDirectory() ? walk(rel) : [rel];
      });
    const offenders: string[] = [];
    for (const dir of ["electron-app", "prompts", "skills", "src/lib/server/browser"]) {
      for (const rel of walk(dir)) {
        if (!/\.(mjs|cjs|js|ts|tsx|md)$/.test(rel)) continue;
        if (MENTIONS_BOOKMARKS.test(modelVisibleText(rel, readFileSync(path.join(root, rel), "utf8")))) offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
    // 服务端其余代码：只有存储模块自己
    const serverHits = walk("src/lib/server")
      .filter((rel) => /\.(ts|tsx)$/.test(rel))
      .filter((rel) => MENTIONS_BOOKMARKS.test(modelVisibleText(rel, readFileSync(path.join(root, rel), "utf8"))));
    expect(serverHits).toEqual(["src/lib/server/browser-bookmarks.ts"]);
  }, 30_000); // 要解析仓库里上千份代码文件（含 electron-app/node_modules）：比旧 scanner 慢约 5 倍，本机 1.6 秒，别被默认的 5 秒超时卡成偶发红

  // 第 38 轮评审 P3-7：扫描器本身的行为——注释里写收藏词不算（模型看不到），标识符 / 字符串 / 模板里的算；md 仍扫原文
  it("扫描口径：代码注释里提到收藏不算命中；标识符 / 字符串 / 模板文本 / 带网址的字符串后面的词算命中；md 里提到就算", () => {
    // 不算：行注释 / 块注释 / JSDoc
    expect(hits("a.ts", "// 这里不处理收藏\nconst x = 1;")).toBe(false);
    expect(hits("a.ts", "/* bookmark 相关见别处 */ const x = 1;")).toBe(false);
    expect(hits("a.ts", "/**\n * 与收藏夹无关\n */\nexport const y = 2;")).toBe(false);
    expect(hits("a.mjs", "const z = 3; // bookmarks 不在这里读")).toBe(false);
    // 算：标识符、字符串、模板文本、JSX 文字
    expect(hits("a.ts", "export const readBookmarks = () => 1;")).toBe(true);
    expect(hits("a.ts", 'const d = "把页面加入收藏";')).toBe(true);
    expect(hits("a.ts", "const d = `加入${name}到收藏夹`;")).toBe(true);
    expect(hits("a.tsx", "const v = <b>收藏此页</b>;")).toBe(true);
    // 算：字符串里的网址 `//` 不能被误当成注释起点而漏扫同一行后面的内容
    expect(hits("a.ts", 'const u = "https://example.com/" + "bookmarks.json";')).toBe(true);
    // md（prompts / skills 是模型直接读的文字）：原文里出现就算，哪怕写在 HTML 注释里
    expect(hits("a.md", "可以用收藏夹保存页面")).toBe(true);
    expect(hits("a.md", "<!-- bookmark -->")).toBe(true);
    // 没提到就不算
    expect(hits("a.ts", "const history = []; // 地址栏记忆")).toBe(false);
  });

  // 第 39 轮评审 P3-5：此前的独立 scanner 不带语法上下文，含 `${}` 的模板 / 含 `//` 的正则一出现就失步——下面几条在旧写法下会红
  it("扫描口径：含 ${} 的模板字符串后面的注释不算命中（旧 scanner 把模板尾的反引号当成新模板的起点，把之后的注释吞成 token）", () => {
    expect(hits("a.ts", "const a = `x${y}z`; // 这里不处理收藏")).toBe(false);
    expect(hits("a.ts", "const a = `x${y}z`;\n/* bookmark 相关见别处 */\nconst b = 1;")).toBe(false);
    expect(hits("a.ts", "const a = `x${y}z`;\n/**\n * 与收藏夹无关\n */\nexport const b = 2;")).toBe(false);
    expect(hits("a.ts", "const a = `${`${y}`}z`; // 嵌套的模板也一样：收藏")).toBe(false);
  });

  it("扫描口径：含 // 的正则字面量后面的注释不算命中（旧 scanner 不认正则：里面的引号 / 反引号被当成字符串 / 模板的起点，把后面的注释吞成 token）", () => {
    expect(hits("a.ts", "const q = /['\"]\\/\\//; // 这里不处理收藏")).toBe(false);
    expect(hits("a.ts", "const re = /`\\/\\//;\n// bookmark 相关见别处\nconst b = 1;")).toBe(false);
    expect(hits("a.ts", "const re = /^https?:\\/\\//;\n/* 收藏 */\nconst b = 1;")).toBe(false);
  });

  it("扫描口径：注释紧挨在被收集的 token 前面（对象属性前 / 参数前 / ${} 里）也不算命中——取 token 文本不能带前导注释", () => {
    expect(hits("a.ts", "const o = {\n  // 这里不处理收藏\n  a: 1,\n};")).toBe(false);
    expect(hits("a.ts", "f(/* bookmark */ x);")).toBe(false);
    expect(hits("a.ts", "const a = `a${/* 收藏 */ x}b`;")).toBe(false);
  });

  // 「拦的东西不能变少」：模型看得到的每一类 token 都要有一条正例；失步位置之后的违规（旧 scanner 会漏拦的）也要拦
  it("扫描口径：真的违规照样拦——模板文本（头 / 中 / 尾 / 无替换）、字符串、标识符、JSX 文字、正则里出现关键词；含 ${} 的模板 / 含 // 的正则之后也一样", () => {
    const violations: Array<[string, string]> = [
      // 模板文本
      ["a.ts", "const a = `收藏${y}z`;"], // 头
      ["a.ts", "const a = `a${x}bookmark${y}b`;"], // 中
      ["a.ts", "const a = `${x}收藏`;"], // 尾
      ["a.ts", "const a = `加入收藏夹`;"], // 无替换
      ["a.ts", 'const a = `a${`b${"收藏"}`}`;'], // 嵌套模板里的字符串
      ["a.ts", "const a = tag`bookmarks`;"], // 标签模板
      // 字符串
      ["a.ts", "const d = 'bookmarks.json';"],
      ["a.ts", 'import x from "./bookmarks";'],
      ["a.ts", 'const o = { "收藏": 1 };'],
      // 标识符
      ["a.ts", "const o = { bookmarks: 1 };"],
      ["a.ts", "class A { #bookmarks = 1 }"],
      // JSX 属性 / JSX 文字 / 正则字面量
      ["a.tsx", 'const v = <a title="收藏">x</a>;'],
      ["a.tsx", "const v = <p>// 收藏</p>;"], // JSX 文字里的 // 不是注释（旧 scanner 当成注释，漏拦）
      ["a.ts", "const re = /bookmark/i;"],
      // 失步位置之后的违规
      ["a.ts", 'const a = `x${y}z`; const b = "收藏";'],
      ["a.ts", "const a = `x${y}z`;\nexport const readBookmarks = 1;"],
      ["a.ts", 'const re = /^https?:\\/\\//, label = "收藏";'], // 正则里的 // 不是注释起点：同一行后面的代码照扫（旧 scanner 漏拦）
      ["a.ts", "const re = /^https?:\\/\\//, bookmarkCount = 1;"],
      ["a.ts", 'const re = /a\\/*b/; const s = "收藏";'], // 正则里的 /* 不是块注释起点（旧 scanner 漏拦）
    ];
    for (const [rel, code] of violations) expect(hits(rel, code), `${rel}: ${code}`).toBe(true);
  });

  it("扫描口径：代码解析出语法错误 → 直接报错，不悄悄漏扫（恢复出来的 AST 可能丢 token，「没扫全」不能当成「没提到收藏」）；md 不解析", () => {
    expect(() => hits("bad.ts", "const = ;")).toThrow(/语法错误/);
    expect(() => hits("bad.mjs", "const s = '收藏';\n)")).toThrow(/语法错误/); // 前面已经有违规：照样要红，不能因为后面解析不了就被放过去
    expect(() => hits("ok.ts", "const ok = 1;")).not.toThrow();
    expect(hits("a.md", "const = ;")).toBe(false);
  });

  // 第 40 轮评审 P3-10：扫描范围含 electron-app/node_modules（数百份第三方文件）。第三方代码不归我们管：只要有一份让 parser 报语法错误，整条「收藏不暴露给 AI」用例就红，
  // 可这不是「收藏泄漏」——升级一次依赖就可能踩到（仓库根 node_modules 里随机抽 6109 份 js / ts，有 1 份报错：node-domexception 里编辑器留下的 `.history/index_*.js`）。
  // 降级成原文扫描：覆盖面不变、不抛；原文里提到收藏照样命中（注释里的词也算：比 token 扫描更保守，不会漏）。我们自己的源码仍然「语法错误就抛」。
  it("扫描口径：第三方依赖（路径里有 node_modules 这一段）解析出语法错误 → 不抛，降级成原文扫描：原文里提到收藏照样命中，没提到不算", () => {
    for (const ext of ["js", "mjs", "cjs", "ts", "tsx"]) {
      const third = `electron-app/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/bad.${ext}`;
      expect(() => hits(third, "const = ;"), ext).not.toThrow();
      expect(hits(third, "const = ;"), `${ext}：解析不了、原文里也没提到收藏：不算命中`).toBe(false);
      expect(hits(third, "const s = '收藏';\n)"), `${ext}：解析不了不能当成「没提到」：原文里有就是命中`).toBe(true);
      expect(hits(third, "// bookmark 相关\nconst = ;"), `${ext}：降级成原文：注释里的词也算（更保守）`).toBe(true);
    }
    // 解析得了的第三方文件：仍按 token 扫（口径不变——当前全绿靠的就是注释里的词不算）
    expect(hits("electron-app/node_modules/pkg/ok.js", "// bookmark 相关\nconst x = 1;")).toBe(false);
    expect(hits("electron-app/node_modules/pkg/ok.js", "const d = '收藏';")).toBe(true);
    // md 照旧原文、不解析
    expect(hits("electron-app/node_modules/pkg/README.md", "const = ;")).toBe(false);
  });

  it("扫描口径：只有路径里有 `node_modules` 这一整段才算第三方——我们自己的源码（哪怕目录名里带这几个字）解析不了仍然抛", () => {
    for (const rel of [
      "electron-app/bad.mjs",
      "src/lib/server/browser/bad.ts",
      "electron-app/my_node_modules/bad.js", // 目录名只是包含
      "electron-app/node_modules_backup/bad.js",
      "electron-app/not-node_modules/bad.js",
      "electron-app/node_modules.js", // 文件名
    ]) {
      expect(() => hits(rel, "const = ;"), rel).toThrow(/语法错误/);
    }
  });

  // 第 41 轮评审 P3-4：降级的 catch 此前吞掉所有异常，不只是语法错误——扫描器自己出的 bug 在第三方文件上会被悄悄当成「没提到收藏」
  it("扫描口径：第三方降级只接「解析出语法错误」——别的异常（这里用传进来的不是字符串造一个）照样抛，不悄悄当成没提到收藏", () => {
    const notText = null as unknown as string;
    expect(() => hits("electron-app/node_modules/pkg/odd.js", notText)).toThrow(TypeError);
    expect(() => hits("electron-app/odd.js", notText)).toThrow(TypeError); // 我们自己的文件同样
    // 对照：真的是语法错误时，第三方照旧降级、不抛
    expect(() => hits("electron-app/node_modules/pkg/bad.js", "const = ;")).not.toThrow();
  });
});
