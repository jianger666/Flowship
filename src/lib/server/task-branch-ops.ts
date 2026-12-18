/**
 * 工作区就绪、测试任务切分支与发送前分支守卫（从 task-runner.ts 拆分，纯搬家零逻辑变更）。
 */

import { promises as fs } from "node:fs";

import { upsertGitBranch } from "./task-fs";
import { getTaskWorkspaceDir } from "./task-fs-core";
import {
  ensureTaskWorktrees,
  isWorktreeTask,
  WorktreeLeaseLostError,
  type EnsureWorktreesOptions,
} from "./task-worktrees";
import {
  buildBranchDriftNotice,
  describeBranchDrift,
  detectBranchDrift,
  TaskBranchGuardError,
  type BranchDrift,
} from "./task-branch-guard";
import {
  prepareTestingTaskBranches,
  TestingBranchLeaseLostError,
} from "./testing-task-branches";
import { writeOwnedEventAndPublish } from "./task-stream";
import { TASK_OP_STALE_HTTP_MESSAGE } from "./task-run-queue";
import type { GitBranchInfo, Task } from "@/lib/types";

/** 测试任务切分支失败要把 git 明细写进事件流，toast 只留第一行。 */
export const runPrepareTestingTaskBranches = async (
  task: Task,
  lease: () => boolean,
  onLeaseLost?: () => void,
): Promise<GitBranchInfo[]> => {
  try {
    return await prepareTestingTaskBranches(task, lease);
  } catch (err) {
    if (err instanceof TestingBranchLeaseLostError) {
      onLeaseLost?.();
      throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
    }
    const text = err instanceof Error ? err.message : String(err);
    await writeOwnedEventAndPublish(task.id, lease, { kind: "error", text });
    throw err;
  }
};

/**
 * 确保任务工作区就绪：建 workspace 目录 +（若是 worktree 任务）备好 worktree。
 *
 * 导出原因：受限群答疑（`restricted-question.ts`）是独立通道、但同样要先备好 cwd，
 * 复用这一份、别再抄一遍 mkdir + ensureTaskWorktrees。
 */
export const ensureWorkspaceReady = async (
  task: Task,
  lease: () => boolean,
  opts?: EnsureWorktreesOptions,
): Promise<void> => {
  // workspace mkdir 前验 lease（与 worktree ensure 共用同一租约）
  if (!lease()) throw new WorktreeLeaseLostError();
  // chat 不建 workspace 目录（跟 createTask 口径一致）；当前 chat 不走本 runner、纯防御
  if (task.mode !== "chat") {
    await fs
      .mkdir(getTaskWorkspaceDir(task.id), { recursive: true })
      .catch((err) =>
        console.warn(`[task-runner] 建 workspace 目录失败（忽略）task=${task.id}`, err),
      );
  }
  if (!isWorktreeTask(task)) return;
  await ensureTaskWorktrees(task, lease, opts);
};

/** 切回失败的 git 明细只留第一行、限长（toast / 队列丢弃事件都是单行展示） */
const firstLineOf = (text: string, max = 240): string => {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const t = line.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

/**
 * 用户的话 / ask 答复 / 推进续接送进**存活会话**之前，确认仓库还在任务分支上。
 *
 * 为什么需要（用户反馈）：用户在 IDE 里把仓库切到 master、回 Flowship 让 AI 改代码，AI 直接在 master 上改了。
 * 起 agent 的路径（推进 / 唤醒 / resume）都会先 ensure 分支，但给活会话 send 一条消息不会——会话活着、cwd 没变，
 * 分支被切走了没人知道。见 task-branch-guard.ts 头注释。
 *
 * 三种仓的处置（口径定义见 {@link BranchGuardMode}）：
 * - worktree（隔离任务）/ testing（测试任务）：runner 硬切回（复用推进路径同一份实现、有未提交改动会拒绝），
 *   切完写一条 info 让用户看到发生了什么；切不回来 → 抛 {@link TaskBranchGuardError}、这条消息不送给 AI
 *   （宁可让用户先处理，也不带病让 AI 在错分支上改代码）
 * - in-place（原仓直跑）：不替用户切，返回一段提醒由调用方附在消息末尾（软约束）
 *
 * 只读探测失败 / 没有任何仓需要管 → 直接放行（热路径每仓一条 `git rev-parse`）。
 *
 * @param lease 失主（stop / 重发等）→ 抛 {@link WorktreeLeaseLostError}，调用方按「stale」让位
 * @returns 需要附在消息末尾的提醒；无漂移 / 已硬切回 → undefined
 */
export const guardTaskBranchForUserTurn = async (
  task: Task,
  lease: () => boolean,
): Promise<string | undefined> => {
  let drifts: BranchDrift[];
  try {
    drifts = await detectBranchDrift(task);
  } catch (err) {
    // 探测是纯只读的尽力护栏：探不出来不挡发送（推进 / 唤醒路径仍会硬校验）
    console.warn(`[task-runner] 分支漂移探测失败（放行）task=${task.id}`, err);
    return undefined;
  }
  if (drifts.length === 0) return undefined;
  if (!lease()) throw new WorktreeLeaseLostError();

  const hard = drifts.filter((d) => d.mode !== "in-place");
  const soft = drifts.filter((d) => d.mode === "in-place");

  if (hard.length > 0) {
    const summary = hard.map(describeBranchDrift).join("；");
    try {
      if (hard.some((d) => d.mode === "worktree")) {
        // 与推进 / resume 同一个入口：flowship 选择下会 hot checkout 回任务分支、失败抛带 git 原因的错
        await ensureTaskWorktrees(task, lease, { deferDepClone: true });
      }
      if (hard.some((d) => d.mode === "testing")) {
        const infos = await prepareTestingTaskBranches(task, lease);
        for (const info of infos) await upsertGitBranch(task.id, info, lease);
      }
      // 切完复核一次：ensure 里有「找不到分支就跳过」等宽松分支，不能让它悄悄变成没切却放行
      const remaining = (await detectBranchDrift(task)).filter(
        (d) => d.mode !== "in-place",
      );
      if (remaining.length > 0) {
        throw new Error(
          `切回后仍不在任务分支：${remaining.map(describeBranchDrift).join("；")}`,
        );
      }
    } catch (err) {
      if (
        err instanceof WorktreeLeaseLostError ||
        err instanceof TestingBranchLeaseLostError
      ) {
        throw new WorktreeLeaseLostError();
      }
      const reason = firstLineOf(err instanceof Error ? err.message : String(err));
      console.warn(
        `[task-runner] 发送前切回任务分支失败 task=${task.id}（${summary}）：${reason}`,
      );
      throw new TaskBranchGuardError(
        `发送前检测到仓库被切到了别的分支（${summary}），自动切回失败：${reason}。` +
          "为避免 AI 在错误的分支上改代码，这次内容没有送给 AI——请先把仓库切回任务分支（或处理未提交的改动），再重新发送。",
      );
    }
    await writeOwnedEventAndPublish(task.id, lease, {
      kind: "info",
      text: `检测到仓库被切到了别的分支（${summary}），已自动切回任务分支再继续`,
    }).catch(() => {});
  }

  if (soft.length === 0) return undefined;
  const notice = buildBranchDriftNotice(soft);
  if (!notice) return undefined;
  await writeOwnedEventAndPublish(task.id, lease, {
    kind: "info",
    text: `检测到仓库当前分支与任务分支不一致（${soft.map(describeBranchDrift).join("；")}），已提醒 AI 改代码前先切回任务分支`,
  }).catch(() => {});
  return notice;
};
