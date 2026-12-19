/**
 * 下载登记表（契约 §14.1 `downloads` op / §14.3 下载 UI 的数据源）：每个浏览器会话一份。
 *
 * 纯逻辑、零 electron 依赖：index.mjs 的 `will-download` 处理里把 DownloadItem 的 updated / done 事件翻译成
 * `addStarted` / `update` / `finish`，`downloads` op 只读它。这样状态机与 waitSettled 可以脱离 Electron 单测。
 *
 * 状态机：progressing → completed | cancelled | interrupted（终态不可再变，晚到的事件一律忽略）。
 * 为什么 updated 事件里的 `interrupted` 不算终态：Electron 的 item 在网络抖动时先发 updated(interrupted)，
 * 之后可能 resume 成 progressing；只有 `done` 事件才是真正的终态。
 * 另有 `blocked`：被下载策略（download-policy.mjs）拦下、根本没开始的下载，直接以终态入表（`addBlocked`），带 `reason`（我们自己写的固定文案）。
 * 此前拦截只进活动日志 / main.log——用户点了下载没反应、AI 的 `downloads` 也是空的，谁都不知道为什么；进了表，UI 弹层与 AI 工具都能看到原因。
 *
 * 安全：页面可控的只有 url / 建议文件名。这里的 url 一律去掉 query / hash / userinfo（可能带 token）；
 * 路径由调用方（index.mjs，固定下载目录 + uniqueDownloadPath）给出，登记表不接受页面传来的路径。
 */
import { BrowserError } from "./server-channel.mjs";

/** 登记表容量：超了丢最旧（先丢 blocked，再丢已结束的真实下载，全在途时才丢在途的） */
export const MAX_DOWNLOADS = 50;
/**
 * 登记表里 blocked 记录的单独上限（评审 r63 P3-2）：被拦的下载只是「拦了什么、为什么」的说明，没有文件。
 * 页面循环触发被拦下载（节流后每 5 秒一条）不能把更早的真实下载记录（AI 靠它找文件路径）挤出登记表——
 * 所以 blocked 只留最新这么多条，且总量超限时它们先被丢。
 */
export const MAX_BLOCKED_DOWNLOADS = 10;
/**
 * 状态推送里真实下载（非 blocked）带多少条（最新在前）。
 * blocked 不占这个额度、单独按 MAX_BLOCKED_DOWNLOADS 限条（见 recentForState，评审 r64 P3-1）：
 * 否则页面循环触发被拦下载就能把真实下载的行挤出推送，弹层里只剩一排「已拦截」。
 */
export const STATE_DOWNLOADS = 10;
/** 点击 → 下载真正开始之间的宽限：`wait` 带 sinceId 且暂时没有新下载时，最多再等这么久看有没有下载冒出来 */
export const WAIT_START_GRACE_MS = 1500;

/** `done` 事件能带来的终态（Electron 的 DownloadItem 状态）；`blocked` 只由 addBlocked 产生，不接受 finish 传入 */
const FINISH_STATES = new Set(["completed", "cancelled", "interrupted"]);
const TERMINAL = new Set([...FINISH_STATES, "blocked"]);

/** 下载 URL 脱敏：去 query / hash / userinfo；data: 只留协议；解析失败时手工截掉 ? # 之后的部分 */
export const sanitizeDownloadUrl = (url) => {
  const raw = String(url ?? "");
  if (/^data:/i.test(raw)) return "data:";
  try {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    u.username = "";
    u.password = "";
    return u.toString().slice(0, 500);
  } catch {
    return raw
      .split(/[?#]/)[0]
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1")
      .slice(0, 500);
  }
};

const finiteNum = (v, fallback = 0) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback);

/**
 * @typedef {{
 *   id: number, fileName: string, path: string, url: string,
 *   state: "progressing" | "completed" | "cancelled" | "interrupted" | "blocked",
 *   receivedBytes: number, totalBytes: number, startedAt: number, endedAt?: number, tabId?: string, reason?: string,
 * }} DownloadRecord 与 src/lib/browser-bridge-types.ts 的 DownloadInfo 同形
 */

/**
 * 对外只给副本，避免调用方改动登记表里的对象
 * @param {DownloadRecord} rec
 * @returns {DownloadRecord}
 */
const snapshot = (rec) => ({ ...rec });

/**
 * @param {{ now?: () => number, max?: number, maxBlocked?: number, startGraceMs?: number, caseInsensitive?: boolean }} [opts]
 */
export const createDownloadRegistry = (opts = {}) => {
  const now = opts.now ?? Date.now;
  const max = opts.max ?? MAX_DOWNLOADS;
  const maxBlocked = opts.maxBlocked ?? MAX_BLOCKED_DOWNLOADS;
  const startGraceMs = opts.startGraceMs ?? WAIT_START_GRACE_MS;
  const caseInsensitive = opts.caseInsensitive ?? (process.platform === "darwin" || process.platform === "win32");
  const normPath = (p) => (typeof p === "string" ? (caseInsensitive ? p.toLowerCase() : p) : "");

  /** @type {DownloadRecord[]} 按 id 升序 */
  const items = [];
  let nextId = 1;
  let disposed = false;
  /** 等待 settled 的人：状态变化 / 新下载时被叫醒重新判断 */
  const waiters = new Set();

  const wake = () => {
    for (const w of [...waiters]) w();
  };

  const evict = () => {
    // ① blocked 单独封顶：只留最新 maxBlocked 条（见 MAX_BLOCKED_DOWNLOADS）
    let blocked = items.reduce((n, it) => n + (it.state === "blocked" ? 1 : 0), 0);
    while (blocked > maxBlocked) {
      items.splice(
        items.findIndex((it) => it.state === "blocked"),
        1,
      );
      blocked -= 1;
    }
    // ② 总量封顶：先丢最旧的 blocked（没有文件，只是说明），再丢最旧的已结束项；全在途时才丢最旧的在途项（它之后的 update 会因找不到 id 被忽略）
    while (items.length > max) {
      let idx = items.findIndex((it) => it.state === "blocked");
      if (idx < 0) idx = items.findIndex((it) => TERMINAL.has(it.state));
      items.splice(idx >= 0 ? idx : 0, 1);
    }
  };

  /**
   * 登记一个新下载（will-download 当下）。
   * @param {{ fileName: string, path: string, url?: string, totalBytes?: number, tabId?: string }} info
   */
  const addStarted = (info) => {
    if (disposed) return null;
    const rec = {
      id: nextId++,
      fileName: String(info.fileName ?? "download").slice(0, 200),
      path: String(info.path ?? ""),
      url: sanitizeDownloadUrl(info.url),
      state: "progressing",
      receivedBytes: 0,
      totalBytes: finiteNum(info.totalBytes),
      startedAt: now(),
      ...(info.tabId ? { tabId: String(info.tabId) } : {}),
    };
    items.push(rec);
    evict();
    wake();
    return snapshot(rec);
  };

  /**
   * 登记一个被策略拦下的下载（`refuse` 当下）：直接是终态 `blocked`，没有落盘路径、没有进度。
   * reason 是 download-policy 的固定文案（可能带节流汇总后缀），不含页面可控内容；fileName / url 来自页面，与 addStarted 同样处理。
   * @param {{ fileName?: string, url?: string, reason?: string, tabId?: string }} info
   */
  const addBlocked = (info = {}) => {
    if (disposed) return null;
    const t = now();
    const rec = {
      id: nextId++,
      fileName: String(info.fileName ?? "download").slice(0, 200),
      path: "",
      url: sanitizeDownloadUrl(info.url),
      state: "blocked",
      receivedBytes: 0,
      totalBytes: 0,
      startedAt: t,
      endedAt: t,
      reason: String(info.reason ?? "").slice(0, 300),
      ...(info.tabId ? { tabId: String(info.tabId) } : {}),
    };
    items.push(rec);
    evict();
    wake();
    return snapshot(rec);
  };

  const find = (id) => items.find((it) => it.id === id) ?? null;

  /** 进度更新（只对在途项有效）。返回更新后的副本；未知 id / 已终态返回 null */
  const update = (id, patch = {}) => {
    const rec = find(id);
    if (!rec || TERMINAL.has(rec.state)) return null;
    if (patch.receivedBytes !== undefined) rec.receivedBytes = finiteNum(patch.receivedBytes, rec.receivedBytes);
    if (patch.totalBytes !== undefined) rec.totalBytes = finiteNum(patch.totalBytes, rec.totalBytes);
    if (patch.path !== undefined && typeof patch.path === "string" && patch.path !== "") rec.path = patch.path;
    return snapshot(rec);
  };

  /** 终态落定（done 事件）。非法 state 当 interrupted；已终态的忽略。 */
  const finish = (id, state, patch = {}) => {
    const rec = find(id);
    if (!rec || TERMINAL.has(rec.state)) return null;
    rec.state = FINISH_STATES.has(state) ? state : "interrupted";
    if (patch.receivedBytes !== undefined) rec.receivedBytes = finiteNum(patch.receivedBytes, rec.receivedBytes);
    if (patch.totalBytes !== undefined) rec.totalBytes = finiteNum(patch.totalBytes, rec.totalBytes);
    // 成功完成：已收字节就是总字节（chunked 下载 totalBytes 开始时是 0）
    if (rec.state === "completed" && rec.totalBytes < rec.receivedBytes) rec.totalBytes = rec.receivedBytes;
    rec.endedAt = now();
    wake();
    return snapshot(rec);
  };

  /** 最近 n 条，最新在前 */
  const recent = (n = STATE_DOWNLOADS) =>
    items
      .slice(-Math.max(0, n))
      .reverse()
      .map(snapshot);

  /**
   * 状态推送用（评审 r64 P3-1）：真实下载与 blocked 分开限条再合并（最新在前）——真实下载最多 STATE_DOWNLOADS 条、
   * blocked 最多 maxBlocked 条。不能直接用 recent(STATE_DOWNLOADS)：页面循环触发被拦下载时，推送里的 10 条会全是「已拦截」，
   * 真实下载的行（连同它的完成提示）被挤出弹层；分开限条后 blocked 刷屏也动不了真实下载的位置（登记表全量 list 本就完整，不受这里影响）。
   */
  const recentForState = () => {
    const picked = [];
    let real = 0;
    let blockedCount = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.state === "blocked") {
        if (blockedCount >= maxBlocked) continue;
        blockedCount += 1;
      } else {
        if (real >= STATE_DOWNLOADS) continue;
        real += 1;
      }
      picked.push(snapshot(it));
      if (real >= STATE_DOWNLOADS && blockedCount >= maxBlocked) break;
    }
    return picked;
  };

  /** 全部（最近 max 条），最新在前 */
  const list = () => recent(max);

  const lastId = () => (items.length ? items[items.length - 1].id : 0);

  /** 在途的下载数 */
  const inflightCount = () => items.filter((it) => !TERMINAL.has(it.state)).length;

  /** 本次 wait 关心的集合：给了 sinceId → id 大于它的全部；否则 → 当前在途的 */
  const targetsOf = (sinceId, snapshotIds) => {
    if (snapshotIds) return items.filter((it) => snapshotIds.has(it.id));
    return sinceId !== undefined ? items.filter((it) => it.id > sinceId) : items.filter((it) => !TERMINAL.has(it.state));
  };

  /**
   * 等「sinceId 之后出现的下载全部结束」或「当前在途的下载结束」。
   * - 没有任何目标下载（也没在途）：立即返回 `{ downloads: [], timedOut: false }`；
   *   例外：给了 sinceId 时会先给 `startGraceMs` 的宽限等下载冒出来（click 之后 will-download 往往晚几百毫秒）。
   * - 不给 sinceId 时目标集合在调用当下固定（不追加后来新开的下载），避免被不停新增的下载拖到超时。
   * - 到 timeoutMs 仍有在途 → `timedOut: true`，返回目标集合的当前快照。
   * - signal 打断 → reject(signal.reason)；登记表被 dispose → reject CANCELLED。
   *
   * @param {{ sinceId?: number, timeoutMs?: number, signal?: AbortSignal }} [o]
   * @returns {Promise<{ downloads: DownloadRecord[], timedOut: boolean }>}
   */
  const waitSettled = ({ sinceId, timeoutMs = 30_000, signal } = {}) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (disposed) return reject(new BrowserError("CANCELLED", "浏览器会话已关闭"));
      const startedAt = now();
      // 不给 sinceId：目标 = 调用当下在途的那批，固定下来
      const fixedIds = sinceId === undefined ? new Set(items.filter((it) => !TERMINAL.has(it.state)).map((it) => it.id)) : null;
      let timer = null;
      let graceTimer = null;
      let graceOver = sinceId === undefined || startGraceMs <= 0;

      const cleanup = () => {
        waiters.delete(check);
        clearTimeout(timer);
        clearTimeout(graceTimer);
        signal?.removeEventListener("abort", onAbort);
      };
      const done = (timedOut) => {
        cleanup();
        resolve({ downloads: targetsOf(sinceId, fixedIds).reverse().map(snapshot), timedOut });
      };
      function onAbort() {
        cleanup();
        reject(signal.reason);
      }
      function check() {
        if (disposed) {
          cleanup();
          reject(new BrowserError("CANCELLED", "浏览器会话已关闭"));
          return;
        }
        const targets = targetsOf(sinceId, fixedIds);
        if (targets.length === 0) {
          // 没有目标：给 sinceId 时等宽限；宽限用完（或没给 sinceId）立即返回空
          if (graceOver) done(false);
          return;
        }
        if (targets.every((it) => TERMINAL.has(it.state))) done(false);
      }

      waiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        // 超时：还有在途目标才算 timedOut；全结束 / 没有目标按正常返回
        const targets = targetsOf(sinceId, fixedIds);
        done(targets.some((it) => !TERMINAL.has(it.state)));
      }, Math.max(0, timeoutMs - (now() - startedAt)));
      if (!graceOver) {
        graceTimer = setTimeout(() => {
          graceOver = true;
          check();
        }, startGraceMs);
      }
      check();
    });

  /** 会话销毁：叫醒所有等待者（它们以 CANCELLED 结束），之后拒绝新登记 */
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    wake();
    waiters.clear();
  };

  return {
    addStarted,
    addBlocked,
    update,
    finish,
    list,
    recent,
    recentForState,
    lastId,
    inflightCount,
    waitSettled,
    dispose,
    /** 登记表里是否已有这个落盘路径（并发同名下载时，磁盘上还没文件，要靠它避开在途的同名路径） */
    hasPath: (p) => {
      const target = normPath(p);
      return target !== "" && items.some((it) => it.path !== "" && normPath(it.path) === target);
    },
    get: (id) => {
      const r = find(id);
      return r ? snapshot(r) : null;
    },
    get size() {
      return items.length;
    },
  };
};
