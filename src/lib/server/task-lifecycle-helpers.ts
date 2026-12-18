/**
 * 任务终态资源收口、定时取消通知与 reopenTask（从 task-runner.ts 拆分，纯搬家零逻辑变更）。
 */

import { getTaskMeta, setTaskRepoStatus } from "./task-fs";
import {
  getResourceJoinTimeoutMs,
  getTerminalCleanupPhase,
  hasResourceJobs,
  hasTerminalCleanup,
  invalidateTerminalCleanupForReopen,
  isTaskStarting,
  markWorkspaceQuarantined,
  publish,
  revokeResourceJobs,
  writeEventAndPublish,
} from "./task-stream";
import {
  beginChatLifecycle,
  endChatLifecycle,
  getChatLifecycle,
} from "./chat-gate";
import { cancelAllSchedulesForTask } from "./schedule-store";
import { buildScheduleInfoMeta } from "@/lib/schedule";

/**
 * 归档前的「资源收口」（R14 Q7a-03）：先 revoke 资源事务，再 join starting + resourceJobs。
 * resourceJobs 等满仍未归零 → quarantine（fail-closed），不得在旧事务仍可写盘时清 worktree。
 * 超时与 joinResourceJobs / DELETE 共用 getResourceJoinTimeoutMs（单测可缩短）。
 * @returns true = 已 quarantine（调用方不得同步删 worktree）
 */
export const joinTerminalOpResources = async (taskId: string): Promise<boolean> => {
  revokeResourceJobs(taskId);
  const deadline = Date.now() + getResourceJoinTimeoutMs();
  while (
    (isTaskStarting(taskId) || hasResourceJobs(taskId)) &&
    Date.now() < deadline
  ) {
    await new Promise<void>((r) => setTimeout(r, 50));
  }
  // starting 单独 warn（非 workspace 路径占用）；resource 超时 → quarantine
  if (isTaskStarting(taskId)) {
    console.warn(
      `[task-runner] archiveTask: task=${taskId} starting 等待超时、继续归档（resource 另判）`,
    );
  }
  if (hasResourceJobs(taskId)) {
    // 已等满仍未归零 → fail-closed 隔离（与 joinResourceJobs 超时同契约）
    markWorkspaceQuarantined(taskId);
    console.error(
      `[task-runner] archiveTask: task=${taskId} resourceJobs join 超时、已 quarantine；跳过同步清 worktree`,
    );
    return true;
  }
  return false;
};

/**
 * 会话归档：把它名下还活着的定时全部取消，并在事件流里留一句提示。
 * best-effort——失败只告警、不挡调用方主流程（定时是辅助能力；漏取消的会在投递时被
 * 「已归档 / 已终结」的永久失败判定兜住，见 schedule-service.deliverScheduleFire）。
 */
export const cancelSchedulesWithNotice = async (
  taskId: string,
  note: string,
  phase: "archived" | "cancelled",
  noticeText: (cancelled: number) => string,
  /** restorable：归档用——给被取消的记录留还原信息，取消归档时恢复（见 restoreArchiveCancelledSchedules） */
  opts: { restorable?: boolean } = {},
): Promise<number> => {
  try {
    const cancelled = await cancelAllSchedulesForTask(taskId, note, Date.now(), opts);
    if (cancelled > 0) {
      // 归档 / 终结是用户直接操作，非 owner 语境、无 lease 可带；事件只是「定时已取消」的提示
      await writeEventAndPublish(taskId, {
        kind: "info",
        text: noticeText(cancelled),
        meta: buildScheduleInfoMeta("*", phase),
      });
    }
    return cancelled;
  } catch (err) {
    console.warn(`[task-runner] 取消定时失败（忽略）task=${taskId}`, err);
    return 0;
  }
};

/**
 * TerminalCleanupCoordinator 互斥错误：
 * - waiting + jobs 未退完 → 409
 * - executing（已入 remove）→ 409「任务清理中、稍后再试」
 * route 映射 409。
 */
export class TaskCleanupInProgressError extends Error {
  constructor(message = "任务清理中、稍后再试") {
    super(message);
    this.name = "TaskCleanupInProgressError";
  }
}

/**
 * 恢复终态 task（merged / abandoned → developing）、让它能重新推进（V0.6.12）
 *
 * 误 abandon、或想把已终结的 task 重新捡起来继续时用。只翻 repoStatus、
 * runStatus 保持 idle（没有活 agent、用户后续点「推进」才起新 Run）。
 *
 * TerminalCleanupCoordinator：finalize / reopen 互斥，防止裸 remove 与 reopen 交叉。
 * - 原子占 `reopening` lifecycle——与 finalizing/deleting/stopping 互斥（begin 失败 → 409）
 * - executing cleanup：抛 TaskCleanupInProgressError（409）；remove 全程受 reservation 保护
 * - waiting + jobs 仍非零：抛 409（旧事务未退完）
 * - waiting + jobs 归零：invalidate 作废旧 cleanup + 立即解除 quarantine（让位语义保留）
 */
export const reopenTask = async (taskId: string): Promise<void> => {
  const task = await getTaskMeta(taskId);
  if (!task) throw new Error("task 不存在、无法恢复");
  if (task.repoStatus !== "merged" && task.repoStatus !== "abandoned") {
    throw new Error("只有已合入 / 已放弃的任务才能恢复");
  }
  // 原子占 reopening——DELETE 已占 deleting / finalize 在飞 → begin 失败 → 409
  const beganReopening = beginChatLifecycle(taskId, "reopening");
  if (!beganReopening) {
    const life = getChatLifecycle(taskId);
    throw new TaskCleanupInProgressError(
      life === "deleting"
        ? "任务正在删除、请稍后再试"
        : "任务清理中、稍后再试",
    );
  }
  try {
    // 终态 cleanup 与 reopen 互斥窗口
    if (hasTerminalCleanup(taskId)) {
      // executing 期间恒 409（含同步 remove 挂在 afterPathExists）
      if (getTerminalCleanupPhase(taskId) === "executing") {
        throw new TaskCleanupInProgressError();
      }
      if (hasResourceJobs(taskId)) {
        // ① 兜底：旧事务未退完，拒绝 reopen（避免与慢清理并发写同路径）
        throw new TaskCleanupInProgressError();
      }
      // invalidate 只取消 waiting；executing → busy → 409
      const inv = invalidateTerminalCleanupForReopen(taskId);
      if (inv === "busy") {
        throw new TaskCleanupInProgressError();
      }
      if (inv === "invalidated") {
        console.log(
          `[task-runner] reopenTask: 作废 waiting terminal cleanup、解除 quarantine task=${taskId}`,
        );
      }
    }
    const patched = await setTaskRepoStatus(taskId, "developing");
    if (patched) publish(taskId, { kind: "task", task: patched });
    // reopenTask 为用户直接操作，非 owner 语境
    await writeEventAndPublish(taskId, {
      kind: "info",
      text: "任务已恢复（→ 开发中）、可继续推进",
    });
  } finally {
    endChatLifecycle(taskId, "reopening");
  }
};
