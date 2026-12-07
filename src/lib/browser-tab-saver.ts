/**
 * 内置浏览器「闲置标签页回收」的设置规整（渲染端 / server 共用的纯函数，不依赖任何运行环境）。
 *
 * 功能本身在主进程（electron-app/browser/tab-lifecycle.mjs 的策略 + tab.mjs / session.mjs 的回收与唤醒）：
 * 后台标签闲置一段时间后，结束它的渲染进程释放内存（类似 Chrome 的「内存节省程序」），下次被用到时自动 reload 复活。
 * 这里只管**设置**：档位枚举、「始终保持活动」站点清单的规整。
 *
 * 主进程里有一份同口径的 JS 实现（`normalizeTabSaverMode` / `normalizeKeepAlive`，.mjs 不能 import 本 TS 文件），
 * `tests/browser-tab-saver-settings.test.ts` 用同一张用例表钉住两边结果一致，档位的闲置分钟数也在那里与主进程的档位表对账——
 * 改策略忘了改这里的文案数字、或两边规整规则漂移，测试会红。
 */

/** 档位：off = 不回收；balanced = 标准（出厂默认）；aggressive = 积极 */
export const BROWSER_TAB_SAVER_MODES = ["off", "balanced", "aggressive"] as const;
export type BrowserTabSaverMode = (typeof BROWSER_TAB_SAVER_MODES)[number];
export const BROWSER_TAB_SAVER_DEFAULT: BrowserTabSaverMode = "balanced";

/** 各档「后台标签闲置多少分钟回收」（设置页文案用；与主进程档位表对账见头注释） */
export const BROWSER_TAB_SAVER_IDLE_MINUTES = { balanced: 15, aggressive: 5 } as const;

/** 设置页下拉里每档的名字 */
export const BROWSER_TAB_SAVER_LABEL: Readonly<Record<BrowserTabSaverMode, string>> = {
  off: "关闭",
  balanced: `标准（闲置 ${BROWSER_TAB_SAVER_IDLE_MINUTES.balanced} 分钟）`,
  aggressive: `积极（闲置 ${BROWSER_TAB_SAVER_IDLE_MINUTES.aggressive} 分钟）`,
};

/** 档位只认枚举，缺省 / 坏值回出厂默认 */
export const normalizeBrowserTabSaver = (v: unknown): BrowserTabSaverMode =>
  (BROWSER_TAB_SAVER_MODES as readonly unknown[]).includes(v) ? (v as BrowserTabSaverMode) : BROWSER_TAB_SAVER_DEFAULT;

// ── 「始终保持活动」站点清单 ──

export const BROWSER_KEEP_ALIVE_MAX_ITEMS = 50;
export const BROWSER_KEEP_ALIVE_MAX_LEN = 253;

const HOST_RE = /^\.?(?:[a-z0-9_-]+\.)*[a-z0-9_-]+$/;
const IPV6_RE = /^\[[0-9a-f:.]+\]$/;

/**
 * 把一项用户输入规整成 `host` / `host:port` / `.host`（前导点 = 只匹配这个主机本身、不含子域）；不合法返回 null。
 * 容忍用户直接粘网址：去协议 / 路径 / 查询 / userinfo，`*.example.com` 当 `example.com`（含子域），转小写，去末尾的点。
 */
const normalizeKeepAliveItem = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0] ?? "";
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("*.")) s = s.slice(2);
  let port = "";
  const m = s.match(/^(.*?):(\d{1,5})$/);
  if (m && !(m[1] ?? "").endsWith(":")) {
    s = m[1] ?? "";
    port = m[2] ?? "";
    const n = Number(port);
    if (!(n >= 1 && n <= 65535)) return null;
    port = String(n);
  }
  // 去末尾的点：手写循环而不是 /\.+$/——后者对「一长串点 + 一个别的字符」是 O(n²)（5 万个点约 5 秒，评审 r51），而这一步在长度检查之前
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 46) end -= 1;
  s = s.slice(0, end);
  if (!s || s.length > BROWSER_KEEP_ALIVE_MAX_LEN) return null;
  if (!HOST_RE.test(s) && !IPV6_RE.test(s)) return null;
  return port ? `${s}:${port}` : s;
};

export interface KeepAliveParse {
  /** 规整后的清单：去重保序、最多 {@link BROWSER_KEEP_ALIVE_MAX_ITEMS} 项 */
  list: string[];
  /** 没认出来被丢掉的项（原文，去掉首尾空白；非字符串项不列），设置页据此提示用户 */
  rejected: string[];
  /** 合法项超过上限，多出的被丢掉 */
  truncated: boolean;
}

/**
 * 解析「始终保持活动」清单：接受字符串数组，或一整段文本（逗号 / 分号 / 空白 / 换行分隔）。
 * 丢弃不合法项（记进 rejected）、去重保序、最多 50 项；其它类型的输入 = 空清单。
 */
export const parseBrowserKeepAlive = (v: unknown): KeepAliveParse => {
  const items: unknown[] = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,;，；]+/) : [];
  const list: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const raw of items) {
    const n = normalizeKeepAliveItem(raw);
    if (n === null) {
      if (typeof raw === "string" && raw.trim()) rejected.push(raw.trim());
      continue;
    }
    if (seen.has(n)) continue;
    if (list.length >= BROWSER_KEEP_ALIVE_MAX_ITEMS) {
      truncated = true;
      break;
    }
    seen.add(n);
    list.push(n);
  }
  return { list, rejected, truncated };
};

/** 规整成清单（只要结果；读盘 / 归一化设置时用） */
export const normalizeBrowserKeepAlive = (v: unknown): string[] => parseBrowserKeepAlive(v).list;

/** 清单 → 输入框里的文本（每行一个） */
export const formatBrowserKeepAlive = (list: readonly string[] | undefined): string => (list ?? []).join("\n");
