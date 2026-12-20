/**
 * 「编辑已发送的消息」的回退那一半（Codex / Cursor IDE 式：替换这条及之后的对话、从这里重跑）。
 *
 * 流程：确认（只在会丢东西时问）→ 在跑先停 → 回退到这条消息之前（mode:"edit"；刚停下的 run 收尾可能还差一拍，
 * 409 短暂重试）→ 应用回退标记与新 task。回退成功返回 "ok"，由调用方（useReplyActions.editInPlace）随后把
 * 编辑后的内容作为新消息发出——被编辑的消息及之后的对话就这样被替换。
 *
 * 只有 chat 有：服务端 /rewind 路由只接 chat（task 没有文件检查点回退），所以 task 容器不给 editRewind、
 * 事件流里也就没有「原地编辑」。
 *
 * 这里只做编排：所有副作用（确认框 / 停止 / HTTP / 提示 / 睡眠 / 锁）都经 deps 注入，
 * 顺序与分支在 tests/edit-rewind-flow.test.ts 里直接验证——ChatView 只负责把真实依赖接上。
 */
import { editRewindConfirmCopy, planEditRewind, type EditRewindConfirmCopy } from "@/lib/edit-rewind";
import { REWIND_BUSY_NOTICE, rewindFailureToast } from "@/lib/rewind-failure";
import type { RewoundResult } from "@/lib/task-store";
import type { Task, TaskEvent } from "@/lib/types";

/** cancelled = 用户在确认框取消；failed = 已弹错误提示。两者都什么都没删，编辑态保持。 */
export type EditRewindOutcome = "ok" | "cancelled" | "failed";

/** 回退接口的返回（与 task-store.rewindChatToEvent 同形） */
export interface EditRewindHttpResult {
  task: Task | null;
  refreshRequired?: boolean;
  rewound?: RewoundResult;
  cleanupSkippedRepos?: string[];
}

/** runExclusiveRewind 的返回：ran=false 表示单飞锁被占、fn 没执行 */
export type ExclusiveRewindResult<T> = { ran: true; value: T } | { ran: false };

export interface EditRewindFlowDeps {
  /** 读最新 task（回调身份要稳定，调用方不该把 task 放进依赖） */
  getTask: () => Task;
  getTaskId: () => string;
  /** 主 run 是否在跑（task.runStatus 也会一并看） */
  isRunActive: () => boolean;
  /** 回退单飞锁（含普通「回退到这里」）已被占：先别确认、别停当前回复——回退成功后这条消息可能已经不在了 */
  lockHeld: () => boolean;
  /** 持单飞锁执行回退 HTTP（整段含 409 重试） */
  runExclusive: <T>(eventId: string, fn: () => Promise<T>) => Promise<ExclusiveRewindResult<T>>;
  confirm: (opts: EditRewindConfirmCopy & { destructive: true }) => Promise<boolean>;
  /** 停掉当前回复；返回 false = 没停成（已有提示），不能继续回退 */
  stopNow: () => Promise<boolean>;
  rewind: (
    taskId: string,
    eventId: string,
    opts: { mode: "edit"; expectedRestoreFiles?: boolean },
  ) => Promise<EditRewindHttpResult>;
  /** 这个错误是不是服务端 409（回退要求没有 run / 排队 / 启动中） */
  isConflict: (err: unknown) => boolean;
  sleep: (ms: number) => Promise<void>;
  /** 回退 HTTP 响应直给的标记：先于 task 快照应用 */
  onRewound: (rewound: RewoundResult) => void;
  onTaskUpdate: (task: Task) => void;
  notify: {
    info: (message: string) => void;
    error: (message: string) => void;
    success: (message: string) => void;
    warning?: (message: string) => void;
  };
}

/** 刚停下的 run 收尾最多还差一拍：409 之后最多重试 3 次，每次隔 400ms */
export const EDIT_REWIND_CONFLICT_RETRIES = 3;
export const EDIT_REWIND_CONFLICT_DELAY_MS = 400;

export const runEditRewind = async (
  ev: TaskEvent,
  deps: EditRewindFlowDeps,
): Promise<EditRewindOutcome> => {
  const { notify } = deps;
  // 别的回退还在进行：先别确认、别停当前回复（V7-05）
  if (deps.lockHeld()) {
    notify.info(REWIND_BUSY_NOTICE);
    return "failed";
  }
  const cur = deps.getTask();
  const plan = planEditRewind({
    events: cur.events,
    eventId: ev.id,
    runActive: deps.isRunActive() || cur.runStatus === "running",
  });
  if (!plan) {
    notify.error("找不到这条消息，无法编辑");
    return "failed";
  }
  if (plan.needsConfirm) {
    const ok = await deps.confirm({
      ...editRewindConfirmCopy(plan, {
        repoBound: cur.repoPaths.length > 0,
        hasNonGitRepos: (cur.nonGitRepoPaths?.length ?? 0) > 0,
      }),
      destructive: true,
    });
    if (!ok) return "cancelled";
  }
  // 确认之前不能先把当前回复停了
  if (plan.needsStop && !(await deps.stopNow())) return "failed";
  try {
    // 回退 HTTP（含 409 短重试）整段持单飞锁（V7-05）：期间别行的「回退到这里」被禁用、再起的回退直接被拒——
    // 编辑那一行自己的反馈是发送钮上的转圈，这里不再叠 toast
    const outcome = await deps.runExclusive(ev.id, async () => {
      let got: EditRewindHttpResult | null = null;
      for (let attempt = 0; got === null; attempt++) {
        try {
          got = await deps.rewind(
            deps.getTaskId(),
            ev.id,
            plan.restoresFiles
              ? { mode: "edit", expectedRestoreFiles: true }
              : { mode: "edit" },
          );
        } catch (err) {
          // 只有「刚停下 run」才会撞上收尾那一拍；没停过的 409 是真冲突，直接报
          const transient = plan.needsStop && deps.isConflict(err);
          if (!transient || attempt >= EDIT_REWIND_CONFLICT_RETRIES) throw err;
          await deps.sleep(EDIT_REWIND_CONFLICT_DELAY_MS);
        }
      }
      return got;
    });
    if (!outcome.ran) {
      // 确认 / 停止期间别处起了回退：编辑态保持、什么都没删
      notify.info(REWIND_BUSY_NOTICE);
      return "failed";
    }
    const result = outcome.value;
    // 响应体里的回退标记先于 task 快照应用
    if (result.rewound) deps.onRewound(result.rewound);
    const skippedCount = result.cleanupSkippedRepos?.length ?? 0;
    if (!result.task || result.refreshRequired) {
      if (skippedCount > 0) {
        (notify.warning ?? notify.info)(
          `已回退，但 ${skippedCount} 个仓库跳过新建文件清理，请刷新并核对工作区残留文件`,
        );
      } else {
        notify.success("已回退，请刷新查看最新状态");
      }
    } else {
      deps.onTaskUpdate(result.task);
      if (skippedCount > 0) {
        (notify.warning ?? notify.info)(
          `已回退，但 ${skippedCount} 个仓库跳过新建文件清理，请核对工作区残留文件`,
        );
      }
    }
    return "ok";
  } catch (err) {
    // 按服务端 409 的稳定 code 选提示（V7-06）；没有 code 的老响应退回原文
    notify.error(rewindFailureToast(err, "edit"));
    return "failed";
  }
};
