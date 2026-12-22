/**
 * rehype：本地绝对路径 / file:// 图片 src 在 sanitize 前改写到 /api/local-image
 *
 * Streamdown 默认 rehype 链含 rehype-sanitize——`file://` 协议不在 src 白名单、
 * 会把 img.src 整段剥掉；组件层 MarkdownImage 再也拿不到路径。必须插在 sanitize
 * 之前跑。`/Users/...` 这类 path-absolute 虽能过 sanitize，一并改写可让
 * Streamdown 内置 img 与 MarkdownImage 都直接吃可加载 URL。
 */

import type { Plugin } from "unified";

import { toLoadableImageSrc } from "@/lib/local-image-src";
import { isMediaPath } from "@/lib/media/media-kind";
import { looksLikePath } from "@/lib/path-utils";
import { isUncLikePath } from "@/lib/unc-path";

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const walk = (node: HastNode): void => {
  if (node.type === "element" && node.tagName === "img" && node.properties) {
    const src = node.properties.src;
    if (typeof src === "string" && src.length > 0) {
      node.properties.src = toLoadableImageSrc(src);
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child);
  }
};

export const rehypeRewriteLocalImages: Plugin = () => {
  return (tree: unknown) => {
    walk(tree as HastNode);
  };
};

// ───────── UNC / 网络共享引用：渲染前拦下（Q4-06） ─────────

/** 图片被拦下时的中文占位（文本节点；后面的 sanitize 不会再动它） */
export const UNC_IMAGE_PLACEHOLDER = "[图片：网络路径不支持预览]";
/** 链接被拦下时附在链接文字后面的说明 */
export const UNC_LINK_PLACEHOLDER = "（网络路径不支持打开）";

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * hast 上的 href / src 是不是「网络共享」形态。**必须在 harden 之前判**：Streamdown / harden 会把
 * `//attacker.example/x/a.png` 改成 `/x/a.png`（host 被吞），之后任何 `isUncLikePath(href)` 都看不到 UNC。
 *
 * 在 {@link isUncLikePath}（`//h/s`、`\\h\s`、`file:////h/s`、`file://h/s`）之外补三类 markdown 解析后的变形：
 * - 百分号编码：`%2F%2Fhost`、markdown 把 `\\host\share` 的 `\\` 折成 `\` 再由 normalizeUri 编码成 `%5Chost%5Cshare`；
 * - 以单个反斜杠起头（`\host\share`）：站内 / 本机引用不可能这样写；
 * - 浏览器 URL 解析会忽略的控制字符 / 空白穿插（`/\t/host`）。
 */
export const isUncLikeReference = (ref: unknown): boolean => {
  if (typeof ref !== "string" || ref.length === 0) return false;
  if (isUncLikePath(ref)) return true;
  const decoded = safeDecode(ref);
  const squeezed = decoded.replace(/[\u0000-\u0020]/g, "");
  return isUncLikePath(decoded) || isUncLikePath(squeezed) || /^\\/.test(squeezed);
};

const textNode = (value: string): HastNode & { value: string } => ({ type: "text", value });

const blockUncWalk = (node: HastNode): void => {
  if (!Array.isArray(node.children)) return;
  node.children = node.children.map((child) => {
    if (child.type === "element" && child.properties) {
      if (child.tagName === "img" && isUncLikeReference(child.properties.src)) {
        return textNode(UNC_IMAGE_PLACEHOLDER);
      }
      if (child.tagName === "a" && isUncLikeReference(child.properties.href)) {
        const span: HastNode = {
          type: "element",
          tagName: "span",
          properties: {},
          children: [...(child.children ?? []), textNode(UNC_LINK_PLACEHOLDER)],
        };
        blockUncWalk(span);
        return span;
      }
    }
    blockUncWalk(child);
    return child;
  });
};

/**
 * rehype：UNC / 网络共享形态的图片与链接，在 sanitize / harden **之前**换成中文占位（Q4-06）。
 * 图片 → 文本 `[图片：网络路径不支持预览]`；链接 → 去掉链接、保留链接文字并附「（网络路径不支持打开）」。
 * 之前只在 `MarkdownImage` / `MarkdownLink` 组件层判，真实管线里它们收到的已经是被改写过的 `/x/a.png`，永远不触发。
 */
export const rehypeBlockUncReferences: Plugin = () => {
  return (tree: unknown) => {
    blockUncWalk(tree as HastNode);
  };
};

// ───────── 本地文件 <a> 链接（file:// / 绝对路径）统一转 inline code ─────────

const LOCAL_FILE_HREF_RE = /^(file:\/\/|\/|[a-zA-Z]:[\\/])/;

/**
 * 把 markdown 里的本地文件链接 href 解析成可交给 `LocalFileLink` / `MediaPathChip` 的路径文本。
 * 非本地路径（http(s) / mailto / 相对路径 / UNC）返回 null，交回原管线处理。
 */
export const parseLocalFileLinkHref = (ref: unknown): string | null => {
  if (typeof ref !== "string" || ref.length === 0) return null;
  if (!LOCAL_FILE_HREF_RE.test(ref)) return null;
  if (isUncLikeReference(ref)) return null;

  let raw = ref;
  let hash = "";
  const hashIdx = raw.indexOf("#");
  if (hashIdx >= 0) {
    hash = raw.slice(hashIdx + 1);
    raw = raw.slice(0, hashIdx);
  }
  const queryIdx = raw.indexOf("?");
  if (queryIdx >= 0) raw = raw.slice(0, queryIdx);

  const isExplicitLocalScheme =
    raw.startsWith("file://") || /^[a-zA-Z]:[\\/]/.test(raw);
  if (raw.startsWith("file://")) {
    raw = raw.slice("file://".length);
    if (raw.startsWith("localhost/")) raw = raw.slice("localhost".length);
  }
  let decoded = safeDecode(raw);
  // Windows file:///C:/... 去掉前导斜杠
  if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
  if (!decoded) return null;
  // 单斜杠开头的 href 容易撞上站内路由（/about）或接口路径（/api/...），
  // 非 file:// / 非 Windows 盘符时额外要求避开 /api/ 且通过 looksLikePath 校验；
  // 本地音视频单斜杠链接（如 [成片](/abs/final.mp4#t=5)）也能直接过 sanitize，
  // 留给 MarkdownLink 保留自定义链接文字渲染成播放入口。
  if (
    !isExplicitLocalScheme &&
    (decoded.startsWith("/api/") ||
      !looksLikePath(decoded) ||
      isMediaPath(decoded))
  ) {
    return null;
  }

  // 音视频时间片段原样保留，交给 MediaPathChip
  if (/^t=\d/.test(hash)) return `${decoded}#${hash}`;
  // GitHub / Antigravity 行号锚点（#L12 / #L12-L34 / #L12-34）统一成 :12 或 :12-34
  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hash);
  if (lineMatch) {
    return lineMatch[2]
      ? `${decoded}:${lineMatch[1]}-${lineMatch[2]}`
      : `${decoded}:${lineMatch[1]}`;
  }
  return decoded;
};

const hasImgDescendant = (node: HastNode): boolean => {
  if (!Array.isArray(node.children)) return false;
  for (const child of node.children) {
    if (child.type === "element" && child.tagName === "img") return true;
    if (hasImgDescendant(child)) return true;
  }
  return false;
};

const rewriteLocalFileLinksWalk = (node: HastNode): void => {
  if (!Array.isArray(node.children)) return;
  node.children = node.children.map((child) => {
    if (
      child.type === "element" &&
      child.tagName === "a" &&
      child.properties
    ) {
      const target = parseLocalFileLinkHref(child.properties.href);
      if (target) {
        // 嵌套图片（如 [![alt](img.png)](file:///abs/a.png)）：剥掉外层 <a> 保留 <img>，
        // 避免整节点替换成 <code> 吞掉图片。
        if (hasImgDescendant(child)) {
          const span: HastNode = {
            type: "element",
            tagName: "span",
            properties: {},
            children: child.children ?? [],
          };
          rewriteLocalFileLinksWalk(span);
          return span;
        }
        return {
          type: "element",
          tagName: "code",
          properties: {},
          children: [textNode(target)],
        };
      }
    }
    rewriteLocalFileLinksWalk(child);
    return child;
  });
};

/**
 * rehype：在 sanitize / harden 之前把 `file://` / 本地绝对路径的 `<a>` 改成 inline `<code>路径</code>`。
 *
 * 原因：`defaultRehypePlugins.sanitize` 会剥掉 `file://`、`harden` 会把剩余不可信 href 替换成
 * 灰色的 `文字 [blocked]`（如 Antigravity 常输出的 `[foo.ts](file:///abs/foo.ts)`）。
 * 改写成 inline `<code>` 后安全过管线，且与 Cursor / 自定义 provider 常吐的 `` `path` `` 共用同一套
 * `LocalFileLink` / `MediaPathChip` 渲染、Tooltip、点击预览和右键菜单，跨 provider 视觉与交互一致。
 */
export const rehypeRewriteLocalFileLinks: Plugin = () => {
  return (tree: unknown) => {
    rewriteLocalFileLinksWalk(tree as HastNode);
  };
};
