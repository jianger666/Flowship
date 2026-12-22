/**
 * #003 回归测试：本地文件 `<a>` 链接（file:// / 绝对路径）在 sanitize / harden 之前统一改写成 inline `<code>`，
 * 避免被 rehype-harden 渲染成 `文件名 [blocked]`，并与 `` `path` `` 共用 `LocalFileLink` / `MediaPathChip`。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown, defaultRemarkPlugins } from "streamdown";
import { describe, expect, it } from "vitest";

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
