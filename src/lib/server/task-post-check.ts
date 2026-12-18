/**
 * Action 交卷收尾、群播报与 wk 推进门禁（从 task-runner.ts 拆分，纯搬家零逻辑变更）。
 */

import {
  getTaskMeta,
  patchActionAndRunStatusIfOpFresh,
} from "./task-fs";
import {
  releaseSideEffect,
  type ClaimHandle,
} from "./action-side-effects";
import { evaluateWkAdvanceGate, evaluateWkPostStage } from "./wk-gate";
import {
  getTaskOpGeneration,
  publish,
  runningChecks,
  runningTasks,
  writeOwnedEventAndPublish,
  type RunningCheck,
} from "./task-stream";
import { getChatLifecycle } from "./chat-gate";
import { failpoint } from "./failpoints";
import { broadcastActionCompletion } from "./feishu-bridge/group-broadcast";
import type { CustomActionDef, Task } from "@/lib/types";

/**
 * 需求群自动播报（第三批）：
 * 只在 action 收尾收口点里调（唯一的「action 完成」时刻）、复用同一份收尾租约：
 * 降级 info 事件走 `writeOwnedEventAndPublish` + `stillOwner`，租约没了就不写。
 * 整个调用**绝不抛**（broadcastActionCompletion 内部全包 + 自带超时），
 * 播报挂了不影响 action 已经完成的事实。
 */
export const broadcastActionToGroup = async (
  task: Task,
  actionId: string,
  stillOwner: () => boolean,
): Promise<void> => {
  const action = task.actions.find((a) => a.id === actionId);
  if (!action) return;
  await broadcastActionCompletion(task, action, {
    emitInfo: async (text) => {
      await writeOwnedEventAndPublish(task.id, stillOwner, {
        kind: "info",
        actionId,
        text,
      });
    },
  });
};

/**
 * action 交卷后的收尾（后台跑、不阻塞调用方）：wk 阶段门禁（仅团队 wk 系 action，其余静默）→ 落 awaiting_ack → 群播报。
 * （产物「必备段 / 基底 commit / MR 验真」等交付检查与红条已整套下线：产出能出来就是能出来，不再事后挑格式。）
 *
 * # 为什么后台跑（线上踩过）
 * 收尾若在 awaitingNotifier 里被 `submit_work` MCP 工具**同步 await**、工具就要阻塞到
 * 它跑完才返回、慢了会撞 Cursor SDK ~60s 工具超时 → agent 收到「超时」后困惑乱来。
 * 改成：notifier 立即返回、收尾在这里后台跑、跑完再切 awaiting_ack
 * （不再单独写「产出完成」里程碑事件——交卷后的固定收尾由平台在回合结束时补发）。
 *
 * # 去重 + 取消（消灭重复跑 + 状态交错）
 * 一个 task 同时只允许一个在跑的收尾（runningChecks）。新一轮交卷（如按反馈改完再 submit_work）会
 * abort 旧的、用最新代码重跑。停止 / 推进新 action 调 abortRunningCheck。跑完前判「自己是否仍是
 * 当前收尾 + action 是否仍在 running」——被顶替 / abort / action 已 cancelled → 丢弃结果、不写状态不发事件
 * （否则会出现「旧 action 的收尾跑完后在新 action 运行期间冒出『产出完成』事件」的交错、线上踩过）。
 *
 * 收尾独立租约——不再借用会在 consume finally 释放的 run opHandle。
 * 存活凭据三件：① runningChecks 仍是 self；② 启动时快照的 opGen 未变（stop/DELETE revoke）；
 * ③ lifecycle === null。落状态仍走条件事务（awaiting_ack；runStatus 见下：收尾旁白还在跑就保持 running）。
 */
export const runActionPostCheck = (
  taskId: string,
  actionId: string,
  artifactPath: string | undefined,
  /** 本轮 waitAndClaimPostCheck 拿到的唯一 handle；各出口只 release 本 handle */
  claimHandle: ClaimHandle,
): void => {
  // 顶替：同 task 已有在跑的 check（agent 反复 wait、或换了 action）→ abort 旧的、本轮用最新代码重跑
  const prev = runningChecks.get(taskId);
  prev?.controller.abort();
  // 顶替不同 action 时按旧 entry.claimHandle 精确 release；同 action 重交卷时
  // waitAndClaimPostCheck 已换 token 并摘掉旧 runningChecks，此处 prev 通常已空
  if (prev && prev.actionId !== actionId && prev.claimHandle) {
    releaseSideEffect(prev.claimHandle);
  }
  if (prev) {
    runningChecks.delete(taskId);
  }

  const controller = new AbortController();
  // ClaimHandle 挂 RunningCheck 同 global entry（不再 module-local companion Map）
  const self: RunningCheck = { actionId, controller, claimHandle };
  runningChecks.set(taskId, self);
  // 启动时快照 gen——resume/advance 会 abortRunningCheck；stop/DELETE 会 revoke bump gen
  const checkGen = getTaskOpGeneration(taskId);

  /**
   * 僵尸修复：每个失败/收尾出口都要摘掉自己（带身份校验）。
   * 真正摘掉自己时按本轮 claimHandle release（旧 claimId 删不掉新 token）。
   */
  const dropSelf = (): void => {
    if (runningChecks.get(taskId) !== self) return;
    runningChecks.delete(taskId);
    releaseSideEffect(claimHandle);
  };

  void (async () => {
    // check 句柄身份：被新一轮 check 顶替 / 被 abort（停止 / 推进）→ 不该写状态
    const stillCheckOwner = () =>
      !controller.signal.aborted && runningChecks.get(taskId) === self;
    // 三件凭据（不借 run opHandle）
    const stillOwner = () =>
      stillCheckOwner() &&
      getTaskOpGeneration(taskId) === checkGen &&
      getChatLifecycle(taskId) === null;

    try {
      const fresh = await getTaskMeta(taskId);
      const targetAction = fresh?.actions.find((a) => a.id === actionId);
      if (fresh && targetAction) {
        // wk 阶段门禁：只写事件流提示、不影响下面照常切 awaiting_ack；租约没了就不写
        await evaluateWkPostStage(fresh, targetAction, async (kind, text) => {
          await writeOwnedEventAndPublish(taskId, stillOwner, {
            kind,
            actionId,
            text,
          });
        });
      }
    } catch (err) {
      console.warn(
        `[task-runner] runActionPostCheck 异常 task=${taskId} action=${actionId}：`,
        err,
      );
    }

    // 被取消 / 顶替 / gen 变 / lifecycle → 丢弃结果；必须 dropSelf（旧实现此处漏摘 → 永久僵尸）
    // ⚠️ 成功路径仍挂到落完状态才摘——让落状态前的 await 能被 abortRunningCheck 接住。
    if (!stillOwner()) {
      console.log(
        `[task-runner] runActionPostCheck task=${taskId} action=${actionId} 结果作废（已 abort / 被顶替 / gen 变）`,
      );
      dropSelf();
      return;
    }

    // 再确认 action 仍在等 check（没被 stop 标 cancelled / 没被推进改状态）
    const after = await getTaskMeta(taskId);
    // getTask 这个 await 期间可能被停止 / 推进 abort（杀子进程 + 标 cancelled）→ 落状态前再查一次 owner
    if (!stillOwner()) {
      console.log(
        `[task-runner] runActionPostCheck task=${taskId} action=${actionId} 结果作废（落状态前被 abort / 顶替）`,
      );
      dropSelf();
      return;
    }
    const a0 = after?.actions.find((a) => a.id === actionId);
    if (!a0 || a0.status !== "running") {
      console.log(
        `[task-runner] runActionPostCheck task=${taskId} action=${actionId} 已非 running（${a0?.status ?? "缺失"}）、跳过落 awaiting_ack`,
      );
      dropSelf();
      return;
    }

    // 两段裸写合一前插 failpoint——矩阵在此注入 stop；
    // 随后条件事务锁内复查 owner，拒绝 cancelled→awaiting_ack / idle→awaiting_user。
    await failpoint("postcheck.betweenWrites");
    if (!stillOwner()) {
      console.log(
        `[task-runner] runActionPostCheck task=${taskId} action=${actionId} 结果作废（failpoint 后失主）`,
      );
      dropSelf();
      return;
    }
    // 收尾旁白还在跑（runningTasks 仍占着）→ runStatus 保持 running。
    // 系统通知跟 awaiting_user 走；交卷当下就切的话，点通知回来会发现还在说话。
    // consume 自然结束时若 action 已 awaiting_ack，会把 runStatus 补成 awaiting_user。
    const wrapUpStillGoing = runningTasks.has(taskId);
    const patched = await patchActionAndRunStatusIfOpFresh(
      taskId,
      actionId,
      "awaiting_ack",
      wrapUpStillGoing ? "running" : "awaiting_user",
      () => stillOwner(),
      { currentActionId: actionId, actionStatus: "running" },
    );
    if (patched) {
      publish(taskId, { kind: "task", task: patched });
      const a = patched.actions.find((x) => x.id === actionId);
      if (a) publish(taskId, { kind: "action", action: a });
      // 需求群自动播报（第三批）：这里是 action「完成」的唯一收口点，
      // 播报挂在收尾持有者（check 租约）路径里、不另开写路径。
      // broadcastActionCompletion 绝不抛、失败自行降级成一条 info 事件。
      await broadcastActionToGroup(patched, actionId, () => stillOwner());
    }
    // 全部落完、摘除自己；带身份校验：万一落状态期间被新一轮 wait 顶替、别误删后来者
    dropSelf();
  })().catch((err) => {
    // 兜底：落状态那段万一抛、别变成 unhandledRejection
    console.error(
      `[task-runner] runActionPostCheck 未捕获异常 task=${taskId} action=${actionId}：`,
      err,
    );
    dropSelf();
  });
};

/**
 * V0.8.18：取消某 task 正在后台跑的 action 收尾（停止 / 推进新 action 时调）。
 * abort 让收尾结果作废（不写 awaiting_ack、不发「产出完成」事件）。
 */
export const abortRunningCheck = (taskId: string): void => {
  const cur = runningChecks.get(taskId);
  if (!cur) return;
  cur.controller.abort();
  runningChecks.delete(taskId);
  // handle 与 check 同条目——跨 route/HMR 模块实例 abort 也能精确 release，防 claim 泄漏
  if (cur.claimHandle) releaseSideEffect(cur.claimHandle);
  console.log(
    `[task-runner] abortRunningCheck task=${taskId} action=${cur.actionId}`,
  );
};

/**
 * 推进前的 wk-harness 门禁（团队规范的 fallback preflight）。
 *
 * 判定 + 跑脚本 + 提示落事件流全在 `evaluateWkAdvanceGate`；这里只负责把
 * 带 lease 的事件 writer 递进去，并把 block 决策翻成异常——
 * 调用点在 appendAction 之前，抛出去 = 不 append、不启动 agent、路由 400。
 */
export const runWkAdvanceGate = async (
  task: Task,
  customDef: CustomActionDef | null,
  lease: () => boolean,
): Promise<void> => {
  const result = await evaluateWkAdvanceGate(task, customDef, async (kind, text) => {
    await writeOwnedEventAndPublish(task.id, lease, {
      kind,
      text,
      // 门禁的 info 全是「跳过了、去哪儿配」的行动指引——普通 info 会被事件流
      // 压成一行 truncate 灰字、用户根本注意不到；打上 notice 走可见形态
      ...(kind === "info" ? { meta: { notice: true } } : {}),
    });
  });
  if (result.decision === "block") throw new Error(result.message);
};
