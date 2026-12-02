/**
 * 「清除登录数据」的页面侧配合：清除前先让已打开的页面停下，清完再回到原地址。
 *
 * 为什么需要（真机探针实测）：只调 `clearStorageData` 时，清除返回的瞬间 cookie / localStorage / sessionStorage 确实是空的，
 * 但**还开着的页面里 JS 没停**——内存里的 access token + 续期心跳、状态库的 persist 回写，会在 1～2 秒内把 HttpOnly 登录 cookie
 * 重新种回、把 localStorage 写回，30 秒后落盘；这时刷新页面仍是登录状态。用户看到的就是「点了清除，但没清掉」。
 *
 * 做法（对持久档案里所有可能持有登录态的标签：非无痕、http(s)）：
 *  1. 终止：`loadURL("about:blank")`——旧文档卸载，在途请求被取消，定时器 / 心跳 / 回写全停。
 *     页面带 beforeunload（编辑中的表单）时 Electron 默认**静默取消**这次导航（实测 ERR_ABORTED，页面原地不动），
 *     所以终止期间临时挂 `will-prevent-unload` 强制放行——用户已在确认框里同意「已打开的网页会重新加载」。
 *     页面刚被 beforeunload 拦过一次导航（用户在地址栏试过换页）时，那个离开确认框还挂在 Tab 上、Chromium 要一两秒才结算，期间新导航会 ERR_FAILED：
 *     先把挂着的 beforeunload 确认掉（只碰 beforeunload，绝不替用户点页面的 confirm / alert / prompt），再在时限内对 ERR_FAILED 重试。
 *  2. 清除：调用方（`browser:clearBrowsingData`）照旧清 session。
 *  3. 恢复：回到原地址（页面以登出态重新加载），再把终止 / 恢复多出来的两条历史（about:blank 与旧的同址条目）修剪掉，
 *     后退栈保持原样——**只在栈恰好是 `[旧页, about:blank, 新页]` 时才修剪**；清除前页面的下标 ≥ 48（离 50 条上限不足 3 条）时，终止 / 恢复两次提交会撑到上限、挤掉旧条目，栈长对不上，不修剪、多留这两条（见 {@link pruneClearHistory}）。
 *     用户当时停在历史中间（后退过）时前进栈会丢——about:blank 是一次真实导航，Chromium 会截掉当前下标之后的条目。
 *
 *  终止没成功的页面（真机探针实测，Electron 42；`scripts/browser-e2e/clear-login-data.cjs` 有对应的真机用例）：
 *   · 页面正挂着 alert / confirm / prompt（渲染进程在等用户回答）：**不去终止**。这时发起 about:blank 导航会让页面永久卡死——导航悬着、CDP 随即报
 *     "Not attached to an active page"，那个对话框之后再也答不了（面板上点「确定」也不行），只能关掉标签；对照：不发起导航时对话框照常能答。
 *     （此前文件头写的「终止会失败 / 超时，该标签跳过，用户自己能在面板上看到那个对话框」只对了一半：看得到，答不了。）
 *   · 渲染进程在忙（长任务 / 断点暂停）：导航悬着，等页面缓过来才落地——落在恢复阶段**之后**，标签就永远停在空白页（既没还原、也不计入 reloadedTabs；审代码 r28 P2-5）。
 *     `wc.stop()` 取消不了它（探针：stop 之后 isLoading 仍为 true、约 4 秒后照样落到 about:blank），所以改成盯着它落地再补救——{@link watchLateLanding}。
 *     60 秒内连清两次时，悬着的那次可能跨到第二轮：第二轮开头把旧监听拆掉（免得第二轮自己终止时提交的 about:blank 误触发它）；第二轮终止成功就顶掉了那次导航，
 *     没发起 / 被拒（页面挂着对话框 / 终止被拒）就接着盯同一次落地（`staleWatch`；第 41 轮评审 P3-3）。
 *   · 两类都算「没能停下」（{@link countUnhaltedTabs}）：页面里的 JS 没停，它的 token / 心跳仍可能把登录态写回。随结果交回渲染进程，
 *     toast 请用户关闭或刷新这些标签后再清一次（r28 P2-6）。
 *
 * 不碰：无痕标签（各自的内存 partition，关闭即清）、空白页 / 错误页 / 非 http(s) 页（没有登录态可言）、Flowship 自身地址。
 * 全部防御式：任何一步出错只记日志，绝不能让「清除」本身失败；fake wc 缺方法就跳过那一步。
 * 不 import electron：单测用假 tab / 假 wc 驱动。
 */
import { BROWSER_PARTITION } from "./tab.mjs";
import { checkUrl } from "./url-policy.mjs";

/** 终止一个页面最多等多久（含重试）：卡死的页面不能拖住清除（超时的标签仍会在恢复阶段补救，见 {@link resumeTabsAfterClear}） */
export const HALT_TIMEOUT_MS = 3000;
/**
 * 终止被「还没结算的 beforeunload」挡住（`ERR_FAILED`）时的重试间隔。探针 D 实测：页面先被 beforeunload 拦过一次导航（用户在地址栏试过换页、
 * 或点了链接），Chromium 里那个离开确认框要一两秒才结算，这段时间内新的导航会立刻 ERR_FAILED（1ms）；回答掉它或等它结算后再终止就成功。
 */
export const HALT_RETRY_DELAYS_MS = [100, 250, 500, 1000];
/**
 * Chromium 每个标签的历史条目上限（`kMaxSessionHistoryEntries`）。满了之后再提交一条会**挤掉一条旧的**（Chromium 先挤最老的「可跳过」条目、没有才挤最老的一条；
 * 挤的是哪条不影响落点——新条目总在末尾），新条目的下标停在 49、不是「前一条下标 + 1」。真 Electron 里有探针钉着这个值（`clear-login-data.cjs` 的 `full-stack-armed`）。
 */
export const MAX_NAV_ENTRIES = 50;
/**
 * 我们那次 about:blank 导航落地时的活动下标：清除前页面在 `idx`，新条目正常落在 `idx + 1`；历史已满（`idx` 就是最后一条 49）时
 * 挤掉一条旧的，新条目的下标仍是 49（= `idx`）。迟到落地的「是不是我们那次导航」按这个核对（第 39 轮评审 P3-1：此前一律按 `idx + 1`，
 * 满栈时把我们自己的落地当成用户手动后退拒绝了，标签就永远停在空白页——即 r28 P2-5 的原症状）。
 * @param {number} idx
 */
export const expectedLandingIndex = (idx) => Math.min(idx + 1, MAX_NAV_ENTRIES - 1);
/** 恢复后等页面提交多久才放弃修剪历史（慢站点：宁可多留两条历史，也不在页面没提交时乱删） */
export const RESUME_TIMEOUT_MS = 20_000;
/** 终止超时的标签盯多久它的迟到导航（忙页面缓过来要多久不好说；盯太久没意义，用户早已在别处）。见 {@link watchLateLanding} */
export const LATE_LANDING_WATCH_MS = 60_000;

/**
 * 每个标签当前那条迟到监听的 stop：同一个标签同一时刻只留一条（连清两次时后来者顶掉前一条，免得同一次落地被恢复两遍；第 39 轮评审 P3-1）。
 * 新一轮清除接管这个标签时，上一轮留下的要**先**拆掉——在 {@link haltTabsForClear} 开头，而不能等到 {@link watchLateLanding}：
 * 后者在「终止 → 清除 → 恢复」**之后**才调用，而新一轮自己终止时提交的 about:blank 会触发旧监听；旧监听拿着上一轮的下标核对，
 * 下标恰好对得上就会在**清存储之前**把页面拉回原地址，页面带着旧登录态活过这次清除（第 40 轮评审 P3-1）。
 */
const lateWatchers = new WeakMap();
/**
 * 拆掉这个标签上一轮清除留下的迟到监听（没有就什么都不做；永不抛）。
 * @returns {boolean} 是否真拆掉了一条——调用方靠它知道「上一轮那次悬着的 about:blank 导航可能还没落地」（见 {@link haltTabsForClear} 的 `staleWatch`）
 */
const dropLateWatcher = (tab) => {
  try {
    const stop = lateWatchers.get(tab);
    if (!stop) return false;
    stop();
    return true;
  } catch {
    /* 拆监听本身出错也不能让清除失败 */
    return false;
  }
};

const BLANK = "about:blank";
/** 页面正挂着 JS 对话框而没去终止的标记（haltOne 的 outcome；不是 loadURL 的结局） */
const DIALOG_PENDING = "dialog-pending";
/** 只有这一种失败值得重试（其它失败——比如被用户的另一次导航顶掉的 ERR_ABORTED——重试只会和用户抢导航） */
const RETRYABLE_OUTCOME = "error:ERR_FAILED";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const safeLog = (log, msg) => {
  try {
    log?.(msg);
  } catch {
    /* 日志函数自己出错也不能冒泡 */
  }
};

/** Promise 的结局收成字符串：ok / timeout / error:<码>（永不 reject，超时后原 Promise 的结局被忽略） */
const settle = (promise, ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    Promise.resolve(promise).then(
      () => {
        clearTimeout(timer);
        resolve("ok");
      },
      (err) => {
        clearTimeout(timer);
        resolve(`error:${err?.code || err?.message || "unknown"}`);
      },
    );
  });

const alive = (tab) => {
  try {
    return !!tab && tab.destroyed !== true && tab.wc?.isDestroyed?.() !== true;
  } catch {
    return false;
  }
};

const activeIndexOf = (wc) => {
  try {
    const nav = wc.navigationHistory;
    return typeof nav?.getActiveIndex === "function" ? Number(nav.getActiveIndex()) : -1;
  } catch {
    return -1;
  }
};

/**
 * 这个标签要不要处理：持久档案（非无痕）、还活着、当前是 http(s) 页面（空白页 / 错误页 / 其它协议没有登录态；Flowship 自身地址也不碰）。
 * @param {any} tab
 * @param {{ isAppUrl?: (url: string) => boolean }} [opts]
 */
export const isClearTarget = (tab, { isAppUrl } = {}) => {
  try {
    if (!alive(tab) || tab.incognito === true) return false;
    if (tab.partition !== BROWSER_PARTITION) return false;
    const verdict = checkUrl(tab.url, { isAppUrl });
    return verdict.ok && verdict.url !== BLANK;
  } catch {
    return false;
  }
};

/**
 * 收集所有会话里要处理的标签（清除作用于整份持久档案，不分任务）。
 * @param {Iterable<{ tabs?: any[] }>} sessions
 * @param {{ isAppUrl?: (url: string) => boolean }} [opts]
 * @returns {any[]}
 */
export const collectClearTargets = (sessions, opts) => {
  const targets = [];
  for (const s of sessions ?? []) {
    for (const tab of s?.tabs ?? []) {
      if (isClearTarget(tab, opts)) targets.push(tab);
    }
  }
  return targets;
};

/**
 * Tab 上挂着「离开确认框」（beforeunload，上一次被拦下的导航留下的）→ 确认掉：确认 = 离开页面，正是用户点「清除」时要的。
 * **只碰 beforeunload**：页面里的 confirm / alert / prompt 是页面在等用户回答（「确定删除全部？」之类），替用户点「确定」可能触发破坏性操作，
 * 这里一律不碰（终止会因此失败 / 超时，该标签跳过，用户自己能在面板上看到那个对话框）。
 */
const acceptPendingBeforeUnload = async (tab, log) => {
  try {
    if (tab.pendingDialog?.type !== "beforeunload" || typeof tab.answerDialog !== "function") return;
    await tab.answerDialog(true, undefined, { by: "user" });
  } catch (err) {
    safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 确认离开提示出错（已忽略）：${err?.message || err}`);
  }
};

const haltOne = async (tab, { timeoutMs, retryDelaysMs, log }) => {
  /** @type {{ tab: any, url: string, idx: number, outcome: string }} */
  const record = { tab, url: "", idx: -1, outcome: "skipped" };
  const wc = tab.wc;
  const allowUnload = (event) => event.preventDefault();
  let hooked = false;
  try {
    record.url = String(wc.getURL());
    record.idx = activeIndexOf(wc);
    // 页面正挂着 alert / confirm / prompt：不终止（原因见文件头——硬终止会让这个对话框再也答不了）。beforeunload 不在此列：它本来就是「离开页面」的确认，下面会先确认掉
    const dialogType = tab.pendingDialog?.type;
    if (typeof dialogType === "string" && dialogType !== "beforeunload") {
      record.outcome = DIALOG_PENDING;
      safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 正挂着页面的 ${dialogType} 对话框，不终止（硬终止会让这个对话框再也答不了）`);
      return record;
    }
    wc.on("will-prevent-unload", allowUnload);
    hooked = true;
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      await acceptPendingBeforeUnload(tab, log);
      record.outcome = await settle(wc.loadURL(BLANK), Math.max(deadline - Date.now(), 1));
      const wait = retryDelaysMs[attempt];
      if (record.outcome !== RETRYABLE_OUTCOME || wait === undefined || Date.now() + wait >= deadline) break;
      await sleep(wait);
    }
    if (record.outcome !== "ok") safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 终止页面未成功（${record.outcome}）`);
  } catch (err) {
    record.outcome = `error:${err?.message || err}`;
    safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 终止页面出错（已忽略）：${err?.message || err}`);
  } finally {
    // 只在终止这一刻需要放行 beforeunload；之后离开 about:blank 没有 beforeunload，监听不能留着
    try {
      if (hooked) wc.removeListener("will-prevent-unload", allowUnload);
    } catch {
      /* wc 在这期间被销毁：监听随它一起没了 */
    }
  }
  return record;
};

/**
 * 终止：让这些标签的页面停下来（并发；每个最多等 `timeoutMs`）。永不 reject。
 * 返回的记录交给 {@link resumeTabsAfterClear}——**不管终止是否在时限内成功都要交回去**：超时的页面可能随后才进入 about:blank，恢复阶段会补救。
 * @param {any[]} tabs
 * @param {{ log?: (msg: string) => void, timeoutMs?: number, retryDelaysMs?: number[] }} [opts]
 * `staleWatch: true` = 这个标签上一轮清除留下了迟到监听、本轮开头拆掉了它（{@link watchLateLanding} 据此判断上一轮悬着的导航是不是还要接着盯）。
 * @returns {Promise<{ tab: any, url: string, idx: number, outcome: string, staleWatch?: boolean }[]>}
 */
export const haltTabsForClear = async (tabs, { log, timeoutMs = HALT_TIMEOUT_MS, retryDelaysMs = HALT_RETRY_DELAYS_MS } = {}) => {
  const list = Array.isArray(tabs) ? tabs.filter(alive) : [];
  // 新一轮清除接管这些标签：上一轮留下的迟到监听先拆，再发起终止（否则新一轮自己的 about:blank 提交会触发它，见 lateWatchers；第 40 轮评审 P3-1）。
  // 拆掉了的记在这个标签的记录上（`staleWatch`）：上一轮那次悬着的 about:blank 导航可能仍没落地，本轮若没能把它顶掉（没发起终止 / 终止被拒），
  // 它之后落地时就没人盯了——{@link watchLateLanding} 靠这个标记接着盯（第 41 轮评审 P3-3）
  const hadStale = list.map((tab) => dropLateWatcher(tab));
  return Promise.all(
    list.map(async (tab, i) => {
      const record = await haltOne(tab, { timeoutMs, retryDelaysMs, log });
      if (hadStale[i]) record.staleWatch = true;
      return record;
    }),
  );
};

/**
 * 终止没成功、页面还停在原地的标签数（审代码 r28 P2-6）：这些页面里的 JS 没停，登录 token + 续期心跳仍可能把登录态写回——
 * 也就是这次修复要解决的「清了但刷新还是登录」，对它们依旧成立。要在 {@link resumeTabsAfterClear} **之前**调用（之后恢复过的标签 url 又变回原地址了）。
 *
 * 算进来的条件：终止没成功（outcome 不是 ok；含「页面正挂着对话框、没去终止」）、标签还活着、**仍在清除前的那个地址上**。排除：
 *  - 停在 about:blank 的（终止其实生效了、只是回执晚到——恢复阶段会补救，算 reloadedTabs）；
 *  - 地址已经变了的（用户在这期间自己换了页，我们的导航被顶掉：旧页面的 JS 早没了）。
 * @param {{ tab: any, url: string, outcome: string }[]} halted {@link haltTabsForClear} 的返回
 * @returns {number}
 */
export const countUnhaltedTabs = (halted) => {
  let n = 0;
  for (const { tab, url, outcome } of halted ?? []) {
    try {
      if (outcome === "ok" || !alive(tab) || url === "" || url === BLANK) continue;
      if (tab.url === url) n += 1;
    } catch {
      /* 取 url 时 tab 正好销毁：它已不在了，不算 */
    }
  }
  return n;
};

/**
 * 期望的历史栈是 `[… 旧页(idx), about:blank(idx+1), 新页(idx+2)]`（当前在新页）：恰好是这个形状才把后两条多余的删掉
 * （先删下标大的）。任何一项对不上（用户在这期间又导航了 / 页面没提交 / API 不可用）一律不动——宁可多留两条历史。
 * 清除前页面的下标 `idx` ≥ 48（`idx + 3` 超过 {@link MAX_NAV_ENTRIES}，即离 50 条上限不足 3 条；满栈只是其中最极端的一种）时，终止 / 恢复两次提交会撑到上限、
 * 各挤掉一条旧的，栈长停在 50、对不上 `idx + 3`，所以**不修剪**：多留 about:blank 与旧同址两条，
 * 换来的是不会删错（顺带被挤掉的旧历史，是 Chromium 上限本身的代价、不是这里造成的；第 41 轮评审 P3-3 订正：此前写成「满 50 条才不修剪」，下标 48 / 49 都不修剪）。
 * @returns {boolean} 是否做了修剪
 */
export const pruneClearHistory = (wc, idx, log) => {
  try {
    if (!(idx >= 0)) return false;
    const nav = wc?.navigationHistory;
    if (typeof nav?.length !== "function" || typeof nav.getEntryAtIndex !== "function" || typeof nav.removeEntryAtIndex !== "function") return false;
    if (nav.length() !== idx + 3) return false;
    if (typeof nav.getActiveIndex === "function" && nav.getActiveIndex() !== idx + 2) return false;
    if (nav.getEntryAtIndex(idx + 1)?.url !== BLANK) return false;
    nav.removeEntryAtIndex(idx + 1);
    nav.removeEntryAtIndex(idx);
    return true;
  } catch (err) {
    safeLog(log, `[browser] 清除浏览数据：修剪历史出错（已忽略）：${err?.message || err}`);
    return false;
  }
};

/**
 * 恢复：把确实停在 about:blank 的标签导航回清除前的地址。同步发起、不等页面加载（IPC 马上返回，页面在后台恢复）；
 * 页面提交后再异步修剪历史。终止没生效的标签（页面还在原地）不动。放进 `finally` 调用——清除失败也要把用户的页面还回去。
 * @param {{ tab: any, url: string, idx: number }[]} halted {@link haltTabsForClear} 的返回
 * @param {{ log?: (msg: string) => void, timeoutMs?: number, isAppUrl?: (url: string) => boolean }} [opts]
 * @returns {number} 发起恢复的标签数
 */
export const resumeTabsAfterClear = (halted, { log, timeoutMs = RESUME_TIMEOUT_MS, isAppUrl } = {}) => {
  let resumed = 0;
  for (const { tab, url, idx } of halted ?? []) {
    try {
      if (restoreOne(tab, url, idx, { log, timeoutMs, isAppUrl })) resumed += 1;
    } catch (err) {
      safeLog(log, `[browser] 清除浏览数据：标签 ${tab?.id ?? "?"} 恢复页面出错（已忽略）：${err?.message || err}`);
    }
  }
  return resumed;
};

/**
 * 一个确实停在 about:blank 的标签回到清除前的地址（同步发起、不等加载），提交后异步修剪历史。不在 about:blank / 地址被策略拒绝 / 标签没了 → 不动。
 * @returns {boolean} 是否发起了恢复
 */
const restoreOne = (tab, url, idx, { log, timeoutMs, isAppUrl }) => {
  if (!alive(tab) || tab.url !== BLANK) return false;
  // 终止那一步只在开头查过一次对话框；到这里（晚到落地 / 恢复）再查一次：标签挂着页面自己的 alert / confirm / prompt 时不再硬发导航——
  // 对话框之后就再也答不了（见文件头）。beforeunload 不在此列（离开确认本来就是用户点「清除」时同意的）。第 38 轮评审 P3-5
  const dialogType = tab.pendingDialog?.type;
  if (typeof dialogType === "string" && dialogType !== "beforeunload") {
    safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 正挂着页面的 ${dialogType} 对话框，不恢复原地址（硬导航会让这个对话框再也答不了）`);
    return false;
  }
  const verdict = checkUrl(url, { isAppUrl });
  if (!verdict.ok || verdict.url === BLANK) return false;
  const load = typeof tab.loadUrlByUser === "function" ? tab.loadUrlByUser(verdict.url) : tab.wc.loadURL(verdict.url);
  void settle(load, timeoutMs).then((outcome) => {
    if (outcome === "timeout" || !alive(tab)) return;
    pruneClearHistory(tab.wc, idx, log);
  });
  return true;
};

/**
 * 终止超时的标签：那次 about:blank 导航还悬着，页面缓过来之后才会落地——落在 {@link resumeTabsAfterClear} **之后**，标签就永远停在空白页（审代码 r28 P2-5）。
 * 实测 `wc.stop()` 取消不了它（见文件头），只能等它落地再补救：给这些标签挂一个一次性的 `did-navigate` 监听，落到的恰是 about:blank 就回到原地址
 * （清除早已做完，回去的是登出态）并修剪多出的历史；落到别的地址（用户 / 页面自己又导航了，旧文档已不在）不碰。
 * 监听摘除：第一次 `did-navigate`（不管落到哪）/ 到时限（{@link LATE_LANDING_WATCH_MS}）；标签销毁时监听随 wc 一起没了，定时器到点只是清定时器——
 * 并不是「销毁就摘」（此前注释这么写，实际靠 60 秒定时器兜底，第 38 轮评审 P3-5 订正）。第一次 `did-navigate` 之后就不必再盯：悬着的那次导航已被它顶掉或已落地。
 * **只认「我们那次 about:blank 导航」落地**：它在清除前的页面（下标 `idx`）之后新增一条，落地时活动下标 = {@link expectedLandingIndex}（一般是 `idx + 1`；
 * 历史栈已满时挤掉一条旧的、新条目仍停在 49，第 39 轮评审 P3-1）；
 * 用户在这 60 秒里手动回退到更早的初始空白条目也是 `did-navigate`、也停在 about:blank，但下标对不上——那不是我们的，不能把用户拉回原页（第 38 轮评审 P3-5）。
 * 取不到下标（假 wc / API 不可用 / 清除前就没取到 `idx`）时不做这层核对，行为同以前。
 * **同一个标签同一时刻只留一条监听**（{@link lateWatchers}）：连清两次、第一次的监听还没摘时，后来者先拆掉前一条——否则同一次落地会被两条监听各恢复一遍。
 * 旧监听拆两处：{@link haltTabsForClear} 开头（新一轮自己终止时提交的 about:blank 会触发它，拖到这里就晚了）、本函数处理每个标签的最前面（先于任何 `continue`：
 * 本轮不盯的标签——终止成功 / 已在空白页 / 取不到事件接口——也不能留着上一轮的监听；第 40 轮评审 P3-1）。
 * 拆掉旧监听不等于上一轮那次悬着的导航已经没了：本轮没发起 / 被拒终止（`dialog-pending` / `error:…`）时它很可能还悬着，所以记录带 `staleWatch` 的这类标签也要接着盯
 * （用本轮记录的 `url` / `idx`——页面没动，与上一轮一致）；本轮终止成功则那次导航已被顶掉，不盯（第 41 轮评审 P3-3）。
 * 放在 resume **之后**调用：那一刻已经落了地的由 resume 处理，只有还没落地的才需要盯。
 * @param {{ tab: any, url: string, idx: number, outcome: string, staleWatch?: boolean }[]} halted {@link haltTabsForClear} 的返回
 * @param {{ log?: (msg: string) => void, isAppUrl?: (url: string) => boolean, watchMs?: number, resumeTimeoutMs?: number }} [opts]
 * @returns {number} 盯上的标签数
 */
export const watchLateLanding = (halted, { log, isAppUrl, watchMs = LATE_LANDING_WATCH_MS, resumeTimeoutMs = RESUME_TIMEOUT_MS } = {}) => {
  let watching = 0;
  for (const { tab, url, idx, outcome, staleWatch } of halted ?? []) {
    try {
      // 先拆这个标签上一轮清除留下的监听——必须在任何 continue 之前：本轮不盯它（终止成功 / 已在空白页 / 取不到事件接口）也不能让旧监听留着，
      // 否则旧监听拿着上一轮的下标，会在之后的某次 did-navigate 里把别的导航误认成「我们的迟到落地」、把页面拉回去（第 40 轮评审 P3-1；haltTabsForClear 开头也拆过一次）
      dropLateWatcher(tab);
      // 只盯「导航可能还悬着」的：① 本轮终止超时（本轮发起的那次 about:blank 还悬着）；② 本轮没发起 / 没发成终止（dialog-pending / error:…），
      // 但上一轮留下过监听（staleWatch）——上一轮那次悬着的导航没被本轮顶掉，之后落地时若没人盯，标签就永远停在空白页（第 41 轮评审 P3-3）。
      // 不盯：终止成功（本轮的导航已顶掉上一轮悬着的那次）；被拒 / 没发起、且上一轮也没留监听（压根没有悬着的导航）
      const mayStillBeHanging =
        outcome === "timeout" || (staleWatch === true && (outcome === DIALOG_PENDING || (typeof outcome === "string" && outcome.startsWith("error:"))));
      if (!mayStillBeHanging || !alive(tab) || tab.url === BLANK) continue;
      const wc = tab.wc;
      if (typeof wc?.on !== "function" || typeof wc.removeListener !== "function") continue;
      let timer = null;
      const stop = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (lateWatchers.get(tab) === stop) lateWatchers.delete(tab);
        try {
          wc.removeListener("did-navigate", onNavigate);
        } catch {
          /* wc 已销毁：监听随它一起没了 */
        }
      };
      const onNavigate = () => {
        try {
          stop();
          const at = activeIndexOf(wc);
          if (idx >= 0 && at >= 0 && at !== expectedLandingIndex(idx)) {
            safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 的导航不是我们那次 about:blank 的迟到落地（下标 ${at}，预期 ${expectedLandingIndex(idx)}），不恢复`);
            return;
          }
          if (restoreOne(tab, url, idx, { log, timeoutMs: resumeTimeoutMs, isAppUrl })) {
            safeLog(log, `[browser] 清除浏览数据：标签 ${tab.id ?? "?"} 的迟到导航落到了空白页，已回到原地址`);
          }
        } catch (err) {
          safeLog(log, `[browser] 清除浏览数据：标签 ${tab?.id ?? "?"} 迟到落地后恢复页面出错（已忽略）：${err?.message || err}`);
        }
      };
      wc.on("did-navigate", onNavigate);
      lateWatchers.set(tab, stop);
      timer = setTimeout(stop, watchMs);
      timer.unref?.();
      watching += 1;
    } catch (err) {
      safeLog(log, `[browser] 清除浏览数据：标签 ${tab?.id ?? "?"} 盯迟到的导航出错（已忽略）：${err?.message || err}`);
    }
  }
  return watching;
};
