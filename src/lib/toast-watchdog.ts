/**
 * toast 看门狗：sonner 的自动消失被卡住时的兜底（client-safe、零 IO，好直接做单测；接线在 components/ui/sonner.tsx）。
 *
 * 动机（用户 2026-12-03：「已归档的这个消息就一直卡在这儿了」——截图里「已归档…撤销」的 success toast 一直挂着不走）。
 * sonner 的自动消失计时在 `expanded`（鼠标悬停）/ `interacting`（指针按下）/ 页面 hidden 时暂停，
 * 而 `expanded` 靠 mouseleave、`interacting` 靠 pointerup 才能复位——这两个事件丢一个，状态就卡死：
 *  - 实测（无头 Chromium，模拟「按下后抬起事件没送达」）：`interacting` 卡在 true 之后，**所有**新 toast 都不再自动消失，
 *    把鼠标移进再移出也解不开；它们是整个 Toaster 的状态、不是单条 toast 的；sonner 2.0.8 这段逻辑与 2.0.7 一致，升级不解决；
 *  - `expanded` 同理：mouseleave 没送到（推测：指针从 toast 直接划进 Electron 的窗口拖拽区 / 移出窗口，没有真窗口验证过）
 *    就停在悬停态，浏览器自己的 :hover 也会跟着停在「还在悬停」。（库在 toast 数 ≤ 1 时会自己把 `expanded` 复位成 false，
 *    sonner 2.0.7 `index.mjs` 的 `toasts.length <= 1` 那个 effect——所以看门狗把列表关空后它自己会好；
 *    持续卡死、关空了也不复位的只有 `interacting`，靠用户再按下抬起一次 pointer 才解开。）
 * 常规路径实测都正常（loading → success 就地更新、按下 / 拖出 / 松手、hidden 后恢复），坏的只是这类丢事件的边角——
 * 现场卡在哪一种没法事后确定，所以不去修某一条路径，而是给 toast 的寿命一个上限。
 *
 * 不改库内部，用它的公开 API 轮询，两道限（都只数页面真的在跑、可见的时间：hidden 时清零；两次轮询隔得远超间隔——电脑睡眠唤醒、
 * 后台降频、主线程被长时间占住——或墙钟被回拨，也按 hidden 处理；同 id 就地更新换了新对象也清零）：
 *  - 软限 `duration + 宽限`：鼠标不在任何 toast 上还活过这么久 = 状态被卡住（sonner 自己的计时最多 duration，一定先到点），
 *    悬停期间不计、已累计的清零，所以悬停着读不受影响；
 *  - 硬限 `duration + 硬限额外`：连悬停也算，兜住「浏览器以为还在悬停」的假悬停，真的盯着读也读不了这么久。
 * 到限就交给调用方 `toast.dismiss(id)`（走 `toast.delete` 分支，不受暂停影响）。
 * `loading`（归档要清工作区、可能几十秒）与 `duration: Infinity`（要用户点掉的常驻提示）本来就该一直挂着，不管。
 */

/** 轮询间隔 */
export const TOAST_WATCHDOG_POLL_MS = 1_000;

/** sonner 的默认 duration（库里的 TOAST_LIFETIME；Toaster / toast 都没给时用它） */
export const TOAST_DEFAULT_DURATION_MS = 4_000;

/** 软限的宽限：鼠标不在 toast 上，活过 `duration + 宽限` 还没走 = 被卡住 */
export const TOAST_WATCHDOG_GRACE_MS = 3_000;

/** 硬限的额外时间：不管悬没悬停，活过 `duration + 额外` 一律关（默认 4s + 8s = 12s） */
export const TOAST_WATCHDOG_HARD_EXTRA_MS = 8_000;

/** 两次轮询的间隔超过 `pollMs × 这个倍数` = 页面被整个挂起过（见 `startToastWatchdog`），这一轮按 hidden 处理 */
export const TOAST_WATCHDOG_SUSPEND_GAP_FACTOR = 3;

/** 看门狗只关心的字段；结构上满足 sonner `toast.getToasts()` 的元素 */
export interface WatchedToast {
  id: string | number;
  type?: string;
  duration?: number;
}

/** 这一轮的环境信号（整个 Toaster 共用：sonner 的悬停 / 暂停本来就是全局的） */
export interface ToastWatchdogSignals {
  /** 页面不可见（最小化 / 被遮住 / 收进托盘）：sonner 也在暂停，这段时间不算 */
  hidden: boolean;
  /** 浏览器的真实 :hover 落在某条 toast 上 */
  hovered: boolean;
}

export interface ToastWatchdog {
  /** 轮询一次，返回这一轮该强制关掉的 toast id */
  tick(toasts: readonly WatchedToast[], now: number, signals: ToastWatchdogSignals): Array<string | number>;
}

export interface ToastWatchdogOptions {
  graceMs?: number;
  hardExtraMs?: number;
  /** Toaster 层的默认 duration（单条 toast 没给 duration 时用） */
  defaultDurationMs?: number;
}

/** loading 与 `duration: Infinity` 是「本来就该一直挂着」的；`dismiss` 标记不是 toast 本体 */
const isWatchable = (t: WatchedToast): boolean =>
  t.type !== "loading" && t.duration !== Infinity && !(t as { dismiss?: unknown }).dismiss;

export const createToastWatchdog = (opts: ToastWatchdogOptions = {}): ToastWatchdog => {
  const graceMs = opts.graceMs ?? TOAST_WATCHDOG_GRACE_MS;
  const hardExtraMs = opts.hardExtraMs ?? TOAST_WATCHDOG_HARD_EXTRA_MS;
  const defaultDurationMs = opts.defaultDurationMs || TOAST_DEFAULT_DURATION_MS;
  // id → 上次看到的 toast 对象 + 两道限各自的起算时刻。
  // 对象引用变了 = 被就地更新过（sonner 每次更新同 id 都换新对象，loading → success 就是这样）→ 两道都重新计时
  const seen = new Map<string | number, { ref: WatchedToast; softSince: number; hardSince: number }>();

  return {
    tick(toasts, now, signals) {
      const expired: Array<string | number> = [];
      const live = new Set<string | number>();
      for (const t of toasts) {
        if (!isWatchable(t)) continue;
        live.add(t.id);
        const entry = seen.get(t.id);
        if (!entry || entry.ref !== t) {
          seen.set(t.id, { ref: t, softSince: now, hardSince: now });
          continue;
        }
        if (signals.hidden) {
          entry.softSince = now;
          entry.hardSince = now;
          continue;
        }
        if (signals.hovered) entry.softSince = now;
        // 与库一致：duration 缺省 / 为 0 都落到 Toaster 层的默认值
        const duration = t.duration || defaultDurationMs;
        if (now - entry.softSince >= duration + graceMs || now - entry.hardSince >= duration + hardExtraMs) {
          expired.push(t.id);
          seen.delete(t.id);
        }
      }
      // 已经不在列表里的（自己消失 / 被关掉）不再占着记录
      for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id);
      return expired;
    },
  };
};

export interface StartToastWatchdogDeps extends ToastWatchdogOptions {
  /** sonner 的 `toast.getToasts()`：还没关掉的 toast */
  getToasts: () => readonly WatchedToast[];
  /** sonner 的 `toast.dismiss(id)` */
  dismiss: (id: string | number) => void;
  /** 页面不可见；只在有 toast 时才会问 */
  isHidden: () => boolean;
  /** 浏览器的真实 :hover 落在 toast 上；只在有 toast 且页面可见时才会问（没有 toast 时不碰 DOM） */
  isHovered: () => boolean;
  pollMs?: number;
  now?: () => number;
}

/** 起轮询兜底；返回停止函数（Toaster 卸载时调） */
export const startToastWatchdog = (deps: StartToastWatchdogDeps): (() => void) => {
  const watchdog = createToastWatchdog({
    graceMs: deps.graceMs,
    hardExtraMs: deps.hardExtraMs,
    defaultDurationMs: deps.defaultDurationMs,
  });
  const now = deps.now ?? (() => Date.now());
  const pollMs = deps.pollMs ?? TOAST_WATCHDOG_POLL_MS;
  let lastTickAt = now();
  const timer = setInterval(() => {
    const t = now();
    // 两次轮询隔得远超间隔 = 页面被整个挂起过（睡眠唤醒、后台降频、主线程被长时间占住）：这段时间 sonner 自己的计时不一定在走
    // （推测：浏览器定时器按单调时钟，睡眠时通常停着——只在假定时器下验证过，没有真机睡眠 / 唤醒的验证），而这里数的是墙钟——
    // 不当 hidden 处理的话，挂起前还在显示的 toast 一醒来就被判超限、立刻关掉，没能把剩下的时间显示完。
    // 墙钟被回拨（t < lastTickAt：校时 / 手动改时间）同样按挂起处理——差值为负的话计时起点会落到「未来」，要等时钟追平才到点。
    // 清零是整段重数、不是扣掉挂起时长，所以最坏晚关一个完整的软限 / 硬限，不影响兜底（评审 r46 P3-3）
    const suspended = t < lastTickAt || t - lastTickAt > pollMs * TOAST_WATCHDOG_SUSPEND_GAP_FACTOR;
    lastTickAt = t;
    const toasts = deps.getToasts();
    const hidden = toasts.length > 0 && (suspended || deps.isHidden());
    const hovered = toasts.length > 0 && !hidden && deps.isHovered();
    for (const id of watchdog.tick(toasts, t, { hidden, hovered })) deps.dismiss(id);
  }, pollMs);
  return () => clearInterval(timer);
};
