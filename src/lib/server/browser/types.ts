/**
 * 内置浏览器：server 侧用到的协议类型（对应 docs/BROWSER-AUTOMATION.md §4）。
 *
 * 纯类型 + 一个错误类，无其它运行时依赖——bridge.ts 会被 instrumentation 提前加载，
 * 这里不能拖进任何重模块。
 */

export type BrowserOp =
  | "navigate"
  | "nav_history"
  | "snapshot"
  | "screenshot"
  | "click"
  | "hover"
  | "type"
  | "press_key"
  | "select"
  | "scroll"
  | "drag"
  | "wait_for"
  | "tabs"
  | "console"
  | "network"
  | "evaluate"
  | "user_activity"
  | "ask_user_to_act"
  | "status"
  | "close_session"
  // 增强包 E1（契约 §14）
  | "mouse"
  | "fill_form"
  | "read"
  | "inspect"
  | "network_detail"
  | "save"
  | "upload"
  | "downloads"
  | "dialog"
  | "emulate"
  // 增强包 E2（契约 §15）
  | "permissions"
  | "storage"
  | "net_rules"
  | "net_export"
  | "perf"
  | "sources"
  | "debug"
  | "touch"
  | "record"
  | "clipboard"
  // 电脑操作（desktop.v1）：与内置浏览器共用同一条 IPC 通道，op 名带 desktop_ 前缀（见 {@link DesktopOp}）
  | DesktopOp;

/**
 * 电脑操作的 op（主进程 `electron-app/desktop/types.mjs` 的 DESKTOP_OPS，两边改动要同步；
 * tests/desktop-tools.test.ts 里有一条对账测试钉着）。
 * 只有握手时 capabilities 含 `desktop.v1` 才会用到（见 bridge.ts 的 `hasCapability`）。
 */
export type DesktopOp =
  | "desktop_status"
  | "desktop_screenshot"
  | "desktop_click"
  | "desktop_move"
  | "desktop_drag"
  | "desktop_scroll"
  | "desktop_type"
  | "desktop_key"
  | "desktop_apps"
  | "desktop_open_app"
  | "desktop_end_session";

export type BrowserErrorCode =
  | "NO_SESSION"
  | "USER_CONTROL"
  | "USER_TOOK_OVER"
  | "URL_BLOCKED"
  | "REF_STALE"
  | "REF_NOT_FOUND"
  | "NOT_INTERACTABLE"
  | "TIMEOUT"
  | "NAV_FAILED"
  | "TAB_NOT_FOUND"
  | "CANCELLED"
  | "DISABLED"
  | "BAD_ARGS"
  | "INTERNAL"
  // 增强包 E2（契约 §15）
  | "ACCESS_DISABLED"
  | "DENIED"
  | "UNSUPPORTED"
  // 电脑操作（desktop.v1）新增：缺系统权限 / 锁屏且锁屏可用没就绪 / 锁屏后台模式做不到（要走前台）/ 自动解锁失败 / 会话到时 / 被安全规则拦下
  | "NEED_PERMISSION"
  | "SCREEN_LOCKED"
  | "NEED_FOREGROUND"
  | "UNLOCK_FAILED"
  | "SESSION_EXPIRED"
  | "BLOCKED";

/** server 侧额外的本地错误码：通道不可用（没有壳 / 握手失败 / 断线） */
export type BrowserBridgeErrorCode = BrowserErrorCode | "UNAVAILABLE";

export class BrowserBridgeError extends Error {
  readonly code: BrowserBridgeErrorCode;
  /**
   * 这条错误是不是 bridge **自己**生成的（取消 / 超时 / 通道不可用 / 发送失败：文案是我们写的，不含页面可控文字）。
   * 只有 bridge.ts 里本地构造的错误显式传 `{ local: true }`；来自主进程 `res` 的错误（message 里可能带遮挡物文字 /
   * option 文字 / 导航失败描述）与任何没标记的都是 false——fail-closed：拿不准来源就当页面内容包裹（R2-02）。
   */
  readonly local: boolean;
  constructor(code: BrowserBridgeErrorCode, message: string, opts: { local?: boolean } = {}) {
    super(message);
    this.name = "BrowserBridgeError";
    this.code = code;
    this.local = opts.local === true;
  }
}

export interface BrowserTabInfo {
  id: string;
  url: string;
  title: string;
  favicon?: string | null;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  isActive?: boolean;
  /** 设备 / 环境模拟的摘要（V3），没有模拟时缺省或 null */
  emulation?: string | null;
  /** 无痕标签（契约 §15 A6）：内存 partition，关闭即销毁 */
  incognito?: boolean;
  /**
   * 闲置回收：这个标签的渲染进程已被回收以省内存（只在为真时带）。URL / 标题还在；下次 AI 操作它或用户点开它时会自动重新加载，
   * 页面里没保存的状态（元素 ref、展开的菜单、输入中的内容）届时已重置。
   */
  discarded?: boolean;
}

export interface BrowserActivityEntry {
  id: number;
  ts: number;
  actor: "user" | "ai" | "system";
  kind: string;
  tabId?: string;
  url?: string;
  /** 一行中文、已压缩已脱敏；里面可能带页面文字，一律当不可信内容处理 */
  summary: string;
  target?: { role?: string; name?: string; ref?: string };
  count?: number;
}

export interface BrowserStatusResult {
  exists: boolean;
  controller?: "idle" | "ai" | "user";
  activeTabId?: string | null;
  url?: string | null;
  title?: string | null;
  pendingCount?: number;
}

export interface BrowserUserActivityResult {
  entries?: BrowserActivityEntry[];
  pendingCount?: number;
  controller?: "idle" | "ai" | "user";
}

/** server → main 的 config 消息载荷（hello-ack 之后推一次，设置变化再推） */
/**
 * 增强包 E2 新增字段缺省 = 主进程侧的保守默认值（storageAccess / pagePermissions 关；trustLoopbackCerts / networkBodyRead 开；maxTabs 20）：
 * 只在握手后第一次 config 推送到达前、或老 server 没带这些字段时生效。产品出厂默认（浏览器开关全开）在 server 侧 settings.ts，
 * 由 toBrowserConfig 填满再推过来——主进程不替 server 放开能力。
 */
export interface BrowserConfig {
  recordInputValues: boolean;
  evaluateEnabled: boolean;
  /** 契约 §15 A1：true 才允许明文读写 cookie / storage（主进程侧二次校验，不只靠 server 工具注册） */
  storageAccess?: boolean;
  /** 契约 §15 A8：true 才允许 AI 授予 / 拒绝页面权限 */
  pagePermissions?: boolean;
  /** 契约 §15 A4：自动放行本机自签证书错误（默认 true） */
  trustLoopbackCerts?: boolean;
  /** 契约 §15 A7：允许读网络请求 / 响应体（默认 true） */
  networkBodyRead?: boolean;
  /** 契约 §15 C6：标签页上限（5–60，缺省 20） */
  maxTabs?: number;
  /**
   * 闲置标签页回收档位（off / balanced / aggressive）。缺省 = 不改主进程当前值（主进程出厂 balanced）；主进程再校验一遍枚举（坏值回 balanced）。
   * 这是内存优化、不是权限，所以不像放开型开关那样「没传 = 关」。
   */
  tabSaver?: "off" | "balanced" | "aggressive";
  /** 「始终保持活动」的站点（规整后的 host / host:port，含子域）：命中的标签永不回收。缺省 = 不改；主进程再规整一遍（去重 / 限 50 条 / 丢非法项） */
  tabSaverKeepAlive?: string[];
  /** 电脑操作总开关（设置 `computerUse`）：只认显式 true，缺省 = 关；主进程侧二次校验 */
  desktopEnabled?: boolean;
  /** 电脑操作「锁屏时也能用」（设置 `computerUseLockedAccess`）：只认显式 true，缺省 = 关 */
  desktopLockedAccess?: boolean;
}

export interface BrowserRequestOptions {
  /** 本地超时（毫秒），默认 60s */
  timeoutMs?: number;
  /** 取消信号（pi 有；Cursor 靠 bridge.cancel 在停止时主动拒绝） */
  signal?: AbortSignal;
}

export interface BrowserEventPayload {
  name: string;
  taskId: string;
  data: Record<string, unknown>;
}
