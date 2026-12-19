/**
 * 下载放行策略（评审 R1-10）：纯函数、不 import electron，可直接单测。
 *
 * 下载落点由用户在保存框里定（默认建议系统「下载」目录，路径不由页面决定，见 index.mjs），但「要不要落」此前完全由页面说了算：
 * 一个页面脚本可以不经任何用户操作就往用户磁盘上写任意多、任意大的文件（drive-by download / 磁盘填满）。
 * 这里加三道闸：
 *  1. 没有用户手势（`item.hasUserGesture() === false`）且不是「浏览器自己发起」的：拦。真 Electron 实测（scripts/browser-e2e/r1-lifecycle.cjs）：
 *     AI 经 CDP 派发的点击、用户真点、点击后 1~2 秒内异步触发的下载都是 true；页面 setTimeout 里自己 a.click() 是 false；
 *     **browser_navigate 直达附件 URL、点 target=_blank 的下载链接、点击里 window.open(下载URL) 也是 false**（R2 复审实测：
 *     这三条都走 tab.navigate → wc.loadURL，对 Chromium 来说是 browser-initiated 导航，不带手势）。它们不是页面脚本自己发起的
 *     （前者是 AI 的工具调用；后两者新标签页的创建已在 session 层过了「opener 最近有真实手势」那道闸），所以由 tab 记下
 *     「这次导航是我们发起的」，匹配到同一个 URL 的下载按 browserInitiated 放行（一次性，见 BrowserTab.consumeBrowserInitiatedDownload）；
 *     **点击之后才异步发起的下载**（用户反馈「点了下载按钮没反应」）：Chromium 的手势只有 5 秒左右的有效期，而站点常见写法是
 *     点击 → 先请求接口 / fetch 整份文件（课件 PDF、导出报表几秒到几十秒）→ 再 a.click() / location.href / window.open——
 *     真 Electron 实测点击 6 秒后才发起的下载 hasUserGesture 已是 false（表单提交 / iframe / window.open / blob 同理），被这道闸静默拦掉。
 *     所以 tab 另外按「浏览器进程输入管线里的按下类输入」记额度（页面脚本伪造不了；真实用户与 AI 的 CDP 点击都算，见 createDownloadInputGrant）：
 *     DOWNLOAD_INPUT_GRACE_MS 内每次真实按下换一个下载（trustedInput），同文档内有效、跨文档导航清零；
 *  2. 声明的总大小超过上限（未知大小 = 0，下载过程中再按已收字节兜底，见 exceedsSizeCap）；
 *  3. 同一会话同时在途 / 一分钟内新开的下载过多。
 */

/** 单个下载的字节上限：2GB（够下常见安装包 / 数据集，又不会无声无息填满磁盘） */
export const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** 同一会话同时在途的下载数上限 */
export const MAX_ACTIVE_DOWNLOADS = 5;
/** 同一会话滑动窗口内新开下载数上限 */
export const MAX_DOWNLOADS_PER_WINDOW = 10;
export const DOWNLOAD_WINDOW_MS = 60_000;
/** 同一会话「暂停 / interrupted（可恢复）」下载数上限（R3-07 ③）：这类下载不占并发名额，但不能无限累积 */
export const MAX_PAUSED_DOWNLOADS = 20;
/**
 * 一次真实按下换一个下载的有效期。点击之后页面常要先请求接口 / fetch 整份文件再触发下载（几秒到几十秒），
 * 超过 Chromium 手势的 5 秒有效期后 hasUserGesture() 就是 false 了；60 秒与 tab 里「AI 导航令牌」的上限（BROWSER_NAV_DOWNLOAD_MAX_MS）同量级。
 */
export const DOWNLOAD_INPUT_GRACE_MS = 60_000;
/** 窗口内最多攒几个额度：连点几次「下载」能换几个，但封顶（再叠加 MAX_DOWNLOADS_PER_WINDOW 的频率限制） */
export const MAX_DOWNLOAD_INPUT_CREDITS = 3;

/** 无手势下载被拦时给用户 / AI 看的原因（也覆盖「点了却等太久」：用户看到文案能知道再点一次） */
export const NO_GESTURE_REASON = `页面没有经过用户操作就自动发起了下载，或点击后等了超过 ${DOWNLOAD_INPUT_GRACE_MS / 1000} 秒才开始（已拦截；需要下载请再点一次页面上的下载按钮）`;

/**
 * 哪些浏览器进程输入算「点了下载按钮」这类**激活**：鼠标按下 / 触摸开始，以及 Enter / 空格（键盘激活按钮）。
 * 比 popup-policy.isGestureInput 窄：它把所有按键（除 Escape）都算手势（弹窗放行只问「最近有没有」、不消费，且窗口 5 秒），
 * 下载额度窗口长达 DOWNLOAD_INPUT_GRACE_MS、会被消费——用户在页面表单里打字不该给页面脚本换来自动下载的额度。
 * @param {unknown} inputEvent webContents 的 `input-event` 载荷
 */
export const isDownloadActivationInput = (inputEvent) => {
  if (!inputEvent || typeof inputEvent !== "object") return false;
  const { type, keyCode } = /** @type {{ type?: unknown, keyCode?: unknown }} */ (inputEvent);
  if (type === "mouseDown" || type === "touchStart") return true;
  if (type === "keyDown" || type === "rawKeyDown") return typeof keyCode === "string" && /^(enter|return|space|spacebar| )$/i.test(keyCode);
  return false;
};

/*
 * 注意：这里**没有**「内置 PDF 查看器工具栏的下载」专用规则。2026-12-07 初版有过一条（`isPdfViewerSave`：MIME 是 application/pdf 且下载 URL == tab 当前文档就放行，
 * 理由是「页面脚本想借它，当前文档得是 PDF，而 HTML 页面自己下载自己得到的是 text/html」），评审 r63 P1 在真 Electron 里证伪了这个前提——它假设「同一个 URL 每次回的内容一样」，
 * 恶意服务器可以按请求次数区分：
 *  · 第一次回 HTML、第二次回 application/pdf + attachment，页面脚本不点击、直接对自身 URL `a.click()` → 静默落盘；
 *  · 第一次回一份**真 PDF**（查看器照常显示）并带 `Refresh: 1; url=同一个URL` 头，Chromium 对 PDF 主文档也照办，第二次请求回 attachment → 同样静默落盘
 *    （所以只核实「主文档确实是 PDF」的加固修不了这一支，只能整条删掉）。两种都已进真机脚本 download-late.cjs 的 D5 / D6。
 * 查看器工具栏的「下载」仍能用：点击落在 PDF 扩展的子 frame（OOPIF）里，主 frame 的 input-event 看不到，但页内录制器的子会话 click 会补记一次额度（BrowserTab 的 #onBinding），
 * 与跨站 iframe 里的按钮同一条路径——真机 P1 钉着（Electron 升级后红了先看那里）。不要再按 MIME / URL 给无输入的下载开口子。
 */

/**
 * 「真实输入额度」（纯逻辑、可注入时钟）：每个 tab 一份。
 *  - `noteInput()`：浏览器进程输入管线里出现一次激活类输入（鼠标按下 / 触摸 / Enter / 空格，见 isDownloadActivationInput）→ +1（封顶 maxCredits）；
 *    距上次输入已超过 graceMs 的旧额度先作废再加（别让过期额度和新点击叠在一起）；
 *  - `take()`：下载守卫要一个额度——窗口内且有余额才扣 1 并返回 true；窗口外 / 没余额 → false（额度同时清零）；
 *  - `reset()`：跨文档导航提交 → 清零（上一个页面里的点击不给新页面的下载背书，与 Chrome 的 transient activation 同口径）。
 * 页面脚本伪造不了：输入事件是浏览器进程在把输入送进渲染进程前记的，`el.click()` / `dispatchEvent` 不经过这条管线。
 * @param {{ now?: () => number, graceMs?: number, maxCredits?: number }} [deps]
 */
export const createDownloadInputGrant = ({ now = Date.now, graceMs = DOWNLOAD_INPUT_GRACE_MS, maxCredits = MAX_DOWNLOAD_INPUT_CREDITS } = {}) => {
  let credits = 0;
  let lastAt = 0;
  return {
    noteInput: () => {
      const t = now();
      if (credits > 0 && t - lastAt > graceMs) credits = 0;
      lastAt = t;
      credits = Math.min(maxCredits, credits + 1);
    },
    take: () => {
      if (credits <= 0) return false;
      if (now() - lastAt > graceMs) {
        credits = 0;
        return false;
      }
      credits -= 1;
      return true;
    },
    reset: () => {
      credits = 0;
      lastAt = 0;
    },
    get credits() {
      return credits;
    },
  };
};

/**
 * @param {{
 *   hasUserGesture: boolean | undefined,
 *   browserInitiated?: boolean,
 *   navExpired?: boolean,
 *   trustedInput?: boolean,
 *   totalBytes: number,
 *   activeCount: number,
 *   recentCount: number,
 * }} input hasUserGesture 取不到（undefined，老版本 Electron 无该 API）按放行处理，不能因此误杀所有下载；
 *   navExpired：这个下载的 URL 恰好对应一个已过期的「浏览器发起的导航」令牌（只用来把拦截文案说准：是超时、不是页面偷偷下载）；
 *   trustedInput：调用方已从这个 tab 的 {@link createDownloadInputGrant} 里扣到一个额度（= 最近 DOWNLOAD_INPUT_GRACE_MS 内有真实按下），
 *   Chromium 报「无手势」也放行（点击之后才异步发起的下载）
 * @returns {{ allow: true } | { allow: false, reason: string, code: "no-gesture" | "nav-expired" | "too-large" | "too-many-active" | "too-frequent" }}
 */
export const decideDownload = ({ hasUserGesture, browserInitiated = false, navExpired = false, trustedInput = false, totalBytes, activeCount, recentCount }) => {
  if (hasUserGesture === false && browserInitiated !== true && trustedInput !== true) {
    if (navExpired === true) {
      return {
        allow: false,
        code: "nav-expired",
        reason: "这次由浏览器发起的导航等了太久才开始下载，授权已过期（已拦截；请重新导航到该文件，或点击页面上的下载按钮）",
      };
    }
    return { allow: false, code: "no-gesture", reason: NO_GESTURE_REASON };
  }
  if (Number.isFinite(totalBytes) && totalBytes > MAX_DOWNLOAD_BYTES) {
    return { allow: false, code: "too-large", reason: `文件过大（超过 ${Math.round(MAX_DOWNLOAD_BYTES / 1024 ** 3)}GB 上限）` };
  }
  if (!Number.isFinite(activeCount) || activeCount >= MAX_ACTIVE_DOWNLOADS) {
    return { allow: false, code: "too-many-active", reason: `同时进行的下载过多（上限 ${MAX_ACTIVE_DOWNLOADS} 个），请等当前下载完成` };
  }
  if (!Number.isFinite(recentCount) || recentCount >= MAX_DOWNLOADS_PER_WINDOW) {
    return { allow: false, code: "too-frequent", reason: `下载过于频繁（${DOWNLOAD_WINDOW_MS / 1000} 秒内超过 ${MAX_DOWNLOADS_PER_WINDOW} 个）` };
  }
  return { allow: true };
};

/** 下载过程中的字节兜底：声明大小为 0（未知）的流式下载也不能无限写 */
export const exceedsSizeCap = (receivedBytes) => Number.isFinite(receivedBytes) && receivedBytes > MAX_DOWNLOAD_BYTES;

/**
 * 滑动窗口计数器（每个 key 一份，如会话 taskId）：count 会先淘汰过期的，record 记一笔。
 * @param {{ now?: () => number }} [deps]
 */
export const createDownloadWindow = ({ now = Date.now } = {}) => {
  /** @type {Map<string, number[]>} */
  const times = new Map();
  const prune = (key) => {
    const t = now();
    const list = (times.get(key) ?? []).filter((x) => t - x < DOWNLOAD_WINDOW_MS);
    if (list.length === 0) times.delete(key);
    else times.set(key, list);
    return list;
  };
  return {
    count: (key) => prune(key).length,
    record: (key) => {
      const list = prune(key);
      list.push(now());
      times.set(key, list);
    },
  };
};

/** 同一会话的「下载被拦截」记录最小间隔（R1-10 复审②）：页面循环触发时每次都写日志 / 活动条目 / 推状态不可接受 */
export const BLOCK_REPORT_INTERVAL_MS = 5_000;

/**
 * 拦截记录节流：cancel 必须每次都做（否则 Electron 弹原生另存为），但「记录」按间隔节流。
 * key 由调用方组成「会话|原因」（R3-07 ②：不同原因各记各的——页面的无手势自动下载不能吞掉用户真点的那次「文件过大」）。
 * hit(key) → { report, suppressed }：report=true 才写日志 / 活动条目 / 推状态；suppressed = 自上次报告以来被吞掉的次数（报告时清零）。
 * 被吞掉的计数不会石沉大海：有 onFlush 时，第一次吞掉就起一个定时器，到点（距上次报告 intervalMs）把累计次数交给 onFlush；
 * drop(prefix) 在会话销毁时把该会话所有 key（`prefix` 或 `prefix|…`）的未报告计数也先交给 onFlush 再清掉。
 * @param {{
 *   now?: () => number,
 *   intervalMs?: number,
 *   onFlush?: (key: string, suppressed: number) => void,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (t: unknown) => void,
 * }} [deps]
 */
export const createBlockThrottle = ({
  now = Date.now,
  intervalMs = BLOCK_REPORT_INTERVAL_MS,
  onFlush,
  setTimer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t?.unref?.();
    return t;
  },
  clearTimer = (t) => clearTimeout(t),
} = {}) => {
  /** @type {Map<string, { at: number, suppressed: number, timer: unknown }>} */
  const state = new Map();
  const flush = (key) => {
    const cur = state.get(key);
    if (!cur) return;
    cur.timer = null;
    if (cur.suppressed > 0) {
      const n = cur.suppressed;
      cur.suppressed = 0;
      cur.at = now();
      try {
        onFlush?.(key, n);
      } catch {
        /* 记录失败不影响下载策略 */
      }
    }
  };
  return {
    hit: (key) => {
      const t = now();
      const cur = state.get(key);
      if (!cur || t - cur.at >= intervalMs) {
        if (cur?.timer) clearTimer(cur.timer);
        state.set(key, { at: t, suppressed: 0, timer: null });
        return { report: true, suppressed: cur?.suppressed ?? 0 };
      }
      cur.suppressed += 1;
      if (onFlush && !cur.timer) cur.timer = setTimer(() => flush(key), Math.max(0, intervalMs - (t - cur.at)));
      return { report: false, suppressed: cur.suppressed };
    },
    drop: (prefix) => {
      for (const key of [...state.keys()]) {
        if (key !== prefix && !key.startsWith(`${prefix}|`)) continue;
        const cur = state.get(key);
        if (cur?.timer) clearTimer(cur.timer);
        if (cur && cur.suppressed > 0) {
          try {
            onFlush?.(key, cur.suppressed);
          } catch {
            /* 同上 */
          }
        }
        state.delete(key);
      }
    },
  };
};
