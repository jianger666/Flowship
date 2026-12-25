/**
 * #003 回归测试：本地文件 `<a>` 链接（file:// / 绝对路径）在 sanitize / harden 之前统一改写成 inline `<code>`，
 * 避免被 rehype-harden 渲染成 `文件名 [blocked]`，并与 `` `path` `` 共用 `LocalFileLink` / `MediaPathChip`。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown, defaultRemarkPlugins } from "streamdown";
import { describe, expect, it } from "vitest";

import { wrapLocalMarkdownLinkDestinations } from "@/lib/local-image-src";
import {
  UNC_LINK_PLACEHOLDER,
  parseLocalFileLinkHref,
} from "@/lib/rehype-rewrite-local-images";
import { STREAMDOWN_REHYPE_PLUGINS } from "@/lib/streamdown-options";

const render = (markdown: string): string =>
  renderToStaticMarkup(
    createElement(
      Streamdown,
      {
        mode: "static",
        rehypePlugins: STREAMDOWN_REHYPE_PLUGINS,
        remarkPlugins: [...Object.values(defaultRemarkPlugins)],
      } as never,
      markdown,
    ),
  );

describe("parseLocalFileLinkHref", () => {
  it("解析 file://、file://localhost/、POSIX 绝对路径与 Windows 盘符", () => {
    expect(parseLocalFileLinkHref("file:///Users/dev/app/platformOrder.ts")).toBe(
      "/Users/dev/app/platformOrder.ts",
    );
    expect(parseLocalFileLinkHref("file://localhost/tmp/a%20b.md")).toBe(
      "/tmp/a b.md",
    );
    expect(parseLocalFileLinkHref("/Users/dev/app/index.tsx")).toBe(
      "/Users/dev/app/index.tsx",
    );
    expect(parseLocalFileLinkHref("file:///C:/repo/src/main.ts")).toBe(
      "C:/repo/src/main.ts",
    );
  });

  it("行号锚点统一成 :line / :start-end，音视频 #t= 原样保留", () => {
    expect(parseLocalFileLinkHref("file:///a/b.ts#L12")).toBe("/a/b.ts:12");
    expect(parseLocalFileLinkHref("file:///a/b.ts#L12-L34")).toBe(
      "/a/b.ts:12-34",
    );
    expect(parseLocalFileLinkHref("file:///a/b.ts#L12-34")).toBe(
      "/a/b.ts:12-34",
    );
    expect(parseLocalFileLinkHref("file:///a/clip.mp4#t=12.4,15")).toBe(
      "/a/clip.mp4#t=12.4,15",
    );
  });

  it("非本地路径与 UNC 路径返回 null", () => {
    expect(parseLocalFileLinkHref("https://example.com/a.ts")).toBeNull();
    expect(parseLocalFileLinkHref("mailto:a@b.com")).toBeNull();
    expect(parseLocalFileLinkHref("./relative/a.ts")).toBeNull();
    expect(parseLocalFileLinkHref("#section-1")).toBeNull();
    expect(parseLocalFileLinkHref("//evil.example/share/a.ts")).toBeNull();
    expect(parseLocalFileLinkHref("file://evil.example/share/a.ts")).toBeNull();
    expect(parseLocalFileLinkHref("/about")).toBeNull();
    expect(parseLocalFileLinkHref("/docs/getting-started")).toBeNull();
    expect(parseLocalFileLinkHref("/api/local-image?path=/tmp/a.png")).toBeNull();
  });
});

describe("STREAMDOWN_REHYPE_PLUGINS 真实管线", () => {
  it("Antigravity 风格的 file:// 链接改写成 inline code、不出现 [blocked]", () => {
    const html = render(
      "新增 [platformOrder.ts](file:///Users/dev/crm-web/src/platformOrder.ts#L10) 与 [2-build.md](file:///Users/dev/docs/2-build.md)。",
    );
    expect(html).not.toMatch(/blocked/i);
    expect(html).toContain("/Users/dev/crm-web/src/platformOrder.ts:10");
    expect(html).toContain("/Users/dev/docs/2-build.md");
    expect(html).toContain("<code");
  });

  it("普通 http(s) 链接保持 Streamdown 链接节点、不误转 code", () => {
    const html = render("参考 [文档](https://example.com/guide)");
    expect(html).toContain('data-streamdown="link"');
    expect(html).toContain("文档");
    expect(html).not.toContain("<code");
  });

  it("单斜杠站内路由与 /api/ 链接不误转 code", () => {
    const html = render("查看 [关于](/about) 与 [接口](/api/local-image?path=/tmp/a.png)");
    expect(html).not.toContain("<code");
    expect(html).toContain("关于");
    expect(html).toContain("接口");
  });

  it("嵌套图片链接 [![alt](img)](file://...) 保留 <img> 且不出现 [blocked]", () => {
    const html = render(
      "[![预览图](/Users/dev/shot.png)](file:///Users/dev/shot.png)",
    );
    expect(html).toContain("<img");
    expect(html).not.toContain("<code");
    expect(html).not.toMatch(/blocked/i);
  });

  it("UNC 链接仍被 rehypeBlockUncReferences 先拦下，不被当成本地文件放行", () => {
    const html = render("坏链接 [x](//evil.example/share/a.ts)");
    expect(html).toContain(UNC_LINK_PLACEHOLDER);
    expect(html).not.toContain("<code");
  });
});

describe("#004：带空格的 file:// / 本地绝对路径链接", () => {
  const spacedMd =
    "1. [useInit.ts](file:///Users/chenlujiang/Library/Application Support/fe-ai-flow/data/worktrees/t_1797320401560_n68u4n/cp-student-center/src/pageComponents/Home/BookClass/useInit.ts#L427-L429)";

  it("wrapLocalMarkdownLinkDestinations 给带空格本地链接包 <>，跳过代码 / title / UNC / http", () => {
    expect(wrapLocalMarkdownLinkDestinations(spacedMd)).toBe(
      "1. [useInit.ts](<file:///Users/chenlujiang/Library/Application Support/fe-ai-flow/data/worktrees/t_1797320401560_n68u4n/cp-student-center/src/pageComponents/Home/BookClass/useInit.ts#L427-L429>)",
    );
    // 已包 <> 不重复包
    const already =
      "[a](<file:///Users/me/Application Support/x.ts>)";
    expect(wrapLocalMarkdownLinkDestinations(already)).toBe(already);
    // 行内代码 / 围栏代码块不动
    const inline = "示例 `[a](file:///Users/me/Application Support/x.ts)`";
    expect(wrapLocalMarkdownLinkDestinations(inline)).toBe(inline);
    const fenced = "```md\n[a](file:///Users/me/Application Support/x.ts)\n```";
    expect(wrapLocalMarkdownLinkDestinations(fenced)).toBe(fenced);
    // 标准 Markdown title / 远程 URL / UNC 不动
    const title = '[关于](/about "关于我们")';
    expect(wrapLocalMarkdownLinkDestinations(title)).toBe(title);
    const remote = "[x](https://example.com/a b)";
    expect(wrapLocalMarkdownLinkDestinations(remote)).toBe(remote);
    const unc = "[x](//evil.example/My Share/a.ts)";
    expect(wrapLocalMarkdownLinkDestinations(unc)).toBe(unc);
    // 含裸 < 或 > 的 destination 不包 <>
    const angle = "[x](file:///Users/me/Application Support/a<b.ts)";
    expect(wrapLocalMarkdownLinkDestinations(angle)).toBe(angle);
  });

  it("支持行内代码 label、嵌套反引号行内代码与 CRLF 围栏代码块", () => {
    // 链接文字里带行内代码
    const codeLabel =
      "[`useInit.ts`](file:///Users/me/Application Support/useInit.ts#L10)";
    expect(wrapLocalMarkdownLinkDestinations(codeLabel)).toBe(
      "[`useInit.ts`](<file:///Users/me/Application Support/useInit.ts#L10>)",
    );
    // 行内代码里含更长反引号串（`foo ``bar`` baz`）不破坏边界
    const nestedTicks =
      "示例 `foo ``[a](file:///Users/me/Application Support/x.ts)`` bar`";
    expect(wrapLocalMarkdownLinkDestinations(nestedTicks)).toBe(nestedTicks);
    // CRLF 围栏代码块正确闭合，后续正文仍能改写
    const crlf =
      "```md\r\n[a](file:///Users/me/Application Support/skip.ts)\r\n```\r\n[b](file:///Users/me/Application Support/keep.ts)";
    expect(wrapLocalMarkdownLinkDestinations(crlf)).toBe(
      "```md\r\n[a](file:///Users/me/Application Support/skip.ts)\r\n```\r\n[b](<file:///Users/me/Application Support/keep.ts>)",
    );
    // 图片语法保持不动（交由 wrapLocalMarkdownImageDestinations）
    const img = "![图](/Users/me/Application Support/a.png)";
    expect(wrapLocalMarkdownLinkDestinations(img)).toBe(img);
  });

  it("支持含成对括号的路径与带空格路径 + Markdown title", () => {
    const withParens =
      "[foo.ts](/Users/me/Application Support/folder (1)/foo.ts)";
    expect(wrapLocalMarkdownLinkDestinations(withParens)).toBe(
      "[foo.ts](</Users/me/Application Support/folder (1)/foo.ts>)",
    );
    const fileUrlParens =
      "[bar.ts](file:///Users/me/Application Support/copy (2)/bar.ts#L10)";
    expect(wrapLocalMarkdownLinkDestinations(fileUrlParens)).toBe(
      "[bar.ts](<file:///Users/me/Application Support/copy (2)/bar.ts#L10>)",
    );
    const spacedWithDoubleTitle =
      '[doc](/Users/me/Application Support/a.md "说明文档")';
    expect(wrapLocalMarkdownLinkDestinations(spacedWithDoubleTitle)).toBe(
      '[doc](</Users/me/Application Support/a.md> "说明文档")',
    );
    const spacedWithSingleTitle =
      "[doc](/Users/me/Application Support/a.md '说明文档')";
    expect(wrapLocalMarkdownLinkDestinations(spacedWithSingleTitle)).toBe(
      "[doc](</Users/me/Application Support/a.md> '说明文档')",
    );
    // 真实渲染验证：带括号和带 title 的空格路径都能正常解析为 inline code
    const htmlParens = render(wrapLocalMarkdownLinkDestinations(withParens));
    expect(htmlParens).toContain("<code");
    expect(htmlParens).toContain("/Users/me/Application Support/folder (1)/foo.ts");
    const htmlTitle = render(wrapLocalMarkdownLinkDestinations(spacedWithDoubleTitle));
    expect(htmlTitle).toContain("<code");
    expect(htmlTitle).toContain("/Users/me/Application Support/a.md");
    expect(htmlTitle).not.toContain("说明文档</code");
  });

  it("支持含未配对右括号的引号 title、单引号路径，且不破坏未闭合引号链接", () => {
    const titleWithParen =
      '[doc](/Users/me/Application Support/a.md "1) 说明")';
    expect(wrapLocalMarkdownLinkDestinations(titleWithParen)).toBe(
      '[doc](</Users/me/Application Support/a.md> "1) 说明")',
    );
    const singleTitleWithParen =
      "[doc](/Users/me/Application Support/a.md '2) 说明')";
    expect(wrapLocalMarkdownLinkDestinations(singleTitleWithParen)).toBe(
      "[doc](</Users/me/Application Support/a.md> '2) 说明')",
    );
    // 路径本身含撇号（无前置空格）仍正常包裹
    const apostrophePath =
      "[doc](/Users/me/Bob's Docs/a.md)";
    expect(wrapLocalMarkdownLinkDestinations(apostrophePath)).toBe(
      "[doc](</Users/me/Bob's Docs/a.md>)",
    );
    // 未闭合引号不误包，保持原样
    const unclosedQuote =
      '[doc](/Users/me/Application Support/a.md "1) 未闭合)';
    expect(wrapLocalMarkdownLinkDestinations(unclosedQuote)).toBe(unclosedQuote);
    // 真实渲染验证：带 1) title 的空格路径正常解析为 inline code
    const html = render(wrapLocalMarkdownLinkDestinations(titleWithParen));
    expect(html).toContain("<code");
    expect(html).toContain("/Users/me/Application Support/a.md");
    expect(html).not.toContain("1) 说明</code");
  });

  it("经 wrapLocalMarkdownLinkDestinations + STREAMDOWN_REHYPE_PLUGINS 真实渲染成 inline code", () => {
    const html = render(wrapLocalMarkdownLinkDestinations(spacedMd));
    expect(html).not.toContain("[useInit.ts](file:///");
    expect(html).not.toMatch(/blocked/i);
    expect(html).toContain("<code");
    expect(html).toContain(
      "/Users/chenlujiang/Library/Application Support/fe-ai-flow/data/worktrees/t_1797320401560_n68u4n/cp-student-center/src/pageComponents/Home/BookClass/useInit.ts:427-429",
    );
  });
});
