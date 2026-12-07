/**
 * 内置浏览器的设置读取（server 侧）。
 *
 * 存储沿用现有设置的做法：config.json 顶层布尔键。**浏览器开关出厂全开**（2026-11-27 用户拍板：用户还少，能力先全放开）：
 * 缺省 / 坏值 / 新装都是开，只有显式 false 才关（口径同「收紧」型的本机证书 / 网络正文）；用户在设置页关掉写进盘的 false 照常生效。
 * evaluate 能在页面里跑任意 JS、录输入值会把用户键入内容交给 AI、读写登录态能看 Cookie 明文，这类风险靠设置页里的开关兜底（随时能关），不再靠默认关。
 * 电脑操作（desktop.v1）两个开关不在此列，仍是「放开」型：只认显式 true，默认关。
 *
 * 为什么要一份同步缓存：工具注册（`getBrowserTools`）发生在 `buildSdkCustomTools` / pi `buildCustomTools`
 * 这类同步函数里，不能 await 读盘。缓存由三处刷新：bridge 启动 / 握手成功时主动读一次、
 * settings-fs 每次写盘后的回调（见 {@link watchBrowserSettings}）、以及 {@link refreshBrowserSettings}。
 * 缓存挂 globalThis：Next 多 bundle / HMR 下共享同一份。
 *
 * 只依赖 settings-fs（轻量，instrumentation 里本来就在动态加载它），不要在这里引会话 / SDK 模块。
 */

import {
  BROWSER_TAB_SAVER_DEFAULT,
  normalizeBrowserKeepAlive,
  normalizeBrowserTabSaver,
  type BrowserTabSaverMode,
} from "../../browser-tab-saver";
import { onSettingsWritten, readSettingsFile, settingsReadReasonKind } from "../settings-fs";
import type { BrowserConfig } from "./types";

// 闲置标签页回收的档位 / 保活清单规整放在渲染端也要用的纯函数模块里；bridge.ts 只依赖本文件，所以在这里转出
export { normalizeBrowserKeepAlive, normalizeBrowserTabSaver };

/** config.json 里的键名（FeAiFlowSettings 同名字段） */
export const BROWSER_EVALUATE_SETTING_KEY = "browserEvaluateEnabled";
export const BROWSER_RECORD_INPUT_SETTING_KEY = "browserRecordInputValues";
export const BROWSER_TAB_SAVER_SETTING_KEY = "browserTabSaver";
export const BROWSER_TAB_SAVER_KEEP_ALIVE_SETTING_KEY = "browserTabSaverKeepAlive";

/**
 * 增强包 E2（契约 §15）新增的 6 项（2026-11-27 起全部缺省开、只认显式 false 才关）：
 *  - storageAccess（A1）/ pagePermissions（A8）/ advancedTools（高级调试工具组：整组工具说明常驻 prompt 约 6.4k 字符，开着就每个会话都挂）：此前是「放开」型（默认关）
 *  - trustLoopbackCerts（A4）/ networkBodyRead（A7）：一直是默认开
 *  - maxTabs（C6）：5–60 的整数，缺省 / 坏值 20
 */
export const BROWSER_MAX_TABS_DEFAULT = 20;
export const BROWSER_MAX_TABS_MIN = 5;
export const BROWSER_MAX_TABS_MAX = 60;

/**
 * 电脑操作（desktop.v1）的两个开关，仍是「放开」型：只认显式 true，缺省 / 坏值 / 读盘失败一律关（不在「浏览器全开」之列）。
 * 借浏览器这份设置缓存与 config 推送链路，不另起一套（握手重推、设置变化重推都现成）。
 * 键名与渲染端 `FeAiFlowSettings` 同名字段一致（设置页「电脑操作」卡片写它们）。
 */
export const DESKTOP_ENABLED_SETTING_KEY = "computerUse";
export const DESKTOP_LOCKED_ACCESS_SETTING_KEY = "computerUseLockedAccess";

export interface BrowserSettings {
  evaluateEnabled: boolean;
  recordInputValues: boolean;
  storageAccess: boolean;
  pagePermissions: boolean;
  trustLoopbackCerts: boolean;
  networkBodyRead: boolean;
  advancedTools: boolean;
  maxTabs: number;
  /**
   * 闲置标签页回收档位（off / balanced / aggressive）。这是内存优化、不是权限：缺省 / 坏值 = balanced（出厂默认开）；
   * 但读盘失败且本进程没读成功过时按 off（见 BROWSER_SETTINGS_FAIL_CLOSED：回收会丢页面里没保存的状态，读不到设置时不做有损操作）。
   */
  tabSaver: BrowserTabSaverMode;
  /** 「始终保持活动」的站点（规整后的主机名 / host:port 清单）：命中的标签永不回收；缺省空 */
  tabSaverKeepAlive: readonly string[];
  /** 电脑操作总开关 */
  desktopEnabled: boolean;
  /** 电脑操作：锁屏时也能用（自动解锁 + 遮罩 + 重新锁屏） */
  desktopLockedAccess: boolean;
}

export const BROWSER_SETTINGS_DEFAULTS: Readonly<BrowserSettings> = {
  evaluateEnabled: true,
  recordInputValues: true,
  storageAccess: true,
  pagePermissions: true,
  trustLoopbackCerts: true,
  networkBodyRead: true,
  advancedTools: true,
  maxTabs: BROWSER_MAX_TABS_DEFAULT,
  tabSaver: BROWSER_TAB_SAVER_DEFAULT,
  tabSaverKeepAlive: [],
  desktopEnabled: false,
  desktopLockedAccess: false,
};

/**
 * 读盘出错、而且本进程还没读成功过时用的保守值：5 个「放开型」开关（页面脚本 / 记录输入 / 登录态 / 页面权限 / 高级调试）按「关」，
 * 其余仍用出厂默认。为什么：出厂全开之后，「读不到 config.json」不能再悄悄等于「用户没关过」——
 * 用户可能正是把其中几项关了、文件却暂时读不出来（坏 JSON / 杀软占句柄）；这时按全开就把他关掉的能力放回去了。
 * 电脑操作两项本来就是 fail-closed（只认显式 true），这里让两类开关在「读盘失败」这条路径上方向一致。
 * 闲置标签回收也按「关」：它是有损操作（回收后重新加载会丢页面里没保存的状态），读不到设置时可能用户正好关过它，宁可不回收。
 * 只有文件确实不存在（`missing`，全新安装）才用出厂全开。
 */
export const BROWSER_SETTINGS_FAIL_CLOSED: Readonly<BrowserSettings> = {
  ...BROWSER_SETTINGS_DEFAULTS,
  evaluateEnabled: false,
  recordInputValues: false,
  storageAccess: false,
  pagePermissions: false,
  advancedTools: false,
  tabSaver: "off",
};

export const normalizeBrowserMaxTabs = (v: unknown): number =>
  typeof v === "number" && Number.isInteger(v) && v >= BROWSER_MAX_TABS_MIN && v <= BROWSER_MAX_TABS_MAX
    ? v
    : BROWSER_MAX_TABS_DEFAULT;

/** 从一份原始 settings 里抽出浏览器相关项：浏览器开关缺省开、只认显式 false 才关；电脑操作两项只认显式 true */
export const parseBrowserSettings = (
  raw: Record<string, unknown> | null | undefined,
): BrowserSettings => ({
  evaluateEnabled: raw?.[BROWSER_EVALUATE_SETTING_KEY] !== false,
  recordInputValues: raw?.[BROWSER_RECORD_INPUT_SETTING_KEY] !== false,
  storageAccess: raw?.browserStorageAccess !== false,
  pagePermissions: raw?.browserPagePermissions !== false,
  trustLoopbackCerts: raw?.browserTrustLoopbackCerts !== false,
  networkBodyRead: raw?.browserNetworkBodyRead !== false,
  advancedTools: raw?.browserAdvancedTools !== false,
  maxTabs: normalizeBrowserMaxTabs(raw?.browserMaxTabs),
  tabSaver: normalizeBrowserTabSaver(raw?.[BROWSER_TAB_SAVER_SETTING_KEY]),
  tabSaverKeepAlive: normalizeBrowserKeepAlive(raw?.[BROWSER_TAB_SAVER_KEEP_ALIVE_SETTING_KEY]),
  desktopEnabled: raw?.[DESKTOP_ENABLED_SETTING_KEY] === true,
  desktopLockedAccess: raw?.[DESKTOP_LOCKED_ACCESS_SETTING_KEY] === true,
});

const CACHE_KEY = "__flowshipBrowserSettingsV1__";
const WATCH_KEY = "__flowshipBrowserSettingsWatchV1__";

interface Holder {
  value: BrowserSettings;
  listeners: Set<(s: BrowserSettings) => void>;
  /** 是否已经拿到过「确定的」设置（读盘 ok / missing、或写盘后回调）。没拿到过时读盘出错 → 放开型开关按关（见 BROWSER_SETTINGS_FAIL_CLOSED） */
  loaded: boolean;
}

const holder = (): Holder => {
  const g = globalThis as unknown as Record<string, Holder | undefined>;
  if (!g[CACHE_KEY]) {
    g[CACHE_KEY] = { value: { ...BROWSER_SETTINGS_DEFAULTS }, listeners: new Set(), loaded: false };
  }
  return g[CACHE_KEY]!;
};

/** 逐项比较：数组（保活清单）按内容比，其余按值——否则每次重新解析出的新数组都被当成「变了」 */
const sameValue = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;

const same = (a: BrowserSettings, b: BrowserSettings): boolean =>
  (Object.keys(BROWSER_SETTINGS_DEFAULTS) as (keyof BrowserSettings)[]).every((k) => sameValue(a[k], b[k]));

const apply = (next: BrowserSettings): void => {
  const h = holder();
  if (same(h.value, next)) return;
  h.value = next;
  for (const cb of [...h.listeners]) {
    try {
      cb({ ...next });
    } catch (err) {
      console.warn("[browser] 设置变化回调出错：", err instanceof Error ? err.message : err);
    }
  }
};

/** 同步读缓存（工具注册 / 工具 handler 用）。还没读过盘时是出厂默认值（浏览器开关全开、电脑操作关）。 */
export const getBrowserSettingsSync = (): BrowserSettings => ({ ...holder().value });

/**
 * 读盘刷新缓存。
 * - 文件不存在 = 没配过，按出厂默认（全开）；
 * - 读不到（文件坏 / 读盘出错）：已经读成功过 → 保持**原缓存**不变，不因一次读失败改掉已知值；
 *   **从没读成功过**（进程刚起、config.json 又恰好读不出来）→ 5 个放开型开关按「关」（BROWSER_SETTINGS_FAIL_CLOSED）并 warn 一行，
 *   下一次读到（握手重读 / 设置保存）再按设置来——读不到不能等于「没关过」。
 */
export const refreshBrowserSettings = async (): Promise<BrowserSettings> => {
  const h = holder();
  const failClosedIfNeverLoaded = (why: string): void => {
    if (h.loaded) return;
    console.warn(
      `[browser] 设置读不出来（${why}），本进程还没读成功过：页面脚本 / 记录输入 / 登录态 / 页面权限 / 高级调试暂按「关」，读到设置后再按设置来`,
    );
    apply({ ...BROWSER_SETTINGS_FAIL_CLOSED });
  };
  try {
    const result = await readSettingsFile();
    if (result.status === "ok") {
      h.loaded = true;
      apply(parseBrowserSettings(result.settings));
    } else if (result.status === "missing") {
      h.loaded = true;
      apply({ ...BROWSER_SETTINGS_DEFAULTS });
    } else {
      // reason 里有 message（带用户目录绝对路径）：只留类别
      failClosedIfNeverLoaded(settingsReadReasonKind(result.reason));
    }
  } catch (err) {
    console.warn("[browser] 读取浏览器设置失败：", err instanceof Error ? err.message : err);
    failClosedIfNeverLoaded("读取异常");
  }
  return getBrowserSettingsSync();
};

/** 订阅设置变化（只在值真的变了才回调）；返回取消函数 */
export const onBrowserSettingsChange = (cb: (s: BrowserSettings) => void): (() => void) => {
  const h = holder();
  h.listeners.add(cb);
  return () => {
    h.listeners.delete(cb);
  };
};

/**
 * 挂到 settings-fs 的「写盘后」回调上（幂等：重复调用只挂一次）。
 * 设置页保存后立刻更新缓存并通知订阅者，bridge 据此把新的 config 推给主进程。
 */
export const watchBrowserSettings = (): void => {
  const g = globalThis as unknown as Record<string, boolean | undefined>;
  if (g[WATCH_KEY]) return;
  g[WATCH_KEY] = true;
  onSettingsWritten((settings) => {
    // 刚落盘的内容就是确定的设置：此后某次读盘失败应当保持它、而不是退回保守值
    holder().loaded = true;
    apply(parseBrowserSettings(settings));
  });
};

/** 缓存 → 协议里的 config 载荷 */
export const toBrowserConfig = (s: BrowserSettings = getBrowserSettingsSync()): BrowserConfig => ({
  recordInputValues: s.recordInputValues,
  evaluateEnabled: s.evaluateEnabled,
  storageAccess: s.storageAccess,
  pagePermissions: s.pagePermissions,
  trustLoopbackCerts: s.trustLoopbackCerts,
  networkBodyRead: s.networkBodyRead,
  maxTabs: s.maxTabs,
  tabSaver: s.tabSaver,
  tabSaverKeepAlive: [...s.tabSaverKeepAlive],
  desktopEnabled: s.desktopEnabled === true,
  desktopLockedAccess: s.desktopLockedAccess === true,
});

/** 单测复位 */
export const __resetBrowserSettingsForTest = (value?: Partial<BrowserSettings>): void => {
  const h = holder();
  h.value = { ...BROWSER_SETTINGS_DEFAULTS, ...(value ?? {}) };
  h.listeners.clear();
  // 传了具体值 = 模拟「已经读到过这份设置」；不传 = 模拟刚启动、还没读过盘（冷启动）
  h.loaded = value !== undefined;
};
