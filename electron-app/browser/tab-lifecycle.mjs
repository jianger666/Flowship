/**
 * 标签页回收（Memory Saver）：纯策略 + 调度器，不碰 electron / 具体 tab 对象。
 *
 * 为什么只做「回收」、不做「节流 / 冻结」（2026-12-04 在 Electron 42 / Chromium 148 上实测，细节见 docs/BROWSER-AUTOMATION.md §22）：
 * - 停靠窗口里的后台标签本来就几乎不吃 CPU（忙循环页面实测 0.1%），省 CPU 没有空间；真正占着的是内存——每个标签一个渲染进程，最小的也要 ≈80MB。
 * - `setBackgroundThrottling(true)` 反而有害（rAF 在后台跑到 120Hz，CPU 0.1% → 3.3%）；CDP 冻结要先打开它才生效，还会让后续 CDP 命令挂住 / 被唤醒，得不偿失。
 * - `forcefullyCrashRenderer()` 能干净、快速（≈8ms）、只影响这一个标签地回收渲染进程；`reload()` 复活（≈100ms 起）不产生新的历史记录。
 *   这条路径与已有的「渲染进程崩溃后自愈」（tab.ensureCdp 重新 attach）是同一条，所以风险最小。
 *
 * 策略（与 Chrome 的 Memory Saver 同构：闲置一段时间回收 + 一份豁免清单）：
 * - 档位：off（不回收）/ balanced（默认）/ aggressive，见 {@link TAB_SAVER_PROFILES}；
 * - 触发 = 闲置超时，或「后台存活的渲染进程数超过预算」时把最久没用的先收掉（全局口径：跨任务、跨会话统一排队）；
 * - 豁免（blockers）：前台标签、正在播放、正在加载、有对话框 / 调试器暂停、填了一半的表单、弹窗关系、与别的标签共用渲染进程、
 *   用户配置的「始终保持活动」站点……任何一条成立就不回收；拿不准一律当「不能收」。
 *
 * 本文件全是纯函数 / 注入依赖的工厂，单测见 tests/browser-tab-lifecycle.test.ts。
 */

// ── 档位 ──

export const TAB_SAVER_MODES = Object.freeze(["off", "balanced", "aggressive"]);
export const TAB_SAVER_DEFAULT = "balanced";

/**
 * 各档位参数：
 * - idleMs：后台标签闲置超过它就回收；
 * - cap：后台存活（不可见、没被回收）的渲染进程数上限，超出时从最久没用的开始收；
 * - capIdleMs：被「预算」挤掉之前，至少要闲置这么久（防止刚用完就被挤走；必须大于录制 / 追踪的 60 秒上限）。
 */
export const TAB_SAVER_PROFILES = Object.freeze({
  balanced: Object.freeze({ idleMs: 15 * 60_000, cap: 10, capIdleMs: 3 * 60_000 }),
  aggressive: Object.freeze({ idleMs: 5 * 60_000, cap: 5, capIdleMs: 2 * 60_000 }),
});

/** 调度器检查间隔 */
export const TAB_SAVER_TICK_MS = 30_000;
/** 一次检查最多回收几个（回收是同步杀进程，分批做免得一下子卡顿） */
export const MAX_DISCARDS_PER_TICK = 4;
/**
 * 一次检查最多「尝试」几个（含失败的）。每次尝试都要进页面探测（异步 CDP 往返）：队首几个一直探测失败 / 有草稿时，
 * 光靠 {@link MAX_DISCARDS_PER_TICK} 会让它们永远占着名额、后面的永远轮不到（评审 r51 P2-4），所以失败的不占「回收名额」、只占这里的「尝试名额」。
 */
export const MAX_ATTEMPTS_PER_TICK = 12;
/** 探测发现「有草稿 / 探测失败」的标签，这段时间内不再试它：草稿不会很快消失，也不让同几个标签每 30 秒占一次探测名额 */
export const DISCARD_RETRY_COOLDOWN_MS = 5 * 60_000;
const STICKY_FAIL_REASONS = new Set(["dirty-form", "probe-failed", "kill-failed", "unsupported"]);

/** 缺省 / 坏值 → balanced（出厂默认开）；只有显式 "off" 才关 */
export const normalizeTabSaverMode = (v) => (TAB_SAVER_MODES.includes(v) ? v : TAB_SAVER_DEFAULT);

// ── 「始终保持活动」站点 ──

export const KEEP_ALIVE_MAX_ITEMS = 50;
export const KEEP_ALIVE_MAX_LEN = 253;

const HOST_RE = /^\.?(?:[a-z0-9_-]+\.)*[a-z0-9_-]+$/;
const IPV6_RE = /^\[[0-9a-f:.]+\]$/;

/**
 * 把一项用户输入规整成 `host` / `host:port` / `.host`（前导点 = 只匹配这个主机本身、不含子域）；不合法返回 null。
 * 容忍用户直接粘网址：去协议 / 路径 / 查询 / userinfo，`*.example.com` 当 `example.com`（含子域），转小写，去末尾的点。
 */
const normalizeKeepAliveItem = (raw) => {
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
  if (m && !m[1].endsWith(":")) {
    s = m[1];
    port = m[2];
    const n = Number(port);
    if (!(n >= 1 && n <= 65535)) return null;
    port = String(n);
  }
  // 去末尾的点：手写循环而不是 /\.+$/——后者对「一长串点 + 一个别的字符」是 O(n²)（5 万个点约 5 秒，评审 r51），而这一步在长度检查之前
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 46) end -= 1;
  s = s.slice(0, end);
  if (!s || s.length > KEEP_ALIVE_MAX_LEN) return null;
  if (!HOST_RE.test(s) && !IPV6_RE.test(s)) return null;
  return port ? `${s}:${port}` : s;
};

/**
 * 规整「始终保持活动」清单：接受字符串数组，或一整段文本（逗号 / 分号 / 空白 / 换行分隔）；
 * 丢弃不合法项，去重保序，最多 {@link KEEP_ALIVE_MAX_ITEMS} 项。永远返回字符串数组。
 */
export const normalizeKeepAlive = (v) => {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,;，；]+/) : [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const n = normalizeKeepAliveItem(raw);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length >= KEEP_ALIVE_MAX_ITEMS) break;
  }
  return out;
};

/**
 * 这个网址在不在「始终保持活动」清单里。清单项（已 {@link normalizeKeepAlive} 过）：
 * - `example.com`：该主机及其所有子域；`.example.com`：只该主机本身；
 * - 带端口（`localhost:3000`）：端口也要对上（URL 没写端口按协议默认端口算）；不带端口：任意端口。
 */
export const matchKeepAlive = (url, list) => {
  if (!Array.isArray(list) || list.length === 0) return false;
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const port = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
  for (const raw of list) {
    let entry = String(raw).toLowerCase();
    let exact = false;
    if (entry.startsWith(".")) {
      exact = true;
      entry = entry.slice(1);
    }
    const m = entry.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
    if (!m) continue;
    const [, h, p] = m;
    if (p && p !== port) continue;
    if (host === h) return true;
    if (!exact && host.endsWith(`.${h}`)) return true;
  }
  return false;
};

// ── 能不能回收 ──

/** 只有普通网页能安全地「杀掉再 reload」：blob: / data: / file: / chrome-error: 等重载后内容会变或没了 */
export const isReloadableUrl = (url) => {
  try {
    const p = new URL(String(url)).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
};

/**
 * 回收前在页面（主世界）里跑的探针：有没有「填了一半」的东西（回收后 reload 会丢），顺便取滚动位置。
 * - 表单控件：当前值与默认值不同（输入框 / 文本域 / 勾选 / 下拉 / 已选文件）；隐藏域与按钮不算；
 * - contenteditable（含 `plaintext-only`、`inherit` 等一切非 false 的取值）：里面有文字就保守当作有草稿（富文本编辑器 / 评论框）；
 * - 数量超过扫描上限（3000 个控件 / 300 个可编辑区）：超出的部分看不到，一律当有草稿；
 * - 任何一步抛错 → 返回 null（调用方当「探测失败」= 不回收）。
 *
 * **盲区：受控输入框。** React 等框架每次提交都会把 `defaultValue` 同步成当前值，上面「值 ≠ 默认值」永远为假——
 * 所以这只是第一道；第二道是页内追踪器（page-scripts.mjs 的 `unsaved()`，记录用户真正敲过的元素），见 {@link INPUT_TRACKER_QUERY_SOURCE}。
 */
export const PAGE_STATE_PROBE_SOURCE = `(() => {
  try {
    var dirty = false;
    var els = document.querySelectorAll('input, textarea, select');
    if (els.length > 3000) dirty = true;
    for (var i = 0; i < els.length && !dirty; i++) {
      var el = els[i];
      var tag = el.tagName;
      if (tag === 'INPUT') {
        var t = String(el.type || 'text').toLowerCase();
        if (t === 'hidden' || t === 'button' || t === 'submit' || t === 'reset' || t === 'image') continue;
        if (t === 'checkbox' || t === 'radio') { if (el.checked !== el.defaultChecked) dirty = true; continue; }
        if (t === 'file') { if (el.files && el.files.length > 0) dirty = true; continue; }
        if (el.value !== el.defaultValue) dirty = true;
      } else if (tag === 'TEXTAREA') {
        if (el.value !== el.defaultValue) dirty = true;
      } else if (tag === 'SELECT') {
        for (var j = 0; j < el.options.length; j++) {
          if (el.options[j].selected !== el.options[j].defaultSelected) { dirty = true; break; }
        }
      }
    }
    if (!dirty) {
      var ce = document.querySelectorAll('[contenteditable]:not([contenteditable="false"])');
      if (ce.length > 300) dirty = true;
      for (var k = 0; k < ce.length && !dirty; k++) {
        if (String(ce[k].textContent || '').trim() !== '') dirty = true;
      }
    }
    return { dirty: dirty, x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) };
  } catch (e) { return null; }
})()`;

/** CDP `Runtime.evaluate`（returnByValue）的响应 → `{ dirty, x, y }`；抛异常 / 形状不对 / 探针自己返回 null → null */
export const parsePageStateProbe = (raw) => {
  if (!raw || raw.exceptionDetails) return null;
  const v = raw.result?.value;
  if (!v || typeof v !== "object" || typeof v.dirty !== "boolean") return null;
  const num = (n) => (Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 10_000_000) : 0);
  return { dirty: v.dirty, x: num(v.x), y: num(v.y) };
};

/**
 * 第二道探针：在**每个 frame 的隔离世界**里问页内追踪器（page-scripts.mjs 的 `__flowship.unsaved()`）——用户真正敲过的输入框 / 文本域 /
 * 可编辑区现在还有没有内容。它认的是「用户产生过 input 事件」，不看 `defaultValue`，所以 React 等框架同步过默认值的受控输入框也逃不掉；
 * 同时覆盖 iframe（每个 frame 各有一份追踪器）、shadow DOM（只能看到宿主，保守当有草稿）、隐藏 textarea 型编辑器（Monaco / CodeMirror 5 / Ace）。
 * 返回 `{ installed, dirty }`：`installed:false` = 这个世界里没有可信的追踪器（脚本没装上 / 抛错 / 返回的不是布尔值），调用方当「拿不准」。
 */
export const INPUT_TRACKER_QUERY_SOURCE = `(() => {
  try {
    var f = globalThis.__flowship;
    if (!f || typeof f.unsaved !== 'function') return { installed: false, dirty: false };
    var r = f.unsaved();
    if (r !== true && r !== false) return { installed: false, dirty: false };
    return { installed: true, dirty: r };
  } catch (e) { return { installed: false, dirty: false }; }
})()`;

/**
 * `tab.evalInFrames(INPUT_TRACKER_QUERY_SOURCE)` 的结果 → `{ dirty }`；拿不准返回 null（调用方当「探测失败」= 不回收）。
 * - `rows` 为 null（CDP 没就绪）/ 条数与发出去的 frame 数不符（有 frame 没回应：超时、上下文刚好销毁）/ 没有任何一行 / 任何一行没装追踪器 / 形状不对 → null；
 * - 否则任何一个 frame 报「有草稿」就是有。
 * @param {Array<{ key: string, value: unknown }> | null} rows
 * @param {number} expected 发出去的 frame 数（isoContexts 的条目数）
 */
export const parseInputTrackerRows = (rows, expected) => {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length !== expected) return null;
  let dirty = false;
  for (const row of rows) {
    const v = row?.value;
    if (!v || typeof v !== "object" || v.installed !== true || typeof v.dirty !== "boolean") return null;
    if (v.dirty) dirty = true;
  }
  return { dirty };
};

// ── 纯策略 ──

const NO_SKIP_KEYS = new Set();

/**
 * 哪些标签该回收。输入是全局（所有任务的所有标签）的快照，输出按「最该先收」排序的 `[{ key, reason }]`。
 *
 * 快照字段：`key`（全局唯一）/ `url` / `discarded` / `visible`（正在显示给用户）/ `lastUsedAt`（毫秒时间戳）/
 * `pid`（渲染进程号，拿不到 = 0）/ `blockers`（字符串数组，空 = 没有会话 / 标签自己的豁免）。
 *
 * 规则：
 * 1. 已回收的跳过；可见的、有 blockers 的、命中保活站点的、与别的存活标签共用渲染进程的，都不回收；
 * 2. 闲置 ≥ idleMs → reason "idle"；
 * 3. 后台存活数（不可见且没被回收，**含**被豁免挡住的，它们同样占内存）超过 cap 时，
 *    从剩下的候选里挑闲置 ≥ capIdleMs 的、最久没用的补足超出的数量 → reason "budget"。
 * mode 为 off / 坏值之外的 off → 空数组。
 *
 * `skipKeys`（可选，Set）：调度器记下的「探测发现有草稿 / 探测失败」的标签——这段冷却期里不再选它们（免得队首被同几个标签永远占住、
 * 后面的永远轮不到，评审 r51 P2-4）；它们仍占后台存活数（同样占内存），只是不当候选。
 */
export const planDiscards = (snapshots, { mode, keepAlive, now, skipKeys = NO_SKIP_KEYS }) => {
  const profile = TAB_SAVER_PROFILES[normalizeTabSaverMode(mode)];
  if (!profile || !Array.isArray(snapshots)) return [];
  const list = normalizeKeepAlive(keepAlive);

  const pidCount = new Map();
  for (const s of snapshots) {
    if (s.discarded || !(s.pid > 0)) continue;
    pidCount.set(s.pid, (pidCount.get(s.pid) ?? 0) + 1);
  }

  let backgroundAlive = 0;
  const candidates = [];
  for (const s of snapshots) {
    if (s.discarded) continue;
    if (!s.visible) backgroundAlive++;
    if (s.visible) continue;
    if (Array.isArray(s.blockers) && s.blockers.length > 0) continue;
    if (s.pid > 0 && (pidCount.get(s.pid) ?? 0) > 1) continue;
    if (matchKeepAlive(s.url, list)) continue;
    if (skipKeys?.has(s.key)) continue; // 调用方显式传 null 也不炸
    // 时间戳不是有限数 = 拿不准 → 当「刚用过」，宁可不收
    const used = Number.isFinite(s.lastUsedAt) ? s.lastUsedAt : now;
    candidates.push({ key: s.key, idle: Math.max(0, now - used) });
  }

  const byIdleDesc = (a, b) => b.idle - a.idle;
  const idle = candidates.filter((c) => c.idle >= profile.idleMs).sort(byIdleDesc);
  const plan = idle.map((c) => ({ key: c.key, reason: "idle" }));

  const over = backgroundAlive - profile.cap - idle.length;
  if (over > 0) {
    const picked = new Set(idle.map((c) => c.key));
    const budget = candidates
      .filter((c) => !picked.has(c.key) && c.idle >= profile.capIdleMs)
      .sort(byIdleDesc)
      .slice(0, over);
    for (const c of budget) plan.push({ key: c.key, reason: "budget" });
  }
  return plan;
};

// ── 调度器 ──

/**
 * 定时检查并回收。依赖全部注入（便于假时钟 / 假标签测试）：
 * - `listSnapshots()`：全局快照，每项除 {@link planDiscards} 要的字段外还带 `discard()`（返回 Promise<{ ok, reason? }>，
 *   内部自己做最后一次同步复核，失败 / 被豁免 = `{ ok:false }`，不抛）；
 * - `getMode()` / `getKeepAlive()`：每次检查都现读（设置随时会变）；
 * - `now` / `setIntervalFn` / `clearIntervalFn`：时钟与定时器。
 * `tick()` 单飞（上一轮没跑完就跳过），任何异常都吞掉记日志，绝不让定时器抛到进程外。
 */
export const createTabLifecycleScheduler = (deps) => {
  const {
    listSnapshots,
    getMode,
    getKeepAlive,
    now = Date.now,
    tickMs = TAB_SAVER_TICK_MS,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    log,
  } = deps;
  let timer = null;
  let ticking = false;
  let stopped = false;
  /** key → 冷却到什么时候（毫秒时间戳）；见 {@link DISCARD_RETRY_COOLDOWN_MS} */
  const cooldownUntil = new Map();

  const tick = async () => {
    if (stopped) return { skipped: "stopped", discarded: [] };
    if (ticking) return { skipped: "busy", discarded: [] };
    const mode = normalizeTabSaverMode(getMode?.());
    if (mode === "off") return { skipped: "off", discarded: [] };
    ticking = true;
    try {
      let snapshots;
      try {
        snapshots = listSnapshots();
      } catch (err) {
        log?.(`[browser] 标签页回收：读取快照失败：${err?.message || err}`);
        return { skipped: "error", discarded: [] };
      }
      const t = now();
      // 冷却表只留「还没到期、标签还在」的
      const live = new Set(snapshots.map((s) => s.key));
      for (const [k, until] of [...cooldownUntil]) if (!(until > t) || !live.has(k)) cooldownUntil.delete(k);
      const plan = planDiscards(snapshots, { mode, keepAlive: getKeepAlive?.(), now: t, skipKeys: new Set(cooldownUntil.keys()) });
      const byKey = new Map(snapshots.map((s) => [s.key, s]));
      const discarded = [];
      let attempts = 0;
      for (const item of plan) {
        if (stopped || discarded.length >= MAX_DISCARDS_PER_TICK || attempts >= MAX_ATTEMPTS_PER_TICK) break;
        // 设置现读：一轮里最坏要探测几十秒（每个标签最长几秒、最多尝试 12 个），用户这期间关掉或切换档位（如 aggressive → balanced）就立即中止旧计划
        if (normalizeTabSaverMode(getMode?.()) !== mode) break;
        const snap = byKey.get(item.key);
        if (!snap || typeof snap.discard !== "function") continue;
        attempts += 1;
        try {
          const r = await snap.discard();
          if (r?.ok) {
            discarded.push({ key: item.key, reason: item.reason });
            const idleMin = Math.round(Math.max(0, t - (Number.isFinite(snap.lastUsedAt) ? snap.lastUsedAt : t)) / 60_000);
            log?.(`[browser] 已回收闲置标签页 ${item.key}（${item.reason === "budget" ? "后台标签过多" : "闲置超时"}，闲置约 ${idleMin} 分钟）`);
          } else if (STICKY_FAIL_REASONS.has(r?.reason)) {
            cooldownUntil.set(item.key, t + DISCARD_RETRY_COOLDOWN_MS);
          }
        } catch (err) {
          log?.(`[browser] 回收标签页 ${item.key} 失败：${err?.message || err}`);
          cooldownUntil.set(item.key, t + DISCARD_RETRY_COOLDOWN_MS);
        }
      }
      return { discarded };
    } finally {
      ticking = false;
    }
  };

  return {
    tick,
    start() {
      if (timer || stopped) return;
      timer = setIntervalFn(() => {
        void tick().catch((err) => log?.(`[browser] 标签页回收检查异常：${err?.message || err}`));
      }, tickMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearIntervalFn(timer);
      timer = null;
    },
  };
};
