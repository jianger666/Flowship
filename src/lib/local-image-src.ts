/**
 * 本地绝对路径 → `/api/local-image` 可加载 URL（markdown 图 / 链接共用）
 *
 * AI 在工作目录生成的图（二维码 / 图表）常写成 `![](/abs/path.png)` 或
 * `file:///…`——浏览器直载会 404；rehype-sanitize 还会把 `file://` 的 src 整段剥掉。
 * 组件层（MarkdownImage）+ AST 层（rehypeRewriteLocalImages）双保险都走这里。
 */

import { fileUrlToLocalPath, isUncLikePath } from "@/lib/unc-path";

const LOCAL_IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;

const isLocalAbsolutePath = (path: string): boolean =>
  path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path);

/** 超过这个长度的文本不做改写（见 wrapLocalMarkdownImageDestinations 里的说明） */
const MAX_REWRITE_LENGTH = 200_000;

/**
 * 匹配 `![alt](dest)`。
 *
 * ReDoS 防护：旧写法 `((?:\\.|[^\]])*)` 的两个分支在 `\` 上重叠（`\\.` 与 `[^\]]` 都能吃反斜杠），
 * 输入 `![` + N 个 `\` 时回溯呈指数增长（实测 N=42 约 0.8s、N≈60 约一小时，且渲染线程卡死、重开仍冻）。
 * 现写法 alt 的两个分支互斥（`\\[\s\S]` 吃「转义对」、`[^\]\\]` 吃其它字符），并给 alt / dest 都加了长度上限，
 * 任何输入都是线性（乘以常数上限）。alt 超过 1000 字符或 dest 超过 2048 字符的图不再被改写（原样渲染）。
 */
const IMAGE_DESTINATION_RE =
  /!\[((?:\\[\s\S]|[^\]\\]){0,1000})\]\((<[^>\n]{0,2048}>|[^)\n]{1,2048})\)/g;

/**
 * CommonMark 裸 destination 不能含空格。mac 数据目录 `Application Support` 会把
 * `![二维码](/Users/…/Application Support/…/qr.png)` 截成看不见的图 + 尾巴原文。
 * 渲染前把这类 destination 包进 `<>`（spec 允许空格），再交给 /api/local-image。
 */
export const wrapLocalMarkdownImageDestinations = (md: string): string => {
  // 没有图片语法的绝大多数文本：一次 includes 就返回，不进正则
  if (!md.includes("![")) return md;
  // 残余成本是线性的（`![a](` 反复出现时每个起点都吃满 2048 的上限才失败，约 1ms/KB）：
  // 超大文本（>20 万字符）不改写——只是带空格的本地图片路径不会被修成可渲染，换主线程不被拖住
  if (md.length > MAX_REWRITE_LENGTH) return md;
  return md.replace(
    IMAGE_DESTINATION_RE,
    (full, alt: string, dest: string) => {
      const trimmed = dest.trim();
      if (trimmed.startsWith("<") && trimmed.endsWith(">")) return full;
      const stripped = trimmed.startsWith("file://")
        ? trimmed.slice("file://".length)
        : trimmed;
      if (!isLocalAbsolutePath(stripped)) return full;
      if (!/\s/.test(trimmed)) return full;
      const withoutQuery = stripped.split(/[?#]/)[0] ?? stripped;
      if (!LOCAL_IMAGE_EXT.test(withoutQuery)) return full;
      return `![${alt}](<${trimmed}>)`;
    },
  );
};

const FENCE_OPEN_RE = /( {0,3})(`{3,}|~{3,})/y;

// 匹配末尾的 Markdown 链接 title（如 ` "说明"` 或 ` '说明'`）；双分支互斥避免 ReDoS
const TRAILING_LINK_TITLE_RE =
  /^([\s\S]+?)(\s+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'))$/;

const maybeWrapLocalLinkDest = (dest: string): string => {
  const trimmed = dest.trim();
  if (!trimmed) return dest;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return dest;
  if (!/\s/.test(trimmed)) return dest;
  // 分离可选的末尾 Markdown title（支持路径本身含空格且带 title 的场景，如 `/a b/c.md "说明"`）
  let pathPart = trimmed;
  let titlePart = "";
  const titleMatch = TRAILING_LINK_TITLE_RE.exec(trimmed);
  if (titleMatch) {
    pathPart = titleMatch[1]!.trimEnd();
    titlePart = titleMatch[2]!;
  }
  // 路径本身不含空格（如 `[关于](/about "关于我们")`）或已被 `<>` 包裹 → 无需改写
  if (!pathPart || !/\s/.test(pathPart)) return dest;
  if (pathPart.startsWith("<") && pathPart.endsWith(">")) return dest;
  // CommonMark `<...>` destination 内禁止裸 `<` 或 `>`；含未剥离引号时跳过避免破坏含异常 title 的链接
  if (/[<>"]/.test(pathPart) || /\s'/.test(pathPart)) return dest;
  const isFileUrl = /^file:\/\//i.test(pathPart);
  const stripped = isFileUrl ? pathPart.slice("file://".length) : pathPart;
  if (!isLocalAbsolutePath(stripped)) return dest;
  if (isUncLikePath(pathPart) || isUncLikePath(stripped)) return dest;
  // 非 file:// 的单斜杠路径额外要求末段带扩展名，避免误改站内路由
  if (!isFileUrl) {
    const withoutQuery = stripped.split(/[?#]/)[0] ?? stripped;
    const lastSeg = withoutQuery.replace(/\\/g, "/").split("/").pop() ?? "";
    if (!lastSeg.includes(".")) return dest;
  }
  return `<${pathPart}>${titlePart}`;
};

/** 从 start 起找与 tickLen 等长的闭合反引号串（跳过更长/更短的反引号串），找不到返回 -1 */
const findClosingBackticks = (
  s: string,
  start: number,
  tickLen: number,
): number => {
  let pos = start;
  while (pos < s.length) {
    const idx = s.indexOf("`", pos);
    if (idx < 0) return -1;
    let end = idx;
    while (end < s.length && s[end] === "`") end++;
    if (end - idx === tickLen) return end;
    pos = end;
  }
  return -1;
};

/**
 * 把「非代码」片段里的带空格本地文件链接 destination 包进 `<>`（CommonMark 允许空格）。
 *
 * 背景（#004）：Antigravity 常输出 `[useInit.ts](file:///Users/.../Application Support/.../useInit.ts#L427-L429)`，
 * 以及带行内代码 label 的 `` [`useInit.ts`](file:///Users/.../Application Support/...) ``。
 * 裸空格会让 remark-parse 直接按纯文本渲染，根本到不了 `rehypeRewriteLocalFileLinks`。
 * 跳过围栏代码块（``` / ~~~，兼容 CRLF）与行内代码（按等长反引号匹配），避免改坏代码示例。
 */
export const wrapLocalMarkdownLinkDestinations = (md: string): string => {
  if (!md.includes("](")) return md;
  if (md.length > MAX_REWRITE_LENGTH) return md;
  const out: string[] = [];
  // 记录尚未闭合的 `[` 是否属于图片 `![`（排除图片语法，交由 wrapLocalMarkdownImageDestinations）
  const bracketIsImage: boolean[] = [];
  let i = 0;
  let lineStart = true;

  while (i < md.length) {
    // 围栏代码块（行首 0-3 个空格 + 至少 3 个反引号或波浪号），sticky 正则避免 O(N^2) slice
    if (lineStart) {
      FENCE_OPEN_RE.lastIndex = i;
      const fenceMatch = FENCE_OPEN_RE.exec(md);
      if (fenceMatch) {
        const fenceChar = fenceMatch[2]![0]!;
        const fenceLen = fenceMatch[2]!.length;
        const openNl = md.indexOf("\n", i);
        let j = openNl >= 0 ? openNl + 1 : md.length;
        const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*\\r?$`);
        while (j < md.length) {
          const nl = md.indexOf("\n", j);
          const lineEnd = nl >= 0 ? nl : md.length;
          if (closeRe.test(md.slice(j, lineEnd))) {
            j = nl >= 0 ? nl + 1 : md.length;
            break;
          }
          j = nl >= 0 ? nl + 1 : md.length;
        }
        out.push(md.slice(i, j));
        bracketIsImage.length = 0;
        i = j;
        lineStart = true;
        continue;
      }
    }

    const ch = md[i]!;
    // 转义字符原样保留（跳过下一字符）
    if (ch === "\\" && i + 1 < md.length) {
      const next = md[i + 1]!;
      out.push(md.slice(i, i + 2));
      i += 2;
      lineStart = next === "\n";
      continue;
    }
    // 行内代码：按等长反引号匹配，原样保留；不断开外层的 `[label](dest)`
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < md.length && md[tickEnd] === "`") tickEnd++;
      const closeEnd = findClosingBackticks(md, tickEnd, tickEnd - i);
      if (closeEnd >= 0) {
        out.push(md.slice(i, closeEnd));
        i = closeEnd;
        lineStart = false;
        continue;
      }
      out.push(md.slice(i, tickEnd));
      i = tickEnd;
      lineStart = false;
      continue;
    }

    if (ch === "[") {
      bracketIsImage.push(i > 0 && md[i - 1] === "!" && !(i > 1 && md[i - 2] === "\\"));
      out.push(ch);
      i++;
      lineStart = false;
      continue;
    }

    if (ch === "]" && md[i + 1] === "(") {
      const isImage = bracketIsImage.pop() ?? false;
      const destStart = i + 2;
      if (!isImage) {
        const limit = Math.min(md.length, destStart + 2048);
        let k = destStart;
        let parenDepth = 0;
        let inQuote: '"' | "'" | null = null;
        while (k < limit && md[k] !== "\n") {
          const c = md[k]!;
          if (c === "\\" && k + 1 < limit) {
            k += 2;
            continue;
          }
          if (inQuote !== null) {
            if (c === inQuote) inQuote = null;
            k++;
            continue;
          }
          if (
            (c === '"' || c === "'") &&
            k > destStart &&
            (md[k - 1] === " " || md[k - 1] === "\t")
          ) {
            inQuote = c;
            k++;
            continue;
          }
          if (c === "(") {
            parenDepth += 1;
          } else if (c === ")") {
            if (parenDepth === 0) break;
            parenDepth -= 1;
          }
          k++;
        }
        if (k < md.length && md[k] === ")" && parenDepth === 0 && inQuote === null) {
          const rawDest = md.slice(destStart, k);
          const wrapped = maybeWrapLocalLinkDest(rawDest);
          if (wrapped !== rawDest) {
            out.push("](", wrapped, ")");
            i = k + 1;
            lineStart = false;
            continue;
          }
        }
      }
      out.push("](");
      i = destStart;
      lineStart = false;
      continue;
    }

    if (ch === "]") {
      bracketIsImage.pop();
    }

    out.push(ch);
    lineStart = ch === "\n";
    i++;
  }

  return out.join("");
};

/** URL 路径段是不是 `.` / `..`（含 `%2e` 写法）——浏览器解析 URL 时会把它们折叠掉 */
const isDotSegment = (seg: string): boolean => /^(\.|%2e){1,2}$/i.test(seg);

/**
 * 渲染层原样放行的站内路径白名单（R12-01）——只有两类：
 *  - `/api/local-image?…`：本模块自己产出的图片通道（服务端另有 UNC / 扩展名 / 大小守卫）；
 *  - `/api/tasks/<id>/uploads/<文件>`：任务上传目录里的图。
 * 以前是 `^/(api|uploads|_next)/` 整段放行：AI / 答疑卡里一行 `![](/api/repo-branches?path=//attacker/…)`
 * 就会被渲染成同源 GET——渲染即触发、无需点击，而 `<img>` 不带 Origin，中间件的 Origin 校验看不见。
 * 其余 `/api/*`（含 `/uploads/`、`/_next/`，它们本来也没有对应的图片路由）一律不再放行，按本地路径走 local-image 通道。
 *
 * uploads 那一类必须是「恰好一个文件名段」且没有 `.` / `..` 段：`/api/tasks/x/uploads/../../repo-branches`
 * 会被浏览器归一成 `/api/repo-branches`，白名单前缀就成了跳板。
 */
const isTrustedSiteImagePath = (url: string): boolean => {
  if (url.startsWith("/api/local-image?")) return true;
  const m = /^\/api\/tasks\/([^/?#\\]+)\/uploads\/([^/?#\\]+)(?:[?#].*)?$/.exec(url);
  return m !== null && !isDotSegment(m[1]) && !isDotSegment(m[2]);
};

/**
 * 回环主机（loopback）绝对 URL → 站内路径（Q4-04，与 R12-01 同口径收口）。
 *
 * `![](http://127.0.0.1:8876/api/repo-branches?path=…)` 在 Electron 页面里是 same-origin，渲染即发同源 GET
 * （R12-01 只收了相对形态 `/api/…`）。用 `new URL().hostname` 判回环——WHATWG 会把 `127.1` /
 * `2130706433` / `0x7f.1` 规范化成 `127.0.0.1`，字符串匹配会漏。命中回环 **且** 路径以 `/api/` / `/_next/` 起头
 * 才返回「路径 + 查询 + 片段」（交给与相对形态完全相同的后续逻辑：白名单放行或当本地路径走 local-image 通道）；
 * 其余（外网图、别的本机服务的普通图 `http://localhost:3000/a.png`）返回 null、按原样处理。
 */
export const loopbackSiteRelativeUrl = (url: string): string | null => {
  if (!/^https?:/i.test(url.trim())) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const isLoopback =
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "localhost" ||
    host.endsWith(".localhost");
  if (!isLoopback) return null;
  if (!/^\/(?:api|_next)\//.test(u.pathname)) return null;
  return `${u.pathname}${u.search}${u.hash}`;
};

/**
 * file:// URL 的路径部分按 URL 规则百分号解码（`file:///Users/me/a%20b.png` → `/Users/me/a b.png`）。
 * 标准 file URL（含 markdown 解析后的 normalizeUri 产物）里空格 / 中文都是编码态，
 * 不解码就原样进 /api/local-image（服务端只解一层 query 编码），读的是不存在的 `a%20b.png` → 404。
 * 只对 file:// 形态解码：裸本地路径里的 `%` 是文件名本身的字符，不能动。
 * 兜底：非法 % 序列（`100%.png`）/ 解出 NUL 时原样返回、不抛错。
 */
const decodeFileUrlLocalPath = (url: string, localPath: string): string => {
  if (!/^file:\/\//i.test(url)) return localPath;
  try {
    const decoded = decodeURIComponent(localPath);
    return decoded.includes("\0") ? localPath : decoded;
  } catch {
    return localPath;
  }
};

export const toLoadableImageSrc = (url: string): string => {
  // 回环主机的同源 API 绝对 URL：先折回站内路径，再走下面与相对形态一样的口径（Q4-04）
  const siteRelative = loopbackSiteRelativeUrl(url);
  if (siteRelative !== null) return toLoadableImageSrc(siteRelative);
  // `file:///C:/x` 去掉 `file://` 与盘符前多出的 `/`（R12-04）；其余照旧只剥 `file://`
  const stripped = decodeFileUrlLocalPath(url, fileUrlToLocalPath(url));
  const isLocalAbs = isLocalAbsolutePath(stripped);
  // http(s) / data: / blob: / 相对路径（uploads 通道等）原样；本地绝对路径转通道。
  // `/api/...` `/uploads/...` 也以 / 开头——用已知站内前缀放行
  if (/^(https?:|data:|blob:)/.test(url)) return url;
  // UNC 形态（`//host/share/a.png`、`\\host\share\a.png`、`file:////host/share/a.png`）：
  // 既不能改写成 /api/local-image（Windows 上服务端 realpath 会发起 SMB 连接、带 NTLM 凭据，渲染即触发），
  // 也不能原样放行（浏览器会把 `//host/…` / `\\host\…` 当 scheme-relative 去打 http://host/…）。
  // 返回空串：MarkdownImage 对空 src 直接不渲染；改写前拒绝、与平台无关（V10-01）
  if (isUncLikePath(url)) return "";
  // 解码后才暴露的 UNC（`file:///%2F%2Fhost/…`）同样拒绝：编码不能绕过上面对原始 url 的判定
  if (stripped !== url && isUncLikePath(stripped)) return "";
  if (!isLocalAbs) return url;
  // 站内白名单只认原始 url（不是剥过 file:// 的 stripped）：`file:///api/…` 不能借站内前缀的名义放行
  if (isTrustedSiteImagePath(url)) return url;
  return `/api/local-image?path=${encodeURIComponent(stripped)}`;
};
