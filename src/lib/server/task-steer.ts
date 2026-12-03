/**
 * task 的「插话」（steer）：把一条消息直接塞进 action **正在跑的这一轮**，不停止当前轮。
 *
 * 与 chat 的 `steerChatRun` 同源——「发起 + 等落定」的竞速内核共用 steer-race.ts，
 * 这里只做 task 这一侧的映射：run 句柄从哪取（`RunningTaskRecord.currentRun`）、
 * 「没送达」时该排回队首还是作废（按入场 opGen 判 stop / DELETE，见下）。
 * 谁来用：任务页排队条的「立即发送」（task-talk-queue-send-now）。
 *
 * 约定的适用面（用户拍板）：只在 **action 运行中**、没有未答提问、不在等审阅窗口时插话——这几条由注入链判
 * （task-question-inject 的 steer 分支）；本模块只管「此刻有没有一条能插话的 run」和「插进去之后怎么收尾」。
 * 其余情况（问一问 run、等审阅、有未答提问、pi 等没有 `run.steer` 的后端）仍走「先试注入、busy 才停」。
 *
 * ⚠️ steer 要等「这一轮真正收下」才落定，可能挂很久：本函数是 fire-and-forget 用的，别让 HTTP 请求等它。
 */
import { raceSteer, STEER_OUTCOME_DELIVERED } from "./steer-race";
import { runningTasks } from "./task-stream";

/**
 * - `delivered`：这一轮收下了
 * - `followup`：没送达、也没作废——调用方把它按普通后续消息排回队首（run 已结束 / SDK 回执要求当后续消息 /
 *   steer 失败 / run 被系统换掉：重连、上下文压缩续接，这些都不是用户的意思）。至少一次：宁可偶尔重复也不丢
 * - `cancelled`：用户停止 / 任务被删 / 收尾，这条作废（入场 opGen 已失效）
 * - `timeout`：总期限内没落定——既没确认送达也没确认失败。**不重发**（稍后仍可能被收下，重发会变两条），由调用方向用户说明
 */
export type SteerTaskResult = "delivered" | "followup" | "cancelled" | "timeout";

/** 此刻 action 有没有一条能插话的主线 run：Cursor 本地 run 才有 `steer`（pi 等没有）；预登记 / 问一问 run 不登记句柄 */
export const canSteerTaskRun = (taskId: string): boolean => {
  const run = runningTasks.get(taskId)?.currentRun;
  return !!run && typeof run.steer === "function";
};

export interface SteerTaskOpts {
  /**
   * 本次插话的意图是否已被 stop / DELETE / finalize 作废（调用方按入场 opGen 判，即 `isTaskOpStale(id, opGen)`）。
   * 为什么传函数而不是 opGen：本模块不依赖 task-runner（它很重）；判定口径在那边只有一份。
   * 用来分清「用户停了」（作废）和「系统换了 run」（排回队首）——后者不会 bump opGen。
   */
  isStale: () => boolean;
  settleGraceMs?: number;
  totalTimeoutMs?: number;
}

export const steerTaskRun = async (
  taskId: string,
  prompt: string,
  opts: SteerTaskOpts,
): Promise<SteerTaskResult> => {
  // 起手前用户已经停了（入场 opGen 已作废）：不往一个已作废的意图里发消息
  if (opts.isStale()) return "cancelled";
  const run = runningTasks.get(taskId)?.currentRun;
  // 受理到起手之间 run 已经没了（刚好收尾 / 被系统换掉）：没送出去，排回队首
  if (!run || typeof run.steer !== "function") return "followup";

  const raced = await raceSteer(run, prompt, {
    settleGraceMs: opts.settleGraceMs,
    totalTimeoutMs: opts.totalTimeoutMs,
  });
  if (raced.kind === "outcome" && raced.outcome === STEER_OUTCOME_DELIVERED) {
    return "delivered";
  }

  // 其余都是「没确认送达」。用户停了 → 作废；否则排回队首（含「run 被系统换掉」）。
  // 注意不能拿「run 句柄还是不是原来那个」判：重连 / 压缩续接换 run 时 opGen 不变，那正是该排回的情形
  const stale = opts.isStale();
  switch (raced.kind) {
    case "timeout":
      return stale ? "cancelled" : "timeout";
    case "sync_throw":
    case "error":
      console.warn(
        `[task-steer] steer task=${taskId} 失败、降级排队:`,
        raced.err,
      );
      return stale ? "cancelled" : "followup";
    case "outcome":
      // "revert_to_followup"：SDK 明确说这条没被收下、按普通后续消息发
      return stale ? "cancelled" : "followup";
    case "ended":
    case "replaced":
    case "unsupported":
      // ended：这一轮已结束，steer 迟迟没落定；replaced 在 task 侧不会发生（没登记唤醒腿）、一并按「没送达」处理
      return stale ? "cancelled" : "followup";
  }
};
