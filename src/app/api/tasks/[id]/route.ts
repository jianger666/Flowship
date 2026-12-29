/**
 * /api/tasks/[id]
 *
 *   GET    → 单任务详情（含 events + 各 action artifact）
 *   PATCH  → 元数据修改（pinned / disabledMcpServers / uiLayout / V0.6.6 建任务字段）
 *   DELETE → 删除任务（连带 data/tasks/<id>/ 整个文件夹）
 *
 * V0.6 改造：cancelChat → cancelTaskRun（task-runner）
 *
 * Next.js 15 的 dynamic route params 是 Promise、要 await
 */

import { promises as fs } from "node:fs";
import { NextResponse } from "next/server";
import {
  commitDeletionJournal,
  commitReadableTaskResponse,
  deleteTask,
  getTask,
  getTaskWithTailEvents,
  hasDurableDeleteDescriptor,
  probeDeleteTombstone,
  probeTaskDurablePresence,
  readDeletionJournal,
  recoverDeletedTaskArtifacts,
  removeDeletionJournal,
  rollbackDeletionJournalIfTaskDirRemains,
  setTaskPinArchive,
  setTaskDisabledMcpServers,
  setTaskModel,
  setTaskProvider,
  setTaskRepoPaths,
  setTaskUiLayout,
  taskVisibilityErrorResponse,
  updateTaskFields,
  TaskFieldUpdateError,
  appendEvent,
  writeDeleteTombstone,
  writeDeletionJournal,
} from "@/lib/server/task-fs";
import {
  MAX_EVENTS_TAIL,
  readMetaV06Evidence,
  taskDir,
} from "@/lib/server/task-fs-core";
import { failpoint } from "@/lib/server/failpoints";
import {
  abortRunningCheck,
  archiveTaskWithReport,
  cancelTaskRun,
  closeTaskSession,
  TaskCleanupInProgressError,
} from "@/lib/server/task-runner";
import {
  cancelRestrictedQuestions,
  hasResourceJobs,
  isTaskStarting,
  joinResourceJobs,
  markWorkspaceQuarantined,
  pendingStopRequests,
  publishTaskStreamEvent,
  revokeResourceJobs,
  revokeTaskOps,
  waitForRestrictedQuestionsToStop,
  waitForTaskToStop,
} from "@/lib/server/task-stream";
import {
  cancelChatRun,
  discardStashedBackgroundResultsForDeletedTask,
  waitForChatToStop,
} from "@/lib/server/chat-runner";
import { cleanupChatQueueState, failQueuedItems } from "@/lib/server/chat-queue";
import { forgetSubagentRunsForDeletedTask } from "@/lib/server/subagent-transcript";
import { forgetSchedulesForDeletedTask } from "@/lib/server/schedule-store";
import { clearCorrelatedEntries } from "@/lib/server/feishu-bridge/group-outbound-registry";
import { clearGroupQuestionQueue } from "@/lib/server/feishu-bridge/group-shared";
import { clearTalkQueue } from "@/lib/server/task-talk-queue";
import {
  beginChatLifecycle,
  cancelChatStart,
  clearChatGate,
  endChatLifecycle,
  isChatRewindInProgress,
} from "@/lib/server/chat-gate";
import { cleanupChatTaskState } from "@/lib/server/chat-pending";
import { closeBrowserSession } from "@/lib/server/browser/bridge";
import { cancelComputerTask } from "@/lib/server/computer/controller";
import { isValidReqId } from "@/lib/req-id";
import { firstNonLocalRepoPath } from "@/lib/unc-path";
import { isTailAnchorEvent } from "@/lib/tail-anchor";
import { WorktreeUnbindError } from "@/lib/server/task-worktrees";
import { clearActionSideEffects } from "@/lib/server/action-side-effects";
import {
  cleanupCheckpointRefsFromManifest,
  filterCheckpointRepoPaths,
  resolveCheckpointRefManifestForDelete,
  type CheckpointRefManifest,
} from "@/lib/server/chat-checkpoint";
import { isAntigravityProvider, isCursorProvider, type ModelSelection } from "@/lib/types";
import {
  isCustomProviderReady,
  migrateProviderSettings,
} from "@/lib/agent-provider";
import { readSettingsFile } from "@/lib/server/settings-fs";
import { describeDeleteFailure } from "@/lib/server/delete-failure";
import { newDeleteWorktreeReport, worktreeReportBody } from "@/lib/worktree-report";

/** DELETE 等 rewind 退出的轮询间隔 / 上限 */
const DELETE_REWIND_POLL_MS = 100;
const DELETE_REWIND_WAIT_MS = 30_000;
/** 等 Agent.create/send 飞行窗口退出（waitFor* 只等可见 record） */
const DELETE_STARTING_POLL_MS = 100;
const DELETE_STARTING_WAIT_MS = 8_000;

/**
 * 仅物理目录已消失且 refs 无 pending 时才删 journal。
 * EBUSY 降级 / refs 失败 → 留 journal 给 boot 重试。
 */
const removeDeletionJournalIfFullyDone = async (
  taskId: string,
  refsAllSucceeded: boolean,
): Promise<void> => {
  if (!refsAllSucceeded) return;
  // manifest 未确认 / journal 读未知 → 绝不删 journal
  const journal = await readDeletionJournal(taskId);
  if (journal.kind === "unknown") {
    console.error(
      `[DELETE /api/tasks/[id]] removeJournal: 读未知、保留 task=${taskId}`,
      journal.error,
    );
    return;
  }
  if (journal.kind === "present" && journal.value.manifestPending) return;
  try {
    await fs.access(taskDir(taskId));
    // 目录仍在（典型：Windows EBUSY 降级 tombstone）→ 保留 journal
  } catch {
    await removeDeletionJournal(taskId);
  }
};

/** 已提交删除事务 → 202 recoveryPending（鼓励前滚、禁止 4xx 诱使重试破坏） */
const recoveryPendingResponse = (extra: Record<string, unknown> = {}) =>
  NextResponse.json(
    { ok: true, recoveryPending: true, ...extra },
    { status: 202 },
  );

/**
 * 解析删除用 manifest。
 * 可信任务快照（入场读到的 meta.repoPaths）在 commit 前写入 journal——durable descriptor 核心。
 * 禁止用空 repoPaths 推断 confirmedEmpty——只信构建结果显式标志。
 */
const prepareDeleteManifest = async (
  taskId: string,
): Promise<CheckpointRefManifest> => {
  // meta 三态快照——unknown 不得折叠成「无仓」
  const metaRead = await readMetaV06Evidence(taskId);
  const snapshotRepoPaths =
    metaRead.kind === "valid"
      ? await filterCheckpointRepoPaths(
          metaRead.value.repoPaths,
          metaRead.value.nonGitRepoPaths,
        )
      : [];
  // 不传 fallback——有 meta 时先 rewind 构建；fallback 仅留给 journal 恢复（taskDir 已 rm）
  const resolved = await resolveCheckpointRefManifestForDelete(taskId);
  if (resolved.ok) {
    const repoPaths =
      resolved.manifest.repoPaths && resolved.manifest.repoPaths.length > 0
        ? resolved.manifest.repoPaths
        : snapshotRepoPaths;
    return {
      ...resolved.manifest,
      phase: "prepared",
      repoPaths,
      // 只传播构建侧 confirmedEmpty，禁止空数组推断
      ...(resolved.manifest.confirmedEmpty ? { confirmedEmpty: true } : {}),
    };
  }
  console.warn(
    `[DELETE /api/tasks/[id]] manifest 未确认 task=${taskId}: ${resolved.error}`,
  );
  return {
    deletedAt: Date.now(),
    checkpointRefs: [],
    phase: "prepared",
    manifestPending: true,
    // 仅 valid meta 快照可写入；unknown/absent = 空，禁止随后 rm 最后恢复源
    repoPaths: snapshotRepoPaths,
  };
};

interface Ctx {
  params: Promise<{ id: string }>;
}

export const GET = async (req: Request, { params }: Ctx) => {
  try {
    const { id } = await params;
    // v1.0.x 事件懒加载：?tail=N 只带最近 N 条（尾部反向读、不整文件 parse）。
    // 切了片就置 eventsTruncated、客户端据此开「上拉加载更早」；更早的走 GET events?before= 分页。
    const searchParams = new URL(req.url).searchParams;
    const tailRaw = searchParams.get("tail");
    const tailParsed = tailRaw ? Number.parseInt(tailRaw, 10) : NaN;
    if (Number.isFinite(tailParsed) && tailParsed > 0) {
      const tail = Math.min(tailParsed, MAX_EVENTS_TAIL);
      // ?anchor=1：窗口补到含最近一条 user_reply / action_start（300 条窗口一致性，D8-01/02/03）——
      // 首屏 / 回退后重拉用它，与 watch-task bootstrap 同一个判定，两边窗口一致、客户端「只追加」的合并才不乱序
      const task = await getTaskWithTailEvents(
        id,
        tail,
        searchParams.get("anchor") === "1" ? { anchor: isTailAnchorEvent } : undefined,
      );
      // helper 与 Response 之间可插入删除——failpoint + 提交点同步复查
      await failpoint("httpRead.afterHelper");
      if (!task) {
        // deleted→410 / unavailable→503 / 其余 404
        return taskVisibilityErrorResponse(id);
      }
      return commitReadableTaskResponse(id, () => ({ task }));
    }
    // 无 tail：真全量（诊断 / 旧客户端）
    const task = await getTask(id);
    await failpoint("httpRead.afterHelper");
    if (!task) {
      return taskVisibilityErrorResponse(id);
    }
    return commitReadableTaskResponse(id, () => ({ task }));
  } catch (err) {
    console.error("[GET /api/tasks/[id]] failed", err);
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
};

export const PATCH = async (req: Request, { params }: Ctx) => {
  try {
    const { id } = await params;
    const body = (await req.json()) as {
      pinned?: boolean;
      archived?: boolean;
      disabledMcpServers?: string[] | null;
      uiLayout?: { artifactPanelSize?: number } | null;
      // V0.6.24：chat 模式切模型（持久化 task.model、下一个 run 生效）
      model?: ModelSelection;
      // V0.8：chat 模式选工作目录（替换 task.repoPaths、下一个 run 生效）
      repoPaths?: string[];
      // V0.6.6：编辑任务字段（详情页编辑弹窗、可一次传多个）
      title?: string;
      feishuStoryUrl?: string | null;
      // wk 需求编号（手填、传 null / 空串 = 清空回退派生值）
      reqId?: string | null;
      repoFeatureBranches?: Record<string, string> | null;
      // 任务模式整份替换仓库 + 新仓的 per-repo 快照（前端从 settings 取好传来）
      addRepoBaseBranches?: Record<string, string>;
      addRepoTestBranches?: Record<string, string>;
      addRepoDevBranches?: Record<string, string>;
      addRepoBranchTemplates?: Record<string, string>;
    };

    // pinned / archived 同一次 PATCH 可一起传（2026-09-09：早返只生效第一个的坑已填；
    // 单锁单写，避免读-写-读-写中间的删任务竞态）。但它俩不和其它字段同发——
    // 混发会被静默吞（早返），这里直接 400，比丢数据强；调用方本就单用途单发。
    if (typeof body.pinned === "boolean" || typeof body.archived === "boolean") {
      const mixed = [
        "disabledMcpServers",
        "uiLayout",
        "model",
        "repoPaths",
        "title",
        "feishuStoryUrl",
        "reqId",
        "repoFeatureBranches",
        "addRepoBaseBranches",
        "addRepoTestBranches",
        "addRepoDevBranches",
        "addRepoBranchTemplates",
        "provider",
      ].some((k) => k in body);
      if (mixed) {
        return NextResponse.json(
          { error: "pinned / archived 请单独发，不和其它字段同一次 PATCH" },
          { status: 400 },
        );
      }
      // 归档走 archiveTaskWithReport：task 模式同步停机 + 清 worktree（分支保留、恢复后重建）；
      // 纯置顶沿用原子翻标记。archived + pinned 同发时先清后补 pin，非原子：
      // 中间隔一次 SSE/轮询，旧快照可能盖掉 pin，靠前端 markArchiving 窗口兜底（概率小、可接受）。
      if (typeof body.archived === "boolean") {
        let outcome: Awaited<ReturnType<typeof archiveTaskWithReport>>;
        try {
          outcome = await archiveTaskWithReport(id, body.archived);
        } catch (err) {
          // 要清隔离工作区的归档会占 finalizing lifecycle（R14 Q7a-03）：stop / DELETE / finalize / reopen 在飞 → 409、让用户稍后重试
          if (err instanceof TaskCleanupInProgressError) {
            return NextResponse.json({ error: err.message }, { status: 409 });
          }
          throw err;
        }
        if (!outcome)
          return NextResponse.json({ error: "not_found" }, { status: 404 });
        const archivedTask = outcome.task;
        // report = 服务端实际做了什么（清理 / 保留了哪些工作区、取消 / 恢复了几条定时）——客户端 toast 只认它
        if (typeof body.pinned === "boolean" && body.pinned !== archivedTask.pinned) {
          const pinnedTask = await setTaskPinArchive(id, { pinned: body.pinned });
          if (!pinnedTask)
            return NextResponse.json({ error: "not_found" }, { status: 404 });
          return NextResponse.json({ task: pinnedTask, report: outcome.report });
        }
        return NextResponse.json({ task: archivedTask, report: outcome.report });
      }
      const task = await setTaskPinArchive(id, {
        pinned: body.pinned,
      });
      if (!task)
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      return NextResponse.json({ task });
    }

    if ("disabledMcpServers" in body) {
      const value = body.disabledMcpServers;
      if (
        value !== null &&
        !(Array.isArray(value) && value.every((s) => typeof s === "string"))
      ) {
        return NextResponse.json(
          { error: "disabledMcpServers 必须是字符串数组或 null" },
          { status: 400 },
        );
      }
      const task = await setTaskDisabledMcpServers(
        id,
        value === null ? undefined : value,
      );
      if (!task)
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      return NextResponse.json({ task });
    }

    if ("uiLayout" in body) {
      const value = body.uiLayout;
      if (value === null) {
        await setTaskUiLayout(id, undefined);
        return NextResponse.json({ ok: true });
      }
      if (
        typeof value !== "object" ||
        (value.artifactPanelSize !== undefined &&
          typeof value.artifactPanelSize !== "number")
      ) {
        return NextResponse.json(
          { error: "uiLayout.artifactPanelSize 必须是数字或 undefined" },
          { status: 400 },
        );
      }
      await setTaskUiLayout(id, value);
      // 不返完整 task：高频拖动期间 round-trip 全量没必要、前端 state 已经是源头
      return NextResponse.json({ ok: true });
    }

    // V2a：chat/任务空闲可切，running/活步骤/终态则 409（后端 setTaskProvider 再判一次）。
    if ("provider" in body) {
      const p = body.provider;
      if (typeof p !== "string" || !p.trim() || p.length > 80) {
        return NextResponse.json(
          { error: "provider 必须是非空短字符串" },
          { status: 400 },
        );
      }
      const providerId = p.trim();
      if (!isCursorProvider(providerId) && !isAntigravityProvider(providerId)) {
        const settingsResult = await readSettingsFile();
        const migrated = migrateProviderSettings(
          settingsResult.status === "ok" ? settingsResult.settings : {},
        );
        const row = migrated.customProviders.find((x) => x.id === providerId);
        if (!row || !isCustomProviderReady(row)) {
          return NextResponse.json(
            { error: "provider 未配置或接口地址无效" },
            { status: 400 },
          );
        }
      }
      let model: { id: string; params?: Array<{ id: string; value: string }> } | undefined;
      if ("model" in body && body.model) {
        const m = body.model;
        if (
          typeof m !== "object" ||
          typeof m.id !== "string" ||
          !m.id.trim()
        ) {
          return NextResponse.json(
            { error: "model 必须是 { id: 非空字符串 }" },
            { status: 400 },
          );
        }
        model = m;
      }
      let task;
      try {
        task = await setTaskProvider(id, providerId, model);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("不能切换提供方")) {
          return NextResponse.json({ error: message }, { status: 409 });
        }
        throw err;
      }
      if (!task)
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      return NextResponse.json({ task });
    }

    // V0.6.24：chat 切模型——只认 { id: 非空字符串 }、params 可选；支持 expectedProvider 乐观校验防并发写错家
    if ("model" in body) {
      const m = body.model;
      if (
        !m ||
        typeof m !== "object" ||
        typeof m.id !== "string" ||
        !m.id.trim()
      ) {
        return NextResponse.json(
          { error: "model 必须是 { id: 非空字符串 }" },
          { status: 400 },
        );
      }
      let expectedProvider: string | undefined;
      if ("expectedProvider" in body && body.expectedProvider !== undefined) {
        if (typeof body.expectedProvider !== "string") {
          return NextResponse.json(
            { error: "expectedProvider 必须是字符串" },
            { status: 400 },
          );
        }
        expectedProvider = body.expectedProvider.trim() || undefined;
      }
      const task = await setTaskModel(id, m, expectedProvider);
      if (!task)
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      publishTaskStreamEvent(id, { kind: "task", task });
      return NextResponse.json({ task });
    }

    // 老客户端仍发 addRepoPaths（已删的追加语义）——明确 400，别落到「需要 pinned/…之一」
    if ("addRepoPaths" in body) {
      return NextResponse.json(
        { error: "已升级请刷新重试" },
        { status: 400 },
      );
    }

    // V0.8：chat 模式选工作目录——替换 repoPaths（必须字符串数组、空数组 = 不绑工作目录）
    // 任务模式走下面 updateTaskFields 整份替换（剪快照 / 拆 worktree），不能误打这条
    if ("repoPaths" in body) {
      const value = body.repoPaths;
      if (!Array.isArray(value) || !value.every((p) => typeof p === "string")) {
        return NextResponse.json(
          { error: "repoPaths 必须是字符串数组" },
          { status: 400 },
        );
      }
      // UNC / WSL / 非本机磁盘仓库：编辑入口与创建入口（POST /api/tasks）同口径拒收并写原因（Q4-01）。
      // chat 与 task 模式都经过这里（task 模式随后落入编辑字段分支），所以放在分叉之前
      const rejectedRepo = firstNonLocalRepoPath(value);
      if (rejectedRepo) {
        return NextResponse.json({ error: rejectedRepo.reason }, { status: 400 });
      }
      const current = await getTask(id);
      if (!current)
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      if (current.mode === "chat") {
        const task = await setTaskRepoPaths(id, value);
        if (!task)
          return NextResponse.json({ error: "not_found" }, { status: 404 });
        return NextResponse.json({ task });
      }
      // task 模式：不 return，落入编辑字段分支
    }

    // V0.6.6：编辑任务的建任务字段（title / feishuStoryUrl / repoFeatureBranches / repoPaths）
    const editKeys = [
      "title",
      "feishuStoryUrl",
      "reqId",
      "repoFeatureBranches",
      "repoPaths",
    ] as const;
    if (editKeys.some((k) => k in body)) {
      if ("title" in body && typeof body.title !== "string") {
        return NextResponse.json(
          { error: "title 必须是字符串" },
          { status: 400 },
        );
      }
      // 空串 = 清空（回退派生值）；非空必须是合法字面，早报错比默默丢弃好排查
      if ("reqId" in body && body.reqId != null) {
        if (typeof body.reqId !== "string") {
          return NextResponse.json(
            { error: "reqId 必须是字符串或 null" },
            { status: 400 },
          );
        }
        if (body.reqId.trim() && !isValidReqId(body.reqId)) {
          return NextResponse.json(
            { error: "需求编号只能用字母数字与 . _ -、且以字母数字开头" },
            { status: 400 },
          );
        }
      }
      // 日常/需求身份（有无飞书链接）创建时定死、编辑禁止有↔无；可改具体链接
      if ("feishuStoryUrl" in body) {
        const current = await getTask(id);
        if (!current)
          return NextResponse.json({ error: "not_found" }, { status: 404 });
        const oldHas = !!(current.feishuStoryUrl ?? "").trim();
        const newHas =
          body.feishuStoryUrl != null && !!String(body.feishuStoryUrl).trim();
        if (oldHas !== newHas) {
          return NextResponse.json(
            { error: "日常/需求身份创建后不可改、需要请新建任务" },
            { status: 400 },
          );
        }
      }
      try {
        const result = await updateTaskFields(id, {
          title: body.title,
          // 用户手动改名 → 清掉自动标题挂起，避免 SDK 结果事后覆盖用户起的名
          ...(typeof body.title === "string"
            ? { titleAutoPending: false }
            : {}),
          feishuStoryUrl: body.feishuStoryUrl,
          reqId: body.reqId,
          repoFeatureBranches: body.repoFeatureBranches,
          repoPaths: body.repoPaths,
          addRepoBaseBranches: body.addRepoBaseBranches,
          addRepoTestBranches: body.addRepoTestBranches,
          addRepoDevBranches: body.addRepoDevBranches,
          addRepoBranchTemplates: body.addRepoBranchTemplates,
        });
        if (!result)
          return NextResponse.json({ error: "not_found" }, { status: 404 });
        if (result.reposChanged) {
          // 锁外关内存会话（锁内写过 sessionAgentId=undefined；close 再清一次无害）
          closeTaskSession(id, undefined, { reap: false });
          if (result.unboundRepoPaths.length > 0) {
            const names = result.unboundRepoPaths.map(
              (p) => p.split(/[/\\]/).filter(Boolean).pop() ?? p,
            );
            await appendEvent(
              id,
              {
                kind: "info",
                text: `已解绑 ${names.join("、")}，隔离工作区已清理`,
              },
              undefined,
              (event) =>
                publishTaskStreamEvent(id, { kind: "event", event }),
            );
          }
        }
        return NextResponse.json({ task: result.task });
      } catch (err) {
        if (err instanceof TaskFieldUpdateError) {
          return NextResponse.json(
            { error: err.message },
            { status: err.httpStatus },
          );
        }
        if (err instanceof WorktreeUnbindError) {
          return NextResponse.json({ error: err.message }, { status: 500 });
        }
        // updateTaskFields 身份闸门抛错 → 透传文案给前端 toast
        if (
          err instanceof Error &&
          err.message.includes("日常/需求身份创建后不可改")
        ) {
          return NextResponse.json({ error: err.message }, { status: 400 });
        }
        throw err;
      }
    }

    return NextResponse.json(
      {
        error: "需要 pinned / archived / disabledMcpServers / uiLayout / 编辑字段 之一",
      },
      { status: 400 },
    );
  } catch (err) {
    if (err instanceof TaskFieldUpdateError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.httpStatus },
      );
    }
    if (err instanceof WorktreeUnbindError) {
      return NextResponse.json({ error: err.message }, { status: 500 });
    }
    console.error("[PATCH /api/tasks/[id]] failed", err);
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
};

export const DELETE = async (_req: Request, { params }: Ctx) => {
  const { id } = await params;

  // 任何 await 之前先占 deleting——收尾窗口内禁止新预约覆盖 cancelled lease。
  // 同 phase 重入（并发 DELETE）→ 409，勿 end 别人的 deleting。
  const beganDeleting = beginChatLifecycle(id, "deleting");
  if (!beganDeleting) {
    return NextResponse.json({ error: "任务正在删除" }, { status: 409 });
  }

  try {
    // 事务入场前三态检查——unknown 不得发布不可逆终态；双 absent 幂等不建 journal
    const priorJournal = await readDeletionJournal(id);
    const priorTomb = await probeDeleteTombstone(id);
    if (priorJournal.kind === "unknown" || priorTomb.kind === "unknown") {
      endChatLifecycle(id, "deleting");
      console.error(
        `[DELETE /api/tasks/[id]] 入场证据读未知、503 不进删除 task=${id}`,
        priorJournal.kind === "unknown"
          ? priorJournal.error
          : priorTomb.kind === "unknown"
            ? priorTomb.error
            : undefined,
      );
      return NextResponse.json(
        { error: "删除证据暂不可读、稍后重试" },
        { status: 503 },
      );
    }
    if (
      (priorJournal.kind === "present" &&
        priorJournal.value.phase === "committed") ||
      priorTomb.kind === "present"
    ) {
      // 已提交：只前滚，不重写 journal
      publishTaskStreamEvent(id, { kind: "task_deleted", taskId: id });
      clearChatGate(id);
      void recoverDeletedTaskArtifacts(id).catch((e) =>
        console.error(
          `[DELETE /api/tasks/[id]] 已提交重入 recovery 失败 task=${id}`,
          e,
        ),
      );
      return recoveryPendingResponse();
    }
    const taskPresence = await probeTaskDurablePresence(id);
    if (taskPresence === "unknown") {
      endChatLifecycle(id, "deleting");
      console.error(
        `[DELETE /api/tasks/[id]] 任务存在性未知、503 不进删除 task=${id}`,
      );
      return NextResponse.json(
        { error: "删除证据暂不可读、稍后重试" },
        { status: 503 },
      );
    }
    if (
      taskPresence === "absent" &&
      priorJournal.kind === "absent" &&
      priorTomb.kind === "absent"
    ) {
      // 从未存在 / 已完全收尾 → 幂等 200，不创建 immortal journal
      endChatLifecycle(id, "deleting");
      return NextResponse.json({ ok: true });
    }

    // V12：立刻 revoke——已入场的 advance/one-shot 在目录被删后不得继续 ensureWorkspace/create
    revokeTaskOps(id);
    // 等 rewind 事务退出后再 clearChatGate / 清 refs / 删目录，
    // 避免替仍在跑的 rewind「释放」门闩并与仓库恢复交叉。
    if (isChatRewindInProgress(id)) {
      const deadline = Date.now() + DELETE_REWIND_WAIT_MS;
      while (isChatRewindInProgress(id)) {
        if (Date.now() >= deadline) {
          // 出口 rewind 超时：释放 deleting，任务仍在
          endChatLifecycle(id, "deleting");
          return NextResponse.json(
            { error: "正在回退到检查点、请稍后再删" },
            { status: 409 },
          );
        }
        await new Promise<void>((r) => setTimeout(r, DELETE_REWIND_POLL_MS));
      }
    }

    // 先停 task agent + 清 pending、再删文件
    // 顺序很重要：删了文件 agent 还在跑会写不到 events.jsonl 报错
    // chat task 的 run 在 chat-runner 的 runningChats、cancelTaskRun 停不到、两个都试（同 stop route）
    if (!cancelTaskRun(id)) cancelChatRun(id);
    // 旁路的受限群答疑不在 runningTasks / runningChats 里（刻意解耦）——
    // 删任务要删目录，它必须一起叫停，否则会往被删掉的 cwd 里继续跑
    cancelRestrictedQuestions(id);
    // 群问答排队同理：条目带 boot.apiKey，任务没了必须清、不然永久躺内存（review 六轮-2）
    clearGroupQuestionQueue(id);
    clearTalkQueue(id);
    // 出问关联表同清：空壳也不留（review 十轮-1，和排队同一套路）
    clearCorrelatedEntries(id);
    // 删任务清队也走唯一终态 sink——已 202 的排队消息发 queue_failed（deleted）、
    // 前端按 itemId 清占位（原裸 clearChatQueue 会留幽灵 pending）
    failQueuedItems(id, { reason: "deleted" });
    // 撤销启动 lease（标 cancelled），占位后、runChatSession 注册前的窗口里
    // DELETE 到达时 owner 能感知并中止（勿只 release——旧请求无从发现）。
    cancelChatStart(id);
    cleanupChatTaskState(id);
    // 内置浏览器会话随任务删除而关（视图 / CDP / 缓冲）；best-effort、无桌面壳时无操作
    closeBrowserSession(id);
    // 电脑操作控制权与悬浮条同样随删除释放
    cancelComputerTask(id);
    // 清 action 屏障 Map——防 DELETE 后工具 wait 永久挂死泄漏
    clearActionSideEffects(id);
    // V0.8.18：连带杀掉可能还在后台跑的后置 check 子进程（删 task 后 check 跑完也无处落、防孤儿）
    abortRunningCheck(id);
    // cancel 只是发信号、run 的 finally 还会写 events.jsonl——不等它真退就 rm、
    // 迟到的写入会跟递归删除撞车（目录被删一半 + ENOTEMPTY）、表现为
    // 「第一次删失败、点进任务内容已被清空、再删一次才成功」。没活 run 时秒过。
    await waitForTaskToStop(id, 8000);
    await waitForChatToStop(id, 8000);
    // 旁路答疑同理（它不在上面两张表里）——不等它退出就 rm 会边写边删撞车
    await waitForRestrictedQuestionsToStop(id, 8000);
    // waitFor* 只等可见 record；Agent.create 飞行中无 record 会秒过——
    // 先 revokeResourceJobs，再 join starting + resourceJobs。
    // resourceJobs 超时 → quarantine，目录删除延迟到 job 归零（不再开闸硬删）。
    let resourceJoinTimedOut = false;
    if (isTaskStarting(id) || hasResourceJobs(id)) {
      revokeResourceJobs(id);
      const startingDeadline = Date.now() + DELETE_STARTING_WAIT_MS;
      while (isTaskStarting(id) && Date.now() < startingDeadline) {
        await new Promise<void>((r) => setTimeout(r, DELETE_STARTING_POLL_MS));
      }
      if (isTaskStarting(id)) {
        console.warn(
          `[DELETE /api/tasks/[id]] starting 等待超时 task=${id}、继续（resource 另判）`,
        );
      }
      if (hasResourceJobs(id)) {
        // 省略 timeoutMs → 与 finalize/stop 共用 getResourceJoinTimeoutMs / 测试 override
        const join = await joinResourceJobs(id, {
          pollMs: DELETE_STARTING_POLL_MS,
        });
        resourceJoinTimedOut = join === "timeout";
        if (resourceJoinTimedOut) {
          console.error(
            `[DELETE /api/tasks/[id]] resourceJobs join 超时 task=${id}、已 quarantine；目录删除延迟到 job 归零`,
          );
        }
      }
    }
    // 无飞行消费者时才清 pending——飞行中的启动链需要标记自裁
    if (!isTaskStarting(id)) {
      pendingStopRequests.delete(id);
    }
    // queue generation 只增不删——删任务时一并清，
    // 防长跑进程 Map 积键（须在 waitForChatToStop 之后、活跃 drain 已退出）
    cleanupChatQueueState(id);
    // 重连窗口里暂存的后台子代理结果（带 10 分钟时效计时器）同清：任务没了，到点那条「暂存超时」提示
    // 只会往已删掉的任务目录里写事件。静默清（不写「未送达」——没有人在看这条事件流了）
    discardStashedBackgroundResultsForDeletedTask(id);
    // 子代理过程记录的内存表同清：任务书 / 过程里可能有敏感内容，已删任务不该再被
    // `GET /subagent-runs` 读到（磁盘那份随任务目录删；延迟删除分支里目录还在，读盘侧另有可用性闸）
    forgetSubagentRunsForDeletedTask(id);
    // 定时：从调度索引摘掉（schedules.json 随任务目录删；摘了之后 tick 不会再碰这个任务，
    // 也不会有人把目录又建出来——store 落盘前会复查目录 / 删除标记）
    forgetSchedulesForDeletedTask(id);

    // quarantine 场景——先 prepared→tombstone→committed，再 HTTP 200；
    // deleting lifecycle 保持到后台物理删完；job 归零后再清 refs + deleteTask（refs 失败留 journal）。
    if (resourceJoinTimedOut || hasResourceJobs(id)) {
      if (!resourceJoinTimedOut) {
        // 防御：starting 超时窗口外 resource 又冒出来
        markWorkspaceQuarantined(id);
      }
      // 返回 200 之前必须先形成 durable committed logical delete
      await writeDeleteTombstone(id);
      // 逻辑删除已提交 → 通知既有 watcher 关流（非删除发起 tab 也停）
      publishTaskStreamEvent(id, { kind: "task_deleted", taskId: id });
      void (async () => {
        try {
          while (hasResourceJobs(id)) {
            await new Promise<void>((r) => setTimeout(r, 200));
          }
          // recover 内按 journal 清 refs；失败写回 refsPending、不假成功删 journal
          await recoverDeletedTaskArtifacts(id);
          clearChatGate(id);
        } catch (err) {
          endChatLifecycle(id, "deleting");
          console.error(
            `[DELETE /api/tasks/[id]] 延迟删除异常 task=${id}`,
            err,
          );
        }
      })();
      return NextResponse.json({ ok: true });
    }

    // deleting gate 必须持有到 deleteTask 成功之后——此前 clear 会开闸让
    // chat-reply 在 refs 清理 / 物理删除窗口内重新预约并起新 Agent。
    // 快速路径 prepared → committed（不可逆前）→ refs → rm；
    // committed 之后任何失败只前滚，不再回滚 journal。
    // durable descriptor（repoPaths / confirmedEmpty）须在 commit 前写入 journal
    const fastManifest = await prepareDeleteManifest(id);
    await writeDeletionJournal(id, { ...fastManifest, phase: "prepared" });
    // 进入不可逆 refs/rm 前原子推进 committed
    await commitDeletionJournal(id);
    const committedRead = await readDeletionJournal(id);
    // committed 后读未知 → 503、不 publish 不可逆终态（磁盘可能已 committed，读闸会 unavailable）
    if (committedRead.kind === "unknown") {
      console.error(
        `[DELETE /api/tasks/[id]] committed 后 journal 读未知 task=${id}`,
        committedRead.error,
      );
      endChatLifecycle(id, "deleting");
      return NextResponse.json(
        { error: "删除证据暂不可读、稍后重试" },
        { status: 503 },
      );
    }
    const committedJournal =
      committedRead.kind === "present" ? committedRead.value : null;
    let refsAllSucceeded = true;
    // manifestPending → 不按零 ref 清扫；无完整描述则不 rm taskDir
    if (committedJournal?.manifestPending) {
      refsAllSucceeded = false;
      console.warn(
        `[DELETE /api/tasks/[id]] manifestPending、跳过零 ref 清扫 task=${id}`,
      );
      if (!hasDurableDeleteDescriptor(committedJournal)) {
        // 恢复描述不完整——保留 meta/rewind 作恢复源，journal 停 committed+manifestPending
        console.error(
          `[DELETE /api/tasks/[id]] manifestPending 无完整 repoPaths、不 rm taskDir task=${id}`,
        );
        publishTaskStreamEvent(id, { kind: "task_deleted", taskId: id });
        clearChatGate(id);
        return recoveryPendingResponse();
      }
    } else if (committedJournal) {
      const refResult = await cleanupCheckpointRefsFromManifest(
        id,
        committedJournal,
      );
      refsAllSucceeded = refResult.allSucceeded;
      if (!refResult.allSucceeded) {
        // 失败项写回 journal，taskDir 仍可删
        await writeDeletionJournal(id, {
          ...committedJournal,
          phase: "committed",
          refsPending: refResult.pending,
        });
        console.warn(
          `[DELETE /api/tasks/[id]] cleanupCheckpointRefs 部分失败 task=${id} pending=${refResult.pending.length}`,
        );
      }
    }
    // worktree 清理的实际结果（快照失败而保留的目录 / 落了的快照）随响应带回，前端据此 toast
    //（任务删了事件无处可写，不带回的话用户不知道目录其实还留着；第三轮 review F1-03）
    const wtReport = newDeleteWorktreeReport();
    const ok = await deleteTask(id, wtReport);
    if (!ok) {
      // 已 committed → 前滚；unknown → 503 不 publish
      const still = await readDeletionJournal(id);
      if (still.kind === "unknown") {
        endChatLifecycle(id, "deleting");
        return NextResponse.json(
          { error: "删除证据暂不可读、稍后重试" },
          { status: 503 },
        );
      }
      if (still.kind === "present" && still.value.phase === "committed") {
        publishTaskStreamEvent(id, { kind: "task_deleted", taskId: id });
        clearChatGate(id);
        void recoverDeletedTaskArtifacts(id).catch((e) =>
          console.error(
            `[DELETE /api/tasks/[id]] recovery 后台失败 task=${id}`,
            e,
          ),
        );
        return recoveryPendingResponse();
      }
      await rollbackDeletionJournalIfTaskDirRemains(id);
      endChatLifecycle(id, "deleting");
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    await removeDeletionJournalIfFullyDone(id, refsAllSucceeded);
    // 物理删成功 → 通知既有 watcher
    publishTaskStreamEvent(id, { kind: "task_deleted", taskId: id });
    // 出口 success：物理删完才清全部门闩（含 deleting / cancelled lease / rewind 键）
    clearChatGate(id);
    // 故意不 clear generation——保留 tombstone 防 ABA（无键默认 0 会让旧 snap 复活）；
    // task id 不复用，Map 留 string+number 可忽略
    // manifest / refs 未收尾 → 对外 accepted + recoveryPending
    const afterRead = await readDeletionJournal(id);
    if (afterRead.kind === "unknown") {
      return recoveryPendingResponse(worktreeReportBody(wtReport));
    }
    if (
      !refsAllSucceeded ||
      (afterRead.kind === "present" && afterRead.value.manifestPending)
    ) {
      return recoveryPendingResponse(worktreeReportBody(wtReport));
    }
    return NextResponse.json({ ok: true, ...worktreeReportBody(wtReport) });
  } catch (err) {
    // committed / tombstone → 前滚 + publish；unknown → 503 不 publish
    const journal = await readDeletionJournal(id);
    const tomb = await probeDeleteTombstone(id);
    if (journal.kind === "unknown" || tomb.kind === "unknown") {
      endChatLifecycle(id, "deleting");
      console.error(
        "[DELETE /api/tasks/[id]] 证据读未知、503 不发布 task_deleted",
        err,
        journal.kind === "unknown"
          ? journal.error
          : tomb.kind === "unknown"
            ? tomb.error
            : undefined,
      );
      return NextResponse.json(
        { error: "删除证据暂不可读、稍后重试" },
        { status: 503 },
      );
    }
    if (
      (journal.kind === "present" && journal.value.phase === "committed") ||
      tomb.kind === "present"
    ) {
      endChatLifecycle(id, "deleting");
      publishTaskStreamEvent(id, { kind: "task_deleted", taskId: id });
      clearChatGate(id);
      void recoverDeletedTaskArtifacts(id).catch((e) =>
        console.error(
          `[DELETE /api/tasks/[id]] catch 后 recovery 失败 task=${id}`,
          e,
        ),
      );
      console.error(
        "[DELETE /api/tasks/[id]] committed 后异常、前滚 recoveryPending",
        err,
      );
      return recoveryPendingResponse();
    }
    // 仅 prepared / 无证据：回滚未向用户确认的删除意图
    await rollbackDeletionJournalIfTaskDirRemains(id);
    // 出口异常：必须释放 deleting，否则任务永远卡在 deleting → 后续请求全 409
    endChatLifecycle(id, "deleting");
    console.error("[DELETE /api/tasks/[id]] failed", err);
    // 这里的异常都是服务端内部失败（IO / 权限 / 内部状态），不是请求有问题——
    // 报 400 bad_request 既错了语义，又让用户只看到一句不透明的 HTTP 400（第三轮 review D4b-04）。
    // 此时 prepared journal 已回滚、deleting 门闩已释放：任务没被删，重试可以成功。
    return NextResponse.json(
      { error: describeDeleteFailure(err), code: "delete_failed" },
      { status: 500 },
    );
  }
};
