/**
 * 会话级「可中断等待」：Flowship 自有 `wait` 工具的运行时（Cursor SDK 与 pi 共用）
 *
 * 叶子模块——不 import chat-pending / chat-runner 等任何会话模块，它们都只 import 这里，避免循环依赖。
 *
 * # 为什么要自己做
 * Cursor SDK 里模型想「等一会儿」只有两条路：shell 的 `sleep`（会占住一个终端、UI 上是个没头没尾的命令），
 * 或原生 `await`——后者对我们**完全不可见**（2026-10-16 实测：模型睡 12s，SDK 流里 0 条 `tool_call`，
 * 事件流一片空白，状态行只能说「思考中」）。自己做一个等待工具，等待就成了事件流里一个看得见、
 * 带参数（秒数 / 原因）、能被用户跳过的普通工具调用。
 *
 * # 三种提前结束，口径各不相同
 * - `skip`：用户在 UI 点了「跳过等待」→ 模型继续往下做，不要再为同一件事重复等；
 * - `steer`：有新消息要送进当前这一轮——用户插话（「立即发送」）或后台子代理交回结果 →
 *   模型先读新消息，要等的话再调一次（steer 要等模型当前这一步结束才送得进去，不叫醒就会被睡眠压住）；
 * - `cancel`：任务被停止 / 关闭 / 删除 → 返回给一个已经被取消的 run，文案只是为了让回调干净退出。
 *
 * # 第四种模式：「等下一条消息」（untilMessage / 答完保持连接）
 * 不设时长上限，用户下一条消息经 steer 通道到达时以 `message` 收尾、正文一并带回。
 * 目标是 Cursor 按「会话」计费：模型答完后不结束本轮，而是挂在这个 wait 里，用户下一条消息直接顶进同一轮，
 * 全程不换会话。它同时也把「用户普通发送」的投递路径改了——见 {@link hasMessageWaiter}。
 *
 * # 为什么按 taskId 注册
 * 停止 / 插话 / 跳过的入口都只认识 taskId；而工具回调里拿到的是 callerToken——
 * 两者的映射要穿过 agent 包装层，不如在工具构建处（两条后端都知道 taskId）直接把 taskId 带进来。
 * 没有 taskId 的会话（理论上不存在）仍然能等，只是只能被定时器 / AbortSignal 结束。
 *
 * # 为什么还有一档 scope（agent 实例）
 * 取消 run 的入口远不止「停止」：懒重启（切模型 / MCP / 工作目录 / 提供方）、错误收尾、期限超时、
 * 重连换实例……它们都走 `run.cancel()` / `agent.close()`，不经过 taskId 级的 stop。
 * 实测（2026-10-16）：这些路径取消后 SDK 不会被睡着的回调卡住（`run.wait()` 立刻 cancelled），
 * 但回调本身没人叫，会变成僵尸等待睡到自己的定时器（最长 30 分钟）。所以工具构建处再给每个 agent 实例
 * 一个 scope，由 cursor-subagent 的取消联动（Proxy 包住 run.cancel / close）按 scope 叫醒——
 * 按实例而不是按 taskId：新旧实例同属一个任务，旧的被取消不能把新的等待一起叫醒。
 *
 * # 为什么不靠 AbortSignal
 * Cursor 的 `SDKCustomToolContext` 没有 signal（见 cursor-subagent 头注释第 4 条：取消不联动），
 * 父 run 被取消后回调还会一直睡到自然结束。pi 的 `execute` 有 signal、会一并接上，
 * 但 Cursor 这条路必须靠注册表在停止时主动唤醒。
 */

import { formatDurationCoarse } from "@/lib/duration-display";

/**
 * 单次等待上限：30 分钟。更久的等待拆成「等一会儿 → 醒来自查 → 再等」。
 *
 * 不是为了「让用户有机会插话」——跳过 / 插话 / 停止都能随时叫醒 wait，用户不会被等待卡住。
 * 真实理由是：
 * - 防模型误填 `seconds=86400` 之类的极大值；
 * - 兜住没被任何唤醒路径覆盖的僵尸等待（最坏也只睡到这个上限）；
 * - Cursor 的 customTool 回调要经后端 agent loop 往返，后端对单次长调用的超时**未验证**
 *   （现有实测只有 12s 的原生 await）。真机跑过 ≥5 分钟（最好 30 分钟）稳定后，可再评估抬到 3600。
 */
export const WAIT_MAX_SECONDS = 1800;
export const WAIT_MIN_SECONDS = 1;

/**
 * 「答完保持连接」挂多久没新消息就自动结束（30 分钟）。
 *
 * 为什么需要：保活期间 runActive 恒 true，chat-reclaim 的三条回收路径（空闲 12 分钟清扫 / 定时 run 收尾 / 堆水位门）
 * 全被拦下，唯一兜底只剩 24h 硬顶——而内存治理那轮的起因就是「长会话 6~7 小时堆耗尽」。
 * 空闲挂着本身几乎不涨内存，但主动封顶比算着「应该不长」可靠；结束文案会告诉模型正常收尾（见 formatWaitResult 的 done 分支）。
 */
export const WAIT_KEEPALIVE_MAX_MS = 30 * 60 * 1000;

/**
 * 单次挂起的「安全窗口」（秒）：超过这个长度、且**期间没有任何流活动**的 customTool 调用，Cursor 会把它
 * 当死连接重投/掉断（实测 ≈256s：同一个 callId 两次 `perf-tool phase=start`、gap=256046ms，之后既没
 * tool_result 也没新 run，整轮卡死）。150s 留出富余；更长的等待拆成多次——到点让模型再调一次。
 *
 * 为什么不是所有 customTool 都掐：subagent（`task`）也长挂，但它一直在流进度，从没出过事；
 * 这里的判据是「长挂 + 长时间没有任何流活动」。
 *
 * 只对 Cursor 生效（pi 侧实测 30 分钟稳）；后端未知时按**安全**方向算（当成 Cursor）。
 */
export const WAIT_SAFE_SECONDS = 150;

export type WaitInterruptReason = "skip" | "steer" | "cancel";
export type WaitStatus = "done" | "message" | WaitInterruptReason;

export interface WaitOutcome {
  status: WaitStatus;
  /** 实际等了多久（墙钟，机器睡眠期间也在走） */
  elapsedMs: number;
  /** 当初要等多久；「等下一条消息」模式为 null（不设上限） */
  plannedMs: number | null;
  /** status=message 时用户那条消息的正文（可能为空：唤醒来自后台结果等非用户消息） */
  message?: string;
  /**
   * 「等下一条消息」模式是被**单次挂起上限**（{@link WaitRunOpts.keepAliveCapMs}）到点结束的，
   * 而不是 30 分钟空闲上限。模型据此「立刻再挂一次」，不要当成保持连接结束。
   */
  capped?: boolean;
}

export interface WaitInterruptOpts {
  /** 唤醒原因=steer 时，顺带把「用户下一条消息」的正文带给「等下一条消息」的等待 */
  message?: string;
}

interface Waiter {
  wake: (reason: WaitInterruptReason, message?: string) => void;
  /** 这个等待是不是「等下一条消息」（keepalive）：是则用户消息到达时以 message 收尾、不设时长上限 */
  acceptsUserMessage: boolean;
  /**
   * 同步把这条正文交给它（用于「先摘走、再落盘、再交付」的调用方）：
   * 已收尾 / 已被 claim 过 → false。
   */
  claimMessage?: (text: string) => boolean;
}

/** 「先摘走一个等下一条消息的等待」的句柄（见 claimMessageWaiter） */
export interface MessageWaiterClaim {
  /** 交付正文（同步）。已收尾 / 已被别人交付过 → false */
  deliver: (text: string) => boolean;
}

type WaitHolder = typeof globalThis & {
  __flowshipSessionWaiters?: Map<string, Set<Waiter>>;
};

/** 挂 globalThis：Next 多个路由 chunk 各 import 一份模块也共用同一张表 */
const waiters = (): Map<string, Set<Waiter>> => {
  const g = globalThis as WaitHolder;
  g.__flowshipSessionWaiters ??= new Map();
  return g.__flowshipSessionWaiters;
};

/**
 * 把工具入参里的秒数收敛成合法范围；非数字 / NaN / 非正数返回 null（由调用方报用法错误给模型）。
 * 超上限不报错、钳到上限（`clamped` 告诉调用方在返回文案里说一句）。
 */
export const normalizeWaitSeconds = (
  raw: unknown,
): { seconds: number; clamped: boolean } | null => {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  const rounded = Math.max(WAIT_MIN_SECONDS, Math.round(raw));
  if (rounded > WAIT_MAX_SECONDS) {
    return { seconds: WAIT_MAX_SECONDS, clamped: true };
  }
  return { seconds: rounded, clamped: false };
};

/**
 * 等待 `plannedMs`，期间可被 {@link interruptWaits}（按 key）或 `signal` 提前结束。
 * 永不 reject：所有结局都以 {@link WaitOutcome} resolve。
 */
export const runWait = (opts: {
  /** 一般是 taskId（用户侧：停止 / 插话 / 跳过按它叫醒）；缺省 = 不登记这一档 */
  key?: string;
  /**
   * 「等下一条消息」模式（答完保持连接 / keepalive）：
   * 不设时长上限，一直挂着直到用户下一条消息经 steer 通道到达（{@link interruptWaits} 带 message）。
   *
   * 为什么它存在：Cursor 按「会话」计费，会话中断重连就要重新算一次；模型答完后主动调一次本模式的 wait，
   * 这一轮 run 就一直挂在工具调用里、不会被判空闲回收，用户下一条消息再用 steer 顶进同一轮——
   * 全程同一个会话。`plannedMs` 在这一模式下被忽略。
   */
  untilMessage?: boolean;
  /**
   * agent 实例级 scope（后端侧：这个实例的 run 被取消 / 会话被关时按它叫醒）。
   * 与 key 并存、互不替代：同一个任务先后有两个实例（懒重启 / 重连换实例）时，
   * 旧实例被取消只该叫醒旧实例自己的等待，不能误伤新实例刚开始的那个。
   */
  scope?: string;
  /**
   * 「等下一条消息」模式的单次挂起上限（缺省 {@link WAIT_KEEPALIVE_MAX_MS}）。
   * Cursor 侧不能长挂：给 {@link WAIT_SAFE_SECONDS} 的毫秒数，到点以 `capped` 收尾、让模型再挂一次。
   * 普通定时等待忽略本项（它的上限是 `plannedMs` 自己）。
   */
  keepAliveCapMs?: number;
  plannedMs: number;
  signal?: AbortSignal;
}): Promise<WaitOutcome> =>
  new Promise<WaitOutcome>((resolve) => {
    const { key, scope, plannedMs, signal, untilMessage, keepAliveCapMs } = opts;
    const keys = [key, scope].filter((k): k is string => !!k);
    const startedAt = Date.now();
    let settled = false;
    // 句柄放对象里而不是 `let timer`：signal 已取消的提前返回路径会在定时器创建前就调 finish，
    // 用 const 会撞 TDZ；对象属性则读到 undefined、安全跳过 clearTimeout
    const timer: { id?: ReturnType<typeof setTimeout> } = {};

    const waiter: Waiter = {
      acceptsUserMessage: untilMessage === true,
      claimMessage: (text) => {
        if (settled) return false;
        finish("message", text);
        return true;
      },
      // 「等下一条消息」的等待撞上 steer = 用户那条消息到了（steer 就是这么送进来的），按 message 收尾并带回正文；
      // 其余等待（定时觉）仍是老语义
      wake: (reason, message) => {
        if (waiter.acceptsUserMessage && reason === "steer") {
          finish("message", message);
          return;
        }
        finish(reason);
      },
    };

    const onAbort = (): void => finish("cancel");

    /** 这次收尾是不是「单次挂起上限到点」（而不是 30 分钟空闲上限） */
    let cappedByShortCap = false;

    function finish(status: WaitStatus, message?: string): void {
      if (settled) return;
      settled = true;
      if (timer.id !== undefined) clearTimeout(timer.id);
      signal?.removeEventListener("abort", onAbort);
      for (const k of keys) {
        const set = waiters().get(k);
        set?.delete(waiter);
        if (set && set.size === 0) waiters().delete(k);
      }
      resolve({
        status,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        plannedMs: waiter.acceptsUserMessage ? null : plannedMs,
        ...(cappedByShortCap ? { capped: true } : {}),
        ...(message !== undefined && message !== "" ? { message } : {}),
      });
    }

    // 已经被取消：不登记、不起定时器，直接收尾
    if (signal?.aborted) {
      finish("cancel");
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    for (const k of keys) {
      const map = waiters();
      const set = map.get(k) ?? new Set<Waiter>();
      set.add(waiter);
      map.set(k, set);
    }
    // 等下一条消息：不设定时器（不设上限）。收尾只能靠 steer（用户消息）/ skip / cancel / signal。
    // 唯一的例外是**空闲上限**：挂满也没新消息就自然收尾（见 WAIT_KEEPALIVE_MAX_MS）——
    // 不能让一个长期没人说话的会话把 runActive 钉死、绕过整条内存治理。
    if (!waiter.acceptsUserMessage) {
      timer.id = setTimeout(() => finish("done"), plannedMs);
    } else {
      const capMs =
        typeof keepAliveCapMs === "number" && keepAliveCapMs > 0
          ? Math.min(keepAliveCapMs, WAIT_KEEPALIVE_MAX_MS)
          : WAIT_KEEPALIVE_MAX_MS;
      timer.id = setTimeout(() => {
        cappedByShortCap = capMs < WAIT_KEEPALIVE_MAX_MS;
        finish("done");
      }, capMs);
    }
  });

// 「取消」类唤醒的订阅：停止 / 删除 / 实例被取消都会走 interruptWaits(key, "cancel")，
// 这是全仓唯一一个所有停止路径都经过的点。内置浏览器的挂起请求（wait_for / ask_user_to_act 可能挂 30 分钟）
// 也要在这时被取消，所以让它订阅这里——本模块仍是叶子（只放回调，不 import 任何业务模块）。
// 即使当时没有 `wait` 在睡也要通知：浏览器请求并不登记在本表里。
type CancelListener = (key: string) => void;
const CANCEL_LISTENERS_KEY = "__flowshipSessionWaitCancelListenersV1__";
const cancelListeners = (): Set<CancelListener> => {
  const g = globalThis as unknown as Record<string, Set<CancelListener> | undefined>;
  if (!g[CANCEL_LISTENERS_KEY]) g[CANCEL_LISTENERS_KEY] = new Set();
  return g[CANCEL_LISTENERS_KEY]!;
};

/** 订阅「某 key（taskId 或 agent scope）被取消」；返回取消订阅函数 */
export const onWaitsCancelled = (cb: CancelListener): (() => void) => {
  const set = cancelListeners();
  set.add(cb);
  return () => {
    set.delete(cb);
  };
};

/**
 * 唤醒某个 key（taskId）下所有在等的 `wait`；返回唤醒了几个。
 * 无人在等 / key 为空 = 0（调用方不用先判断「有没有人在等」，停止 / 插话路径可以无脑调）。
 */
export const interruptWaits = (
  key: string | null | undefined,
  reason: WaitInterruptReason,
  opts?: WaitInterruptOpts,
): number => {
  if (!key) return 0;
  if (reason === "cancel") {
    for (const cb of [...cancelListeners()]) {
      try {
        cb(key);
      } catch {
        // 订阅者出错不能挡住停止路径
      }
    }
  }
  const set = waiters().get(key);
  if (!set || set.size === 0) return 0;
  // 复制一份再唤醒：wake 会同步把自己从 set 里删掉
  const snapshot = [...set];
  for (const w of snapshot) w.wake(reason, opts?.message);
  return snapshot.length;
};

/**
 * **同步**摘走一个「等下一条消息」的等待（零 await），返回交付句柄。
 *
 * 为什么不直接用 interruptWaits：那个得先把它的返回值当作「到底有没有人接」，于是调用方只能
 * 「先叫醒、后落气泡」——转写里 AI 的回应可能跑到用户提问上面（评审 P3）。先 claim 就不同：
 * 摘走之后表里已经没有了（新消息会走 busy / 入队），但 wait 还没收尾——
 * 于是可以「claim → 落盘 → deliver」，既拿到确定送不送得出去，又保证事件顺序。
 * 调用方**必须**在 finally 里 deliver（否则模型永远挂着）。
 *
 * # 多个 message waiter 时取**最新**那个
 * 同一个任务可能同时挂着两条「等下一条消息」：customTool 的 `wait(until_message)` 与 shell 前台 curl 的
 * loop-wait（迁移期 / 模型两手都试）。旧的（尤其已经没人读的孤儿连接）先到并不代表它还活着；
 * 按 Set 插入顺序取最早那个，会把消息交给一个已经断开、`write` 直接丢弃的连接——
 * 弃主拿到 `deliver()===true`，消息却静默消失（评审 P2）。最新那条才是模型此刻真的在等的那条。
 */
export const claimMessageWaiter = (
  key: string | null | undefined,
): MessageWaiterClaim | null => {
  if (!key) return null;
  const set = waiters().get(key);
  if (!set || set.size === 0) return null;
  const target = [...set]
    .filter(
      (w) => w.acceptsUserMessage && typeof w.claimMessage === "function",
    )
    .at(-1);
  if (!target?.claimMessage) return null;
  // 从所有 key 的表里摘掉它（scope 那份也要摘），避免间插的 interruptWaits 抢先收尾
  for (const [k, s] of [...waiters()]) {
    s.delete(target);
    if (s.size === 0) waiters().delete(k);
  }
  const claim = target.claimMessage;
  return { deliver: (text: string) => claim.call(target, text) };
};

/** 当前有几个 `wait` 在等（测试 / 诊断用） */
export const activeWaitCount = (key: string): number =>
  waiters().get(key)?.size ?? 0;

/**
 * 该 key 下是否挂着「等下一条消息」的 wait（答完保持连接）。
 * 发消息的入口据此判断：普通发送要入队的会话，若正处在 keepalive 等待中，就必须改走 steer 直送——
 * 否则这条消息会一直排在队里、等一个永不结束的轮次。
 */
export const hasMessageWaiter = (key: string | null | undefined): boolean => {
  if (!key) return false;
  const set = waiters().get(key);
  if (!set) return false;
  for (const w of set) if (w.acceptsUserMessage) return true;
  return false;
};

// ----------------- 返回给模型的文案 -----------------

const fmt = (ms: number): string => formatDurationCoarse(ms) ?? "0s";

/**
 * 工具返回文案。统一带 `[WAIT_xxx]` 前缀，模型一眼分得清「等够了」还是「被打断了」；
 * 被打断的几种各自说清下一步该怎么办（不然模型会愣住、或者不管三七二十一再睡一遍）。
 */
export const formatWaitResult = (
  outcome: WaitOutcome,
  opts?: {
    reason?: string;
    clamped?: boolean;
    /**
     * 受「答完保持连接」那类等待收尾时：现在开关还开着吗？
     * 文案在**唤醒那一刻**生成，不看设置的话，用户关掉开关后当前会话还会一条挂一次、无限续下去（评审 P2-2）。
     * 缺省 = true（调用方没传就按开着写，与旧行为一致）。
     */
    keepAliveNext?: boolean;
  },
): string => {
  const what = opts?.reason?.trim() ? `（${opts.reason.trim()}）` : "";
  const keepAliveNext = opts?.keepAliveNext !== false;
  const progress =
    outcome.plannedMs === null
      ? `已等 ${fmt(outcome.elapsedMs)}`
      : `已等 ${fmt(outcome.elapsedMs)} / 计划 ${fmt(outcome.plannedMs)}`;
  const clampNote = opts?.clamped
    ? `\n注意：你要的时长超过单次上限 ${WAIT_MAX_SECONDS}s，已按上限等。`
    : "";
  switch (outcome.status) {
    case "done":
      // plannedMs=null = 「答完保持连接」挂到上限自然结束（不是定时睡醒，别让模型去「确认要等的事」）
      if (outcome.plannedMs === null) {
        // capped = 后端单次挂不了那么久（Cursor 会掉断长时间无流活动的 customTool），
        // 到点必须**立刻再挂一次**，不能当成「保持连接结束了」
        if (outcome.capped) {
          return `[WAIT_DONE] 保持连接已挂 ${fmt(outcome.elapsedMs)}，暂时没有新消息${what}。单次只能挂这么长——**不要输出任何文字**，立刻再调一次 wait(until_message=true) 继续挂着。${clampNote}`;
        }
        return `[WAIT_DONE] 「答完保持连接」挂满 ${fmt(outcome.elapsedMs)} 一直没有新消息，已自动结束${what}。直接结束本轮回复就好；用户再发消息会开新的一轮（那时再按当时的开关决定要不要挂）。${clampNote}`;
      }
      return `[WAIT_DONE] 已等待 ${fmt(outcome.elapsedMs)}${what}。等待只是睡觉、不会替你检查要等的事——现在自己去确认它是否就绪。${clampNote}`;
    case "skip":
      // 跳过 ≠ 条件已满足：用户只是不想再等（可能嫌慢、可能要先看别的），要等的事多半还没好。
      // 只说「直接继续」，模型会当它已就绪、在没好的东西上往下做
      // plannedMs=null = 「答完保持连接」那类等待：跳过 = 系统 / 用户要这一轮收尾，不要再挂回去
      if (outcome.plannedMs === null) {
        return `[WAIT_SKIPPED] 「答完保持连接」的等待被结束了${what}（${progress}）。直接结束本轮回复，**不要**再调一次 wait 挂回去——需要时用户会再发消息、系统会在下一轮重新告知是否保持连接。${clampNote}`;
      }
      return `[WAIT_SKIPPED] 用户选择跳过等待${what}（${progress}）。跳过只表示用户不想再等，不表示你要等的事已经完成——先自己确认一次它现在的状态，再据实际情况往下做（没好就如实告诉用户、按没好处理）。不要再为同一件事重复等待。${clampNote}`;
    case "message":
      return `[WAIT_MESSAGE] 用户的下一条消息到了，保持连接结束${what}（${progress}）。${
        outcome.message
          ? `\n\n${outcome.message}\n\n`
          : "\n\n（消息正文见上文 / 会话里的用户消息。）\n\n"
      }${
        keepAliveNext
          ? "直接接着处理这条消息、正常回答它；不要说「我一直在等你」「你又来了」这类话，也不要再调一次 wait 等同一件事。这一轮回答完、如果仍然要保持连接，再调一次 wait(until_message=true)。"
          : "直接接着处理这条消息、正常回答它；答完就**正常结束本轮回复**，不要再调 wait(until_message=true)——「答完保持连接」已经关掉了。"
      }${clampNote}`;
    case "steer":
      return `[WAIT_INTERRUPTED] 有新消息到达（用户插话，或后台子代理交回了结果），等待提前结束${what}（${progress}）。先读并处理这条新消息；确实还需要等的话，再调一次 wait。${clampNote}`;
    case "cancel":
      return `[WAIT_CANCELLED] 任务已被停止或关闭，等待结束${what}。立刻结束本轮：不要再调用任何工具，也不要再继续做事。`;
  }
};
