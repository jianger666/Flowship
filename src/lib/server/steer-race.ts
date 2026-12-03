/**
 * `run.steer()` 的「发起 + 等它落定」内核（chat-runner / task-steer 共用，叶子模块、零项目依赖）。
 *
 * 为什么单独抽出来：chat 与 task 的「立即发送」都要把一条消息插进正在跑的那一轮，
 * 而 `run.steer()` 本身有几处只能靠竞速兜住的坑——两边各写一份，改一边必漏另一边（会话形态分叉的老毛病，
 * 见 docs/conversation-core.md）。这里只管「SDK 这一端」的竞速，**不碰任何一边的会话记录**：
 * 拿到结果后怎么映射（送达 / 排回队首 / 作废）、「实例被系统换掉」怎么判，各自按自己的会话模型做。
 *
 * 竞速的几条腿（谁先到谁说了算）：
 * - `steer` 自己落定（收下 `complete_delivered` / 要求当普通后续消息发 `revert_to_followup` / 拒绝）；
 * - run 先结束：steer 本该很快落定，给个宽限（{@link STEER_SETTLE_GRACE_MS}），超时按「run 已结束」收尾；
 * - 外部唤醒（`registerReplacedWake`）：chat 的自动重连摘实例后，断流上的 steer / wait 是拒绝还是挂起没验证过，
 *   不能指望它们一定落定，所以由摘实例的一方直接唤醒本次等待；task 不需要；
 * - 总期限（{@link STEER_TOTAL_TIMEOUT_MS}）：以上都没落定时的最后兜底。
 *
 * ⚠️ `run.steer()` 要等「这一轮真正收下这条消息」才 resolve——主 AI 卡在一个跑得很久的工具里时，要等工具返回（实测）。
 * 所以本函数可能挂很久，调用方必须 fire-and-forget，绝不能让 HTTP 请求同步等它。
 */

/** 一次 steer 要用到的 Run 的最小面（SDK 的 Run 结构上满足它；测试里的假 run 也只需要这两项） */
export interface SteerableRun {
  /** 只有 Cursor 本地 run 有；自研 HTTP provider（pi）没有——调用方先判 `typeof run.steer === "function"` */
  steer?: (text: string) => Promise<string>;
  wait: () => Promise<{ status: string }>;
}

/** steer 的 SDK 回执：这一轮收下了 */
export const STEER_OUTCOME_DELIVERED = "complete_delivered";
/** steer 的 SDK 回执：没收下，按普通后续消息发 */
export const STEER_OUTCOME_FOLLOWUP = "revert_to_followup";

/** run 结束后再等 steer 落定的宽限；超时就按 run 终态收尾，不让「立即发送」永远悬着 */
export const STEER_SETTLE_GRACE_MS = 5000;

/**
 * 一次 steer 从发出到落定的总期限。
 * 为什么要有：steer 要等「这一轮真正收下」才 resolve；主 AI 卡在跑得很久的工具里、run 又一直不结束时，
 * 既不 resolve / reject，STEER_SETTLE_GRACE_MS 也不会起算（它从 run 结束才开始计）——
 * 「立即发送」会永远悬在「已落盘未送达」，消息在界面上既没送达也没失败。
 * 取 30 分钟：要长于绝大多数前台长工具（构建 / 测试 / 子代理），避免把还会被收下的插话误判失败，
 * 又远短于整轮 24h 硬顶——到期按失败处理，由调用方在事件流里如实说明。
 */
export const STEER_TOTAL_TIMEOUT_MS = 30 * 60 * 1000;

/** 落定的几种结局（原样交给调用方映射） */
export type SteerRaceSettled =
  | { kind: "outcome"; outcome: string }
  | { kind: "error"; err: unknown }
  /** run 已结束、宽限后 steer 仍没落定；`status` = run 的终态（finished / cancelled / error） */
  | { kind: "ended"; status: string }
  /** 被外部唤醒（{@link RaceSteerOpts.registerReplacedWake}） */
  | { kind: "replaced" }
  | { kind: "timeout" };

export type SteerRaceResult =
  | SteerRaceSettled
  /** `run.steer` 同步抛错：steer 没有发出去，调用方降级成「按普通后续消息发」 */
  | { kind: "sync_throw"; err: unknown }
  /** run 上没有 steer 方法（调用方本该先判，这里再兜一次） */
  | { kind: "unsupported" };

export interface RaceSteerOpts {
  settleGraceMs?: number;
  totalTimeoutMs?: number;
  /**
   * 登记一个「外部唤醒」函数（被调用 = 本次等待立刻以 `replaced` 结束），返回注销函数（竞速一结束就调）。
   * 不传 = 没有这条腿。
   */
  registerReplacedWake?: (wake: () => void) => () => void;
}

export const raceSteer = async (
  run: SteerableRun,
  prompt: string,
  opts: RaceSteerOpts = {},
): Promise<SteerRaceResult> => {
  if (typeof run.steer !== "function") return { kind: "unsupported" };
  const settleGraceMs = opts.settleGraceMs ?? STEER_SETTLE_GRACE_MS;
  const totalTimeoutMs = opts.totalTimeoutMs ?? STEER_TOTAL_TIMEOUT_MS;

  let steerPromise: Promise<
    { kind: "outcome"; outcome: string } | { kind: "error"; err: unknown }
  >;
  try {
    steerPromise = run.steer(prompt).then(
      (outcome) => ({ kind: "outcome" as const, outcome }),
      (err: unknown) => ({ kind: "error" as const, err }),
    );
  } catch (err) {
    return { kind: "sync_throw", err };
  }

  // run 先结束（自然收尾 / 被停止）：steer 本该很快落定，给个宽限、超时按 run 终态收尾
  const grace: { timer: NodeJS.Timeout | null; done: boolean } = {
    timer: null,
    done: false,
  };
  const endedFirst = run
    .wait()
    .then(
      (r) => r.status as string,
      () => "error",
    )
    .then(
      (status) =>
        new Promise<{ kind: "ended"; status: string }>((resolve) => {
          if (grace.done) return;
          grace.timer = setTimeout(
            () => resolve({ kind: "ended", status }),
            settleGraceMs,
          );
          // 不阻止进程退出（Electron 内嵌 server 正常退出时不该被它拖住；同 run-wait.ts 的宽限计时器）
          grace.timer.unref?.();
        }),
    );

  let wakeReplaced: (() => void) | undefined;
  const replacedFirst = new Promise<{ kind: "replaced" }>((resolve) => {
    wakeReplaced = () => resolve({ kind: "replaced" });
  });
  const unregisterWake = opts.registerReplacedWake?.(wakeReplaced!);

  // 总期限：steer / run.wait / 外部唤醒三条路都没落定时的最后兜底（见 STEER_TOTAL_TIMEOUT_MS）
  const total: { timer: NodeJS.Timeout | null } = { timer: null };
  const timedOutFirst = new Promise<{ kind: "timeout" }>((resolve) => {
    total.timer = setTimeout(() => resolve({ kind: "timeout" }), totalTimeoutMs);
    // 不阻止进程退出：steer 悬着时这条最长挂 30 分钟，不该拖住进程自然退出
    total.timer.unref?.();
  });

  const settled = await Promise.race([
    steerPromise,
    endedFirst,
    replacedFirst,
    timedOutFirst,
  ]);
  grace.done = true;
  if (grace.timer) clearTimeout(grace.timer);
  if (total.timer) clearTimeout(total.timer);
  unregisterWake?.();
  return settled;
};
