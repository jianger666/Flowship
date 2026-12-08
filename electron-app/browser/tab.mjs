/**
 * BrowserTab：一个 WebContentsView + 它的 CDP 会话（契约 §8 tab.mjs）。
 *
 * 职责：
 * - 建视图（sandbox / 无 preload / 独立 partition）、挂停车场、搬到主窗 / 搬回；
 * - 导航事件与 URL 策略（will-navigate / will-redirect / setWindowOpenHandler 一律过 checkUrl）；
 * - CDP：域启用、OOPIF 子会话自动挂接、页内脚本注入（隔离世界）、console / network 环形缓冲、JS 对话框处置；
 * - 输入锁（Input.setIgnoreInputEvents）与「AI 动作归因 flag」；
 * - 感知类能力：snapshot / screenshot / evaluate / 页面文字（wait_for 用）。
 *
 * 不做的事：控制权状态机、活动日志、多 tab 管理（都在 session.mjs）；点击 / 输入等动作（actions.mjs）。
 * 与 electron 的耦合只有「被注入进来的 WebContentsView 类 + 停车场窗口」，所以单测可以用假对象驱动大部分逻辑。
 */
import { captureAxFrames, collectSnapshotCandidates, formatAxSnapshot, visibilityKey } from "./ax-snapshot.mjs";
import {
  describeEmulation,
  fitBoundsToEmulation,
  fitScaleFor,
  fitViewportOf,
  mergeEmulation,
  sameViewFit,
  scaleInputParams,
  toCdpCommands,
  viewportMetricsCommand,
  withFitScale,
} from "./emulation.mjs";
import { assertBase64WithinCap, FULLPAGE_SHOT_HINT, FULLPAGE_SHOT_MAX_BYTES } from "./output-caps.mjs";
import {
  clampClipToViewport,
  drawAnnotations,
  legendLine,
  MIME_BY_FORMAT,
  pickAnnotations,
  readImageSize,
  SCREENSHOT_FORMATS,
  toPixelBoxes,
} from "./screenshot-kit.mjs";
import {
  createNetworkDetailStore,
  missedResourceEntries,
  NET_BODY_MAX,
  NET_DETAIL_MAX,
  redactUrlSecrets,
  RESOURCE_TIMING_EXPRESSION,
  stashHeaders,
} from "./net-detail.mjs";
import { collectClosedShadowText } from "./closed-shadow.mjs";
import { compactStackFrames } from "./sourcemap.mjs";
import { createStreamCollector, formatInitiator } from "./net-streams.mjs";
import { createDownloadInputGrant, isDownloadActivationInput } from "./download-policy.mjs";
import { isIncognitoPartition } from "./incognito.mjs";
import { isGestureInput, isSafePopupPrefs, POPUP_WEB_PREFERENCES } from "./popup-policy.mjs";
import { BrowserError } from "./server-channel.mjs";
import { checkUrl, isSafeFaviconUrl } from "./url-policy.mjs";
import { INPUT_TRACKER_QUERY_SOURCE, isReloadableUrl, PAGE_STATE_PROBE_SOURCE, parseInputTrackerRows, parsePageStateProbe } from "./tab-lifecycle.mjs";

// 停车场里的默认视口：AI 在用户没打开面板时看到的页面尺寸
export const PARKING_BOUNDS = Object.freeze({ x: 0, y: 0, width: 1280, height: 800 });
export const BROWSER_PARTITION = "persist:flowship-browser";
/**
 * `Target.setAutoAttach` 的入参（主会话与每个 OOPIF 子会话共用）。
 *
 * 只自动附加 iframe（跨站 iframe 要子会话才读得到树 / 点得中）：`filter` 按顺序首条命中生效，第一条放行 iframe，第二条 `{ exclude: true }`
 * 排除其余全部类型。**不能省略 filter**：省略时 worker / service worker / shared worker 都会被附加，而页面一旦创建 Web Worker
 * （baidu.com 首页就起 blob: Worker），Electron 42.4.0（Chromium 148）对这些会话的 `Target.detachFromTarget` 会让主进程 SIGSEGV 闪退
 * （2026-11-10 v1.9.46 事故；`tests/browser-tab-auto-attach.test.ts` 钉住这个形状）。
 * 以前附加了又立刻 detach 的做法就是触发点；现在从源头就不附加它们，也省掉了每个 worker 的一来一回。
 */
export const AUTO_ATTACH_PARAMS = Object.freeze({
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: Object.freeze([Object.freeze({ type: "iframe" }), Object.freeze({ exclude: true })]),
});
/**
 * 浏览器自己发起的导航（AI navigate / 用户地址栏 / 新建标签带 URL）之后，多久内出现的同 URL 下载仍算「我们发起的」
 * （R1-10：wc.loadURL 引出的下载 hasUserGesture 恒为 false）。这是下限；navigate 带的超时更长时取超时（R3-07 ①：
 * 「导出报表」类接口生成要 20 秒，will-download 到来时 15 秒的令牌已过期会被误拦），封顶 BROWSER_NAV_DOWNLOAD_MAX_MS。
 */
export const BROWSER_NAV_DOWNLOAD_MS = 15_000;
export const BROWSER_NAV_DOWNLOAD_MAX_MS = 60_000;
/** 用户在地址栏 / 新建标签里输入的导航：与 navigate 的默认超时同长 */
export const BROWSER_USER_NAV_DOWNLOAD_MS = 30_000;
/** {@link BrowserTab.evalInFrames} 每批并发发出的 `Runtime.evaluate` 数（框架很多的页面别一次性塞几十条 CDP） */
export const EVAL_IN_FRAMES_CONCURRENCY = 8;
/**
 * {@link BrowserTab.evalInFrames} 一次调用的总时限（毫秒）：分批串行发，每批最长 `timeoutMs`，框架很多又都卡死时 N / 8 批相加会远超调用方的预期
 * （第二十三轮 R23-5：100 个卡死的框架约 19 秒）。总时限到了就不再发后面的批次，没轮到的框架不出现在结果里——调用方把「存在却没回应」当作核对不出来处理。
 */
export const EVAL_IN_FRAMES_TOTAL_MS = 3000;
/**
 * {@link BrowserTab.ensureCdp} 队列外自愈的最多轮数（第二十五轮 N-2）：单飞要等整个 `#attachDebugger`（含主 frame 同步 / 输入锁 / 模拟重放，可能长达几十秒）才结束，
 * 这期间页面可能再崩一次（`render-process-gone` 只置 `cdpReady = false`）——醒来的调用方不重判就放行，后面的命令会白等 `CDP_TIMEOUT_MS`（20 秒）。
 * 所以醒来后再判一次、仍没就绪就再来一轮；但不无限追着反复崩溃的页面跑，2 轮之后放行、由调用方的命令自己报错（放行前再判一次：tab 已关 → 抛 TAB_NOT_FOUND，仍没就绪 → 写一行日志，第二十六轮 T-5）。
 */
export const CDP_HEAL_MAX_ROUNDS = 2;

/** 去掉 #fragment 再比较（`getURLChain()[0]` 是否保留 fragment 取决于引擎，两边都去掉就不依赖它）；解析失败返回 null */
const urlNoHash = (u) => {
  try {
    const x = new URL(String(u));
    x.hash = "";
    return x.href;
  } catch {
    return null;
  }
};

const CDP_TIMEOUT_MS = 20_000;
/**
 * omit_background 截图收尾里「还原默认背景」那条命令的超时（第十一轮评审 P3-5）：它只是善后，页面卡死时本来也发不进去——
 * 按 CDP「同一会话的命令按序派发」的推断，超时只是我们不再等、命令在页面恢复后仍会按序执行（这是推断，没有在真页面卡死时实测，见 `#sendTransparent`），
 * 所以不必像截图本身那样等满 CDP_TIMEOUT_MS，免得卡死的页面多占一次 20 秒队列。
 */
const TRANSPARENT_RESTORE_TIMEOUT_MS = 5_000;
/**
 * 显示被扣住（有槽位、矩形却还是停车场尺寸）而又没有截图在飞时，隔这么久兜底重摆一次（只试一次；第十一轮评审 P3-2）。
 * 排它的有两个调用点：`#afterCapture`（截图刚结束、补摆失败）与 `#applyVisible` 的扣住分支（不在截图中：补摆失败时遮盖正开着、收尾没扣住，
 * 之后遮盖放开的 setVisible(true) 才第一次扣住；第十二轮评审 P3-5）。
 */
const HELD_SHOW_RETRY_MS = 300;
/** navigate 因认证 / 证书提示而延后超时之后，再给页面加载的宽限（E2·P1） */
const NAV_AFTER_PROMPT_GRACE_MS = 15_000;
/** JS 对话框最长挂起时间（契约 §14.1）：期间 AI 用 browser_dialog、用户点面板按钮处理；超时按旧策略兜底，页面不能无限卡死 */
export const DIALOG_HOLD_MS = 20_000;
const DIALOG_MESSAGE_MAX = 500;
const CONSOLE_RING_MAX = 500;
const NETWORK_RING_MAX = 500;
const CONSOLE_TEXT_MAX = 1500;
const URL_LOG_MAX = 400;
const MAX_FULLPAGE_CSS_HEIGHT = 12_000; // Chrome 单张纹理上限附近，再高截图会失败

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 定长环形缓冲：满了丢最旧、记丢弃数（console / network 两个 op 的 `dropped` 字段） */
export const createRing = (max) => {
  let items = [];
  let dropped = 0;
  return {
    push(item) {
      items.push(item);
      if (items.length > max) {
        items.shift();
        dropped += 1;
      }
    },
    list: () => items.slice(),
    get dropped() {
      return dropped;
    },
    size: () => items.length,
    clear() {
      items = [];
      dropped = 0;
    },
  };
};

const withTimeout = (promise, ms, label) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new BrowserError("TIMEOUT", `浏览器内部命令超时（${label}，${ms}ms）`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

const clipText = (s, n) => (typeof s === "string" && s.length > n ? `${s.slice(0, n)}…` : String(s ?? ""));

/**
 * URL 只留 origin + pathname（query / hash 可能带 token）；解析不了就截断原串。导出给测试直接喂真实输出（R4 复审 R3-09）。
 * 几类特殊形态（旧版把 origin 与 pathname 硬拼，得到 `about://blank` / `https://a.comhttps://a.com/x` 这种串，下游按 URL 解析会得到错的主机）：
 *  · `data:` / `javascript:` / `vbscript:`：pathname 就是载荷本身，只留协议；
 *  · `blob:`：pathname 是内层 URL，只留 `blob:` + 内层 origin；
 *  · `about:`：`about:blank` 原样（没有主机）。
 */
export const safeOriginPath = (url) => {
  try {
    const u = new URL(String(url));
    if (u.protocol === "data:" || u.protocol === "javascript:" || u.protocol === "vbscript:") return u.protocol;
    if (u.protocol === "blob:") return `blob:${u.origin === "null" ? "" : u.origin}`.slice(0, 400);
    if (u.protocol === "about:") return `about:${u.pathname}`.slice(0, 100);
    return `${u.origin === "null" ? `${u.protocol}//` : u.origin}${u.pathname}`.slice(0, 400);
  } catch {
    return String(url ?? "").slice(0, 200);
  }
};

/** 只取主机（含端口），写日志用：路径 / 查询里常带 token；解析不了写「（未知）」 */
const hostOnly = (url) => {
  try {
    return new URL(String(url)).host || "（未知）";
  } catch {
    return "（未知）";
  }
};

/** RemoteObject → 一段给人 / AI 看的文字（console 实参格式化用） */
const remoteObjectText = (o) => {
  if (!o || typeof o !== "object") return "";
  if (o.value !== undefined) return typeof o.value === "string" ? o.value : JSON.stringify(o.value);
  if (o.unserializableValue !== undefined) return String(o.unserializableValue);
  if (typeof o.description === "string") return o.description;
  return String(o.type ?? "");
};

/**
 * @typedef {object} TabHooks
 * @property {() => void} onChange 任何对外可见状态变化（标题 / URL / loading / favicon …）
 * @property {(info: { url: string, title: string }) => void} onLoaded 主 frame 加载完成
 * @property {(info: { url: string, disposition: string, openerTabId: string, byUser?: boolean }) => void} onNewTab 页面要开新窗口（已过 URL 策略）；byUser = 用户在右键菜单里点的，不是页面自己开的
 * @property {(info: { url: string, openerTabId: string }) => ({ adopt: (wc: any) => void, release: () => void } | null)} [onPopupRequest]
 *   E2·A2：页面 `window.open` 想保留 `window.opener`。session 判（会话活着 / opener 有真实手势 / 没超 tab 上限 / 没超限流）：
 *   通过 → 返回「预留票」{ adopt(wc)：把 Chromium 建好的弹窗 wc 收养成本会话的 tab；release()：没走到收养时还票 }；不通过 → null（调用方走老路径：deny + 新 tab，无 opener）。
 *   同步、不得抛错（抛了按 deny 处理）。缺省（老调用方 / 测试）= 不支持，一律老路径。
 * @property {(evt: object) => void} onRecorder 页内录制器事件（已补 tabId）
 * @property {(info: { url: string, reason: string, source: string }) => void} onBlocked 导航被 URL 策略拦下
 * @property {(info: { type: string, message: string, handled: string }) => void} onDialog JS 对话框已自动处置
 * @property {() => void} onNeedLockSync 导航后需要让 session 重新对本 tab 上锁 / 同步覆盖层
 * @property {() => void} [onAiInput] AI 即将经 withAiInput 向页面派发输入（R6-18：剪贴板观察窗口的「AI 触发动作」归因）；缺省 = 无人监听
 * @property {() => void} onCrashed 渲染进程崩溃
 * @property {(info?: { hostGone: boolean }) => void} [onGone] webContents 被页面 / 引擎自己销毁了（window.close()、渲染进程被回收），不是我们 destroy() 的：session 据此摘掉这个 tab。
 *   hostGone=true：宿主窗口已被销毁（app.exit() / 窗口被强关，wc 是被连带销毁的）——此时只能摘 tab，不能再新建任何原生对象
 */

/**
 * 算作「用户 / AI 的真实手势」的录制事件类型（R2-06）：session 据此决定页面发起的新窗口能不能抢占激活、下载能不能放行。
 * 这些类型的条目是录制器「在最近 1 秒内见过 trusted 的按下类输入（pointerdown / mousedown / keydown / touchstart）」之后才外发的
 * （R3-01：click 本身不再是手势来源，UA 转发 / 派发的 click 到不了这里；CDP 派发的 AI 输入同样产生真实的按下类事件）。
 * 不含 scroll / focus / input / select / submit：它们可以被脚本触发 UA 派发（focus() / requestSubmit() / execCommand …）。
 */
const GESTURE_EVENT_TYPES = new Set(["click", "dblclick", "contextmenu", "key"]);

/**
 * 录制器 binding 的令牌桶：页面里的脚本能随便调 binding，不限速的话一个死循环就能把主进程事件循环占满。
 * 按「会话 + 执行上下文（即 frame 的隔离世界）」分桶（R3-04）：一个敌对 frame 灌满自己的桶，不会把别的 frame / 主 frame 的真实事件挤掉。
 * 桶表有上限（{@link BINDING_MAX_BUCKETS}）：满了淘汰「最闲」的桶（补完令牌后最满的，并列取最早建的）——
 * 被敌对 frame 灌空的桶不会因为新桶出现就被淘汰成满桶（R4-03：旧版淘汰最早建的，33+ 个同源 iframe 轮流发事件能让每个桶复用前都被挤掉、永不限速）。
 * 另有 tab 级总桶 {@link BINDING_TOTAL_CAPACITY}：多个 frame 并发时总速率也有上界（旧版只有 32 × 20/s = 640/s）；
 * 单个 frame 最多每秒 20 条，要拖垮总桶得有 5 个以上的 frame 同时满速灌，所以单个敌对 frame 仍挤不掉别的 frame 的真实事件。
 * 取舍：总桶被多 frame 同时灌空期间，真实事件也会被丢（录制器只是辅助记录，主进程不被占满更要紧）。
 */
const BINDING_BUCKET_CAPACITY = 40;
const BINDING_REFILL_PER_SEC = 20;
const BINDING_MAX_BUCKETS = 32;
const BINDING_TOTAL_CAPACITY = 200;
const BINDING_TOTAL_REFILL_PER_SEC = 100;

// ── 回收 / 唤醒（Memory Saver，策略与实测依据见 tab-lifecycle.mjs）──
/** 回收前探测页面状态（填了一半的表单 / 滚动位置）的超时：页面卡住、被调试器暂停时探不出来 = 不回收 */
const DISCARD_PROBE_TIMEOUT_MS = 2500;
/** 杀渲染进程后等 `render-process-gone` 的看门狗：到点进程还活着 = 杀失败，撤销「已回收」标记 */
const DISCARD_WATCH_MS = 2000;
/** 唤醒时等页面加载结束的上限：reload 迟迟不结束（POST 结果页的重新提交确认等）→ 改走 loadURL 兜底；兜底也不结束就放行，由后续命令自己报错 */
const WAKE_LOAD_TIMEOUT_MS = 10_000;
/** 滚动位置恢复：内容还没长到目标高度（SPA 晚渲染）时，等这么久再试一次 */
const WAKE_SCROLL_RETRY_MS = 500;

export class BrowserTab {
  /** 挂起对话框的内部元数据：{ sessionId, timer }（pendingDialog 为 null 时为 null） */
  #dialogMeta = null;

  /**
   * 设备模拟的串行队列（R2-09）：`applyEmulation` 是「读 prev → 改 this.emulation → 逐条发 CDP → 失败回滚到 prev」，
   * AI 的 emulate 与用户 IPC 的 reset 并发时，A 失败后的 `this.emulation = prev` 会覆盖 B 已写入的 next，
   * 状态与页面实际错位。同一 tab 一次只跑一个，后来的排队。
   */
  #emulationChain = Promise.resolve();
  /** 最近一次浏览器自己发起的导航的 { url（去 hash）, at, nav, ttl }（见 consumeBrowserInitiatedDownload） */
  #browserNav = null;

  /** 最近一次真实手势（见 GESTURE_EVENT_TYPES）的时间戳；0 = 从未有过 */
  #lastGestureAt = 0;
  /**
   * E2·A2：最近一次「浏览器进程输入管线里的按下类输入」（`input-event`，见 popup-policy.isGestureInput）的时间戳；0 = 从未有过。
   * 与 #lastGestureAt 的区别：它是浏览器进程在把输入送进渲染进程前**同步**记的，不依赖页内录制器 / binding 的异步回传（不乱序），
   * 页面脚本也伪造不了——真实用户输入与 AI 的 CDP `Input.dispatch*` 都会经过这条管线，`dispatchEvent` / `el.click()` 不会。
   */
  #lastInputAt = 0;
  /**
   * 下载守卫用的「真实输入额度」（download-policy.createDownloadInputGrant）：与 #lastInputAt 同一条输入管线，但**独立计数、会被下载消费**——
   * 弹窗放行只看「最近有没有输入」（不消费），下载按「每次真实按下最多换一个下载」放行：点击后页面先请求几秒再触发下载，
   * 此时 hasUserGesture() 已过期（真机实测约 5 秒），靠它放行；跨文档导航清零。
   */
  #downloadGrant = createDownloadInputGrant({ now: () => this.now() });
  /**
   * 提交过的「真正的页面」数（did-navigate，about:blank 不算）。新建 tab 总会先有一次 about:blank 的提交（navCommitted 恒 ≥ 1），
   * 所以判断「这个 tab 加载过页面没有」不能看 navCommitted；下载响应不提交导航，window.open(下载URL) 开出的新标签会一直停在 about:blank。
   */
  #pagesCommitted = 0;
  /** R3-06：`moveToParking(null)`（应用在退出、没有停车场窗口）把 `parentWindow` 置空后，`destroyed` 里的 hostGone 判断会恒为假；留个标记，别让「宿主已走」因置空而丢失 */
  #hostLeft = false;
  /**
   * 占位 div 的矩形（DIP，渲染端汇报、已按宿主缩放换算）——只在视图挂在主窗口时有值，停车场里是 null。
   * 视图实际用的矩形 = 它按设备模拟收窄后的结果（见 emulation.mjs 的 fitBoundsToEmulation），
   * 所以必须记着原始槽位：模拟变化 / 重置时要用它重新摆视图，渲染端不会为此再汇报一次 bounds。
   */
  #slot = null;
  /** 视图占槽位的比例（0..1）；没被模拟收窄时为 null。遮盖占位图靠它摆到视图所在的位置（TabInfo.viewFit） */
  viewFit = null;
  /**
   * 缩放适配（契约 §14.4）：页面**已生效**的缩放比例（最近一次 `setDeviceMetricsOverride` 成功时的 scale；1 = 不缩放）。
   * 决定原生视图的大小（= floor(模拟尺寸 × 它)）——页面渲染成什么样，视图就收成什么样，两者不会错开。
   */
  #fitScale = 1;
  /**
   * 最近一次**发出**的 scale（发送时就更新，失败回滚）。AI 的输入坐标按它补偿：按 CDP「同一会话的命令按序派发」的推断
   * （没有在真页面卡死时实测，见 `#sendTransparent`），排在缩放命令之后发出的输入，落地时用的就是这个比例（等应答再切会让这段时间里的点击差 1/scale 倍）。
   */
  #inputScale = 1;
  /** 已有一个「按最新槽位重算缩放」的任务在模拟队列里等着：拖面板每帧都来一次 setBounds，合并成一个，永远只补最新的 */
  #refitQueued = false;
  /**
   * 有一条 `Page.captureScreenshot` 正占着模拟队列在 Chromium 里跑（互斥的原因见 `#captureExclusive`）。
   * 期间 `#applySlot` 不去动原生视图的矩形，只记下「有被推迟的摆放」，截图结束后按最新槽位补摆一次。
   */
  #capturing = false;
  /** 截图期间有一次 `#applySlot` 被推迟了：截图结束要补摆 */
  #slotDeferred = false;
  /**
   * 视图的原生矩形此刻还是 `#park` 摆的 PARKING_BOUNDS（1280×800）——还没被 `#applySlot` 换成槽位矩形。
   * 视图在这个状态下挂进主窗口、又赶上截图在飞（`#applySlot` 被推迟）时，此刻显示它会让一块 1280×800 的视图盖在主窗口左上角
   * 直到截图结束（第九轮评审 B1）：见 `#applyVisible`。
   */
  #atParkingBounds = true;
  /**
   * 截图在飞时被停进了停车场（面板关了 / 切走了标签页）：停车场矩形要等截完再摆。此刻改矩形，截完 Chromium 写回的是「开始时记下的旧尺寸」——
   * 真 Electron 实测（capture-emulation-race.cjs cx-09，第九轮评审 P3-4）：视图矩形是 1280×800、页面 innerWidth 却停在面板槽位的 1156，
   * 要等下次打开面板才恢复。停车场里没有槽位，补摆靠不上 `#applySlot`，由 `#afterCapture` 补。
   */
  #parkDeferred = false;
  /** 调用方最近一次想要的可见性（`moveToMain` 的 `visible` / `setVisible`）；`#showHeld` 期间据它在补摆完成后真正显示 */
  #wantVisible = true;
  /** 「显示」被扣住了：视图在主窗口里、矩形还是停车场尺寸（截图在飞，或收尾补摆失败了）——先藏着，摆成槽位矩形之后再按 `#wantVisible` 显示 */
  #showHeld = false;
  /**
   * 收尾补摆失败后兜底重摆的定时器（只排一个，见 `#scheduleHeldShowRetry`；销毁时清掉）。包了一层 `{ handle }`：
   * 「有没有排着」看这个对象在不在，**不看句柄本身的真假**——注入的假时钟（`setTimeoutFn`）可能返回 0 / undefined 之类的 falsy 句柄，
   * 直接判句柄会被它绕过、同一时刻排出多个（第十五轮评审 P3-4；真 `setTimeout` 返回 Timeout 对象，生产里不会触发）
   */
  #heldShowRetry = null;
  /**
   * 透明背景截图收尾「还原默认背景」没成功的 CDP 会话（null = 主会话，其余是子会话 id；第十三轮评审 P3-7）。
   * 页面还活着、还原却快速返回了 CDP 错误时，页面会一直留着透明默认背景，之后的普通 jpeg 截图可能是黑底；
   * 下一条截图的排他段开头补发一次 `{}`（`#restoreDirtyBackground`）。还原超时也记（超时的还原按「同一会话按序派发」的推断会在页面恢复后生效，补发是幂等的、
   * 多一道保险；推断没实测）；标签页已关（TAB_NOT_FOUND）没有对象，不记。
   */
  #bgDirty = new Set();
  /**
   * 队列外自愈（{@link ensureCdp}）在飞的那一次 `{ promise }`，没有则 null（第二十四轮 P3-2）。
   * 每个 op 前的 `ensureCdp()` 与权限闸的 `kickCdpHeal` 都会触发自愈；此前没有单飞——两路重叠时各自 `children.clear()` + `#attachDebugger`，
   * 同一个会话被初始化两遍（`#setupSession(null)` 并发、`Target.setAutoAttach` 重复、早钩子重复）。现在队列外的调用方共用同一次；
   * 队列内的调用方（`#applyEmulationNow`）不能等它——重放要占的模拟队列正被队列内调用方自己占着（等于等自己），所以队列内仍走自己的那一次。
   */
  #healFlight = null;
  /** 最近一次通知渲染端的缩放百分比（整数）；只有它变了才推状态（拖面板时不必每帧推） */
  #notifiedFitPct = 100;
  /** 杀渲染进程到 `render-process-gone` 到达之间的「落定」Promise（及其 resolve）：唤醒要等它——否则迟到的那一次 gone 会被当成刚复活的进程又没了 */
  #discardGone = null;
  #resolveDiscardGone = null;
  /**
   * 渲染进程已被我们主动回收（见 {@link discardNow}）：URL / 标题 / 历史都还在，只是没有渲染进程。
   * 下一次被使用（`ensureCdp` / `send` / 用户切到它）时由 {@link wake} 用 reload 复活。与 `crashed`（意外崩溃）是两回事：不通知 AI「页面进程崩溃」。
   */
  #discarded = false;
  /** 杀渲染进程的命令已发、`render-process-gone` 还没到：这一次 `render-process-gone` 不是崩溃 */
  #discarding = false;
  /** 看门狗定时器句柄（见 DISCARD_WATCH_MS） */
  #discardWatch = null;
  /** 唤醒单飞：在飞的那一次 Promise<boolean>，没有则 null；并发的 ensureCdp / send / 用户切换共用同一次 */
  #waking = null;
  /** 唤醒进行中：`did-finish-load` 不再写「页面加载完成」的活动日志（静默唤醒不该给 AI 一条莫名其妙的记录） */
  #reviving = false;
  /** 回收时探到的滚动位置 { x, y }：唤醒加载完成后恢复（reload 本身不会恢复，实测） */
  #savedScroll = null;

  /**
   * @param {{
   *   id: string,
   *   WebContentsView: new (opts: object) => any,
   *   parkingWindow: any,
   *   pageScripts: { PAGE_WORLD_NAME: string, RECORDER_BINDING: string, buildPageScript: (o?: { recordValues?: boolean }) => string },
   *   isAppUrl: (url: string) => boolean,
   *   hooks: TabHooks,
   *   nativeImage?: any,
   *   log?: (msg: string) => void,
   *   now?: () => number,
   *   recordValues?: boolean,
   *   partition?: string,
   *   setTimeoutFn?: typeof setTimeout,
   *   clearTimeoutFn?: typeof clearTimeout,
   * }} deps
   */
  constructor(deps) {
    this.id = deps.id;
    this.deps = deps;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
    this.hooks = deps.hooks;
    this.pageScripts = deps.pageScripts;
    this.recordValues = deps.recordValues === true;

    this.destroyed = false;
    this.crashed = false;
    /** 最近一次「被使用」的时间（创建 / AI 取用 / 切到前台 / 离开前台，见 {@link touch}）；回收看的闲置时长从它算起 */
    this.lastUsedAt = this.now();
    /** 主文档请求的方法（GET / POST…，`Network.requestWillBeSent` 里更新）：非 GET 的结果页 reload 会重新提交 / 卡在确认，唤醒时改走 loadURL */
    this.mainDocMethod = "GET";
    /** 页面里有没有媒体在播（`media-started-playing` / `media-paused`）；静音的纯画面视频 `isCurrentlyAudible()` 为假，靠它兜底 */
    this.mediaPlaying = false;
    /** 最后一次提交的导航 URL（tab 被页面销毁后 url getter 返回空串，日志用它） */
    this.lastUrl = "";
    /** 录制器 binding 令牌桶：key（会话:执行上下文）→ { tokens, at } */
    this.bindingBuckets = new Map();
    /** tab 级总桶（第一次取令牌时才建，起点取当时的时钟） */
    this.bindingTotal = null;
    /** CDP 初始化一次性失败后的恢复：null = 还没试过；Promise = 已试过（成功 / 失败的结果被缓存，不无限重试） */
    this.initRecovery = null;
    this.favicon = null;
    this.lastStatus = null;
    this.lastLoadError = null;
    this.lastBlocked = null;
    this.navStarted = 0;
    this.navCommitted = 0;
    /** 该 tab 上 AI 想要的输入锁状态；导航 / 重连后据此重新上锁 */
    this.desiredIgnore = false;
    this.consoleRing = createRing(CONSOLE_RING_MAX);
    this.networkRing = createRing(NETWORK_RING_MAX);
    /** V2：网络条目单调递增 id（flush 进环形缓冲时分配，clear 后也不回绕）与详情暂存表（id → 头 / mime / postData / requestId） */
    this.netSeq = 0;
    this.netDetails = createNetworkDetailStore(NET_DETAIL_MAX);
    /** 资源计时补录：clear 时刻（之前开始的资源不再补）与已补过的行（去重，环淘汰后不重复补） */
    this.netClearedAt = 0;
    this.timingSeen = new Set();
    /** E2·S3 B1：WebSocket 帧 / SSE 事件采集（每连接 ≤200 帧、每 tab ≤50 连接；逻辑在 net-streams.mjs） */
    this.streams = createStreamCollector({ now: () => this.now(), addEntry: (partial) => this.#addStreamEntry(partial) });
    /** E2·S3 A5：`Fetch.requestPaused` 比 `Network.requestWillBeSent` 先到时暂存的「被规则处理」标记（`${sessionId|main}:${networkId}` → { ruled, ruleId }，见 noteNetworkRuled） */
    this.pendingRuled = new Map();
    /** 挂起中的 JS 对话框（DialogInfo 形状，对外可见）；内部元数据（sessionId / 定时器）在 #dialogMeta */
    /** @type {{ type: string, message: string, defaultPrompt?: string, url: string, since: number } | null} */
    this.pendingDialog = null;
    this.#dialogMeta = null;
    this.dialogListeners = new Set();
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    /** 设备 / 环境模拟状态（emulation.mjs 的状态对象）；CDP 初始化后按它重放 */
    this.emulation = {};
    /** ref 表：{ first, last, map } | null（导航后失效）；nextRefNo 单调递增 */
    this.refTable = null;
    this.nextRefNo = 1;

    // ── CDP 状态 ──
    this.cdpReady = false;
    /** sessionId → { sessionId, targetId, parentSessionId }（仅 iframe 类型的子会话） */
    this.children = new Map();
    /** `${sessionId|main}:${frameId}` → 隔离世界 contextId */
    this.isoContexts = new Map();
    this.mainFrameId = null;
    /** 页内脚本在各会话里注册的新文档脚本编号（`main` / 子会话 id → identifier）；debugger 重新 attach 时整张清空（见 `debuggerEpoch`） */
    this.scriptIds = new Map();
    /**
     * 调试会话代数：每次**真的新 attach**（`isAttached()` 为假）+1，首次 attach 后为 1。CDP 的脚本编号（`Page.addScriptToEvaluateOnNewDocument` 返回的 identifier）
     * 只在**同一个调试会话**内有意义。真 Electron 42.4 / Chromium 148 **实测**（评审 r58 P3-3；方法与数字见 docs/BROWSER-AUTOMATION.md §22.7）：debugger detach → 重新 attach 之后，
     * 旧会话里注册的新文档脚本不再执行，新会话的编号重新从 "1" 数；拿旧会话的 "1" 去 `remove` 会 resolve（不报错）并误摘新会话里同为 "1" 的脚本，而我们的 `.catch` 还会静默这类失败（评审 r57 P3-4）。
     * tab 自己的 `scriptIds` 在新 attach 时直接清空；别的模块（权限闸的查询桩 / 通知桩）登记编号时一并记下这个代数，摘旧前比对，代数变了就不摘。
     * 渲染进程崩溃重载而 debugger 没掉线的那类不换代：实测会话与注册都还在（重载后脚本照常执行、编号接着数），编号照旧有效。
     */
    this.debuggerEpoch = 0;
    /** `${sessionId}:${requestId}` → 网络条目（等响应补全） */
    this.inflight = new Map();
    this.cdpListeners = new Set();
    /** 契约 §15.1 扩展点：每个 CDP 会话（主 / OOPIF 子会话）初始化时调用；销毁时调用；各模块的 tab 级私有状态 */
    this.sessionHooks = new Set();
    /** R23-3：与域启用并行发的「早钩子」（见 addEarlySessionHook） */
    this.earlySessionHooks = new Set();
    /** R24-1：已经跑过「早钩子这一批」的会话（null = 主会话，其余是 OOPIF 子会话 id）；`addEarlySessionHook` 据此给迟到登记的钩子补课 */
    this.earlySessionsRan = new Set();
    this.destroyHooks = new Set();
    /** R6-09：「页面执行上下文已失效」订阅者（崩溃 / 跨文档导航提交 / debugger 断开）；见 addContextLostHook */
    this.contextLostHooks = new Set();
    this.ext = new Map();
    /** E2·P1：设备模拟落地后的回调 `fn({ next, prev, patch })`（页面权限据此给「定位模拟」绑定 origin；见 addEmulationHook） */
    this.emulationHooks = new Set();
    /**
     * E2·P1（net-guard 设置）：返回「本 tab 上正挂着的认证 / 证书提示」的结算 Promise，没有挂起提示返回 null。
     * navigate 超时到点时若还有提示在等用户，继续等它结算（提示自己有超时），免得用户正在填密码时 AI 就拿到「超时」。
     */
    this.promptHold = null;
    /** E2·P1：最近一次被放行的主框架证书错误 `{ host, error, source: "loopback"|"user", at }`（net-guard 写；导航到新文档时清空）；navigate 结果据此标注 */
    this.certOverride = null;

    /** 所属 partition（无痕标签是内存 partition：见 incognito.mjs）；弹窗收养的 tab 继承 opener 的 */
    this.partition = deps.partition ?? BROWSER_PARTITION;
    /** E2·A6：无痕标签（独立内存 partition，不共享持久档案的登录态） */
    this.incognito = isIncognitoPartition(this.partition);
    /** E2·A2：收养 Chromium 建好的弹窗 wc 时为 true（构造时不 loadURL：初始导航已由 Chromium 发起） */
    const adoptedWc = deps.adopt?.webContents ?? null;
    this.adopted = adoptedWc !== null;
    if (adoptedWc && !isSafePopupPrefs(adoptedWc.getLastWebPreferences?.())) {
      // 防御：弹窗 wc 的偏好比普通 tab 宽松（Electron 继承规则变化 / features 夹带）就拒收；调用方（createWindow 回调）会关掉它
      throw new BrowserError("INTERNAL", "弹窗 webContents 的安全偏好不符合要求，拒绝收养");
    }
    const view = adoptedWc
      ? new deps.WebContentsView({ webContents: adoptedWc })
      : new deps.WebContentsView({
          webPreferences: {
            partition: this.partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            // 视图挂在隐藏窗口里也要正常跑定时器 / rAF（探针 T3）
            backgroundThrottling: false,
            webSecurity: true,
            // 刻意不设 preload：页面碰不到任何壳 API
          },
        });
    this.view = view;
    this.wc = view.webContents;
    // 白底：没有这行时页面没设背景会透出窗口底色（暗色主题下一片黑）
    try {
      view.setBackgroundColor("#ffffff");
    } catch {
      /* 老版本没有该 API，忽略 */
    }
    // 后台跑的页面不该出声（停车场里 AI 自己在逛）
    try {
      this.wc.setAudioMuted(true);
    } catch {
      /* 忽略 */
    }
    this.parentWindow = null;
    this.#park(deps.parkingWindow);
    this.#wireWebContents();
    this.ready = this.#init().catch((err) => {
      this.log(`[browser:${this.id}] 初始化失败：${err?.message || err}`);
      throw err;
    });
    // 初始化失败也不能变成未处理的 rejection；真正用到时 await this.ready 会再抛出来
    this.ready.catch(() => {});
  }

  // ───────────────────────── 视图位置 ─────────────────────────

  #park(parkingWindow) {
    if (this.destroyed) return;
    this.#hostLeft = false;
    this.#slot = null;
    this.viewFit = null;
    parkingWindow.contentView.addChildView(this.view);
    this.parentWindow = parkingWindow;
    if (this.#capturing && !this.#atParkingBounds) {
      // 截图在飞、视图矩形还是槽位矩形：先不动（停车场里没人看，矩形晚几百毫秒无所谓），截完由 #afterCapture 摆成 PARKING_BOUNDS
      this.#parkDeferred = true;
    } else {
      this.view.setBounds({ ...PARKING_BOUNDS });
      this.#atParkingBounds = true;
      this.#parkDeferred = false;
    }
    this.#showHeld = false;
    this.#wantVisible = true;
    this.view.setVisible(true);
    try {
      this.wc.setAudioMuted(true);
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 搬回停车场。parkingWindow 为空（应用在退出、停车场窗口已先被关掉，R1-32）：不新建窗口，只把视图从当前父窗口摘下。
   * 父窗口此刻可能已销毁（主窗口 closed 事件里）：全程吞掉「已销毁」错误。
   */
  moveToParking(parkingWindow) {
    if (parkingWindow) {
      this.#park(parkingWindow);
      return;
    }
    if (this.destroyed) return;
    const parent = this.parentWindow;
    this.parentWindow = null;
    this.#hostLeft = true;
    this.#slot = null;
    this.viewFit = null;
    this.#parkDeferred = false; // 视图已摘下、不在任何窗口里：没有停车场矩形要补摆
    try {
      if (parent && !(typeof parent.isDestroyed === "function" && parent.isDestroyed())) parent.contentView.removeChildView(this.view);
    } catch {
      /* 窗口已销毁 / 视图已不在其上：无事可做 */
    }
  }

  /** 搬到主窗并设 bounds（addChildView 会自动从旧父窗口摘下，页面状态保留，探针 T8） */
  moveToMain(mainWindow, bounds, visible = true) {
    if (this.destroyed) return;
    this.#hostLeft = false;
    mainWindow.contentView.addChildView(this.view);
    this.parentWindow = mainWindow;
    this.#slot = bounds;
    this.#applySlot();
    this.#scheduleRefit();
    this.#applyVisible(visible);
    try {
      this.wc.setAudioMuted(false);
    } catch {
      /* 忽略 */
    }
  }

  setBounds(bounds) {
    if (this.destroyed) return;
    this.#slot = bounds;
    this.#applySlot();
    this.#scheduleRefit();
  }

  /**
   * 把槽位按当前设备模拟收窄后摆到视图上（居中、顶部对齐；没有模拟 / 模拟视口不比槽位小 = 原样）。
   * 只在挂在主窗口时有槽位；停车场里的视图用固定的 PARKING_BOUNDS，不走这里。
   *
   * R9-03：`viewFit`（视图占槽位的比例）随槽位宽 / 高变——A 模式（模拟视口比槽位小、不缩放）拖面板、B 模式里被高度限制的缩放拖宽，
   * 缩放百分比都不变、`viewFit` 却变了。渲染端遮盖占位图按它定位，所以它变了就要推状态（`onChange` 下游本来就是去抖的，拖面板每帧调也只合并成一次推送）；
   * 光靠 `#refit` 里「整数百分比变了才通知」会漏掉这种情况，遮盖图一出现就按旧比例摆一下。
   */
  #applySlot() {
    if (this.destroyed || !this.#slot) return;
    const { bounds, fit } = fitBoundsToEmulation(this.#slot, this.emulation, this.#fitScale);
    const fitChanged = !sameViewFit(this.viewFit, fit);
    this.viewFit = fit;
    // 截图在 Chromium 里临时改着视图尺寸、截完会把「开始时记下的尺寸」写回去：此刻改矩形，写回去的就是旧尺寸、画面与视图错位（见 #captureExclusive）。
    // 推迟到截图结束再摆（拖面板最多晚几百毫秒）；viewFit 照常更新，渲染端的遮盖占位图不受影响
    if (this.#capturing) this.#slotDeferred = true;
    else {
      this.view.setBounds(bounds);
      this.#atParkingBounds = false;
      this.#releaseShowHeld(); // 矩形已经是槽位矩形：被扣住的显示可以来了（收尾补摆失败后的下一次摆放成功也走这里，第十轮评审 B-1）
    }
    if (fitChanged) this.hooks.onChange();
  }

  /** 放开被扣住的显示（`#showHeld`，见 `#applyVisible`）：按调用方最近一次想要的可见性显示。没扣住就什么都不做 */
  #releaseShowHeld() {
    if (!this.#showHeld) return;
    this.#showHeld = false;
    if (!this.destroyed) this.view.setVisible(this.#wantVisible);
  }

  /**
   * 显示被扣住（有槽位、矩形仍是停车场尺寸）时的兜底重试（第十一轮评审 P3-2）：隔 HELD_SHOW_RETRY_MS 再 `#applySlot` 一次，成功就顺带放开被扣住的显示。
   * 两个调用点：`#afterCapture`（截图刚结束、补摆失败）与 `#applyVisible` 的扣住分支（不在截图中；第十二轮评审 P3-5）。
   * 定时器走注入的 `setTimeoutFn` / `clearTimeoutFn`（与对话框定时器同一套，测试可接管；第十三轮评审 P3-6：原先直接用全局 setTimeout / clearTimeout）。
   * 只试一次、永不抛：重试自己也失败就停手，等下一次布局（拖面板 / 切标签页 / 重挂载）；期间已经放开 / 视图销毁 / 停回停车场（`#park` 清了扣住）
   * 都不用再试。到点时若又有一条截图在飞，`#applySlot` 自己会推迟、交给那条截图的收尾补摆（不另排）。同一时刻最多排一个。
   */
  #scheduleHeldShowRetry() {
    if (this.#heldShowRetry || this.destroyed) return;
    // 真定时器不会在 setTimeout 返回之前触发；注入的假时钟（测试）可能同步触发回调——回调里先置 null、返回后再赋值句柄，
    // 会把一个已经触发过的句柄残留下来，之后的兜底重摆都被上面的 `if (this.#heldShowRetry …) return` 挡掉（第十四轮评审 P3-4 ⑦）。
    // 所以用 fired 标志：回调已经跑过就不再记句柄
    let fired = false;
    const handle = this.setTimeoutFn(() => {
      fired = true;
      this.#heldShowRetry = null;
      try {
        if (this.destroyed || !this.#showHeld) return;
        this.#applySlot();
      } catch (err) {
        this.log(`[browser:${this.id}] 补摆视图矩形的兜底重试仍失败（等下一次布局）：${err?.message || err}`);
      }
    }, HELD_SHOW_RETRY_MS);
    if (fired) return;
    handle?.unref?.();
    this.#heldShowRetry = { handle };
  }

  /**
   * 设可见性（`moveToMain` / `setVisible` 的唯一出口）。
   * 例外只有一种：要显示、而视图矩形还是停车场的 1280×800，且它「该是槽位矩形却还没摆成」——
   *   · 截图在飞（`#applySlot` 被推迟了），或
   *   · 视图有槽位、截图已经结束，但收尾补摆那次 `setBounds` 抛了（`#afterCapture`）：这时不在截图中，只看「有槽位 + 矩形仍是停车场尺寸」
   *     （第十一轮评审 P3-2：原先条件要求截图在飞，补摆失败之后下一次 `setVisible(true)`——如遮盖放开——会直接把 1280×800 的视图显示出来）。
   * 这时直接显示会让一块 1280×800 的视图盖在主窗口左上角（盖住事件流并拦点击），直到摆成槽位大小（截图在飞时：普通截图最长 20 秒，透明背景截图上限 45 秒、
   * 页面整套卡死时透明截图通常 25 秒；上一条欠着「还原默认背景」要补发时，排他段开头再多最多 5 秒——即 25 / 50 / 30 秒，见 `#sendTransparent` / `#captureExclusive`）。
   * 所以先藏着、记下想要的可见性（`#showHeld`），矩形真的摆成之后再显示（`#applySlot` 摆成功就放开，见 `#releaseShowHeld`）。
   * 不能为此立刻去改矩形：截完 Chromium 会把「开始时记下的尺寸」写回去，立刻改的矩形会被写回成旧尺寸（见 `#captureExclusive`）。
   * 矩形已经是槽位矩形（面板开着时切标签页 / 重挂载）不受影响：最多偏一点，不会有大视图盖界面，照常显示。
   * 视图在停车场里（没有槽位）且没有截图在飞：矩形本来就是停车场尺寸、停车场里没人看，照常显示。
   */
  #applyVisible(visible) {
    this.#wantVisible = visible;
    if (visible && this.#atParkingBounds && (this.#capturing || this.#slot)) {
      this.#showHeld = true;
      this.view.setVisible(false);
      // 不在截图中（只剩「有槽位 + 矩形仍是停车场尺寸」= 收尾补摆失败之后）：兜底重试原先只在 `#afterCapture` 里排，这一路没人来排，面板会一直空白到下一次布局
      // （第十二轮评审 P3-5：补摆失败时遮盖正开着、`#showHeld` 为假，收尾没排重试；之后遮盖放开的 setVisible(true) 走到这里才第一次扣住）。
      // 截图在飞时仍由 `#afterCapture` 排（它在截图结束、补摆之后才知道摆没摆成）
      if (!this.#capturing) this.#scheduleHeldShowRetry();
      return;
    }
    this.#showHeld = false;
    this.view.setVisible(visible);
  }

  /**
   * 该用的缩放比例：模拟视口（宽高都明确）比槽位大 → 整体缩小适应（不放大）；否则 1。
   * 停车场里（没有槽位）沿用当前比例，不为看不见的视图来回改——回到面板时 attach 会按新槽位重算。
   */
  #desiredFitScale(emulation = this.emulation) {
    if (!fitViewportOf(emulation)) return 1;
    if (!this.#slot) return this.#fitScale;
    return fitScaleFor(this.#slot, emulation);
  }

  /**
   * 排一个「按最新槽位重算缩放」的任务进模拟队列（与 emulate / reset 串行，不会和它们交叉发 CDP）。
   * 同一时刻队列里最多一个：拖面板每帧一次 setBounds，任务执行时读的是**当时最新**的槽位。
   */
  #scheduleRefit() {
    if (this.destroyed || this.#refitQueued) return;
    // 没有可缩放的视口、当前也没在缩放：槽位怎么变都与 CDP 无关
    if (this.#inputScale === 1 && !fitViewportOf(this.emulation)) return;
    this.#refitQueued = true;
    void this.#enqueueEmulation(async () => {
      this.#refitQueued = false;
      await this.#refit();
    }).catch(() => {});
  }

  /**
   * 让「页面实际的缩放」追上「槽位要求的缩放」：不一样就单独重发一条视口覆盖（带新 scale），成功后视图收成新大小。
   * 永不抛出（失败只记日志，视图仍按已生效的比例摆）。必须在模拟队列里调（见 #scheduleRefit / #applyEmulationNow）。
   */
  async #refit() {
    try {
      if (this.destroyed) return;
      if (this.cdpReady) {
        const want = this.#desiredFitScale();
        if (want !== this.#inputScale) {
          const cmd = viewportMetricsCommand(this.emulation, want);
          if (cmd) {
            const failed = await this.#runEmulationCommands([cmd]);
            if (failed.length > 0) this.log(`[browser:${this.id}] 缩放适配失败（页面保持原比例）：${failed.join("；")}`);
          }
        }
      }
      this.#applySlot();
      const pct = Math.round(this.#fitScale * 100);
      if (pct !== this.#notifiedFitPct) {
        this.#notifiedFitPct = pct;
        this.hooks.onChange();
      }
    } catch (err) {
      this.log(`[browser:${this.id}] 缩放适配出错（已忽略）：${err?.message || err}`);
    }
  }

  setVisible(visible) {
    if (!this.destroyed) this.#applyVisible(visible);
  }

  /** 视图自己的截图 → jpeg dataURL（遮盖占位图用；宿主截图不含原生视图，探针 T1） */
  async capturePlaceholder(maxWidth = 1600) {
    if (this.#wcGone()) return null;
    const img = await this.wc.capturePage();
    if (!img || img.isEmpty()) return null;
    const size = img.getSize();
    const scaled = size.width > maxWidth ? img.resize({ width: maxWidth }) : img;
    return `data:image/jpeg;base64,${scaled.toJPEG(70).toString("base64")}`;
  }

  // ───────────────────────── 基本信息 ─────────────────────────

  get url() {
    try {
      return this.destroyed ? "" : this.wc.getURL();
    } catch {
      return "";
    }
  }

  get title() {
    try {
      return this.destroyed ? "" : this.wc.getTitle();
    } catch {
      return "";
    }
  }

  /**
   * 在途网络请求数（只读；V1 wait_for networkIdle 用）。直接数 inflight 表，不改 #onNetwork：
   * 表里是「已发出、还没收到完成 / 失败事件」的请求（含 OOPIF 子会话的）。
   */
  get inflightRequestCount() {
    return this.inflight.size;
  }

  isLoading() {
    try {
      return !this.destroyed && this.wc.isLoading();
    } catch {
      return false;
    }
  }

  /**
   * wc 是否已不可用。页面自己 window.close() / 渲染进程被回收时，webContents 会先于我们的 destroy() 被销毁，
   * 此后任何访问（包括 getURL / navigationHistory / debugger）都抛 `Object has been destroyed`——
   * 在定时器 / 事件回调里抛出就是主进程 uncaughtException（Electron 默认弹错误框，评审 R1-09 真机复现）。
   */
  #wcGone() {
    if (this.destroyed) return true;
    try {
      return this.wc.isDestroyed?.() === true;
    } catch {
      return true;
    }
  }

  // ───────────────────────── 回收 / 唤醒（Memory Saver） ─────────────────────────

  /** 标记「刚被使用」：回收看的闲置时长从这一刻重新算 */
  touch(at) {
    this.lastUsedAt = Number.isFinite(at) ? at : this.now();
  }

  /** 渲染进程是否已被回收（只读；`info().discarded` 来自它） */
  get discarded() {
    return this.#discarded;
  }

  /** 渲染进程的 OS 进程号；拿不到（没有渲染进程 / wc 已销毁 / 没这个 API）= 0。回收前据此排除「与别的标签共用进程」 */
  osPid() {
    try {
      return this.#wcGone() ? 0 : (this.wc.getOSProcessId?.() ?? 0);
    } catch {
      return 0;
    }
  }

  #audible() {
    try {
      return this.wc.isCurrentlyAudible?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * 这个标签自己现在有没有不能回收的理由（空数组 = 可以）。只含标签自己能判断的；会话级的（前台 / 有操作在飞 / 弹窗关系 / 待处理提示…）由 session 补。
   * 拿不准一律当「不能收」：回收会丢页面里的临时状态，漏收只是多占点内存。
   */
  discardBlockers() {
    if (this.#wcGone()) return ["gone"];
    const b = [];
    if (this.#discarded) b.push("discarded");
    if (this.#discarding) b.push("discarding");
    if (this.#waking) b.push("waking");
    if (this.crashed) b.push("crashed");
    if (!this.cdpReady) b.push("cdp-not-ready");
    if (this.popup) b.push("popup");
    if (this.pendingDialog) b.push("dialog");
    if (this.debugPause) b.push("debugger-paused");
    if (this.lastLoadError) b.push("load-failed");
    if (this.isLoading()) b.push("loading");
    if (this.mediaPlaying || this.#audible()) b.push("media");
    if (!isReloadableUrl(this.url)) b.push("url");
    // POST 等非 GET 的结果页：渲染进程一没，结果内容就拿不回来了（唤醒只能用 GET 重新加载同一地址，换成另一份内容；reload 则会重新提交表单）。
    // 与「拿不准一律不收」一致：直接豁免，不给它「收了再换内容」的机会（评审 r51 P2-3）
    if (this.mainDocMethod !== "GET") b.push("non-get");
    return b;
  }

  /**
   * 回收的第一步（异步、不改任何状态）：复核标签自己的豁免条件，再进页面探一下有没有填了一半的表单、顺便取滚动位置。
   * 两道探针（见 tab-lifecycle.mjs）：① 主世界里扫 DOM（值 ≠ 默认值 / 勾选 / 下拉 / 文件 / 可编辑区有字）；② 每个 frame 的隔离世界里问页内追踪器
   * （用户真正敲过的输入框现在还有没有内容——React 等受控输入框同步了 defaultValue，只有它看得见）。任何一道说「有」就不收。
   * 探测期间标签若被用过（`lastUsedAt` 变了）→ 放弃，下一轮再说；探测失败（页面卡住 / 被调试器暂停 / 脚本抛错 / 追踪器没装上 / 有 frame 没回应）一律放弃。
   * @param {number} [expectStamp] 调用方做决定时看到的 `lastUsedAt`（调度器的快照时刻）：此刻它已经变了 = 快照之后被用过 → 直接 touched，不白探测；
   *   不传 = 取探测开始这一刻的值
   * @returns {Promise<{ ok: true, stamp: number, scroll: { x: number, y: number } } | { ok: false, reason: string }>}
   */
  async probeForDiscard(expectStamp) {
    const blockers = this.discardBlockers();
    if (blockers.length > 0) return { ok: false, reason: blockers[0] };
    const stamp = Number.isFinite(expectStamp) ? expectStamp : this.lastUsedAt;
    if (this.lastUsedAt !== stamp) return { ok: false, reason: "touched" };
    let raw;
    try {
      raw = await this.send(
        "Runtime.evaluate",
        { expression: PAGE_STATE_PROBE_SOURCE, returnByValue: true, silent: true, includeCommandLineAPI: false },
        null,
        DISCARD_PROBE_TIMEOUT_MS,
      );
    } catch {
      return { ok: false, reason: "probe-failed" };
    }
    const state = parsePageStateProbe(raw);
    if (!state) return { ok: false, reason: "probe-failed" };
    if (state.dirty) return { ok: false, reason: "dirty-form" };
    const tracked = await this.#probeInputTrackers();
    if (!tracked) return { ok: false, reason: "probe-failed" };
    if (tracked.dirty) return { ok: false, reason: "dirty-form" };
    if (this.lastUsedAt !== stamp) return { ok: false, reason: "touched" };
    return { ok: true, stamp, scroll: { x: state.x, y: state.y } };
  }

  /**
   * 第二道探针：问每个 frame 隔离世界里的页内追踪器（{@link INPUT_TRACKER_QUERY_SOURCE}）。拿不准返回 null：CDP 没就绪 / 主 frame 没有隔离世界 /
   * 有 frame 没回应 / 追踪器没装上（{@link parseInputTrackerRows}）。发出去的 frame 数与 `evalInFrames` 在同一个同步段里取，二者对得上。
   */
  async #probeInputTrackers() {
    try {
      if (!this.cdpReady || !this.isoContexts.has(`main:${this.mainFrameId}`)) return null;
      const expected = this.isoContexts.size;
      const rows = await this.evalInFrames(INPUT_TRACKER_QUERY_SOURCE, { timeoutMs: DISCARD_PROBE_TIMEOUT_MS });
      return parseInputTrackerRows(rows, expected);
    } catch {
      return null;
    }
  }

  /**
   * 回收的第二步（同步）：再复核一遍 → 打标记 → 强杀渲染进程。session 在 probe 之后、本方法之前同步复核会话级条件，
   * 二者之间没有 await，所以「复核 → 动手」是原子的。杀进程后 `render-process-gone` 立刻到（实测 ≈8ms），
   * wireWebContents 里的分支按「回收」处理、不当崩溃。debugger 保持 attached：唤醒后走与崩溃自愈同一条路（`ensureCdp` 重新初始化会话）。
   * @param {{ ok: boolean, stamp?: number, scroll?: { x: number, y: number } }} probe {@link probeForDiscard} 的结果
   * @returns {{ ok: true } | { ok: false, reason: string }}
   */
  discardNow(probe) {
    const blockers = this.discardBlockers();
    if (blockers.length > 0) return { ok: false, reason: blockers[0] };
    if (!probe?.ok || this.lastUsedAt !== probe.stamp) return { ok: false, reason: "touched" };
    if (typeof this.wc.forcefullyCrashRenderer !== "function") return { ok: false, reason: "unsupported" };
    this.#discarded = true;
    this.#discarding = true;
    this.#savedScroll = probe.scroll ?? null;
    this.cdpReady = false;
    this.#discardGone = new Promise((resolve) => {
      this.#resolveDiscardGone = resolve;
    });
    try {
      this.wc.forcefullyCrashRenderer();
    } catch (err) {
      this.#discarded = false;
      this.#discarding = false;
      this.#savedScroll = null;
      this.cdpReady = true;
      this.#settleDiscardGone();
      this.log(`[browser:${this.id}] 回收渲染进程失败：${err?.message || err}`);
      return { ok: false, reason: "kill-failed" };
    }
    this.#discardWatch = this.setTimeoutFn(() => {
      this.#discardWatch = null;
      if (!this.#discarding || this.destroyed) return;
      this.#discarding = false;
      let alive = false;
      try {
        alive = !this.#wcGone() && this.wc.isCrashed?.() !== true && (this.wc.getOSProcessId?.() ?? 0) > 0;
      } catch {
        alive = false;
      }
      if (alive) {
        // 杀没杀掉：撤销标记，页面其实还活着
        this.#discarded = false;
        this.#savedScroll = null;
        this.cdpReady = true;
        this.log(`[browser:${this.id}] 回收没有生效（渲染进程仍在），已撤销标记`);
      }
      this.#settleDiscardGone();
    }, DISCARD_WATCH_MS);
    return { ok: true };
  }

  #settleDiscardGone() {
    const resolve = this.#resolveDiscardGone;
    this.#resolveDiscardGone = null;
    this.#discardGone = null;
    resolve?.();
  }

  /**
   * 复活被回收的标签：reload（实测不新增历史记录）→ 等加载结束 → 恢复滚动位置 → 重建 CDP 会话（与崩溃重载后的自愈同一条路，见 {@link #healCdpAfterWake}）。
   * 单飞：并发的调用方共用同一次——`ensureCdp` / `send` 先等它，所以它们醒来时 CDP 已经就绪、不会再自愈第二遍。
   * 没被回收返回 false；成功 / 超时放行返回 true；tab 已销毁返回 false。
   * @returns {Promise<boolean>}
   */
  wake() {
    if (this.#waking) return this.#waking;
    if (!this.#discarded) return Promise.resolve(false);
    const flight = this.#doWake().finally(() => {
      if (this.#waking === flight) this.#waking = null;
    });
    this.#waking = flight;
    return flight;
  }

  async #awaitAwake() {
    if (this.#waking) await this.#waking;
    else if (this.#discarded) await this.wake();
  }

  async #doWake() {
    // 同步前缀：先清 #discarded 再做别的——ensureCdp / send 里的守卫看的是它，不清会在唤醒途中反过来再唤醒自己
    this.#discarded = false;
    this.#reviving = true;
    const scroll = this.#savedScroll;
    this.#savedScroll = null;
    try {
      // 杀进程的 render-process-gone 可能还在路上（回收后立刻被用）：等它落定，免得被当成刚复活的进程又没了
      if (this.#discardGone) await this.#discardGone;
      if (this.#wcGone()) return false;
      const url = this.url;
      // 只写主机名：URL 的路径 / 查询里常带 token，而这条日志每次唤醒都写（评审 r51 P3）
      this.log(`[browser:${this.id}] 唤醒已回收的标签页 ${hostOnly(url)}`);
      let how = await this.#loadAndSettle(() => {
        // POST 等非 GET 的结果页：reload 会重新提交 / 卡在确认（实测加载永远不结束），直接用 GET 重新加载同一地址。
        // 正常走不到这里——非 GET 页是回收的豁免（discardBlockers 的 non-get）；只在「回收之后主文档方法又变了」这类极端时兜底
        if (this.mainDocMethod === "GET") this.wc.reload();
        else void this.wc.loadURL(url).catch(() => {});
      });
      if (how === "timeout" && !this.#wcGone()) {
        this.log(`[browser:${this.id}] 唤醒的 reload 超时，改用 loadURL 兜底`);
        try {
          this.wc.stop();
        } catch {
          /* 忽略 */
        }
        how = await this.#loadAndSettle(() => void this.wc.loadURL(url).catch(() => {}));
      }
      if (this.#wcGone()) return false;
      if (scroll && (scroll.x > 0 || scroll.y > 0)) await this.#restoreScroll(scroll);
      await this.#healCdpAfterWake();
      return true;
    } catch (err) {
      this.log(`[browser:${this.id}] 唤醒失败：${err?.message || err}`);
      return false;
    } finally {
      this.#reviving = false;
      this.touch();
      if (!this.destroyed) this.hooks.onChange();
    }
  }

  /**
   * 唤醒的收尾：把 CDP 会话重建好（`cdpReady` 回到真），与崩溃重载后的自愈是同一条路（{@link #healCdpIfNeeded}）。
   * 不能留给「下一个 AI 操作的 ensureCdp」：用户在面板里点开的唤醒没有 AI 操作跟着来，`cdpReady` 会一直为假——
   * 这个标签带着 `cdp-not-ready` 豁免、从此再也回收不了（真 Electron e2e 实测：用户点开过的标签，再闲置多久都不会被第二次回收），
   * 页内录制脚本 / 输入锁等也要等到下一个 AI 操作才补上。失败只记日志、不让唤醒失败：页面已经回来了，下一个 AI 操作的 ensureCdp 会再试。
   */
  async #healCdpAfterWake() {
    try {
      await this.#healCdpIfNeeded(false);
    } catch (err) {
      this.log(`[browser:${this.id}] 唤醒后重建 CDP 会话失败（下一个操作会再试）：${err?.message || err}`);
    }
  }

  /**
   * 先挂监听、再发起加载（`start()`），等这次加载结束：`"stop"`（did-stop-loading 且没有新的加载在进行）/ `"gone"`（wc 销毁 / 渲染进程又没了）/ `"timeout"`。
   */
  #loadAndSettle(start) {
    return new Promise((resolve) => {
      const wc = this.wc;
      let done = false;
      let timer = null;
      const onStop = () => {
        let loading = false;
        try {
          loading = wc.isLoading();
        } catch {
          loading = false;
        }
        if (!loading) finish("stop");
      };
      const onGone = () => finish("gone");
      // tab 自己被销毁（destroy()）同步通知，不靠 wc 的 `destroyed` 事件（它要等 wc.close() 真正完成才来）
      const offDestroyHook = this.addDestroyHook(onGone);
      const finish = (how) => {
        if (done) return;
        done = true;
        if (timer !== null) this.clearTimeoutFn(timer);
        offDestroyHook();
        try {
          wc.removeListener("did-stop-loading", onStop);
          wc.removeListener("destroyed", onGone);
          wc.removeListener("render-process-gone", onGone);
        } catch {
          /* wc 已销毁 */
        }
        resolve(how);
      };
      wc.on("did-stop-loading", onStop);
      wc.on("destroyed", onGone);
      wc.on("render-process-gone", onGone);
      timer = this.setTimeoutFn(() => finish("timeout"), WAKE_LOAD_TIMEOUT_MS);
      try {
        start();
      } catch (err) {
        this.log(`[browser:${this.id}] 发起加载失败：${err?.message || err}`);
        finish("gone");
      }
    });
  }

  /** 加载结束后把滚动位置放回去（reload 本身不恢复，实测）。内容还没长到目标高度（SPA 晚渲染）就等一会儿再试一次；全程尽力而为，失败不影响唤醒 */
  async #restoreScroll({ x, y }) {
    const run = () =>
      this.wc.executeJavaScript(
        `(() => { window.scrollTo(${x}, ${y}); return [window.scrollY, document.documentElement ? document.documentElement.scrollHeight : 0, window.innerHeight]; })()`,
      );
    try {
      const r = await run();
      const [cur, height, inner] = Array.isArray(r) ? r : [];
      if (Number.isFinite(cur) && Math.abs(cur - y) > 2 && height - inner < y) {
        await new Promise((res) => this.setTimeoutFn(res, WAKE_SCROLL_RETRY_MS));
        if (!this.#wcGone()) await run();
      }
    } catch {
      /* 页面不让执行 / 已被导航走：恢复滚动只是尽力而为 */
    }
  }

  info(isActive) {
    let nav = null;
    let zoom = 100;
    let canGoBack = false;
    let canGoForward = false;
    if (!this.#wcGone()) {
      try {
        nav = this.wc.navigationHistory;
        canGoBack = nav ? nav.canGoBack() : false;
        canGoForward = nav ? nav.canGoForward() : false;
        // 缩放百分比整数（契约 §14.3）：读 wc 的实时 zoomLevel（1.2 ** level）。实测 Electron 的缩放按 host 共享（同 Chrome），
        // 所以读实时值才不会和实际画面对不上；100 = 不缩放
        zoom = nav ? Math.round(1.2 ** (this.wc.getZoomLevel?.() ?? 0) * 100) : 100;
      } catch {
        /* 读的瞬间 wc 被销毁：按「已关闭」的默认值返回，由 destroyed 事件把 tab 摘掉 */
      }
    }
    return {
      id: this.id,
      url: this.url,
      title: this.title,
      favicon: this.favicon,
      loading: this.isLoading(),
      canGoBack,
      canGoForward,
      zoom,
      isActive: isActive === true,
      // 设备 / 环境模拟的人话摘要（无模拟为 null）
      emulation: describeEmulation(this.emulation),
      // 视图被模拟收窄时，它占占位 div 的比例（遮盖占位图靠它摆位置）；没收窄时不带，普通标签的 info 形状不变
      ...(this.viewFit ? { viewFit: { ...this.viewFit } } : {}),
      // 缩放适配生效时（页面被整体缩小以放进面板）的比例，0..1；没缩放时不带。只用于工具栏提示，不进 AI 看到的模拟摘要
      ...(this.#fitScale < 1 ? { fitScale: this.#fitScale } : {}),
      // E2·A6：无痕标签（只在为真时带，普通标签的 info 形状不变）
      ...(this.incognito ? { incognito: true } : {}),
      // 当前显示的是「主 frame 加载失败」的错误页（连接被拒 / DNS 解析失败…；被新导航 / 停止打断的不算，HTTP 404 / 500 也不算）。
      // 只在为真时带。为什么要单独给：失败的导航也会提交一个错误页，而 getURL() 返回的仍是用户敲的那个地址（真机实测：不是 chrome-error://），
      // loading 也照常变回 false——渲染侧光看 url / loading 分不出「打开了」还是「打不开」（地址栏记忆据此不记失败的地址）。
      // 下一次主 frame 跨文档导航开始时清掉（did-start-navigation）。
      ...(this.lastLoadError ? { loadFailed: true } : {}),
      // 渲染进程已被闲置回收（只在为真时带）：标签条据此显示月亮徽章；下次被使用时自动 reload 复活（唤醒开始后变回缺省，由 loading 转圈接手）
      ...(this.#discarded ? { discarded: true } : {}),
    };
  }

  // ───────────────────────── webContents 事件 ─────────────────────────

  #wireWebContents() {
    const wc = this.wc;
    const changed = () => {
      if (!this.destroyed) this.hooks.onChange();
    };

    // 主 frame 导航的 URL 策略：will-navigate（页面 / 用户发起）+ will-redirect（服务端 30x）。子 frame 不拦（契约 §7）
    const guard = (event, urlArg, source) => {
      const url = String(event?.url ?? urlArg ?? "");
      const verdict = checkUrl(url, { isAppUrl: this.deps.isAppUrl });
      if (verdict.ok) return;
      event.preventDefault();
      this.#noteBlocked(url, verdict.reason, source);
    };
    wc.on("will-navigate", (event, url) => guard(event, url, "will-navigate"));
    wc.on("will-redirect", (event, url) => guard(event, url, "will-redirect"));

    wc.setWindowOpenHandler((details) => {
      // 任何异常都一律 deny（R2-06）：这个回调抛错时 Electron 会按默认放行开出一个不受管理的原生窗口
      try {
        const verdict = checkUrl(details.url, { isAppUrl: this.deps.isAppUrl });
        if (!verdict.ok) {
          this.#noteBlocked(details.url, verdict.reason, "window-open");
          return { action: "deny" };
        }
        const disposition = String(details.disposition ?? "");
        // E2·A2：满足全部条件（真实手势 / URL 过策略 / 没超 tab 上限 / 没超限流，由 session 判）的弹窗放行并保留 window.opener
        const popup = this.#popupAllow(verdict.url, disposition);
        if (popup) return popup;
        this.hooks.onNewTab({ url: verdict.url, disposition, openerTabId: this.id });
      } catch (err) {
        this.log(`[browser:${this.id}] 处理页面新窗口请求出错，已拒绝：${err?.message || err}`);
      }
      // 其余一律 deny：新窗口交给 session 开成同会话的新 tab（无 opener：脚本式 / 无手势 / 超限 / 被限流的 window.open 走这里，行为同 E1）
      return { action: "deny" };
    });
    // 浏览器进程输入管线里的按下类输入 = 真实手势（A2 弹窗放行的判据之一，见 #lastInputAt）。回调要极轻：mouseMove 等高频事件也会进来
    wc.on("input-event", (_e, inputEvent) => {
      if (!isGestureInput(inputEvent)) return;
      this.#lastInputAt = this.now();
      // 下载额度只认「激活」类输入（鼠标按下 / 触摸 / Enter / 空格），在表单里打字不给页面换额度
      if (isDownloadActivationInput(inputEvent)) this.#downloadGrant.noteInput();
    });

    wc.on("did-start-navigation", (details) => {
      if (details?.isMainFrame && !details.isSameDocument) {
        this.navStarted += 1;
        this.lastLoadError = null;
      }
      changed();
    });
    wc.on("did-navigate", (_e, url, httpResponseCode) => {
      this.navCommitted += 1;
      // R6-09：新文档已提交（可能换了渲染进程）= 旧文档里的调试器暂停不再有意义，也不会再有 Debugger.resumed
      this.#fireContextLost("navigate");
      // 真实手势只对「当前文档」有效（与 Chrome 的 transient activation 一致）：跨文档导航后上一个页面里的点击不能再给新页面的 window.open 背书
      this.#lastGestureAt = 0;
      this.#lastInputAt = 0;
      this.#downloadGrant.reset();
      if (!/^about:blank(?:[?#]|$)/i.test(String(url ?? ""))) this.#pagesCommitted += 1;
      this.lastUrl = String(url ?? ""); // 页面自己 window.close() 后 url getter 已返回空串，日志里要留最后所在的页面
      this.lastStatus = typeof httpResponseCode === "number" && httpResponseCode > 0 ? httpResponseCode : null;
      this.refTable = null; // §3：该 tab 发生导航后旧 ref 全部失效
      this.favicon = null;
      // 事后兜底：被拦的导航理论上到不了这里；万一到了（引擎路径遗漏），立刻退回空白页而不是停在被禁地址上
      if (!/^chrome-error:/i.test(url)) {
        const verdict = checkUrl(url, { isAppUrl: this.deps.isAppUrl });
        if (!verdict.ok) {
          this.#noteBlocked(url, verdict.reason, "post-commit");
          void this.wc.loadURL("about:blank").catch(() => {});
        }
      }
      this.hooks.onNeedLockSync();
      changed();
    });
    wc.on("did-navigate-in-page", (_e, _url, isMainFrame) => {
      if (isMainFrame) changed();
    });
    wc.on("did-start-loading", changed);
    wc.on("did-stop-loading", () => {
      this.#settleStuckDocuments();
      changed();
    });
    wc.on("page-title-updated", changed);
    wc.on("page-favicon-updated", (_e, favicons) => {
      // 评审 R1-06：URL 由页面决定、渲染进程会直接 <img src> 它——只放公网 https / 位图 data URL（见 url-policy.isSafeFaviconUrl）
      const pick = (Array.isArray(favicons) ? favicons : []).find((u) => isSafeFaviconUrl(u, { isAppUrl: this.deps.isAppUrl }));
      this.favicon = pick ?? null;
      changed();
    });
    // 页面自己 window.close() / 渲染进程被引擎回收：wc 在我们不知情时就没了。必须摘掉这个 tab，
    // 否则下一次状态推送读 wc 会抛 `Object has been destroyed`（主进程 uncaughtException，评审 R1-09）。
    // 我们自己 destroy() 时 this.destroyed 已先置位，这里直接返回。
    //
    // 区分「页面自己关」与「宿主窗口整个在拆」：app.exit() / 窗口被强关时，Electron 先销毁窗口（`closed`，此时
    // `win.isDestroyed()` 已为 true），约十几毫秒后才连带销毁子视图的 wc（真机探针实测）；页面自己 window.close() 时宿主窗口还活着。
    // 后一种情况 session 不能「补空白页」——那会在退出过程中新建原生视图 / 停车场窗口，Electron 直接 SIGTRAP 崩掉
    // （`tests/browser-e2e-bridge.test.ts` 的 g 用例：peer 带着活会话 app.exit(0) 时复现过，生产里自更新重启走的也是 app.exit）。
    wc.on("destroyed", () => {
      if (this.destroyed) return;
      let hostGone = this.#hostLeft; // moveToParking(null) 置空过 parentWindow = 应用在退出，宿主已走
      try {
        if (!hostGone) hostGone = this.parentWindow?.isDestroyed?.() === true;
      } catch {
        hostGone = true; // 连问一声都抛 = 窗口对象已经不可用，按「在拆」处理
      }
      this.log(`[browser:${this.id}] webContents 被${hostGone ? "销毁（宿主窗口已销毁，应用在退出）" : "页面 / 引擎销毁"}`);
      this.#teardown({ closeWc: false });
      try {
        this.hooks.onGone?.({ hostGone });
      } catch (err) {
        this.log(`[browser:${this.id}] onGone 处理失败：${err?.message || err}`);
      }
    });
    wc.on("did-fail-load", (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 = ERR_ABORTED：被新导航 / 停止 / will-* 拦截打断，不算失败
      if (isMainFrame && errorCode !== -3) {
        this.lastLoadError = { code: errorCode, description: String(errorDescription ?? ""), url: String(validatedURL ?? "") };
      }
      changed();
    });
    wc.on("did-finish-load", () => {
      this.crashed = false;
      // 静默唤醒（见 wake）不写「页面加载完成」：那不是 AI / 用户做了什么，给 AI 的活动日志里多一条会误导
      if (!this.#reviving) this.hooks.onLoaded({ url: this.url, title: this.title });
      this.hooks.onNeedLockSync();
      changed();
    });
    // 媒体播放状态（回收的豁免依据）：导航走 / 渲染进程没了时 Chromium 都会先发 media-paused（真 Electron 42 实测），所以标记会自己清掉
    wc.on("media-started-playing", () => {
      this.mediaPlaying = true;
    });
    wc.on("media-paused", () => {
      this.mediaPlaying = false;
    });
    wc.on("render-process-gone", (_e, details) => {
      this.mediaPlaying = false;
      if (this.#discarding) {
        // 我们自己回收的（discardNow 杀的），不是崩溃：不标 crashed、不通知 onCrashed（AI / 用户不该看到「页面进程崩溃」）
        this.#discarding = false;
        if (this.#discardWatch !== null) {
          this.clearTimeoutFn(this.#discardWatch);
          this.#discardWatch = null;
        }
        this.cdpReady = false;
        this.#dropInflight();
        this.log(`[browser:${this.id}] 渲染进程已回收（闲置）`);
        // 复用 "crash" 这个原因：订阅者（调试器暂停态清理等）对「渲染进程没了」只需要这一种处理
        this.#fireContextLost("crash");
        this.#settleDiscardGone();
        changed();
        return;
      }
      this.crashed = true;
      this.cdpReady = false;
      this.#dropInflight();
      this.log(`[browser:${this.id}] 页面进程退出 reason=${details?.reason}`);
      this.#fireContextLost("crash");
      this.hooks.onCrashed();
      changed();
    });
  }

  /**
   * 渲染进程没了（被我们回收 / 崩溃）：它在途的请求再也收不到完成事件。留在 `inflight` 里的条目会让该标签的 `wait_for networkIdle`
   * 永远等不到空闲（数的就是这张表的大小，见 {@link inflightRequestCount}；评审 r51 P2-2），所以连同暂存的「被规则处理」标记一起清掉——
   * 请求随进程作废，没有可记录的结果（不往环形缓冲里补条目）。
   */
  #dropInflight() {
    this.inflight.clear();
    this.pendingRuled.clear();
  }

  #noteBlocked(url, reason, source) {
    this.lastBlocked = { url, reason, source, at: this.now() };
    this.log(`[browser:${this.id}] 导航被拦截 source=${source} url=${String(url).slice(0, 80)}`);
    this.hooks.onBlocked({ url, reason, source });
  }

  // ───────────────────────── CDP ─────────────────────────

  /**
   * 向主会话（或子会话）发 CDP 命令；带超时，避免页面卡死时把整个 op 链拖死。
   * `Page.captureScreenshot` 不直接发，先经 `#captureExclusive` 与设备模拟互斥（原因见那里）；其余命令原样直发。
   * opts.signal：只对要排队的截图有意义——排队期间被放弃就不再发（见 `#captureExclusive`）；其余命令不排队，没有这个问题。
   * opts.transparentBackground：只对截图有意义——「透明默认背景 → 截 → 还原」整套放进同一个排他段（见 `#sendTransparent`）。
   */
  send(method, params = {}, sessionId = null, timeoutMs = CDP_TIMEOUT_MS, opts = {}) {
    if (this.#wcGone()) return Promise.reject(new BrowserError("TAB_NOT_FOUND", "标签页已关闭"));
    // 已被回收（没有渲染进程）：命令发出去只会挂到超时。先唤醒、重建 CDP 会话再发。
    // 只拦「尚未开始唤醒」的状态：唤醒途中（`#waking`）的 send 直通——与崩溃重载期间一致，自愈（ensureCdp）里的内部命令也要能发出去，不能反过来等唤醒
    if (this.#discarded) {
      return this.wake()
        .then(() => this.ensureCdp())
        .then(() => this.send(method, params, sessionId, timeoutMs, opts));
    }
    if (method === "Page.captureScreenshot") {
      const job = opts?.transparentBackground === true ? () => this.#sendTransparent(method, params, sessionId, timeoutMs) : () => this.#sendNow(method, params, sessionId, timeoutMs);
      return this.#captureExclusive(job, opts?.signal);
    }
    return this.#sendNow(method, params, sessionId, timeoutMs);
  }

  /**
   * omit_background 截图：「透明默认背景 → 截 → 还原」三条命令在同一个排他段里发（`#captureExclusive` 的 job）。
   * 以前三条各自 `send`、只有中间那条排队：两条并发的透明截图会交错成「设、设、截、还原、截」（第二张在背景已被还原之后才截，不透明），
   * 一条普通截图也可能夹在「设」与「还原」之间被截成透明底（第十轮评审 B-3）。放进同一个 job 之后，别的截图 / 模拟任务只能等这一整套结束。
   * 还原在 finally 里（截图失败 / 超时也还原，不把页面留成透明底）；还原自己失败不抛（不能盖掉截图本身的结果）——页面崩了 / 标签页已关时没有东西可还原，其余情形见下面的日志与 `#bgDirty`。
   * **「设」也在 try 里**（第十一轮评审 P3-5）：页面卡住时「设」可能超时、命令却在页面恢复后才生效——它若在 try 外，超时抛出后不会还原，
   * 页面会被晚到的「设」留成透明底；放进 try，超时之后照样补发还原（同一会话里的命令按序派发，所以还原排在晚到的「设」之后——这是对 CDP 行为的推断，
   * 没有在真页面卡死时实测；单测只钉了「设失败 / 超时也发还原」的命令序列）。
   * 还原只是善后，超时取 TRANSPARENT_RESTORE_TIMEOUT_MS（5 秒）而不是满 20 秒——页面卡死时这条本来也发不进去，多等无益、白占队列。
   * 还原失败 / 超时不抛（不能盖掉截图本身的结果 / 异常），但留一行日志（第十二轮评审 P3-6：原先 `.catch(() => {})` 一点痕迹都没有，事后没法知道这张截图之后页面可能留着透明底）；
   * 标签页已关（TAB_NOT_FOUND）时没有东西可还原，不记也不欠。还原没成功（CDP 报错 / 超时）就在 `#bgDirty` 里记一笔「欠着」，下一条截图的排他段开头补发一次 `{}`
   * （`#restoreDirtyBackground`，第十三轮评审 P3-7：页面活着、还原快速返回 CDP 错误时页面会留着透明底，之后的普通截图可能是黑底。第十二轮曾因「按序派发推断下超时的还原会在页面恢复后生效、
   * 快速失败时覆盖随页面一起没了」而不做；评审指出快速失败的另一类——页面活着——没覆盖，且「严格有序」本身没实测，所以补上，补发是幂等的）。
   * 代价：一条透明截图占队列的上限是 45 秒（「设」20 + 截 20 + 还原 5，要「设」差一点超时才应答、截图又卡住才会满）；页面整套卡死时通常 25 秒
   * （「设」超时 20 秒 → 不截图 → 还原再等 5 秒）；普通截图仍是 1 条、最长 20 秒。上一条欠着还原时，排他段开头还要先补发（最多再 5 秒）：
   * 透明截图最坏 5 + 45 = 50 秒（整套卡死时 5 + 25 = 30 秒）、普通截图最坏 5 + 20 = 25 秒（见 `#captureExclusive`；第十四轮评审 P3-4 ③：此前只写了 45 秒，没把欠账补发算进去；
   * 第十五轮评审 P3-4：「整套卡死」一句原先只给了不欠账的 25 秒，与别处的 30 秒对不上，这里并列写全）。
   * 这些数字都只是排他段里的上限：对外层 60 秒请求超时只剩 10 秒余量（单条、队列里没有别的任务时的口径，排着前序任务要按前序扣减），排他段之外的步骤也不在其中——见 `#captureExclusive` 的「对外层超时的余量」（第十六轮评审 P3-B5；第十七轮评审 B-5 补了排队扣减与 annotate / scale 两步）。
   *
   * 欠账只在**下一条截图**的排他段开头偿还：还原快速失败（页面活着、CDP 报错）时不立刻重试——队列里这时可能正排着别的截图 / 模拟任务，
   * 立刻重试要么插队、要么再排一次，收益只是少一条「下一张截图前页面还是透明底」的窗口（设计取舍，第十四轮评审 P3-4 ②；没有截图再来的话，页面就一直留着透明默认背景，
   * 直到下一次截图（补发）或 debugger 重新 attach（会话重建、覆盖随之归零）——第十八轮实测：渲染进程崩溃 + 重载**不会**清掉它（debugger 没掉线、会话还在），
   * 原先写的「直到页面自己重载」不成立）。
   */
  async #sendTransparent(method, params, sessionId, timeoutMs) {
    try {
      await this.#sendNow("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId, timeoutMs);
      return await this.#sendNow(method, params, sessionId, timeoutMs);
    } finally {
      await this.#sendNow("Emulation.setDefaultBackgroundColorOverride", {}, sessionId, Math.min(timeoutMs, TRANSPARENT_RESTORE_TIMEOUT_MS)).then(
        () => {
          this.#bgDirty.delete(sessionId ?? null);
        },
        (err) => {
          if (err?.code === "TAB_NOT_FOUND") return;
          this.#bgDirty.add(sessionId ?? null);
          this.log(`[browser:${this.id}] 透明截图后还原默认背景失败 / 超时（页面卡死或已崩溃时没有东西可还原；其余情形页面可能暂时留着透明底，下一条截图前会补发一次还原）：${err?.message || err}`);
        },
      );
    }
  }

  /**
   * 补发上一条透明截图欠下的「还原默认背景」（`#bgDirty` 里每个会话各发一条 `{}`，各最多等 TRANSPARENT_RESTORE_TIMEOUT_MS）。
   * 在 `#captureExclusive` 的排他段开头调（`#capturing` 已为真）：这样补发和接着要发的截图之间不会被别的截图 / 视口覆盖插进来。
   * 成功就不再欠；标签页已关（TAB_NOT_FOUND）没有对象，整个清掉；仍失败：主会话继续欠着（下一条截图再试），子会话（iframe 随时会消失）只补这一次、补不上就丢——
   * 否则它会每条截图白发一次、白记一行；两种都留一行日志。（目前只有 `screenshot()` 会带 transparentBackground，它固定走主会话，所以子会话这一支是泛化写法。）
   * 永不抛、不挡后面的截图（它自己的命令各有超时）；没有欠账时什么都不做（正常路径零成本）。
   * 代价：页面一直卡死时，每条截图的排他段多等一次 5 秒的补发（页面卡死时截图本来就要等满 20 秒超时）。
   * 「5 秒」的前提是 `#bgDirty` 里至多一个会话（目前只有 `screenshot()` 带透明背景、固定走主会话）：补发按会话各等最多 5 秒，若将来有别的调用方对子会话也用
   * 透明背景，欠账的会话越多这一段越长（第十五轮评审 P3-4）。
   */
  async #restoreDirtyBackground() {
    if (this.#bgDirty.size === 0) return;
    for (const sessionId of [...this.#bgDirty]) {
      try {
        await this.#sendNow("Emulation.setDefaultBackgroundColorOverride", {}, sessionId, TRANSPARENT_RESTORE_TIMEOUT_MS);
        this.#bgDirty.delete(sessionId);
      } catch (err) {
        if (err?.code === "TAB_NOT_FOUND") {
          this.#bgDirty.clear();
          return;
        }
        if (sessionId !== null) this.#bgDirty.delete(sessionId);
        this.log(`[browser:${this.id}] 补发上一条透明截图欠下的「还原默认背景」仍失败（${sessionId === null ? "继续欠着，下一条截图再试" : "子会话不再重试"}）：${err?.message || err}`);
      }
    }
  }

  /**
   * 截图（`Page.captureScreenshot`）与「设备模拟 / 视图尺寸变化」互斥：排进与 emulate / 缩放重算同一条串行队列，
   * 队列里这段时间 `#capturing` 为真，`#applySlot` 不动原生视图、截完再补摆。
   *
   * 为什么：设备模拟生效时，Chromium 处理一条截图会**临时**把页面改成模拟尺寸、截完再还原——它在开始时记下「当时的模拟参数 + 视图尺寸」，
   * 截完原样写回去。写回去之前若插进来另一件会改这两样东西的事，写回去的就是过期的值：
   *   - 另一条截图（AI 并行发的 browser_screenshot / browser_save 等感知类 op 不走 runAction，彼此不互斥）：它记下的「原始值」是第一条临时改过的值，
   *     两条都结束后页面被留在模拟尺寸（1440×900、没有缩放）而原生视图仍是缩放后的小矩形；
   *   - 一条新的视口覆盖（拖面板触发的缩放重算 / emulate）：被截图结束时写回的旧参数盖掉；
   *   - 原生视图矩形变化（拖面板）：截图结束时把视图写回成旧尺寸。
   * 结果都一样：页面画面比原生视图大、越出面板盖住别的区域，而主进程的账（fitScale / 视图矩形）是新的、面板上还写着「适应 79%」，
   * 之后同比例的重算又被「比例没变」跳过，错位一直留着。真 Electron 复现与回归：`scripts/browser-e2e/capture-emulation-race.cjs`。
   *
   * 队列里只放截图那一段 CDP 命令（不含 `screenshot()` 里取布局、解码图片的部分）：普通截图 = 1 条；omit_background 截图 = 设背景 / 截 / 还原 3 条
   * （见 `#sendTransparent`，必须在同一段里）；命令自带超时（CDP_TIMEOUT_MS = 20 秒，还原那条 5 秒）：
   * 页面卡死（JS 对话框 / 断点暂停……）时队列被堵的时长：普通截图**最长 20 秒**；透明背景截图**上限 45 秒**（整套卡死通常 25 秒，见 `#sendTransparent`）；排着多条就按条累加；
   * 上一条透明截图欠着「还原默认背景」（`#bgDirty`）时，排他段开头再多一次最多 5 秒的补发（`#restoreDirtyBackground`，第十三轮评审 P3-7；
   * 「5 秒」的前提是只欠主会话一个，见该函数的注释）——所以**欠着账时**每条的上限是：普通截图 5 + 20 = 25 秒、透明截图 5 + 45 = 50 秒、
   * 透明截图碰上整套卡死 5 + 25 = 30 秒（第十四轮评审 P3-4 ③、第十五轮评审 P3-4）。都不是永久堵死——
   * 这段时间里 emulate / reset / 缩放重算 / 视图跟随拖面板都得等；超时只是放掉互斥，Chromium 之后晚到的写回挡不住（已知边界，见契约文档）。
   * 没有设备模拟时同样走队列：多一次微任务，截图本身不变。
   *
   * **对外层超时的余量**（第十六轮评审 P3-B5）：上面这些数字只是**排他段里**的上限。bridge 对 `browser_screenshot` 用默认的 60 秒请求超时
   * （`BROWSER_DEFAULT_REQUEST_TIMEOUT_MS`，`src/lib/server/browser/bridge.ts`；这个工具没有自己的 `timeoutMs`），欠着账的透明截图 5 + 45 = 50 秒，只剩 10 秒余量（这是**单条、队列里没有别的任务**时的口径，排着前序任务时要扣减，见下；第十七轮评审 B-5）；
   * 而 `screenshot()` 在排他段**之外**还有几步，每条 CDP 命令各自最多 20 秒（`CDP_TIMEOUT_MS`），按路径逐条数（第十七轮评审 B-5 补了 annotate 与 scale 两步；第十八轮评审 R-4 再补全：
   * 漏了每条截图收尾的 `layoutMetrics()` 与 webp 缩小分支，annotate 也不是笼统的「各占 20 秒」。下面的常量与分支都是对着 `screenshot()` / `collectAnnotationItems()` 逐条读代码核对的）：
   *   · **所有路径**：开头的 `ensureCdp()`（自愈时不止一条命令）；以及**每条截图收尾**的 `layoutMetrics().catch(() => null)`（取视口 CSS 尺寸回报给 `browser_mouse`；`.catch` 只吞错误，页面不应答时仍要等满 20 秒才走到 catch）。
   *   · **annotate**（只对视口截图）：`collectAnnotationItems()` 里先一条 `layoutMetrics()`（20 秒），再按 `BATCH = 32` 个一批取 `DOM.getContentQuads`、最多取 600 个 ref，即 ⌈600 / 32⌉ = **19 批、每批最长 20 秒**
   *     （批内并行；单个失败只被静默跳过、不会提前结束，页面卡死时每批都要等满）。OOPIF 里的元素每批还要先算 `frameOffset`（沿 iframe 链每层一条 `DOM.getContentQuads`，每层最多 20 秒；同一个 frame 的结果按 sessionId + frameKey 缓存，只在第一次遇到它的那一批里付）。
   *     所以 annotate 收集段的上限不是固定一档：主 frame 元素 20 + 19 × 20 = 400 秒，OOPIF 另加。annotate 可以与 scale 同用（`screenshot-kit` 只禁它与 full_page / ref / clip / webp 同用），那样还要再加下面 scale 的两条。
   *   · **ref**：`DOM.scrollIntoViewIfNeeded` → `frameOffset`（每层 iframe 一条）→ `DOM.getContentQuads` → 取滚动偏移的 `layoutMetrics().catch`，依次串行，各最多 20 秒。
   *   · **fullPage / clip**：各一条 `layoutMetrics()`。**只给 scale**（没有 ref / fullPage / clip）：一条 `layoutMetrics()` + 一条读 innerWidth / innerHeight 的 `Runtime.evaluate`（`.catch(() => null)` 同样只吞错误、仍要等满 20 秒）。
   *   · **webp 且原图宽度超过 `maxWidth`** 的缩小分支：没有 clip 时再取一条 `layoutMetrics()`，然后**再发第二条 `Page.captureScreenshot`**（按比例缩小 scale 重截）。第二条是**第二个排他段**：重新排队、开头若还欠着账再补发一次（最多 5 秒），
   *     所以这样的截图占排他队列两次（各最长 20 秒）。png / jpeg 路径只发一条 `Page.captureScreenshot`（第十八轮 R-3 核实：capture-emulation-race.cjs 的 saveFull 是 png，只发一条）。
   * 页面「半卡」（部分命令能应答、部分要等满超时）时这些加起来可以越过 60 秒，外层先超时。
   * **排队时按前序扣减**（第十七轮评审 B-5：此前只算了排他段自己的上限）：外层 60 秒从 op 开始就计，包含在 `#enqueueEmulation` 里排队等前序任务的时间——页面卡死、AI 并行发多条截图时，
   * 第 k 条要先等前 k−1 条各自的上限（普通截图每条最长 20 秒、欠着账时 25 秒）才轮到发：第 3 条普通截图 = 2 × 20 + 自己的 20 = 60 秒，正好落在外层超时线上，更靠后的会先被外层超时。
   * 所以上面「只剩 10 秒余量」只在队列为空时成立；队列非空时，余量 = 60 秒 − 前序任务的上限之和 − 排他段之外那几步。外层超时（server 发 `cancel`）只让这次 op 放弃：`signal` 只拦「还没轮到发」的命令，
   * 已在飞的 CDP 命令仍按各自的超时走完、占着队列（见下面 `signal` 一段）。**没改**：这是余量说明，不是新增的堵死路径（每一步都有超时）；要压只能调 bridge 超时或这几个 CDP 超时，
   * 属设计取舍，也没有在真页面半卡时实测。
   * 「debugger 重新 attach 之后清掉 `#bgDirty`」**已做**（第十八轮 B5；此前因为没实测、风险不对称而没做）。真 Electron 42 / Chromium 148（macOS）实测（`scripts/browser-e2e/bg-override-reattach.cjs`）：
   *   ① detach → 重新 attach 之后，默认背景色覆盖（不透明红 / 透明都试了）**不在了**，页面回到不透明默认底——欠着的「还原」已经没有东西可还原，作废；
   *   ② 渲染进程崩溃再重载、debugger **没掉线**（`render-process-gone` 只置 `cdpReady = false`，`isAttached()` 仍为真）时覆盖**还在**——这一类欠账必须留着，
   *      所以清账只发生在「`isAttached()` 为假、真的新 `attach`」那一支（`#attachDebugger`），不是每次自愈都清。
   *   这是 Chromium 内部行为、可能随 Electron 升级变化：e2e 两边都有断言，升级后跑一遍即可发现；假 CDP 的单测只钉了「新 attach 才清、没掉线不清」的分支。
   *   顺带的实测观察（不是断言）：设备模拟的**视口覆盖**（`setDeviceMetricsOverride`）在同一次 detach → attach 之后**还在**——`#attachDebugger` 里的 `#replayEmulation` 因此是冗余的幂等重发，
   *   留着无害（按状态重发同一份覆盖），不要因为这条观察去删它（崩溃重载 / 页面重建等别的路径是否也保留没有逐一测过）。
   *
   * signal（可选）：排队等待期间调用方已放弃（op 超时 / 用户点停止）→ 出队时不再发 CDP、直接以 signal.reason 失败，不白占队列。
   * `abortable` 只能让外层 promise 立刻失败，底层命令得自己超时；排队的命令轮到时才发，不查一下就会在调用方走了之后还占着队列。
   */
  #captureExclusive(job, signal) {
    return this.#enqueueEmulation(async () => {
      const abandoned = () => signal?.reason ?? new BrowserError("CANCELLED", "截图已被放弃（排队期间 op 已超时或被停止）");
      if (signal?.aborted) throw abandoned();
      this.#capturing = true;
      try {
        // 上一条透明截图的「还原默认背景」没成功过：先补发一次，再截（第十三轮评审 P3-7；放在 signal 检查之后——被放弃的截图什么都不发）
        await this.#restoreDirtyBackground();
        // 补发最多占 5 秒（页面卡死时会等满）：这期间调用方（op 超时 / 用户点停止）可能已经放弃——再查一次，放弃了就不发这条截图
        // （第十四轮评审 P3-4 ①：原先补发之后直接 job()，白占一段队列）。补发本身已经做完：成功的欠账已清，没成功的（主会话）仍记在 `#bgDirty`、
        // 留给下一条没被放弃的截图（第十五轮评审 P3-4：此前写「欠账不动」，对补发成功的那种不准）
        if (signal?.aborted) throw abandoned();
        return await job();
      } finally {
        this.#capturing = false;
        this.#afterCapture();
      }
    });
  }

  /**
   * 截图结束（成功 / 失败 / 超时都走这里，在 `#captureExclusive` 的 finally 里调）：补摆被推迟的视图矩形，再显示被扣住的视图（`#applyVisible`）。
   * 绝不抛出：finally 里抛错会盖掉截图本身的结果 / 异常（`view.setBounds` 在视图刚被销毁时会抛）。三步各自 try——前一步失败不能让后一步不来。
   * 「显示被扣住」的放开看矩形有没有真的摆成：补摆成功（`#applySlot` 顺带放开）或视图在停车场里（矩形本来就是停车场尺寸）才显示；
   * 补摆抛错、矩形还是停车场尺寸时继续藏着，兜底重摆一次（`#scheduleHeldShowRetry`），仍不行就等下一次摆放成功再放开——
   * 不能为「别让视图一直藏着」把 1280×800 的视图显示出来盖住主窗口（第十轮评审 B-1；重试与 `#applyVisible` 的旁路封堵是第十一轮评审 P3-2）。
   */
  #afterCapture() {
    try {
      if (this.#slotDeferred) {
        this.#slotDeferred = false;
        this.#applySlot(); // 截图期间被推迟的摆放：按最新槽位补摆一次
      }
    } catch (err) {
      this.log(`[browser:${this.id}] 截图结束后补摆视图矩形出错（已忽略）：${err?.message || err}`);
    }
    try {
      // 截图在飞时被停进停车场、矩形还没摆：此刻补成 PARKING_BOUNDS。这期间又被搬回主窗口（#slot 非空）就不用了，上面的 #applySlot 已按槽位摆过
      if (this.#parkDeferred) {
        this.#parkDeferred = false;
        if (!this.#slot && !this.destroyed && this.parentWindow) {
          this.view.setBounds({ ...PARKING_BOUNDS });
          this.#atParkingBounds = true;
        }
      }
    } catch (err) {
      this.log(`[browser:${this.id}] 截图结束后摆停车场矩形出错（已忽略）：${err?.message || err}`);
    }
    try {
      // 被扣住的显示：上面补摆成功时 #applySlot 已经放开了。走到这里还扣着，只有两种可能——
      //   · 视图没有槽位（在停车场里，矩形本来就该是 PARKING_BOUNDS）→ 照常放开；
      //   · 有槽位、矩形却还是停车场尺寸（上面的 setBounds 抛了，#applySlot 没走到「矩形已换」那一步）→ 不放：此刻显示 = 一块 1280×800 的视图盖在主窗口上，
      //     正是 B1 要避免的；继续藏着，并兜底重摆一次（#scheduleHeldShowRetry，第十一轮评审 P3-2：原先没有重试，面板会一直空白到下一次拖动 / 切换），
      //     重摆也失败就等下一次摆放成功（拖面板 / 切标签页 / 重挂载，都经 #applySlot）再显示（第十轮评审 B-1）。
      if (this.#showHeld) {
        if (this.#slot && this.#atParkingBounds) this.#scheduleHeldShowRetry();
        else this.#releaseShowHeld();
      }
    } catch (err) {
      this.log(`[browser:${this.id}] 截图结束后显示视图出错（已忽略）：${err?.message || err}`);
    }
  }

  #sendNow(method, params, sessionId, timeoutMs) {
    if (this.#wcGone()) return Promise.reject(new BrowserError("TAB_NOT_FOUND", "标签页已关闭"));
    // 缩放适配生效时，AI 给的是页面 CSS 坐标、CDP 输入要的是视图坐标：在这唯一的出口统一乘 scale（契约 §14.4；全仓只有这里碰 debugger.sendCommand）
    const wire = this.#inputScale < 1 ? scaleInputParams(method, params, this.#inputScale) : params;
    let p;
    try {
      const dbg = this.wc.debugger;
      p = sessionId ? dbg.sendCommand(method, wire, sessionId) : dbg.sendCommand(method, wire);
    } catch (err) {
      // 检查与访问之间 wc 被销毁：同步抛出变成 rejection，调用方统一按「标签页已关闭」处理
      return Promise.reject(new BrowserError("TAB_NOT_FOUND", `标签页已关闭（${String(err?.message || err).slice(0, 60)}）`));
    }
    return withTimeout(p, timeoutMs, method);
  }

  /**
   * 契约 §15.1：注册「CDP 会话初始化」钩子 `fn(sessionId | null)`（null = 主会话）。
   * 每次主会话（重新）attach 与每个 OOPIF 子会话挂接时都会调用（域启用之后、页内脚本安装之后），所以模块的 CDP 开关（`Fetch.enable` /
   * `Network.setCacheDisabled` / `Audits.enable` …）放这里就能在 debugger 重连、新子 frame 上自动重放。钩子出错只记日志、不影响初始化。
   * 返回取消函数。已经在跑的会话不会补调：要立刻生效请自己对 {@link cdpSessionIds} 逐个调一遍。
   */
  addSessionHook(fn) {
    this.sessionHooks.add(fn);
    return () => this.sessionHooks.delete(fn);
  }

  /**
   * 第二十三轮 R23-3：注册「早钩子」`fn(sessionId | null)`——会话初始化一开始就与各域的 enable **并行**发出（`#setupSession` 里先于 `Target.setAutoAttach` / 页内脚本安装 / 普通会话钩子），
   * 只给「不依赖任何 enable、越早越好」的命令用（页内权限桩的 `Page.addScriptToEvaluateOnNewDocument` + 当前文档补一遍 `Runtime.evaluate`）。
   * 为什么：跨站 iframe（OOPIF）的会话是在子页面已经开始运行之后才挂上的，普通钩子排在 setup 末尾（域 enable → setAutoAttach → 页内脚本安装之后），页面第一批脚本可能先于桩运行；
   * 早钩子把它提前到与域 enable 并行的第一批命令里。省下的 CDP 来回数是读代码估的、没有实测；实测的是效果：作者机器（macOS / Electron 42.4.0）上改前桩比 iframe 的第一个脚本晚 4.5~27.5 毫秒，
   * 改后连续 3 轮每轮 8 次共 24/24 次已就位——是缩小窗口、不是消除（样本量与口径见 docs/BROWSER-AUTOMATION.md §19.3）。语义与 {@link addSessionHook} 相同（主会话重连 / 每个子会话都会调；出错只记日志、不影响初始化），
   * 区别有两点：一是时机；二是**迟到登记的钩子会补调**——对已经跑过早钩子这一批、且仍存在的会话各补调一次（第二十四轮 R24-1）。
   * 为什么要补：收养的 `window.open` 弹窗不用先 `loadURL`，构造函数里就同步跑完了主会话初始化的第一步（早钩子那一批），而调用方（`createTab`）登记钩子在 `new BrowserTab()` 返回之后——
   * 此前弹窗的主会话从来没有跑过权限闸的桩钩子（真 Electron 复现：弹窗里 `permissions.query` 读到 denied、桩标记不存在、没有任何记录）。
   * 普通 tab 登记时还没有任何会话跑过早钩子（先 `loadURL("about:blank")` 再 attach），不会补调、也不会重复调。补调不等结果（出错只记日志）；早钩子**不能**假设域已启用。返回取消函数。
   * 同一个函数登记第二次（第二十五轮 N-4）：集合本来就去重，补调也不能再来一遍——它已经登记过，对存活的会话要么在这一批的拷贝里、要么已经补调过；直接返回取消函数。
   * 两点限制（第二十六轮 T-3 / T-4）：① 重复登记返回的取消函数与第一次的删的是**同一条**集合条目——任一份取消，都会把它摘掉（另一份随之失效；`tests/browser-tab-eval-in-frames.test.ts` 把这当预期行为）；
   * ② 「不漏、不重」只在同一个函数**没有被取消再重新登记**时成立：它在这一批进行中先取消、再重新登记，会被调两次（补调一次；这一批的循环里一次——它又回到集合里了）。
   * 目前唯一的登记方（权限闸的 `bindTab`，每个 tab 登记一次、丢弃返回的取消函数）不会这样做，桩的重复安装也基本无害（页内脚本自带幂等保护、只包一层；最坏多留一条同样的新文档脚本），
   * 所以没有加「按批记已调用」的代数去重；以后若出现取消再登记的调用方，在 `#runEarlyHooks` / 这里按批记录已调的钩子即可。
   */
  addEarlySessionHook(fn) {
    const cancel = () => this.earlySessionHooks.delete(fn);
    if (this.earlySessionHooks.has(fn)) return cancel;
    this.earlySessionHooks.add(fn);
    // tab 已销毁时不必另判：`#callEarlyHook` 开头就放弃（第二十六轮 X-1：此前这里套着一层 `if (!this.destroyed)`，被那处守卫完全遮住——删掉它没有任何行为变化）
    for (const sessionId of [...this.earlySessionsRan]) {
      // 子会话已经没了（detach / 自愈清表）：记录一并作废，不对它补调
      if (sessionId !== null && !this.children.has(sessionId)) {
        this.earlySessionsRan.delete(sessionId);
        continue;
      }
      void this.#callEarlyHook(fn, sessionId);
    }
    return cancel;
  }

  /** 当前所有 CDP 会话 id：`null`（主会话）+ 全部 OOPIF 子会话 */
  cdpSessionIds() {
    return [null, ...this.children.keys()];
  }

  /** 契约 §15.1：tab 销毁时调用（模块释放 timer / 文件句柄等）；返回取消函数 */
  addDestroyHook(fn) {
    this.destroyHooks.add(fn);
    return () => this.destroyHooks.delete(fn);
  }

  /**
   * R6-09：订阅「页面执行上下文已失效」`fn(reason)`，reason ∈ `crash`（渲染进程退出）/ `navigate`（跨文档导航已提交，含换进程）/ `detach`（debugger 断开）。
   * 为什么需要：调试器暂停态此前只靠 `Debugger.resumed` 清——这三种情况都不会再来 `resumed`，`tab.debugPause` 清不掉，入口闸门把该 tab 永久锁死。
   * tab 销毁走 destroyHook（不在这里）。回调出错只记日志；返回取消函数。
   */
  addContextLostHook(fn) {
    this.contextLostHooks.add(fn);
    return () => this.contextLostHooks.delete(fn);
  }

  #fireContextLost(reason) {
    for (const fn of [...this.contextLostHooks]) {
      try {
        fn(reason);
      } catch (err) {
        this.log(`[browser:${this.id}] 上下文失效钩子出错（已忽略）：${err?.message || err}`);
      }
    }
  }

  /**
   * E2·P1：订阅「设备模拟已落地」`fn({ next, prev, patch })`（成功才调；失败回滚时不调）。
   * 页面权限用它在 `emulate` 设置定位时记下「当时在哪个 origin」，让定位模拟只对该 origin 免提示。回调出错只记日志。返回取消函数。
   */
  addEmulationHook(fn) {
    this.emulationHooks.add(fn);
    return () => this.emulationHooks.delete(fn);
  }

  /** 契约 §15.1：取 / 建某个模块的 tab 级私有状态 */
  getExt(key, factory) {
    if (!this.ext.has(key)) this.ext.set(key, factory());
    return this.ext.get(key);
  }

  /** 订阅 CDP 事件（actions 里的拖拽拦截等用）；返回取消函数 */
  onCdpEvent(fn) {
    this.cdpListeners.add(fn);
    return () => this.cdpListeners.delete(fn);
  }

  async #init() {
    // 必须先有一次导航：没有渲染进程的空视图上 debugger.attach 后 Page.enable 会一直挂住（实测）。
    // 收养的弹窗 wc 不需要：Chromium 已为它发起了初始导航（探针实测：不 loadURL，弹窗直接加载目标页；这里再 loadURL 反而会打断它）
    if (!this.adopted) await this.wc.loadURL("about:blank").catch(() => {});
    await this.#attachDebugger();
  }

  /**
   * @param {{ queueReplay?: boolean }} [opts] queueReplay：自愈（`ensureCdp` 发现 `cdpReady` 为假或 debugger 掉了）时，模拟重放排进模拟队列、等在飞的截图结束再发。
   *   首次初始化 / 初始化恢复不排队：那时没有任何模拟状态，重放是空操作（`#recoverInit` 的结果还会被并发调用共用，里面排队可能让队列里的任务等自己）。
   */
  async #attachDebugger({ queueReplay = false } = {}) {
    const dbg = this.wc.debugger;
    if (!dbg.isAttached()) {
      dbg.attach("1.3");
      // 全新的调试会话 ⇒ 上一条会话里欠着「还原」的默认背景色覆盖已经不在了，欠账作废（第十八轮 B5，真 Electron 42 / Chromium 148 实测：detach → attach 之后
      // `Emulation.setDefaultBackgroundColorOverride` 的覆盖归零、页面回到不透明默认底）。**只在真的新 attach 时清**：渲染进程崩溃重载而 debugger 没掉线的那一类
      // （`render-process-gone` 只置 `cdpReady = false`，`isAttached()` 仍为真）会话还在、覆盖也还在（同一实测），欠账必须留着，下一条截图开头才能还原。
      // 同步清、紧跟在 attach 之后（中间没有 await）：别的调用在这两步之间插不进来；清完之后才发生的「设 / 还原失败」会照常重新记欠。
      this.#bgDirty.clear();
      // 同理：旧会话里注册的新文档脚本随旧会话消失、旧编号作废（真 Electron 42 实测，见 `debuggerEpoch`）——换代、清空 tab 自己的编号表。同样同步、中间没有 await；
      // 排在清欠账之后只是为了让「attach 之后紧跟清欠账」这条源码契约（tests/browser-emulation-fit.test.ts）原样成立。
      this.debuggerEpoch += 1;
      this.scriptIds.clear();
    }
    if (!this.dbgBound) {
      this.dbgBound = true;
      // 主会话的 sessionId：真 Electron 给的是空串 ""（不是 undefined / null），用 ?? 归一不掉；
      // 必须是 null，否则 isoContexts 的键会分裂成 `main:<frame>`（初始化时写）与 `:<frame>`（事件里写），
      // 前者过期后永远清不掉，mainFrameId 也不随导航更新（Page.frameNavigated 判的是 sessionId === null），
      // 导致隔离世界里的 overlay / 资源计时补录第一次导航之后全打到过期的 context 上（被 catch 静默吞掉）
      dbg.on("message", (_e, method, params, sessionId) => this.#onCdpMessage(method, params, sessionId || null));
      dbg.on("detach", (_e, reason) => {
        this.cdpReady = false;
        // debugger 断开：本地的缩放账归 1；重新 attach 后由 #replayEmulation 按状态重放视口覆盖（第十八轮实测：Chromium 其实会保留 detach 前的视口覆盖，
        // 重放只是幂等地再发一遍，见 `#captureExclusive` 的 JSDoc；默认背景色覆盖则会随 detach 丢，由 `#attachDebugger` 清 `#bgDirty`）
        this.#inputScale = 1;
        this.#fitScale = 1;
        // detach 事件的 reason：Electron 文档只说它是「断开原因」的字符串，有哪些取值、是否因场景而异都没有逐一核实（第二十轮评审 R20-18：此前写成了事实）；本实现只把它写进日志、不据此分支，
        // 清 `#bgDirty` 也不挂在这个处理器上，而是在 `#attachDebugger` 里按「`isAttached()` 为假、真的新 attach」判（第十八轮 B5）
        this.log(`[browser:${this.id}] debugger 断开 reason=${reason}`);
        this.#fireContextLost("detach");
      });
    }
    await this.#setupSession(null);
    this.cdpReady = true;
    // 主 frame 同步与输入锁不依赖模拟状态，排在模拟重放**之前**（第十一轮评审 P3-4）：自愈重放要排进模拟队列、等在飞的截图结束（普通截图最长 20 秒，透明背景截图上限 45 秒；上一条欠着还原时各再多最多 5 秒的补发），
    // `cdpReady` 此刻已经为真、别的调用不会再等这次 attach——锁若排在重放后面，AI 驱动期间（desiredIgnore）用户的鼠标键盘会在这段等待里漏进页面。
    // 控制权在 CDP 就绪前就可能已经切到 ai（新 tab 诞生于 AI 驱动期间）：这里补上锁
    await this.#syncMainFrameId();
    if (this.desiredIgnore) await this.#applyIgnore(true);
    // debugger 重新 attach 之后：默认背景色覆盖会丢（`#bgDirty` 已在 `#attachDebugger` 开头清掉），**视口覆盖实测仍在**（第十八轮 B5 实测，见 `#captureExclusive` 的 JSDoc；
    // 第二十轮评审 R20-18 订正此前「之前的覆盖都没了」的说法）——所以这里按 tab 上存的状态重放是幂等地再发一遍、不是在补丢掉的东西（只对主会话，OOPIF 子会话不处理）
    await this.#replayEmulation(queueReplay);
    this.#applySlot(); // 重放里的缩放比例可能变了：视图跟着收成对应大小
  }

  /**
   * 每次 op 前确认 CDP 可用，不可用就自愈（重新初始化会话）。
   * 渲染进程崩溃 + 重载**不一定**让 debugger 掉线（第十八轮实测，macOS Electron 42 / Chromium 148）：`render-process-gone` 只置 `cdpReady = false`、`isAttached()` 仍为真，
   * 此时自愈走的是「重新初始化」、**不是**新 `attach`（会话与默认背景色覆盖都还在——所以 `#bgDirty` 不能在这里清）；只有 debugger 真的掉线（`isAttached()` 为假）才会走到新 `attach`。
   * 这是 Chromium 内部行为、没有在别的平台 / 版本验证过；`#attachDebugger` 与 `#captureExclusive` 的注释记着依据与边界。
   */
  ensureCdp() {
    return this.#ensureCdp(false);
  }

  /**
   * @param {boolean} inQueue 调用方此刻正占着模拟队列（`#applyEmulationNow` 在队列里跑）：自愈里的模拟重放直接发、不再排队——
   *   排进自己所在的队列 = 等自己，死锁。队列外的调用方（每个 op 前的 `ensureCdp()`）自愈时，重放要排队：它发的是视口覆盖，
   *   与在飞的截图交叉会被截图结束时写回的旧参数盖掉（第十轮评审 B-2；原先自愈路径绕过了截图 / 模拟互斥）。
   */
  async #ensureCdp(inQueue) {
    if (this.#wcGone()) throw new BrowserError("TAB_NOT_FOUND", "标签页已关闭");
    // 被回收的标签：先把渲染进程复活（reload、等加载结束、重建 CDP 会话——这三步都在唤醒那一次里做完，见 wake）。
    // 队列内的调用方（模拟应用里的自愈）不会碰到回收态：回收要求 CDP 就绪且没有在飞的任务，唤醒也由队列外的 ensureCdp 先做
    if (!inQueue && (this.#discarded || this.#waking)) {
      await this.#awaitAwake();
      if (this.#wcGone()) throw new BrowserError("TAB_NOT_FOUND", "标签页已关闭");
    }
    try {
      await this.ready;
    } catch (err) {
      // 构造时的一次性初始化失败（首次导航 / attach 抛错）。此前 this.ready 永久 rejected，这个 tab 此后每个 op 都失败、
      // AI 只看到同一句晦涩的内部错误（评审 R1-21）：这里再试一次，仍失败就给出可操作的指引
      await this.#recoverInit(err);
    }
    if (this.#wcGone()) throw new BrowserError("TAB_NOT_FOUND", "标签页已关闭");
    await this.#healCdpIfNeeded(inQueue);
  }

  /**
   * CDP 没就绪（渲染进程崩溃 / 回收后复活 / debugger 掉线）就自愈，就绪了什么也不做。从 {@link #ensureCdp} 拆出来，是为了唤醒的收尾（{@link #doWake}）也能直接用：
   * 它自己就是 `#waking` 那一次，走 `ensureCdp` 开头的「等唤醒」会等到自己（死锁）。调用方保证 tab 此刻没被销毁（销毁了 → 里面的 CDP 命令会报错，由调用方的 catch 处理）。
   * @param {boolean} inQueue 同 {@link #ensureCdp}
   */
  async #healCdpIfNeeded(inQueue) {
    if (!this.cdpReady || !this.wc.debugger.isAttached()) {
      if (inQueue) {
        // 队列内（模拟应用里的自愈）：自己做一次、重放不排队；不等队列外的那一次（它的重放要排进此刻被我们占着的队列）
        this.children.clear();
        this.isoContexts.clear();
        await this.#attachDebugger({ queueReplay: false });
        return;
      }
      // 队列外（每个 op 前的 ensureCdp / 权限闸的 kickCdpHeal）：同一时刻只做一次，后到的等同一次（P3-2）。成败共用：失败时等的人拿到同一个错误（不进下一轮）。
      // 醒来后重判（第二十五轮 N-2）：单飞结束时页面可能又崩了，仍没就绪就再来一轮，最多 CDP_HEAL_MAX_ROUNDS 轮（见该常量）；
      // 释放登记（下面的 release）先于所有等待者的续行（它是在第一个等待者之前挂上的），所以续行里 `#healFlight` 已经是 null、第二轮由第一个醒来的调用方发起，其余的并进它。
      // 第二十六轮 T-5：醒来后 tab 已关就和函数开头一样抛 TAB_NOT_FOUND（此前这里是静默 return，与开头不一致）；轮数用完后放行前再判一次（见循环之后）。
      for (let round = 0; round < CDP_HEAL_MAX_ROUNDS; round++) {
        if (round > 0) {
          if (this.#wcGone()) throw new BrowserError("TAB_NOT_FOUND", "标签页已关闭");
          if (this.cdpReady && this.wc.debugger.isAttached()) return;
        }
        if (this.#healFlight === null) {
          const flight = { promise: null };
          flight.promise = (async () => {
            this.children.clear();
            this.isoContexts.clear();
            await this.#attachDebugger({ queueReplay: true });
          })();
          this.#healFlight = flight;
          const release = () => {
            if (this.#healFlight === flight) this.#healFlight = null;
          };
          flight.promise.then(release, release);
        }
        await this.#healFlight.promise;
      }
      // 轮数用完（页面可能在反复崩溃）：放行前最后判一次。tab 已关 → TAB_NOT_FOUND；仍没就绪 → 写一行日志再放行（不抛：由调用方的命令自己报错、有机会赶上恢复）——
      // 没有这行日志，用户 / AI 只会看到后续命令等满超时（20 秒）才失败，Flowship 自己的日志里也看不出是自愈追不上（第二十六轮 T-5）
      if (this.#wcGone()) throw new BrowserError("TAB_NOT_FOUND", "标签页已关闭");
      if (!this.cdpReady || !this.wc.debugger.isAttached()) {
        this.log(`[browser:${this.id}] CDP 自愈已重试 ${CDP_HEAL_MAX_ROUNDS} 轮、调试连接仍未就绪（页面可能在反复崩溃），不再追，交给后续命令自己报错`);
      }
    }
  }

  /** 初始化失败的恢复：只重试一次（并发调用共用同一次），结果被缓存——成功后 ready 视为就绪，失败后每次都直接给同一条指引 */
  #recoverInit(firstErr) {
    if (this.initRecovery === null) {
      this.initRecovery = (async () => {
        this.log(`[browser:${this.id}] 初始化失败，重试一次：${firstErr?.message || firstErr}`);
        this.children.clear();
        this.isoContexts.clear();
        try {
          await this.#attachDebugger();
          this.ready = Promise.resolve();
        } catch (err) {
          this.log(`[browser:${this.id}] 初始化重试仍失败：${err?.message || err}`);
          throw new BrowserError(
            "INTERNAL",
            `该标签页的调试连接初始化失败（${String(err?.message || err).slice(0, 80)}），无法操作：请用 browser_tabs close 关闭它，再 new 一个新标签页`,
          );
        }
      })();
      // 失败结果会被后续调用再次 await；先挂个空 catch，避免第一次没人 await 时变成未处理的 rejection
      this.initRecovery.catch(() => {});
    }
    return this.initRecovery;
  }

  async #syncMainFrameId() {
    try {
      const r = await this.send("Page.getFrameTree", {});
      this.mainFrameId = r?.frameTree?.frame?.id ?? this.mainFrameId;
    } catch {
      /* 取不到就等 frameNavigated 事件补 */
    }
  }

  /**
   * 跑一个早钩子（出错只记日志）；永远不 reject。tab 已销毁就不跑（第二十五轮 N-3）：销毁时钩子集合被清空，但初始化里手上还有一份拷贝、补调也可能刚好排在销毁之后——
   * 此时 CDP 命令必然失败，只会多写一行误导的「桩装不上」日志（OAuth 之类立刻关闭的弹窗上会出现）。
   * 这是早钩子路径上唯一的「已销毁就不跑」判断：初始化循环与迟到登记的补调都经过它（第二十六轮 X-1）；
   * 已经发出命令、在飞的那一个挡不住——它失败后是否记日志由钩子自己判断（权限闸的桩钩子在 catch 里判 `tab.destroyed`，第二十六轮 T-6）。
   */
  async #callEarlyHook(hook, sessionId) {
    if (this.destroyed) return;
    try {
      await hook(sessionId);
    } catch (err) {
      this.log(`[browser:${this.id}] 会话早钩子出错（已忽略）：${err?.message || err}`);
    }
  }

  /**
   * 跑完所有早钩子（顺序执行，每个出错只记日志）；永远不 reject——它与域启用放在同一个 Promise.all 里，不能让钩子的错误拖垮会话初始化。
   * 「这个会话已经跑过早钩子这一批」的登记与钩子清单的拷贝在**同一段同步代码**里完成（第一个 await 之前）：之后登记的钩子不在这份拷贝里，
   * 由 {@link addEarlySessionHook} 补调；这之前登记的在拷贝里，不会被补调——不漏、不重。
   * 前提（第二十六轮 T-3）：同一个函数没有在这一批进行中「先取消、再重新登记」——那样它会被调两次（补调一次 + 这里的循环一次），限制与取舍写在 {@link addEarlySessionHook}。
   */
  async #runEarlyHooks(sessionId) {
    for (const k of [...this.earlySessionsRan]) if (k !== null && !this.children.has(k)) this.earlySessionsRan.delete(k);
    this.earlySessionsRan.add(sessionId);
    for (const hook of [...this.earlySessionHooks]) {
      // 拷贝之后、轮到它之前被取消 / 销毁清空的钩子不再调（第二十五轮 N-3）
      if (!this.earlySessionHooks.has(hook)) continue;
      await this.#callEarlyHook(hook, sessionId);
    }
  }

  /** 一个会话（主 / OOPIF 子会话）的统一初始化：（早钩子 ∥ 域启用）→ 自动挂接 → 绑定 → 页内脚本 → 普通会话钩子 */
  async #setupSession(sessionId) {
    const s = (method, params) => this.send(method, params ?? {}, sessionId);
    // 早钩子（R23-3）与各域的 enable 同一时刻发出：不等 enable 的来回，页内权限桩因此比页面第一批脚本更有机会先到位
    const early = this.#runEarlyHooks(sessionId);
    await Promise.all([
      s("Page.enable"),
      s("Runtime.enable"),
      s("DOM.enable"),
      s("Network.enable", { maxTotalBufferSize: 2_000_000, maxResourceBufferSize: 500_000 }),
      s("Log.enable"),
      s("Emulation.setFocusEmulationEnabled", { enabled: true }),
      early,
    ]);
    await s("Target.setAutoAttach", AUTO_ATTACH_PARAMS);
    await this.#installPageScripts(sessionId);
    for (const hook of [...this.sessionHooks]) {
      try {
        await hook(sessionId);
      } catch (err) {
        this.log(`[browser:${this.id}] 会话钩子出错（已忽略）：${err?.message || err}`);
      }
    }
  }

  async #installPageScripts(sessionId) {
    const { PAGE_WORLD_NAME, RECORDER_BINDING, buildPageScript } = this.pageScripts;
    const source = buildPageScript({ recordValues: this.recordValues });
    const s = (method, params) => this.send(method, params ?? {}, sessionId);
    await s("Runtime.addBinding", { name: RECORDER_BINDING, executionContextName: PAGE_WORLD_NAME });
    // 同一会话重复安装（崩溃自愈 / 回收后唤醒 / 初始化重试）：debugger 没掉线时上一轮注册的新文档脚本还在（会话状态随它保留，见 `#attachDebugger` 的注释），
    // 不先摘掉就每重装一次多叠一份、无上限累积（评审 r55 待验证项）。叠了不出错，也不会让新文档「按旧配置起」：页内脚本自带幂等保护，
    // 重复执行时各自按烧进去的 recordValues 重新 `configure`，后执行（= 后注册）的赢（真 Electron 42 实测：同一会话连续注册 12 个脚本，新文档里按注册顺序 1..12 执行，跨过 9 → 10 也不是字典序）；真实代价是每个新文档多跑 N 遍脚本，
    // 外加 `setRecordValues` 只摘得掉 `scriptIds` 里记着的最新一份、旧份永远留着（评审 r56 订正了这里原先「旧份会让新文档按旧配置起」的说法）。
    // 两次安装并发（自愈队列内外各一次）仍可能各读到同一个旧编号、各注册一份而叠出一份，同样只是多一份幂等脚本，不处理。
    // CDP 没有「列出已注册新文档脚本」的接口，但能间接观测（让每份脚本往页面里写个标记，看新文档里跑了几份）——真 Electron 42 实测：渲染进程崩溃重载而 debugger 没掉线时注册保留，
    // debugger detach → 重新 attach 后注册消失（见 docs/BROWSER-AUTOMATION.md §22.7）。
    // permission-gate 的 `installQueryStub` / `installNotifOnSession` 同样摘旧的（带 `debuggerEpoch` 比对）。debugger 重新 attach 过的话编号表已在 `#attachDebugger` 里清空，
    // 这里不会拿旧会话的编号去摘（评审 r57 P3-4）；摘除命令本身失败（会话 / 页面正在销毁等）忽略即可
    const scriptKey = sessionId ?? "main";
    const stale = this.scriptIds.get(scriptKey);
    if (stale) {
      this.scriptIds.delete(scriptKey);
      await s("Page.removeScriptToEvaluateOnNewDocument", { identifier: stale }).catch(() => {});
    }
    const added = await s("Page.addScriptToEvaluateOnNewDocument", { source, worldName: PAGE_WORLD_NAME });
    if (added?.identifier) this.scriptIds.set(scriptKey, added.identifier);
    // 已存在的 frame：新文档脚本只对「之后创建的文档」生效，所以对现有 frame 也手动装一遍（脚本自带幂等保护）
    const tree = (await s("Page.getFrameTree"))?.frameTree;
    const frames = [];
    const walk = (n) => {
      if (!n?.frame) return;
      frames.push(n.frame.id);
      for (const c of n.childFrames ?? []) walk(c);
    };
    walk(tree);
    await Promise.all(
      frames.map(async (frameId) => {
        try {
          const { executionContextId } = await s("Page.createIsolatedWorld", { frameId, worldName: PAGE_WORLD_NAME });
          this.isoContexts.set(`${sessionId ?? "main"}:${frameId}`, executionContextId);
          await s("Runtime.evaluate", { expression: source, contextId: executionContextId, silent: true });
        } catch {
          /* frame 正好在导航 / 已销毁：新文档脚本会兜住 */
        }
      }),
    );
  }

  /** 录制配置变化（config 消息）：重装页内脚本使「新文档」按新配置启动，并让现有文档立刻生效 */
  async setRecordValues(on) {
    this.recordValues = on === true;
    if (!this.cdpReady) return;
    try {
      const expression = `globalThis.__flowship && globalThis.__flowship.configure({recordValues:${this.recordValues}})`;
      await Promise.all(
        [...this.isoContexts.entries()].map(([key, contextId]) =>
          this.send("Runtime.evaluate", { expression, contextId, silent: true }, this.#sessionOfKey(key)).catch(() => {}),
        ),
      );
      // 新文档的脚本源码里烧进了 recordValues：换掉旧注册
      for (const [key, identifier] of [...this.scriptIds.entries()]) {
        const sid = key === "main" ? null : key;
        await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sid).catch(() => {});
        this.scriptIds.delete(key);
        const source = this.pageScripts.buildPageScript({ recordValues: this.recordValues });
        const added = await this.send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source, worldName: this.pageScripts.PAGE_WORLD_NAME },
          sid,
        ).catch(() => null);
        if (added?.identifier) this.scriptIds.set(key, added.identifier);
      }
    } catch (err) {
      this.log(`[browser:${this.id}] 更新录制配置失败：${err?.message || err}`);
    }
  }

  #sessionOfKey(key) {
    const sid = key.slice(0, key.indexOf(":"));
    return sid === "main" ? null : sid;
  }

  #onCdpMessage(method, params, sessionId) {
    for (const l of this.cdpListeners) {
      try {
        l(method, params, sessionId);
      } catch {
        /* 监听者出错不能影响分发 */
      }
    }
    switch (method) {
      case "Target.attachedToTarget":
        this.#onAttached(params, sessionId);
        return;
      case "Target.detachedFromTarget": {
        const sid = params?.sessionId;
        if (sid) {
          this.children.delete(sid);
          for (const k of [...this.isoContexts.keys()]) if (k.startsWith(`${sid}:`)) this.isoContexts.delete(k);
          this.scriptIds.delete(sid);
        }
        return;
      }
      case "Page.frameNavigated": {
        const f = params?.frame;
        if (f && !f.parentId && sessionId === null) this.mainFrameId = f.id;
        return;
      }
      case "Runtime.executionContextCreated": {
        const c = params?.context;
        if (c?.name === this.pageScripts.PAGE_WORLD_NAME && c.auxData?.frameId) {
          this.isoContexts.set(`${sessionId ?? "main"}:${c.auxData.frameId}`, c.id);
        }
        return;
      }
      case "Runtime.executionContextDestroyed": {
        const id = params?.executionContextId;
        this.#dropBindingBuckets(sessionId, id);
        for (const [k, v] of [...this.isoContexts.entries()]) {
          if (v === id && this.#sessionOfKey(k) === sessionId) this.isoContexts.delete(k);
        }
        return;
      }
      case "Runtime.executionContextsCleared": {
        this.#dropBindingBuckets(sessionId, null);
        for (const k of [...this.isoContexts.keys()]) if (this.#sessionOfKey(k) === sessionId) this.isoContexts.delete(k);
        return;
      }
      case "Runtime.bindingCalled":
        this.#onBinding(params, sessionId);
        return;
      case "Runtime.consoleAPICalled":
        this.#onConsole(params);
        return;
      case "Runtime.exceptionThrown":
        this.#onException(params);
        return;
      case "Log.entryAdded":
        this.#onLogEntry(params);
        return;
      case "Network.requestWillBeSent":
      case "Network.responseReceived":
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        this.#onNetwork(method, params, sessionId);
        return;
      // E2·S3 B1：WebSocket 帧 / SSE 事件 / 内存缓存命中（采集逻辑在 net-streams.mjs）
      case "Network.webSocketCreated":
      case "Network.webSocketWillSendHandshakeRequest":
      case "Network.webSocketHandshakeResponseReceived":
      case "Network.webSocketFrameSent":
      case "Network.webSocketFrameReceived":
      case "Network.webSocketFrameError":
      case "Network.webSocketClosed":
      case "Network.eventSourceMessageReceived":
        try {
          this.streams.handle(method, params, sessionId);
        } catch (err) {
          this.log(`[browser:${this.id}] 流式网络事件处理出错（已忽略）：${err?.message || err}`);
        }
        return;
      case "Network.requestServedFromCache": {
        const cached = this.inflight.get(`${sessionId ?? "main"}:${params?.requestId}`);
        if (cached) cached.cache = "fromMemoryCache";
        return;
      }
      case "Page.javascriptDialogOpening":
        this.#onDialog(params, sessionId);
        return;
      case "Page.javascriptDialogClosed":
        // 对话框被别的途径收掉了（页面导航 / 渲染进程换血）：挂起状态不能残留
        this.#onDialogClosed(sessionId);
        return;
      default:
    }
  }

  #onAttached(params, parentSessionId) {
    const { sessionId, targetInfo } = params ?? {};
    if (!sessionId) return;
    if (targetInfo?.type !== "iframe") {
      // 正常到不了这里：AUTO_ATTACH_PARAMS 带了 iframe 过滤器，worker / service worker 根本不会被附加。
      // **绝不能**在这里回 Target.detachFromTarget（以前的做法）：Electron 42.4.0（Chromium 148）上，页面一创建 Web Worker
      // （baidu.com 首页就会起 blob: Worker），对它的会话发 detachFromTarget 会让主进程 SIGSEGV 直接闪退（2026-11-10 v1.9.46 事故）。
      // 万一过滤器哪天失效漏进来：留着不动即可，没人往这个会话发命令，开销可以忽略。
      return;
    }
    this.children.set(sessionId, { sessionId, targetId: targetInfo.targetId, parentSessionId: parentSessionId ?? null });
    // OOPIF 子会话：与主会话同一套初始化（探针 T6：子会话读树、录制器 / 绑定也要各装一份）
    void this.#setupSession(sessionId).catch((err) => {
      this.log(`[browser:${this.id}] 子会话初始化失败：${err?.message || err}`);
    });
  }

  /**
   * 取一个令牌：先过本 frame 的桶（容量 BINDING_BUCKET_CAPACITY、每秒补 BINDING_REFILL_PER_SEC），再过 tab 级总桶；任一为空返回 false。
   * 先扣 frame 桶：灌水的 frame 先烧光自己的令牌被拒，碰不到总桶。
   */
  #takeBindingToken(bucketKey) {
    const now = this.now();
    let b = this.bindingBuckets.get(bucketKey);
    if (!b) {
      if (this.bindingBuckets.size >= BINDING_MAX_BUCKETS) {
        // 淘汰最闲的桶（补完令牌后最满的）；严格大于 = 并列时留第一个（最早建的）
        let victim = null;
        let best = -1;
        for (const [k, v] of this.bindingBuckets) {
          const filled = Math.min(BINDING_BUCKET_CAPACITY, v.tokens + (Math.max(0, now - v.at) / 1000) * BINDING_REFILL_PER_SEC);
          if (filled > best) {
            best = filled;
            victim = k;
          }
        }
        this.bindingBuckets.delete(victim);
      }
      b = { tokens: BINDING_BUCKET_CAPACITY, at: now };
      this.bindingBuckets.set(bucketKey, b);
    }
    if (!BrowserTab.#takeFrom(b, now, BINDING_BUCKET_CAPACITY, BINDING_REFILL_PER_SEC)) return false;
    if (!this.bindingTotal) this.bindingTotal = { tokens: BINDING_TOTAL_CAPACITY, at: now };
    return BrowserTab.#takeFrom(this.bindingTotal, now, BINDING_TOTAL_CAPACITY, BINDING_TOTAL_REFILL_PER_SEC);
  }

  /** 令牌桶补充 + 扣一个：桶 { tokens, at }；不够 1 个返回 false */
  static #takeFrom(bucket, now, capacity, perSec) {
    const elapsedSec = Math.max(0, now - bucket.at) / 1000;
    bucket.at = now;
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * perSec);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /** 某个会话的某个（或全部）执行上下文没了：对应的令牌桶一并清掉，免得导航多了把桶表占满 */
  #dropBindingBuckets(sessionId, executionContextId) {
    const sid = sessionId ?? "main";
    if (executionContextId != null) {
      this.bindingBuckets.delete(`${sid}:${executionContextId}`);
      return;
    }
    for (const k of [...this.bindingBuckets.keys()]) if (k.startsWith(`${sid}:`)) this.bindingBuckets.delete(k);
  }

  #onBinding(params, sessionId) {
    if (params?.name !== this.pageScripts.RECORDER_BINDING) return;
    const payload = params.payload;
    // 防御：录制器是我们自己的脚本，但它跑在被不信任页面的进程里，载荷大小 / 形状都不能假设
    if (typeof payload !== "string" || payload.length > 16_000) return;
    // 令牌桶限速（评审 R1-04）：binding 对页面主世界不可见，但录制器本身运行在被不信任页面的进程里，
    // 页内脚本一旦以某种方式拿到调用能力就能无限灌——超限的事件直接丢，不 JSON.parse、不进活动日志。
    // 按 frame（会话 + 执行上下文）分桶（R3-04）
    if (!this.#takeBindingToken(`${sessionId ?? "main"}:${params.executionContextId ?? "?"}`)) return;
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      return;
    }
    if (!evt || typeof evt !== "object") return;
    if (GESTURE_EVENT_TYPES.has(evt.type)) this.#lastGestureAt = this.now();
    // 跨站 iframe（OOPIF，课件 / 文档常嵌在第三方域里）里的真实点击：点击被路由进子 frame，主 WebContents 的 input-event 看不到它——
    // 录制器（只在 isTrusted 且此前有按下类输入时才外发，页面伪造不了）是它唯一的来源，补记一次下载额度。
    // 只认子会话（sessionId 有值）：主 frame / 同进程 iframe 的点击已由 input-event 的 mouseDown 记过，这里再记会一次点击算两个额度
    if (sessionId && evt.type === "click") this.#downloadGrant.noteInput();
    this.hooks.onRecorder({ ...evt, tabId: this.id });
  }

  /** 最近 withinMs 毫秒内有没有真实手势（点击 / Enter 等）；session 用它判断页面发起的新窗口是不是用户操作带来的 */
  hadRecentGesture(withinMs) {
    return this.#lastGestureAt > 0 && this.now() - this.#lastGestureAt <= withinMs;
  }

  /**
   * E2·A2：最近 withinMs 毫秒内浏览器进程的输入管线里有没有按下类输入（鼠标按下 / 触摸 / 按键，见 popup-policy.isGestureInput）。
   * 真实用户输入与 AI 的 CDP 派发输入都会触发，页面脚本伪造不了；弹窗放行与 {@link hadRecentGesture}（页内录制器）任一为真即可。
   */
  hadRecentTrustedInput(withinMs) {
    return this.#lastInputAt > 0 && this.now() - this.#lastInputAt <= withinMs;
  }

  /**
   * 下载守卫：扣一个「真实输入额度」。最近 DOWNLOAD_INPUT_GRACE_MS 内有过真实按下（用户点击 / AI 的 CDP 点击 / 按键，页面脚本伪造不了）
   * 且额度没用完 → true（扣 1）。will-download 里无论 hasUserGesture() 报什么都要问一次，让「一次按下最多换一个下载」成立
   * （同步下载占掉额度后，同一次点击留下的第二个延迟下载就没得放行）；跨文档导航已清零。
   * @returns {boolean}
   */
  takeDownloadInputGrant() {
    return this.#downloadGrant.take();
  }

  /**
   * 这个 tab 提交过真正的页面吗（about:blank 不算）？false = 从开出来到现在一直是空白页：
   * 页面脚本 `window.open(下载URL)` / `a[target=_blank]` 开出的新标签，初始导航就是个附件（下载响应不提交导航）。
   * 下载守卫据此决定能不能借 opener 的真实输入额度（加载过别的站点页面的新标签不借，免得它的脚本花掉 opener 的点击）。
   * @returns {boolean}
   */
  get hasLoadedPage() {
    return this.#pagesCommitted > 0;
  }

  /**
   * 把「这个 tab 刚加载的 URL 是浏览器侧（已验证过真实手势）发起的」记成下载令牌——收养的弹窗 wc 没经过 loadURL，
   * 它的初始导航引出的下载同样 hasUserGesture()=false（与 {@link loadUrlByUser} 同理）。只记通过 URL 策略的 URL。
   * @param {string} url
   */
  noteBrowserInitiatedLoad(url) {
    const verdict = checkUrl(url, { isAppUrl: this.deps.isAppUrl });
    if (verdict.ok) this.#recordBrowserNav(verdict.url, BROWSER_USER_NAV_DOWNLOAD_MS);
  }

  /**
   * E2·A2：这次 `window.open` 能不能放行并保留 `window.opener`。
   * 通过（session 经 onPopupRequest 给了预留票）→ 返回 `{ action: "allow", createWindow }`；否则返回 null（调用方走老路径）。
   * 此时 URL 已过 checkUrl（含 Flowship origin 阻断）；手势 / tab 上限 / 限流由 session 在 onPopupRequest 里判。
   *
   * 只对 foreground-tab / new-window 放行：background-tab 是用户按住修饰键点链接（浏览器侧行为，本来就没有 opener 语义），
   * save-to-disk / other 不是 window.open。
   */
  #popupAllow(url, disposition) {
    if (typeof this.hooks.onPopupRequest !== "function") return null;
    if (disposition !== "foreground-tab" && disposition !== "new-window") return null;
    let ticket = null;
    try {
      ticket = this.hooks.onPopupRequest({ url, openerTabId: this.id }) ?? null;
    } catch (err) {
      this.log(`[browser:${this.id}] 弹窗判定出错，按普通新标签处理：${err?.message || err}`);
      return null;
    }
    if (!ticket) return null;
    return {
      action: "allow",
      // 弹窗是会话里的一个 tab：opener 跨站导航（render view 被换掉）时 Electron 默认会连带销毁弹窗，这里要求它独立存活
      outlivesOpener: true,
      // 与普通 tab 同样的安全偏好（覆盖 features 字符串里解析出的宽松项）；刻意没有 preload / partition
      overrideBrowserWindowOptions: { webPreferences: { ...POPUP_WEB_PREFERENCES } },
      createWindow: (options) => this.#adoptPopup(options, ticket, url, disposition),
    };
  }

  /**
   * `createWindow` 回调：把 Chromium 建好的弹窗 wc 收养成 tab。
   * **必须原样返回 `options.webContents` 且绝不能抛**（Electron 校验返回值同一性；回调抛错 = 主进程 uncaughtException，探针实测）：
   * 任何失败都吞掉，退化成「关掉弹窗 wc + 按普通新标签补开」。
   */
  #adoptPopup(options, ticket, url, disposition) {
    const popupWc = options?.webContents;
    try {
      if (!popupWc) {
        // Chromium 没预建 wc（Electron 只在 -new-window 路径这样；返回值此时被忽略）：没有 opener 可保留，按普通新标签开
        ticket.release();
        this.hooks.onNewTab({ url, disposition, openerTabId: this.id });
        return popupWc;
      }
      // 弹窗必须与 opener 同 session（同 partition）：Chromium 对同 browsing context group 的弹窗保证这点，这里再核对一次
      if (popupWc.session !== this.wc.session) throw new Error("弹窗的 session 与 opener 不一致");
      if (this.#wcGone()) throw new Error("opener 已销毁");
      ticket.adopt(popupWc);
    } catch (err) {
      this.log(`[browser:${this.id}] 弹窗收养失败，已关闭并按普通新标签处理：${err?.message || err}`);
      try {
        ticket.release();
      } catch {
        /* 票已还 / 会话已销毁 */
      }
      try {
        if (popupWc && !popupWc.isDestroyed?.()) popupWc.close?.();
      } catch {
        /* 已销毁 */
      }
      try {
        this.hooks.onNewTab({ url, disposition, openerTabId: this.id });
      } catch {
        /* 补开失败也不能让 createWindow 抛 */
      }
    }
    return popupWc;
  }

  #onConsole(params) {
    const type = String(params?.type ?? "log");
    const level = type === "error" || type === "assert" ? "error" : type === "warning" ? "warning" : type === "debug" ? "debug" : type === "info" ? "info" : "log";
    const text = clipText((params?.args ?? []).map(remoteObjectText).join(" "), CONSOLE_TEXT_MAX);
    const frame = params?.stackTrace?.callFrames?.[0];
    const entry = { ts: this.now(), level, text };
    if (frame?.url) entry.url = clipText(frame.url, URL_LOG_MAX);
    if (typeof frame?.lineNumber === "number") entry.line = frame.lineNumber + 1;
    // E2·P7a B3：保留结构化栈（限帧 / 限长 / URL 脱敏），读取时才按需经 sourcemap 还原
    const stack = compactStackFrames(params?.stackTrace?.callFrames, redactUrlSecrets);
    if (stack) entry.stack = stack;
    this.consoleRing.push(entry);
  }

  #onException(params) {
    const d = params?.exceptionDetails;
    if (!d) return;
    const text = clipText(d.exception?.description ?? d.text ?? "未捕获的异常", CONSOLE_TEXT_MAX);
    const entry = { ts: this.now(), level: "error", text };
    if (d.url) entry.url = clipText(d.url, URL_LOG_MAX);
    if (typeof d.lineNumber === "number") entry.line = d.lineNumber + 1;
    const stack = compactStackFrames(d.stackTrace?.callFrames, redactUrlSecrets);
    if (stack) entry.stack = stack;
    this.consoleRing.push(entry);
  }

  #onLogEntry(params) {
    const e = params?.entry;
    if (!e) return;
    // Log 域：浏览器自己产生的日志（资源 404 / CSP 拦截 / 弃用警告）。console API 的不走这里，避免重复
    if (e.source === "javascript") return;
    const level = e.level === "error" ? "error" : e.level === "warning" ? "warning" : e.level === "verbose" ? "debug" : "info";
    const entry = { ts: this.now(), level, text: clipText(e.text ?? "", CONSOLE_TEXT_MAX) };
    if (e.url) entry.url = clipText(e.url, URL_LOG_MAX);
    if (typeof e.lineNumber === "number") entry.line = e.lineNumber + 1;
    this.consoleRing.push(entry);
  }

  #onNetwork(method, p, sessionId) {
    const key = `${sessionId ?? "main"}:${p?.requestId}`;
    if (method === "Network.requestWillBeSent") {
      const req = p.request ?? {};
      const url = String(req.url ?? "");
      if (/^(data|blob):/i.test(url)) return;
      // 主文档的请求方法（被回收后的唤醒据此选 reload 还是 loadURL）：主会话的 Document 请求；mainFrameId 还没同步时宁可多记
      // （iframe 的 POST 顶多让唤醒多走一次 loadURL，无害）。重定向 POST → 303 → GET 时新一跳的 method 会把它改回 GET
      if (sessionId == null && p.type === "Document" && (this.mainFrameId == null || p.frameId === this.mainFrameId)) {
        this.mainDocMethod = String(req.method ?? "GET").toUpperCase();
      }
      // 重定向：requestWillBeSent 带 redirectResponse，先把上一跳收尾（沿用同一 requestId）
      const prev = this.inflight.get(key);
      if (prev && p.redirectResponse) {
        prev.status = p.redirectResponse.status ?? prev.status;
        prev.durationMs = Math.max(0, Math.round((p.timestamp - prev.__t0) * 1000));
        // V2：中间跳留下它自己的响应头 / mime，并标记「重定向」（它没有可取的响应体）
        prev.__res = { headers: stashHeaders(p.redirectResponse.headers), mimeType: String(p.redirectResponse.mimeType ?? "") };
        prev.__redirected = true;
        this.#flushNet(prev);
      }
      const entry = {
        ts: this.now(),
        method: String(req.method ?? "GET"),
        url: clipText(url, URL_LOG_MAX),
        status: null,
        type: String(p.type ?? "Other"),
        __t0: p.timestamp,
        // V2 暂存（flush 时拆出去，不进环形缓冲条目）：请求头 / postData（≤20000）/ requestId + sessionId（取 body 用）
        __rid: p.requestId,
        __sid: sessionId ?? null,
        __req: {
          headers: stashHeaders(req.headers),
          postData: typeof req.postData === "string" ? req.postData.slice(0, NET_BODY_MAX) : undefined,
          hasPostData: req.hasPostData === true || typeof req.postData === "string",
        },
      };
      // E2·S3 B1：发起者（≤3 帧调用栈，URL 已脱敏）；A5：Fetch.requestPaused 先到时暂存的「被规则处理」标记
      const initiator = formatInitiator(p.initiator);
      if (initiator) entry.initiator = initiator;
      const earlyRuled = this.pendingRuled.get(key);
      if (earlyRuled) {
        this.pendingRuled.delete(key);
        entry.ruled = earlyRuled.ruled;
        if (earlyRuled.ruleId) entry.__ruleId = earlyRuled.ruleId;
      }
      this.inflight.set(key, entry);
      // 在途表封顶：页面疯狂发请求又收不到完成事件时不能无限涨
      if (this.inflight.size > 2000) this.inflight.delete(this.inflight.keys().next().value);
      return;
    }
    let entry = this.inflight.get(key);
    if (!entry) {
      // 早期子资源补录：导航提交后渲染进程里的 Network 代理比预加载扫描器启用得晚，页面解析最早发出的
      // img / css / js 请求没有 requestWillBeSent（实测：真 Electron 里每次导航这三类资源都缺，只剩 responseReceived /
      // loadingFinished）。只认 responseReceived 来补建——它带 URL / 状态 / 类型 / 计时；loadingFinished / loadingFailed
      // 单独到达没有 URL，补不了（早期就失败的请求仍然看不到，是已知缺口）。
      // 方法按 GET 记（预加载扫描器发起的子资源都是 GET）；请求头拿不到，留空；耗时用 timing.requestTime（与 timestamp 同一单调时钟）。
      if (method !== "Network.responseReceived") {
        // E2·S3 B1：SSE 流在 responseReceived 时已入环并出了在途表，它的收尾事件到这里：补 durationMs / 失败原因
        if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
          this.streams.endSse(sessionId ?? null, p?.requestId, {
            failed: method === "Network.loadingFailed" && p.canceled !== true,
            errorText: method === "Network.loadingFailed" ? String(p.errorText ?? "failed") : undefined,
            timestamp: p.timestamp,
          });
        }
        return;
      }
      const res = p.response ?? {};
      const url = String(res.url ?? "");
      if (!url || /^(data|blob):/i.test(url)) return;
      const reqTime = res.timing?.requestTime;
      entry = {
        ts: this.now(),
        method: "GET",
        url: clipText(url, URL_LOG_MAX),
        status: null,
        type: String(p.type ?? "Other"),
        __t0: typeof reqTime === "number" && reqTime > 0 ? reqTime : p.timestamp,
        __rid: p.requestId,
        __sid: sessionId ?? null,
        __req: { headers: {}, postData: undefined, hasPostData: false },
      };
      this.inflight.set(key, entry);
      // 与 requestWillBeSent 路径同样封顶（wait_for networkIdle 数的就是这张表的大小，收不到完成事件时不能无限涨）
      if (this.inflight.size > 2000) this.inflight.delete(this.inflight.keys().next().value);
    }
    if (method === "Network.responseReceived") {
      entry.status = p.response?.status ?? null;
      if (p.type) entry.type = String(p.type);
      entry.__res = { headers: stashHeaders(p.response?.headers), mimeType: String(p.response?.mimeType ?? "") };
      // E2·S3 B1：缓存命中（内存缓存由 Network.requestServedFromCache 标记）/ 服务工作线程应答
      if (p.response?.fromDiskCache === true) entry.cache = "fromDiskCache";
      if (p.response?.fromServiceWorker === true) entry.fromServiceWorker = true;
      if (entry.type === "EventSource") {
        // SSE 是永不收尾的长连接：响应头到了就入环（已建立）并立刻出在途表——否则 wait_for networkIdle 永远等不到空闲。
        // 之后的 eventSourceMessageReceived 由 streams 收进帧缓冲，loadingFinished / loadingFailed 走上面的 endSse
        const t0 = entry.__t0;
        this.inflight.delete(key);
        const flushed = this.#flushNet(entry);
        this.streams.openSse(sessionId ?? null, p.requestId, flushed, this.netDetails.get(flushed.id), t0);
      }
      return;
    }
    entry.durationMs = Math.max(0, Math.round((p.timestamp - entry.__t0) * 1000));
    if (method === "Network.loadingFailed") {
      // canceled：被页面 / 导航取消的请求（导航中止、预取被丢弃、页面自己 abort 的 fetch）不算「失败」，但保留记录；
      // 否则 browser_network {filter:"failed"} 里会混进一堆并非故障的 net::ERR_ABORTED，淹没真正的失败请求。
      // 注意时序：请求完成事件进环形缓冲的时刻可能晚于 navigate 返回（navigate 等的是 load，页面脚本里的 fetch 不受 load 约束），
      // 所以「刚导航完立刻看 network」可能还没有页面加载期发起的慢请求——属预期，需要时让 AI 先 wait_for 再看。
      entry.failed = p.canceled !== true;
      entry.errorText = String(p.errorText ?? (p.canceled ? "canceled" : "failed"));
    }
    this.inflight.delete(key);
    this.#flushNet(entry);
  }

  /**
   * 页面加载结束（did-stop-loading 且 wc 已不在加载）时，收尾仍挂在 inflight 里的 Document 请求。
   *
   * 为什么需要：实测（Electron 42，`WebContentsView`）约 1–2% 的主文档导航，Document 的 `Network.loadingFinished`
   * 永远不到——裸对照实验（只开 `Network.enable`、不带任何 Flowship 代码的 `WebContentsView`：400 次导航丢 5–7 次；
   * 同样配置的普通 `BrowserWindow.webContents`：300 次 0 次），所以不是我们的初始化 / 监听器造成的。
   * 不处理的后果：① `browser_network` 里偶尔缺这条 Document；② 它永远留在 inflight 里，而 `wait_for networkIdle` 数的
   * 就是 inflight 表的大小——一旦卡住一条，这个 tab 之后的 networkIdle 永远等不到空闲（导航 50 次后约一半概率中招）。
   *
   * 加载都结束了，Document 必然已经收完：有响应头的按其状态正常记录，没有响应头的（被新导航取消的）按「取消」记录。
   * 之后若 loadingFinished 迟到，#onNetwork 找不到在途条目会直接忽略，不会重复记。
   */
  #settleStuckDocuments() {
    if (this.#wcGone()) return;
    try {
      if (this.wc.isLoading()) return; // 新一轮导航已经开始：这些 Document 可能是新页面的，不能提前收尾
    } catch {
      return; // 读的瞬间 wc 被销毁
    }
    for (const [key, entry] of [...this.inflight.entries()]) {
      if (entry.type !== "Document") continue;
      this.inflight.delete(key);
      entry.durationMs = Math.max(0, this.now() - entry.ts);
      if (!entry.__res) {
        entry.failed = false;
        entry.errorText = "canceled";
      }
      this.#flushNet(entry);
    }
  }

  #flushNet(entry) {
    const { __t0, __rid, __sid, __req, __res, __redirected, __timingOnly, __ruleId, __stream, ...rest } = entry;
    void __t0;
    if (typeof rest.status === "number" && rest.status >= 400) rest.failed = true;
    // E2·S3 A5：被规则 block / fail 掉的请求一定算「失败」（CDP 对 Fetch.failRequest 的 loadingFailed 可能带 canceled，那样默认不算失败）
    // R14：mock-refused（mock 命中了会让 Chromium 崩溃的「跨源 / 无法确认同源 + 带体」请求，引擎不发终结命令，改发 continueRequest 并把 url 改写到受限端口 REFUSE_URL、本机立刻失败）同理
    if ((rest.ruled === "block" || rest.ruled === "fail" || rest.ruled === "mock-refused") && typeof rest.errorText === "string" && rest.errorText !== "") rest.failed = true;
    // V2：id 在这里分配（= 列表顺序，单调递增，clear 后不回绕），详情另存暂存表，环形缓冲里的条目保持轻量
    rest.id = ++this.netSeq;
    this.networkRing.push(rest);
    this.netDetails.add(rest.id, {
      requestId: __rid,
      sessionId: __sid ?? null,
      requestHeaders: __req?.headers ?? {},
      postData: __req?.postData,
      hasPostData: __req?.hasPostData === true,
      responseHeaders: __res?.headers ?? {},
      mimeType: __res?.mimeType ?? "",
      redirected: __redirected === true,
      // 来自页面资源计时的补录：浏览器没推它的网络事件，没有请求头 / 响应头 / 响应体可取
      ...(__timingOnly === true ? { timingOnly: true } : {}),
      // E2·S3：命中的规则 id（A5）/ 流式连接类别（B1：websocket | sse）
      ...(__ruleId ? { ruleId: __ruleId } : {}),
      ...(__stream ? { stream: __stream } : {}),
    });
    return rest;
  }

  /** E2·S3 B1：WebSocket 条目入环（streams 采集器回调）。条目与详情都是环里 / 详情表里的同一对象引用，之后握手 / 关闭事件会继续改它们 */
  #addStreamEntry(partial) {
    const entry = this.#flushNet({
      ...partial,
      __req: { headers: {}, postData: undefined, hasPostData: false },
      __res: { headers: {}, mimeType: "" },
    });
    return { entry, detail: this.netDetails.get(entry.id) };
  }

  /**
   * E2·S3 A5：网络规则（Fetch.requestPaused）处理了一个请求，给对应的网络条目打 `ruled` 标记（block / fail / mock / delay / headers / mock-refused）。
   * `networkId` 即 `Network.requestId`。正常情况 requestWillBeSent 先到、条目还在途；顺序反了就暂存（≤200 条），条目创建时取走。
   */
  noteNetworkRuled({ sessionId = null, networkId, ruled, ruleId } = {}) {
    if (typeof networkId !== "string" || networkId === "" || typeof ruled !== "string") return;
    const key = `${sessionId ?? "main"}:${networkId}`;
    const live = this.inflight.get(key);
    if (live) {
      live.ruled = ruled;
      if (ruleId) live.__ruleId = ruleId;
      return;
    }
    this.pendingRuled.set(key, { ruled, ruleId });
    while (this.pendingRuled.size > 200) this.pendingRuled.delete(this.pendingRuled.keys().next().value);
  }

  /** V2：清空网络记录（network op 的 clear=true）。id 计数不回绕，详情暂存表同步清空；E2·S3：WebSocket / SSE 连接与帧一并清空（清空后到达的帧找不到连接，直接忽略） */
  clearNetwork() {
    this.networkRing.clear();
    this.netDetails.clear();
    this.streams.clear();
    this.pendingRuled.clear();
    this.netClearedAt = this.now();
  }

  /**
   * 补录 CDP 没推送的早期子资源（根因与取舍见 net-detail.mjs「资源计时补录」）：在主 frame 的隔离世界里读
   * Resource Timing，把环里没有的那些补进去。network op 读环之前调；同一渲染进程里 CDP 事件先于本次 evaluate 的返回
   * 到达，所以正常请求不会被重复补录。
   * 补录只是锦上添花：页面没就绪 / 没有隔离世界 / 超时 / 返回值不对，一律静默返回 0，不能让 network op 失败。
   * @returns {Promise<number>} 补了几条
   */
  async backfillResourceTiming() {
    const contextId = this.isoContexts.get(`main:${this.mainFrameId}`);
    if (contextId === undefined || this.destroyed) return 0;
    let value;
    try {
      const r = await this.send(
        "Runtime.evaluate",
        { expression: RESOURCE_TIMING_EXPRESSION, contextId, returnByValue: true, silent: true },
        null,
        2000,
      );
      value = r?.result?.value;
    } catch {
      return 0;
    }
    if (!value || !Array.isArray(value.rows)) return 0;
    const missed = missedResourceEntries({
      rows: value.rows,
      origin: value.origin,
      existing: this.networkRing.list(),
      since: this.netClearedAt,
      seen: this.timingSeen,
    });
    for (const m of missed) {
      this.#flushNet({
        ...m,
        url: clipText(m.url, URL_LOG_MAX),
        __rid: null,
        __sid: null,
        __req: { headers: {}, postData: undefined, hasPostData: false },
        __res: { headers: {}, mimeType: "" },
        __timingOnly: true,
      });
    }
    return missed.length;
  }

  /** V2：按 id 取列表条目 + 详情暂存；已被淘汰 / id 不存在返回 null */
  getNetworkEntry(id) {
    const entry = this.networkRing.list().find((e) => e.id === id);
    if (!entry) return null;
    return { entry, detail: this.netDetails.get(id) ?? null };
  }

  /**
   * V2：取某条请求的响应体（Network.getResponseBody）。浏览器侧缓冲有上限（见 Network.enable 的 maxTotalBufferSize），
   * 老请求的 body 可能已被回收：失败不抛，返回 { ok:false, reason } 让上层写 bodyUnavailableReason。
   */
  async fetchNetworkResponseBody(id) {
    const d = this.netDetails.get(id);
    if (!d) return { ok: false, reason: "该请求的详情已被淘汰（只保留最近 200 条）" };
    if (d.redirected) return { ok: false, reason: "这是一次重定向的中间响应，没有响应体" };
    if (d.timingOnly) return { ok: false, reason: "这条记录来自页面的资源计时（浏览器没有推送它的网络事件），没有响应头 / 响应体可取" };
    try {
      await this.ensureCdp();
      const r = await this.send("Network.getResponseBody", { requestId: d.requestId }, d.sessionId, 8000);
      return { ok: true, body: String(r?.body ?? ""), base64Encoded: r?.base64Encoded === true };
    } catch (err) {
      return { ok: false, reason: `响应体已被浏览器回收或无法读取（${clipText(String(err?.message ?? err), 120)}）` };
    }
  }

  /** V2：请求体（requestWillBeSent 里没带全时补取一次）；失败返回 undefined */
  async fetchNetworkPostData(id) {
    const d = this.netDetails.get(id);
    if (!d || typeof d.postData === "string" || d.hasPostData !== true) return undefined;
    try {
      await this.ensureCdp();
      const r = await this.send("Network.getRequestPostData", { requestId: d.requestId }, d.sessionId, 5000);
      return typeof r?.postData === "string" ? r.postData.slice(0, NET_BODY_MAX) : undefined;
    } catch {
      return undefined;
    }
  }

  // ───────────────────────── JS 对话框（契约 §14.1：先挂起、给 AI / 用户 DIALOG_HOLD_MS 处理，超时兜底） ─────────────────────────

  /**
   * JS 对话框：CDP 的 Page 域一旦启用，对话框就被调试器接管、原生界面不再弹（页面会卡住直到有人处理）。
   * 旧策略是立刻自动处置，AI 看不到弹窗内容、用户也没法决定；现在先挂起成 pendingDialog（进状态推送），
   * 等 AI 的 browser_dialog / 用户在面板上点按钮，超过 DIALOG_HOLD_MS 才按旧策略兜底（对标 Playwright：
   * alert / beforeunload 确定（不阻塞导航）、confirm / prompt 取消），页面不会被无限卡住。
   */
  #onDialog(params, sessionId) {
    // 理论上渲染进程被对话框阻塞时不会再弹第二个；真来了就让新的顶替旧的（旧的定时器作废）
    this.#clearDialogState();
    const type = ["alert", "confirm", "prompt", "beforeunload"].includes(params?.type) ? params.type : "alert";
    const info = {
      type,
      // 页面来的文字：只截断，不可信包装由 server 侧负责（§14.5）
      message: clipText(String(params?.message ?? ""), DIALOG_MESSAGE_MAX),
      url: safeOriginPath(params?.url || this.url),
      since: this.now(),
    };
    if (type === "prompt" && typeof params?.defaultPrompt === "string") info.defaultPrompt = clipText(params.defaultPrompt, DIALOG_MESSAGE_MAX);
    const timer = this.setTimeoutFn(() => void this.#autoHandleDialog(info), DIALOG_HOLD_MS);
    timer?.unref?.();
    this.pendingDialog = info;
    this.#dialogMeta = { sessionId: sessionId ?? null, timer };
    for (const fn of [...this.dialogListeners]) {
      try {
        fn({ ...info });
      } catch {
        /* 监听者出错不能影响状态推送 */
      }
    }
    this.hooks.onChange();
  }

  /** 清掉挂起状态（不发 CDP、不通知 hook）：定时器作废 + pendingDialog 置空 */
  #clearDialogState() {
    const meta = this.#dialogMeta;
    if (meta?.timer) this.clearTimeoutFn(meta.timer);
    this.#dialogMeta = null;
    this.pendingDialog = null;
  }

  #onDialogClosed(sessionId) {
    if (!this.pendingDialog) return;
    if ((this.#dialogMeta?.sessionId ?? null) !== (sessionId ?? null)) return;
    this.#clearDialogState();
    if (!this.destroyed) this.hooks.onChange();
  }

  /** 超时兜底：只处置「还是这一个」对话框（期间被处理过 / 被顶替就什么都不做） */
  async #autoHandleDialog(info) {
    if (this.destroyed || this.pendingDialog !== info) return;
    const accept = info.type === "alert" || info.type === "beforeunload";
    await this.answerDialog(accept, undefined, { by: "auto" });
  }

  /** 订阅「有对话框挂起了」（session.runAction 用它与动作竞速）；返回取消函数 */
  onDialogOpened(fn) {
    this.dialogListeners.add(fn);
    return () => this.dialogListeners.delete(fn);
  }

  /**
   * 处理挂起的对话框（AI 的 browser_dialog、V4 的 IPC 转调、超时兜底共用）。
   * 先同步摘掉挂起状态再发 CDP：这样兜底定时器 / 重复点击不会对同一个对话框处置两次。
   * @param {boolean} accept
   * @param {string} [promptText] 仅 prompt 有效；缺省用页面给的默认值
   * @param {{ by?: "ai" | "user" | "auto" }} [opts]
   * @returns {Promise<{ handled: boolean, dialog: object | null, error?: string }>}
   */
  async answerDialog(accept, promptText, { by = "user" } = {}) {
    const info = this.pendingDialog;
    const meta = this.#dialogMeta;
    if (!info) return { handled: false, dialog: null };
    this.#clearDialogState();
    const ok = accept === true;
    const text = ok && info.type === "prompt" ? (typeof promptText === "string" ? promptText : (info.defaultPrompt ?? "")) : undefined;
    try {
      await this.send(
        "Page.handleJavaScriptDialog",
        { accept: ok, ...(text !== undefined ? { promptText: text } : {}) },
        meta?.sessionId ?? null,
        5000,
      );
    } catch (err) {
      this.log(`[browser:${this.id}] 处置对话框失败：${err?.message || err}`);
      if (!this.destroyed) this.hooks.onChange();
      return { handled: false, dialog: info, error: String(err?.message || err) };
    }
    if (!this.destroyed) {
      const holdSec = Math.round(DIALOG_HOLD_MS / 1000);
      this.hooks.onDialog({
        type: info.type,
        message: clipText(info.message, 100),
        handled: by === "auto" ? `${holdSec} 秒内无人处理，已自动${ok ? "确定" : "取消"}` : ok ? "已确定" : "已取消",
        by,
      });
    }
    return { handled: true, dialog: info };
  }

  // ───────────────────────── 设备 / 环境模拟（契约 §14.1 emulate；纯逻辑在 emulation.mjs） ─────────────────────────

  /** 逐条发 CDP 命令；个别命令失败不影响其它项，最后把失败汇总抛出（replay 时只记日志） */
  async #runEmulationCommands(commands) {
    const failed = [];
    for (const { method, params } of commands) {
      // 视口覆盖 / 清除会改变页面的缩放比例：输入补偿用的比例在**发出时**就切（按 CDP「同一会话的命令按序派发」的推断，没有在真页面卡死时实测），视图用的比例等**应答成功**再切
      const isMetrics = method === "Emulation.setDeviceMetricsOverride";
      const isClear = method === "Emulation.clearDeviceMetricsOverride";
      const nextScale = isMetrics ? (typeof params?.scale === "number" ? params.scale : 1) : 1;
      const prevInputScale = this.#inputScale;
      if (isMetrics || isClear) this.#inputScale = nextScale;
      try {
        await this.send(method, params, null, 5000);
        if (isMetrics || isClear) this.#fitScale = nextScale;
      } catch (err) {
        if (isMetrics || isClear) this.#inputScale = prevInputScale;
        const msg = String(err?.message || err);
        // 时区 / 语言：CDP 报「已有覆盖」时先清再设一次（状态重放与 CDP 里残留的覆盖撞车时会发生）
        if (/already in effect/i.test(msg) && /(Timezone|Locale)/.test(method)) {
          try {
            const clear = method.includes("Timezone") ? { timezoneId: "" } : { locale: "" };
            await this.send(method, clear, null, 5000);
            await this.send(method, params, null, 5000);
            continue;
          } catch (err2) {
            failed.push(`${method}: ${String(err2?.message || err2).slice(0, 80)}`);
            continue;
          }
        }
        failed.push(`${method}: ${msg.slice(0, 80)}`);
      }
    }
    return failed;
  }

  /**
   * @param {boolean} [queued] 排进模拟队列（与 emulate / 缩放重算 / 截图串行）。命令在出队时才按「那时」的 `this.emulation` 生成：
   *   排队期间又来了新的 emulate，重放的就是最新状态（幂等），不会把它退回旧值。已经在队列里跑的调用方（`#applyEmulationNow`）必须传 false。
   */
  async #replayEmulation(queued = false) {
    const replay = async () => {
      if (this.#wcGone()) return; // 排队期间标签页已关
      const commands = withFitScale(toCdpCommands(this.emulation), this.#desiredFitScale());
      if (commands.length === 0) return;
      const failed = await this.#runEmulationCommands(commands);
      if (failed.length > 0) this.log(`[browser:${this.id}] 重放设备模拟部分失败：${failed.join("；")}`);
    };
    if (queued) await this.#enqueueEmulation(replay);
    else await replay();
  }

  /**
   * 增量叠加一次模拟（patch 形状见 emulation.mjs / 契约 §14.1，已由 op 层校验）。
   * 只对主会话生效：OOPIF 子会话不单独设置（跨站 iframe 的视口 / UA 是否跟随未验证）。
   * @returns {Promise<{ emulation: string | null }>} 当前摘要
   */
  applyEmulation(patch) {
    return this.#enqueueEmulation(() => this.#applyEmulationNow(patch));
  }

  /**
   * 排进串行队列：前一个无论成败都不挡后一个；本次的结果 / 异常原样交给调用方
   * @template T
   * @param {() => Promise<T>} job
   * @returns {Promise<T>}
   */
  #enqueueEmulation(job) {
    const run = this.#emulationChain.then(job);
    this.#emulationChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async #applyEmulationNow(patch) {
    await this.#ensureCdp(true); // 已经在模拟队列里：自愈的模拟重放不能再排队（等自己）
    const prev = this.emulation;
    const next = mergeEmulation(prev, patch);
    this.emulation = next;
    const failed = await this.#runEmulationCommands(withFitScale(toCdpCommands(next, prev), this.#desiredFitScale(next)));
    if (failed.length > 0) {
      // 评审 R1-24：失败不能留下「状态说是 next、页面里只套了一半」的错位——状态回滚到 prev，
      // 并尽力把页面里已套上的部分撤回（从 next 退回 prev 的差量命令；撤回自己失败只记日志，状态已按 prev 为准）
      this.emulation = prev;
      const undoFailed = await this.#runEmulationCommands(withFitScale(toCdpCommands(prev, next), this.#desiredFitScale(prev)));
      if (undoFailed.length > 0) this.log(`[browser:${this.id}] 模拟失败后的回滚也有部分失败：${undoFailed.join("；")}`);
      await this.#refit(); // 视图尺寸 / 缩放跟着回滚后的状态走（槽位没变，但 this.emulation 已经变回 prev）
      this.hooks.onChange();
      throw new BrowserError("INTERNAL", `设备模拟设置失败，已恢复原状：${failed.join("；")}`);
    }
    // 视口尺寸变了（换设备 / 改宽高 / 重置）：缩放比例要按新模拟重算、视图要跟着收窄或放回整个槽位，渲染端不会为此再汇报 bounds
    await this.#refit();
    this.hooks.onChange();
    for (const fn of [...this.emulationHooks]) {
      try {
        fn({ next, prev, patch });
      } catch (err) {
        this.log(`[browser:${this.id}] 模拟回调出错（已忽略）：${err?.message || err}`);
      }
    }
    return { emulation: describeEmulation(next) };
  }

  /** 清空全部模拟（V4 的 browser:resetEmulation IPC 转调这里） */
  resetEmulation() {
    // 「有没有东西要清」的判断也必须在队列里做：排在前面的 emulate 还没落地时，此刻读到的 this.emulation 是旧的
    return this.#enqueueEmulation(async () => {
      if (this.destroyed) return { emulation: null };
      if (Object.keys(this.emulation).length === 0) return { emulation: null };
      return this.#applyEmulationNow({ reset: true });
    });
  }

  // ───────────────────────── 输入锁 / AI 归因 / 覆盖层 ─────────────────────────

  async #applyIgnore(ignore) {
    try {
      await this.send("Input.setIgnoreInputEvents", { ignore }, null, 5000);
    } catch {
      /* 页面崩溃 / 正在换进程：导航完成后 onNeedLockSync 会重新上 */
    }
  }

  /** session 设定「AI 想让输入处于什么状态」；导航后会按它重新上锁（契约 §2.3） */
  async setInputIgnored(ignore) {
    this.desiredIgnore = ignore === true;
    if (this.destroyed || !this.cdpReady) return;
    await this.#applyIgnore(this.desiredIgnore);
  }

  /** 导航完成 / 进程重建后按期望状态重新上锁（幂等） */
  async resyncLock() {
    if (this.destroyed || !this.cdpReady) return;
    await this.#applyIgnore(this.desiredIgnore);
  }

  /**
   * 在「已置 AI flag + 已解锁」的窗口里执行输入派发，结束后重新上锁并清 flag（契约 §3 主进程步骤）。
   * 解锁 / 上锁只围着真正的 Input.* 派发——窗口越短，用户抢点被误归因 / 误放行的概率越低（探针 T5：错标 0 次）。
   */
  async withAiInput(fn) {
    // R6-18：先通知 session「AI 要向页面派发输入了」（剪贴板观察窗口据此重定基线并认定窗口内有 AI 动作）；监听出错不影响派发
    try {
      this.hooks.onAiInput?.();
    } catch {
      /* 监听者的问题，不能挡住 AI 的输入 */
    }
    await this.setAI(true);
    await this.#applyIgnore(false);
    try {
      return await fn();
    } finally {
      // 读 desiredIgnore：执行期间用户接管会把它改成 false，此时不能再把锁加回去
      await this.#applyIgnore(this.desiredIgnore);
      await this.setAI(false);
    }
  }

  async #evalInIsolated(expression, { all = false } = {}) {
    // 被回收（没有渲染进程）/ CDP 没就绪时直接不做：`isoContexts` 里留的是旧上下文（被杀的渲染进程发不出 executionContextsCleared），
    // 发过去只会各等满 3 秒——更糟的是 `send` 看到已回收会先把标签唤醒。会话里任何一次 AI 动作（`#lockAll` 对每个标签亮 / 灭覆盖层）
    // 都会走到这里，不拦就会把本会话所有已回收标签顺手 reload 一遍，回收形同虚设（评审 r51 P2-1）。
    // 唤醒后的重新亮起由下一次动作自己的 overlayShowAction 负责；覆盖层状态本来就随渲染进程一起没了。
    if (this.#discarded || this.#wcGone() || !this.cdpReady) return;
    const entries = all
      ? [...this.isoContexts.entries()]
      : [[`main:${this.mainFrameId}`, this.isoContexts.get(`main:${this.mainFrameId}`)]].filter(([, v]) => v !== undefined);
    await Promise.all(
      entries.map(([key, contextId]) =>
        this.send("Runtime.evaluate", { expression, contextId, silent: true }, this.#sessionOfKey(key), 3000).catch(() => {}),
      ),
    );
  }

  /**
   * 在**每个 frame 的隔离世界**里各跑一遍 `expression`，按值取回结果：`[{ key, value }]`（key = `<会话>:<frameId>`）。
   * 表达式必须返回可 JSON 序列化的值（或 undefined）；抛异常 / 超时 / 上下文刚好销毁的 frame 不出现在结果里（不抛）。
   *
   * 给权限闸用（permission-gate.mjs 的 frame-delegation 核对：iframe 有没有被顶层页面委托麦克风 / 摄像头）。
   * 走隔离世界而不是主世界：页面脚本改不到隔离世界里的 `document.permissionsPolicy`，骗不了这个判断。
   * 不先 `ensureCdp()`——这是在权限请求回调里被调的，自愈重连可能等很久；CDP 没就绪（`cdpReady` 为假：渲染进程崩溃重载 / debugger 掉线）时 `isoContexts` 里留的是**旧**上下文，
   * 逐个发过去只会各等满 `timeoutMs`、什么也拿不到——直接返回 `null`，调用方按「没核对出来」处理（R22-3）。
   * 分批并发（每批至多 {@link EVAL_IN_FRAMES_CONCURRENCY} 个）：框架很多的页面一次性发几十条 CDP 会把调试通道堵住。
   * **总时限**（`totalMs`，缺省 {@link EVAL_IN_FRAMES_TOTAL_MS}，R23-5）：批与批之间串行，每批最长 `timeoutMs`，框架多又都卡死时相加会远超调用方预期；
   * 总时限一到就不再发后面的批次，每批的单次超时也不超过剩余时间——没轮到的框架不出现在结果里（调用方对「存在却没回应」按核对不出来处理）。
   * @param {string} expression
   * @param {{ timeoutMs?: number, totalMs?: number }} [opts]
   * @returns {Promise<Array<{ key: string, value: unknown }> | null>}
   */
  async evalInFrames(expression, { timeoutMs = 1500, totalMs = EVAL_IN_FRAMES_TOTAL_MS } = {}) {
    if (!this.cdpReady) return null;
    const entries = [...this.isoContexts.entries()];
    const rows = [];
    const startedAt = this.now();
    for (let i = 0; i < entries.length; i += EVAL_IN_FRAMES_CONCURRENCY) {
      const left = totalMs - (this.now() - startedAt);
      if (left <= 0) break;
      const perCallMs = Math.max(1, Math.min(timeoutMs, left));
      const batch = entries.slice(i, i + EVAL_IN_FRAMES_CONCURRENCY);
      const got = await Promise.all(
        batch.map(async ([key, contextId]) => {
          try {
            const r = await this.send(
              "Runtime.evaluate",
              { expression, contextId, returnByValue: true, silent: true },
              this.#sessionOfKey(key),
              perCallMs,
            );
            if (r?.exceptionDetails) return null;
            return { key, value: r?.result?.value };
          } catch {
            return null;
          }
        }),
      );
      rows.push(...got);
    }
    return rows.filter((x) => x !== null);
  }

  /**
   * 当前页面里**所有**框架（主会话 + 各 OOPIF 子会话）的清单 `[{ id, url }]`，来自各会话的 `Page.getFrameTree`（权限闸的委托核对用，R22-3）：
   * {@link evalInFrames} 只能在「已建好隔离世界」的框架里跑——清单让调用方知道有没有框架**存在却还没有上下文**（那种框架的请求不能凭别的框架的答复下结论）。
   * 同一 frameId 以先出现者为准、子会话排在主会话前（OOPIF 的根 frame 在父会话的树里也是一个叶子，url 以它自己会话里的为准）。
   * 任何一个会话取不到（CDP 没就绪 / 超时 / 抛错）整体返回 `null`——清单不完整就等于没有，调用方按「没核对出来」处理。
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<Array<{ id: string, url: string }> | null>}
   */
  async frameInventory({ timeoutMs = 1500 } = {}) {
    if (!this.cdpReady) return null;
    const sessions = [...this.children.keys(), null];
    const found = new Map();
    const walk = (n) => {
      if (!n?.frame || typeof n.frame.id !== "string") return;
      if (!found.has(n.frame.id)) found.set(n.frame.id, { id: n.frame.id, url: String(n.frame.url ?? "") });
      for (const c of n.childFrames ?? []) walk(c);
    };
    try {
      const trees = await Promise.all(sessions.map((sid) => this.send("Page.getFrameTree", {}, sid, timeoutMs)));
      for (const t of trees) walk(t?.frameTree);
    } catch {
      return null;
    }
    return [...found.values()];
  }

  /** 页内归因 flag：所有 frame 的隔离世界都置位（点击可能落在任意 frame 里） */
  setAI(on) {
    return this.#evalInIsolated(`globalThis.__flowship && globalThis.__flowship.setAI(${on === true})`, { all: true });
  }

  overlayShowAction({ point, rect, label, kind }) {
    const payload = JSON.stringify({ point, rect, label, kind });
    return this.#evalInIsolated(`globalThis.__flowship && globalThis.__flowship.overlay.showAction(${payload})`);
  }

  overlaySetActive(on, label) {
    return this.#evalInIsolated(
      `globalThis.__flowship && globalThis.__flowship.overlay.setActive(${on === true}, ${JSON.stringify(label ?? null)})`,
    );
  }

  overlayHide() {
    return this.#evalInIsolated("globalThis.__flowship && globalThis.__flowship.overlay.hide()");
  }

  // ───────────────────────── 导航 ─────────────────────────

  /** 等当前加载结束（或超时 / 取消）；不抛超时——调用方看返回的 settled */
  async waitForLoad(timeoutMs, signal) {
    const deadline = this.now() + timeoutMs;
    while (this.isLoading() && this.now() < deadline) {
      if (signal?.aborted) throw signal.reason;
      await sleep(40);
    }
    return !this.isLoading();
  }

  /**
   * 导航到 url。策略检查由这里统一做（AI navigate op 与用户地址栏共用）。
   * @returns {Promise<{ url: string, title: string, status: number | null }>}
   */
  /**
   * R1-10：这次导航引出的下载是不是「我们自己发起的」。Chromium 对 wc.loadURL（browser-initiated）引出的下载给 hasUserGesture()=false，
   * 但那不是页面脚本在偷偷下载：navigate 是 AI 的工具调用，页面 window.open / target=_blank 开的新标签页在 session 层已过手势闸。
   * 匹配条件：最近一次浏览器自己发起的导航（navigate / 用户地址栏 / 新建标签带 URL）的目标 URL（去 #fragment）=== 下载链第一个 URL（去 #fragment）、
   * 期间没有提交过别的导航（提交了说明它是个普通页面，不是下载）、在令牌有效期内（navigate 的超时，下限 BROWSER_NAV_DOWNLOAD_MS，上限
   * BROWSER_NAV_DOWNLOAD_MAX_MS；用户导航 BROWSER_USER_NAV_DOWNLOAD_MS）；命中即消费（一次性，页面脚本无法借它再放行第二个下载）。
   * 已知残余（R3-07 ④，已写进 BROWSER-AUTOMATION.md §14.9）：令牌只比 URL 不比发起方——有效期内、导航响应还没回来时，同站旧页面里无手势的
   * a[download] 请求同一个 URL 会被当成「我们发起的」放行；Electron 的 will-download 拿不到引起它的导航 id，没法更精确。
   * @param {string[]} urlChain item.getURLChain()（首项是最初请求的 URL，重定向不影响）
   */
  consumeBrowserInitiatedDownload(urlChain) {
    return this.consumeBrowserInitiatedDownloadVerdict(urlChain) === "hit";
  }

  /**
   * 同上，但把「过期」与「根本没有」分开（R3-07 ①：拦截文案要说准——是浏览器发起的导航等太久、令牌过期了，还是页面在偷偷下载）。
   * @param {string[]} urlChain
   * @returns {"hit" | "expired" | "none"}
   */
  consumeBrowserInitiatedDownloadVerdict(urlChain) {
    const rec = this.#browserNav;
    if (!rec) return "none";
    // 期间提交过别的导航：它是个普通页面，不是下载
    if (rec.nav !== this.navCommitted) {
      this.#browserNav = null;
      return "none";
    }
    const first = Array.isArray(urlChain) ? urlChain[0] : undefined;
    const same = typeof first === "string" && urlNoHash(first) !== null && urlNoHash(first) === rec.url;
    if (this.now() - rec.at > rec.ttl) {
      this.#browserNav = null;
      return same ? "expired" : "none";
    }
    if (same) this.#browserNav = null;
    return same ? "hit" : "none";
  }

  /** 记下「这次导航是我们自己发起的」（只记通过 URL 策略的 url；ttl 毫秒内同 URL 的下载放行） */
  #recordBrowserNav(url, ttlMs) {
    const u = urlNoHash(url);
    this.#browserNav = u ? { url: u, at: this.now(), nav: this.navCommitted, ttl: ttlMs } : null;
  }

  /**
   * 用户自己的导航（地址栏、新建标签带 URL；R3 复审 R1-10 ①）：和 AI 的 navigate 一样走 wc.loadURL、同样引出 hasUserGesture=false 的下载，
   * 所以同样登记「浏览器发起」令牌。URL 策略由调用方（resolveUserInput）已经过。
   * @param {string} url
   */
  loadUrlByUser(url) {
    // 只改 #hash 的导航是同文档导航（滚到锚点，不会发请求、不会引出下载）：目标带 fragment 且去掉 fragment 后与当前页相同——
    // 令牌的 URL 就等于当前页，会空挂到 TTL 结束（R4-04 ①）。不带 fragment 的同 URL 是重新加载（跨文档），仍然登记。
    if (!this.#isSameDocumentHashNav(url)) this.#recordBrowserNav(url, BROWSER_USER_NAV_DOWNLOAD_MS);
    return this.wc.loadURL(url);
  }

  /** 目标 URL 是不是「当前页上的 fragment 导航」 */
  #isSameDocumentHashNav(url) {
    try {
      const target = new URL(String(url));
      if (!target.href.includes("#")) return false; // 没有 `#` 就不是 fragment 导航（`page#` 这种空 fragment 也算有）
      const cur = urlNoHash(this.url);
      return cur !== null && cur === urlNoHash(target.href);
    } catch {
      return false;
    }
  }

  async navigate(url, { timeoutMs = 30_000, signal, browserInitiated = true } = {}) {
    await this.ensureCdp();
    const verdict = checkUrl(url, { isAppUrl: this.deps.isAppUrl });
    if (!verdict.ok) throw new BrowserError("URL_BLOCKED", `该地址不允许访问：${verdict.reason}`);
    // browserInitiated=false：页面脚本无手势自己开的窗口（session 层判定）——不记，它引出的下载走正常手势闸
    if (browserInitiated === false) this.#browserNav = null;
    else this.#recordBrowserNav(verdict.url, Math.min(BROWSER_NAV_DOWNLOAD_MAX_MS, Math.max(BROWSER_NAV_DOWNLOAD_MS, Number(timeoutMs) || 0)));
    const blockedBefore = this.lastBlocked?.at ?? 0;
    this.lastLoadError = null;
    const committedBefore = this.navCommitted;
    const load = this.wc.loadURL(verdict.url).catch((err) => err);
    const outcome = await Promise.race([
      load.then(() => "loaded"),
      this.#navTimeout(timeoutMs),
      new Promise((_, reject) => {
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
    // loadURL 的 rejection 在 `load` 里被吞成了值；失败详情以 did-fail-load 记录的为准
    const failure = this.lastLoadError;
    if (outcome !== "timeout" && failure) {
      throw new BrowserError("NAV_FAILED", `页面加载失败：${failure.description || failure.code}（${clipText(failure.url, 120)}）`);
    }
    if (this.lastBlocked && this.lastBlocked.at > blockedBefore) {
      throw new BrowserError("URL_BLOCKED", `导航被拦截：${this.lastBlocked.reason}`);
    }
    return {
      url: this.url,
      title: this.title,
      status: this.navCommitted > committedBefore ? this.lastStatus : null,
    };
  }

  /**
   * navigate 的超时分支（E2·P1）：到点时若本 tab 正挂着认证 / 证书提示（`promptHold`，等用户处理），先等提示结算再判超时——
   * 用户填密码的时间不该算进页面加载超时；结算后再给一小段时间让页面把剩下的加载完（页面先加载完则外层 race 已先返回）。
   */
  async #navTimeout(timeoutMs) {
    await sleep(timeoutMs);
    let held = false;
    for (let i = 0; i < 4; i++) {
      let p = null;
      try {
        p = this.promptHold?.() ?? null;
      } catch {
        p = null;
      }
      if (!p) break;
      held = true;
      await p.catch(() => {});
    }
    if (held) await sleep(Math.min(timeoutMs, NAV_AFTER_PROMPT_GRACE_MS));
    return "timeout";
  }

  async history(direction, { timeoutMs = 30_000, signal } = {}) {
    await this.ensureCdp();
    const nav = this.wc.navigationHistory;
    if (direction === "back") {
      if (!nav.canGoBack()) throw new BrowserError("NAV_FAILED", "没有可后退的历史记录");
      nav.goBack();
    } else if (direction === "forward") {
      if (!nav.canGoForward()) throw new BrowserError("NAV_FAILED", "没有可前进的历史记录");
      nav.goForward();
    } else {
      this.wc.reload();
    }
    // 给导航一个起跑的机会，否则下面立刻看到 isLoading=false 就提前返回
    await sleep(60);
    await this.waitForLoad(timeoutMs, signal);
    return { url: this.url, title: this.title };
  }

  stop() {
    if (!this.destroyed) this.wc.stop();
  }

  // ───────────────────────── ref 表 ─────────────────────────

  /**
   * 按 ref 取登记项。三种失败的区分是契约要求（§3 / §4.2）：
   * - 编号小于当前代首号（或整张表已失效但编号发过）→ REF_STALE：页面变了 / 已重新 snapshot；
   * - 编号格式不对 / 比发过的最大编号还大 → REF_NOT_FOUND。
   */
  resolveRef(ref) {
    const m = /^e(\d{1,9})$/.exec(String(ref ?? ""));
    if (!m) throw new BrowserError("REF_NOT_FOUND", `ref 格式不对：「${String(ref).slice(0, 20)}」（应形如 e12，来自最近一次 browser_snapshot）`);
    const n = Number(m[1]);
    const table = this.refTable;
    if (table && n >= table.first && n <= table.last) {
      const entry = table.map.get(`e${n}`);
      if (entry) return entry;
    }
    if (n < this.nextRefNo) {
      throw new BrowserError("REF_STALE", `ref ${ref} 已失效（页面发生了导航或已重新 snapshot）。请先重新调用 browser_snapshot 获取最新 ref`);
    }
    throw new BrowserError("REF_NOT_FOUND", `没有 ref ${ref}。请检查是否抄错，或重新调用 browser_snapshot`);
  }

  // ───────────────────────── 感知：snapshot / screenshot / evaluate / 文字 ─────────────────────────

  async layoutMetrics() {
    const m = await this.send("Page.getLayoutMetrics");
    const vv = m.cssVisualViewport ?? m.visualViewport ?? {};
    const cs = m.cssContentSize ?? m.contentSize ?? {};
    return {
      x: Math.round(vv.pageX ?? 0),
      y: Math.round(vv.pageY ?? 0),
      viewportW: Math.round(vv.clientWidth ?? 0),
      viewportH: Math.round(vv.clientHeight ?? 0),
      docW: Math.round(cs.width ?? 0),
      docH: Math.round(cs.height ?? 0),
    };
  }

  async scrollInfo() {
    const m = await this.layoutMetrics();
    return { x: m.x, y: m.y, viewportW: m.viewportW, viewportH: m.viewportH, docH: m.docH };
  }

  /** @returns {Promise<{ text: string, refCount: number, truncated: boolean, scroll: object }>} */
  async snapshot({ maxChars = 30_000, maxElements = 1500, viewportOnly = false, query } = {}) {
    await this.ensureCdp();
    const send = (method, params, sessionId) => this.send(method, params ?? {}, sessionId ?? null);
    const childSessions = [...this.children.values()];
    const frames = await captureAxFrames({ send, childSessions });

    let visible = null;
    if (viewportOnly) {
      visible = await this.#probeVisible(collectSnapshotCandidates({ frames }), frames);
    }
    // query（V1）：先按大预算生成完整快照（ref 全部登记、不被截断吞掉命中行），再由 formatAxSnapshot 过滤；ref 编号不变
    const formatted = formatAxSnapshot({ frames, maxChars, maxElements, refStart: this.nextRefNo, visible, query });
    // 新的一代：旧 ref 全部失效（编号单调递增，旧编号永远小于新首号）
    if (formatted.refCount > 0) {
      this.refTable = { first: this.nextRefNo, last: formatted.nextRef - 1, map: formatted.refs };
      this.nextRefNo = formatted.nextRef;
    } else {
      this.refTable = { first: this.nextRefNo, last: this.nextRefNo - 1, map: new Map() };
    }
    const scroll = await this.scrollInfo().catch(() => ({ x: 0, y: 0, viewportW: 0, viewportH: 0, docH: 0 }));
    return { text: formatted.text, refCount: formatted.refCount, truncated: formatted.truncated, scroll };
  }

  /** viewportOnly：对候选节点逐个取几何，保留与视口有交集的（OOPIF 节点要换算到主视口坐标） */
  async #probeVisible(candidates, frames) {
    const metrics = await this.layoutMetrics();
    const visible = new Set();
    const chainBySession = new Map();
    for (const f of frames) if (!chainBySession.has(f.sessionId ?? "")) chainBySession.set(f.sessionId ?? "", f.chain);
    const offsetCache = new Map();
    const offsetFor = async (sessionId) => {
      const k = sessionId ?? "";
      if (offsetCache.has(k)) return offsetCache.get(k);
      const off = await this.frameOffset(chainBySession.get(k) ?? []).catch(() => null);
      offsetCache.set(k, off);
      return off;
    };
    const MAX_PROBE = 4000;
    const list = candidates.slice(0, MAX_PROBE);
    const BATCH = 64;
    for (let i = 0; i < list.length; i += BATCH) {
      await Promise.all(
        list.slice(i, i + BATCH).map(async ({ sessionId, backendNodeId }) => {
          try {
            const { quads } = await this.send("DOM.getContentQuads", { backendNodeId }, sessionId);
            const off = await offsetFor(sessionId);
            if (!off || !quads?.length) return;
            const q = quads[0];
            const xs = [q[0], q[2], q[4], q[6]].map((v) => v + off.x);
            const ys = [q[1], q[3], q[5], q[7]].map((v) => v + off.y);
            const x1 = Math.max(0, Math.min(...xs));
            const y1 = Math.max(0, Math.min(...ys));
            const x2 = Math.min(metrics.viewportW, Math.max(...xs));
            const y2 = Math.min(metrics.viewportH, Math.max(...ys));
            if (x2 > x1 && y2 > y1) visible.add(visibilityKey(sessionId, backendNodeId));
          } catch {
            /* 无布局的节点：视为不可见 */
          }
        }),
      );
    }
    return visible;
  }

  /** iframe 所有者链的累计偏移（OOPIF 局部坐标 → 主视口坐标）。链为空 = 主 frame / 同进程 frame，偏移 0 */
  async frameOffset(chain) {
    let x = 0;
    let y = 0;
    for (const owner of chain) {
      const { quads } = await this.send("DOM.getContentQuads", { backendNodeId: owner.backendNodeId }, owner.sessionId);
      const q = quads?.[0];
      if (!q) throw new BrowserError("NOT_INTERACTABLE", "目标所在的 iframe 当前不可见（尺寸为 0 或已隐藏）");
      x += Math.min(q[0], q[2], q[4], q[6]);
      y += Math.min(q[1], q[3], q[5], q[7]);
    }
    return { x, y };
  }

  /**
   * annotate 用：取 ref 表里每个元素在**视口 CSS 坐标**下的包围框（OOPIF 元素换算到主视口）。
   * 只读 CDP（DOM.getContentQuads），不往页面注入任何东西；取不到框的元素（无布局 / 已脱离）静默跳过。
   * @returns {Promise<{ items: { ref: string, role?: string, name?: string, box: { x: number, y: number, width: number, height: number } }[], viewportW: number, viewportH: number, total: number }>}
   */
  async collectAnnotationItems() {
    const entries = [...(this.refTable?.map?.values?.() ?? [])].slice(0, 600);
    if (entries.length === 0) {
      throw new BrowserError("REF_STALE", "当前没有可标注的 ref（还没 snapshot，或页面已导航使 ref 失效）。请先调用 browser_snapshot，再用 annotate 截图");
    }
    const metrics = await this.layoutMetrics();
    const offsets = new Map();
    const offsetFor = (e) => {
      const k = `${e.sessionId ?? ""}|${e.frameKey ?? ""}`;
      if (!offsets.has(k)) offsets.set(k, this.frameOffset(e.chain ?? []).catch(() => null));
      return offsets.get(k);
    };
    const items = [];
    const BATCH = 32;
    for (let i = 0; i < entries.length; i += BATCH) {
      await Promise.all(
        entries.slice(i, i + BATCH).map(async (e) => {
          try {
            const off = await offsetFor(e);
            if (!off) return;
            const { quads } = await this.send("DOM.getContentQuads", { backendNodeId: e.backendNodeId }, e.sessionId ?? null);
            const q = quads?.[0];
            if (!q) return;
            const xs = [q[0], q[2], q[4], q[6]];
            const ys = [q[1], q[3], q[5], q[7]];
            const x = Math.min(...xs) + off.x;
            const y = Math.min(...ys) + off.y;
            items.push({ ref: e.ref, role: e.role, name: e.name, box: { x, y, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) } });
          } catch {
            /* 无布局的节点：不标注 */
          }
        }),
      );
    }
    return { items, viewportW: metrics.viewportW, viewportH: metrics.viewportH, total: entries.length };
  }

  /**
   * 截图（E2·P5a 增强）。新参数：`clip`（视口 CSS 像素）/ `scale` / `omitBackground`（仅 png）/ `annotate` / format 加 webp。
   * 参数互斥关系在 screenshot-kit.normalizeScreenshotArgs 里校验过；这里对直接调用（save / picker）仍保持旧行为。
   * signal（可选，op 的取消信号）：只管「截图命令在模拟队列里排着、调用方已放弃时别再发」，见 `#captureExclusive`；其余步骤（取布局 / 解码）不看它。
   */
  async screenshot({ fullPage = false, ref, format = "jpeg", quality = 70, maxWidth = 1280, clip: userClip, scale, omitBackground = false, annotate = false, signal } = {}) {
    await this.ensureCdp();
    const nativeImage = this.deps.nativeImage;
    const effScale = typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? Math.min(3, Math.max(0.1, scale)) : 1;
    // annotate：先收集标注框（失败 / ref 表为空要在截图之前就报，不白截一张）
    const annotation = annotate && !fullPage && !ref && !userClip ? await this.collectAnnotationItems() : null;
    let clip;
    let captureBeyondViewport = false;
    if (ref) {
      const entry = this.resolveRef(ref);
      try {
        await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId }, entry.sessionId);
        const off = await this.frameOffset(entry.chain);
        const { quads } = await this.send("DOM.getContentQuads", { backendNodeId: entry.backendNodeId }, entry.sessionId);
        const q = quads?.[0];
        if (!q) throw new BrowserError("NOT_INTERACTABLE", `元素 ${ref} 当前不可见，无法截图`);
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        const x = Math.min(...xs) + off.x;
        const y = Math.min(...ys) + off.y;
        const width = Math.max(...xs) - Math.min(...xs);
        const height = Math.max(...ys) - Math.min(...ys);
        if (width < 1 || height < 1) throw new BrowserError("NOT_INTERACTABLE", `元素 ${ref} 尺寸为 0，无法截图`);
        // 修复既有缺陷（E2·P5a e2e 发现）：getContentQuads 给的是视口坐标，而 captureScreenshot 的 clip 是文档坐标——
        // 页面滚动过（含上面 scrollIntoViewIfNeeded 刚滚的）就会截到别处。这里加上视觉视口的滚动偏移
        const pg = await this.layoutMetrics().catch(() => ({ x: 0, y: 0 }));
        clip = { x: x + pg.x, y: y + pg.y, width, height, scale: effScale };
      } catch (err) {
        throw this.mapNodeError(err, ref);
      }
    } else if (fullPage) {
      const m = await this.layoutMetrics();
      const height = Math.min(Math.max(m.docH, m.viewportH), MAX_FULLPAGE_CSS_HEIGHT);
      clip = { x: 0, y: 0, width: Math.max(m.docW, m.viewportW), height, scale: effScale };
      captureBeyondViewport = true;
    } else if (userClip) {
      // 视口 CSS 像素（与 ref 路径的 getContentQuads 同坐标系）；超出视口的部分夹掉
      const m = await this.layoutMetrics();
      const c = clampClipToViewport(userClip, m.viewportW, m.viewportH, effScale, (msg) => new BrowserError("BAD_ARGS", msg));
      // CDP 的 clip 是「文档坐标」（Puppeteer 同样要加滚动偏移）：把视口坐标换算过去，页面滚动过也截对地方
      clip = { ...c, x: c.x + m.x, y: c.y + m.y };
    } else if (effScale !== 1) {
      // 只给 scale：整个视口做 clip。宽高取 innerWidth/innerHeight（含滚动条，与不带 clip 的整面截图同范围）；
      // 读不到 / 值离谱就退回 layoutMetrics 的视口（不含滚动条）。只读两个数字，不改页面。
      const m = await this.layoutMetrics();
      const probe = await this.send("Runtime.evaluate", { expression: "[window.innerWidth, window.innerHeight]", returnByValue: true, silent: true }).catch(() => null);
      const [iw, ih] = Array.isArray(probe?.result?.value) ? probe.result.value : [];
      const sane = (v) => typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 8192;
      clip = { x: m.x, y: m.y, width: sane(iw) ? iw : m.viewportW, height: sane(ih) ? ih : m.viewportH, scale: effScale };
    }
    // annotate 在像素上绘制：CDP 一律截无损 png（jpeg 会让标注边缘糊），画完再按 format 编码
    const outFormat = SCREENSHOT_FORMATS.includes(format) ? format : "jpeg";
    const isPng = outFormat === "png";
    const isWebp = outFormat === "webp";
    const q = Math.min(100, Math.max(1, Math.round(quality)));
    if (annotation && !nativeImage) throw new BrowserError("UNSUPPORTED", "当前环境不能在截图上绘制标注（缺少图像处理模块），请去掉 annotate");
    const capture = async (clipArg) => {
      const cdpFormat = annotation ? "png" : outFormat;
      // omit_background：临时把默认背景设为全透明、截完一定还原（失败路径也还原，不把用户页面留成透明底）。
      // 「设 → 截 → 还原」三条命令必须在同一个排他段里发，由 send 的 transparentBackground 选项交给 #sendTransparent（第十轮评审 B-3）
      const overrideBg = omitBackground && cdpFormat === "png";
      return this.send(
        "Page.captureScreenshot",
        {
          format: cdpFormat,
          ...(cdpFormat === "png" ? {} : { quality: q }),
          fromSurface: true,
          captureBeyondViewport,
          ...(clipArg ? { clip: clipArg } : {}),
        },
        null,
        undefined,
        // signal：排队期间调用方已放弃（op 超时 / 用户停止）→ 出队时不再发这条命令（见 #captureExclusive）
        { signal, ...(overrideBg ? { transparentBackground: true } : {}) },
      );
    };
    let r = await capture(clip);
    // R1-29：超长页面的 fullPage png 可以是几十到几百 MB 的 base64，必须在解码（分配 Buffer、nativeImage 解码）之前拦下；
    // 不返回被截断的半截图，文案告诉模型怎么改（视口截图 / 只截元素 / 先滚动）
    assertBase64WithinCap(r.data, FULLPAGE_SHOT_MAX_BYTES, fullPage ? "fullPage 截图" : "截图", FULLPAGE_SHOT_HINT);
    let buf = Buffer.from(r.data, "base64");
    let width = 0;
    let height = 0;
    let annotated;
    if (isWebp) {
      // nativeImage 解不了 webp：读文件头拿尺寸，超宽就按比例缩小 scale 重截一次（比解码再编码便宜，也不引依赖）
      const size = readImageSize(buf);
      if (size && size.width > maxWidth) {
        const ratio = (maxWidth - 1) / size.width;
        let base = clip;
        if (!base) {
          const m = await this.layoutMetrics();
          base = { x: m.x, y: m.y, width: m.viewportW, height: m.viewportH, scale: 1 };
        }
        r = await capture({ ...base, scale: base.scale * ratio });
        assertBase64WithinCap(r.data, FULLPAGE_SHOT_MAX_BYTES, fullPage ? "fullPage 截图" : "截图", FULLPAGE_SHOT_HINT);
        buf = Buffer.from(r.data, "base64");
      }
    } else if (nativeImage) {
      let img = nativeImage.createFromBuffer(buf);
      if (!img.isEmpty()) {
        let size = img.getSize();
        let touched = false;
        if (annotation) {
          const { picked, omitted } = pickAnnotations(annotation.items, { viewportW: annotation.viewportW, viewportH: annotation.viewportH });
          const bitmap = Buffer.from(img.toBitmap());
          const n = drawAnnotations(
            bitmap,
            size.width,
            size.height,
            toPixelBoxes(picked, { imgW: size.width, imgH: size.height, viewportW: annotation.viewportW, viewportH: annotation.viewportH }),
          );
          if (n > 0) {
            img = nativeImage.createFromBitmap(bitmap, { width: size.width, height: size.height });
            size = img.getSize();
          }
          touched = true; // annotate 总要重新编码（原图是为标注截的 png，目标可能是 jpeg）
          annotated = { count: n, legend: picked.map((it) => legendLine(it)), omitted, total: annotation.total };
        }
        // 按 CSS 宽度换算：Retina 下像素宽是 CSS 宽的 2 倍，maxWidth 约束的是输出像素宽
        if (size.width > maxWidth) {
          img = img.resize({ width: maxWidth });
          touched = true;
        }
        if (touched) buf = isPng ? img.toPNG() : img.toJPEG(q);
        const out = img.getSize();
        width = out.width;
        height = out.height;
      }
    }
    // annotate 要求「画完再编码」：原图解码失败时不能把未标注的 png 冒充成已标注 / 目标格式交回去
    if (annotation && !annotated) throw new BrowserError("INTERNAL", "截图解码失败，无法绘制标注，请重试或去掉 annotate");
    // 没有 nativeImage（单测 / 极端环境）或它没解出来：从文件头读尺寸，结果里的 width×height 不至于是 0
    if (!(width > 0)) {
      const size = readImageSize(buf);
      if (size) {
        width = size.width;
        height = size.height;
      }
    }
    // V1：同时回报视口 CSS 尺寸——browser_mouse 的坐标系就是它（截图像素宽高可能是 CSS 的 2 倍 / 被 maxWidth 缩小，不能直接拿来当坐标）
    const vp = await this.layoutMetrics().catch(() => null);
    return {
      mimeType: MIME_BY_FORMAT[outFormat],
      format: outFormat,
      ...(annotated ? { annotated: true, legend: annotated.legend, annotatedCount: annotated.count, annotationOmitted: annotated.omitted, annotationCandidates: annotated.total } : {}),
      dataBase64: buf.toString("base64"),
      width,
      height,
      viewportW: vp?.viewportW ?? 0,
      viewportH: vp?.viewportH ?? 0,
    };
  }

  /** 把 CDP 里「节点没了 / 没布局」类错误翻译成协议错误；其余原样抛 */
  mapNodeError(err, ref) {
    if (err instanceof BrowserError) return err;
    const msg = String(err?.message ?? err);
    if (/Could not find node|No node with given id|Node with given id does not belong|Cannot find context|backend node id/i.test(msg)) {
      return new BrowserError("REF_STALE", `ref ${ref} 对应的元素已不在页面上（页面已更新）。请先重新调用 browser_snapshot`);
    }
    if (/does not have a layout object|not visible|Node is detached|not an Element|could not compute|layout/i.test(msg)) {
      return new BrowserError(
        "NOT_INTERACTABLE",
        `元素 ${ref} 当前不可见或不可操作（display:none / 尺寸为 0 / 已脱离页面）。请先 scroll 或展开它所在的区域，再重新 snapshot`,
      );
    }
    return err;
  }

  async evaluate(expression) {
    await this.ensureCdp();
    const params = { expression: String(expression), awaitPromise: true, returnByValue: true, userGesture: false, timeout: 10_000 };
    let r;
    try {
      r = await this.send("Runtime.evaluate", params);
    } catch (err) {
      // 结果不可按值序列化（DOM 节点 / 循环引用）：退回描述串
      r = await this.send("Runtime.evaluate", { ...params, returnByValue: false }).catch(() => {
        throw err;
      });
    }
    if (r.exceptionDetails) {
      const text = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "表达式执行出错";
      return { type: "error", value: null, exceptionText: clipText(text, 1000) };
    }
    const o = r.result ?? {};
    if (o.type === "undefined") return { type: "undefined", value: null };
    let value = o.value;
    if (value === undefined) value = o.description ?? o.unserializableValue ?? null;
    // 超大结果截断：整段回传会撑爆 ipc 与模型上下文
    if (typeof value === "string" && value.length > 20_000) value = `${value.slice(0, 20_000)}…（已截断，原长 ${value.length}）`;
    else if (value !== null && typeof value === "object") {
      const json = JSON.stringify(value);
      if (json.length > 20_000) value = `${json.slice(0, 20_000)}…（已截断，原长 ${json.length}）`;
    }
    return { type: String(o.type ?? typeof value), value };
  }

  /** 页面可见文字（wait_for 轮询用）：主 frame（含 open shadow / 同源 iframe）+ 各 OOPIF 子会话 */
  async pageText() {
    await this.ensureCdp();
    const main = await this.send("Runtime.evaluate", { expression: PAGE_TEXT_EXPRESSION, returnByValue: true, silent: true }).catch(() => null);
    const parts = [typeof main?.result?.value === "string" ? main.result.value : ""];
    for (const c of this.children.values()) {
      const r = await this.send(
        "Runtime.evaluate",
        { expression: "document.body ? document.body.innerText : ''", returnByValue: true, silent: true },
        c.sessionId,
        5000,
      ).catch(() => null);
      if (typeof r?.result?.value === "string") parts.push(r.result.value);
    }
    // C7：closed shadow root 页内读不到（host.shadowRoot === null），改走 CDP 的 pierce 取；整树序列化较贵，限频 1s
    const closed = await this.closedShadowText();
    if (closed) parts.push(closed);
    return parts.join("\n");
  }

  /** closed shadow root 内的文字（见 closed-shadow.mjs）；1 秒内复用上次结果，wait_for 轮询不会每轮都序列化整棵 DOM */
  async closedShadowText() {
    const now = Date.now();
    const nav = this.navCommitted ?? 0;
    // 缓存按导航序号失效：刚导航完的新页面不能拿到上一页 closed 里的文字
    if (this.closedTextCache && this.closedTextCache.nav === nav && now - this.closedTextCache.at < 1000) return this.closedTextCache.text;
    const text = await collectClosedShadowText(this);
    this.closedTextCache = { at: Date.now(), nav, text };
    return text;
  }

  // ───────────────────────── 销毁 ─────────────────────────

  destroy() {
    if (this.destroyed) return;
    this.#teardown({ closeWc: true });
  }

  /**
   * 收尾（幂等由调用方的 this.destroyed 保证）。closeWc=false：wc 已经被页面 / 引擎销毁（destroyed 事件进来的），
   * 不能再碰 debugger / close——只做「把视图摘下来、清状态」。
   */
  #teardown({ closeWc }) {
    this.destroyed = true;
    this.cdpReady = false;
    if (this.#discardWatch !== null) {
      this.clearTimeoutFn(this.#discardWatch);
      this.#discardWatch = null;
    }
    this.#settleDiscardGone();
    if (this.#heldShowRetry) {
      this.clearTimeoutFn(this.#heldShowRetry.handle);
      this.#heldShowRetry = null;
    }
    if (closeWc) {
      try {
        if (this.wc.debugger.isAttached()) this.wc.debugger.detach();
      } catch {
        /* 已断开 */
      }
    }
    try {
      this.parentWindow?.contentView.removeChildView(this.view);
    } catch {
      /* 窗口已销毁 */
    }
    if (closeWc) {
      try {
        this.wc.close({ waitForBeforeUnload: false });
      } catch {
        /* 已销毁 */
      }
    }
    for (const hook of [...this.destroyHooks]) {
      try {
        hook();
      } catch (err) {
        this.log(`[browser:${this.id}] 销毁钩子出错（已忽略）：${err?.message || err}`);
      }
    }
    this.destroyHooks.clear();
    this.contextLostHooks.clear();
    this.sessionHooks.clear();
    this.earlySessionHooks.clear();
    this.emulationHooks.clear();
    this.promptHold = null;
    for (const v of this.ext.values()) {
      try {
        v?.dispose?.();
      } catch {
        /* 忽略 */
      }
    }
    this.ext.clear();
    this.cdpListeners.clear();
    this.#clearDialogState();
    this.dialogListeners.clear();
  }
}

// 页内取文字：优先 body.innerText（尊重 display:none），再补 open shadow root 与同源 iframe。
// 只用语法最朴素的 ES5 写法，页面把 Array.prototype 之类弄坏也不影响（尽力而为）。
const PAGE_TEXT_EXPRESSION = `(() => {
  var out = [];
  var seen = 0;
  function visit(doc, depth) {
    try {
      if (doc.body) out.push(doc.body.innerText || '');
      var all = doc.querySelectorAll('*');
      for (var i = 0; i < all.length && seen < 20000; i++) {
        seen++;
        var el = all[i];
        if (el.shadowRoot) out.push(el.shadowRoot.textContent || '');
        if (depth < 3 && el.tagName === 'IFRAME') {
          try { if (el.contentDocument) visit(el.contentDocument, depth + 1); } catch (e) {}
        }
      }
    } catch (e) {}
  }
  visit(document, 0);
  return out.join('\\n').slice(0, 2000000);
})()`;
