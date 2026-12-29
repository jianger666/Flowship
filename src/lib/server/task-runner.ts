/**
 * Task runner（V0.6 重构、仅服务 task.mode === "task" 的 task）
 *
 * # 整体模型（详见 docs/V0.6-REFACTOR.md）
 *
 * - **task 容器 + action 历史**：task = 需求生命周期容器、action = 单次动作
 *   （plan / build / review / ship / dev）、用户自由触发
 * - **单 SDK Run 永生**：整个 task 共用一个 Agent + Run、task 终态前不退
 * - **每次推进** = 后端 `appendAction` + 向 agent 发 `[NEXT_ACTION ...]` 指令
 * - **用户输入条消息** = `agent.send([USER_MESSAGE]…)`（V0.13.x 统一语义）
 * - **终态** = wait-ack write `[TASK_DONE]` / `[TASK_ABANDONED]` / `[CANCELLED]`
 *
 * # V0.6.0.1：chat 模式剥离
 *
 * 自由对话（task.mode === "chat"）走独立 chat-runner.ts、不复用本模块。
 * 本模块仅处理 task.mode === "task" 的 feature task。
 *
 * # V0.9.x 拆分（代码健康度重构、纯搬家零逻辑变更）
 *
 * 本文件只留「编排」：advance / restart / ack / archive + internalStartAgent。
 * 其余切面拆到同目录模块（依赖方向单向、无环）：
 *   - task-stream.ts：流事件协议 + publish/subscribe + 进程全局状态 + writeEventAndPublish
 *   - task-prompts.ts：super-prompt 拼装 + [NEXT_ACTION] directive 构造（纯函数）
 *   - action-gates.ts：action 准入门槛 + ship 预检 + build 分支规划（纯函数）
 *   - sdk-message-handler.ts：SDKMessage → 事件流翻译器
 *   - task-run-queue.ts：per-task send / advance 串行队列 + TASK_OP_STALE_HTTP_MESSAGE
 *   - task-post-check.ts：action 交卷收尾、群播报与 wk 推进门禁
 *   - task-branch-ops.ts：工作区就绪、测试任务切分支与发送前分支守卫
 *   - task-lifecycle-helpers.ts：终态资源收口、定时取消通知与 reopenTask
 */

import { createLogger } from "./logger";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  Agent,
  resolveProviderIdForCreate,
  resolveProviderIdFromDisk,
} from "./agent-backend";
import {
  getSubagentDisplayLookup,
  getSubagentParentModel,
} from "./subagent-parent-model";
import type { McpServerConfig, ModelSelection } from "@cursor/sdk";
import { withoutHiddenModelSelection } from "@/lib/model-params";
import { modelEquals } from "./route-helpers";

import { dataRoot, stripBom } from "./data-root";

import {
  appendAction,
  finalizeStaleAndIdleLocked,
  getTaskMeta,
  isCurrentRunningAction,
  patchAction,
  patchActionIfOwner,
  readTaskRepoStatusFresh,
  refreshRepoBranches,
  clearTaskSessionAgentIdIf,
  setFeishuTesterUserKeys,
  upsertChatMR,
  upsertGitBranch,
  upsertMRWithActionSideEffect,
  setTaskRunStatus,
  setTaskAwaitingIfIdle,
  setTaskRunStatusIfRunOwner,
  patchActionAndRunStatusIfOpFresh,
} from "./task-fs";
import {
  releaseSideEffect,
  tryClaimSideEffect,
  waitAndClaimPostCheck,
} from "./action-side-effects";
import { getActionsDir, getEventsLogPath } from "./task-fs-core";
import {
  buildRunNotFinishedError,
  isRetryableRunError,
  summarizeRunFailure,
} from "./sdk-error";
import { RECONNECT_TOTAL_MAX, createReconnectBudget } from "./reconnect-budget";
import { createRunPerfTracker } from "./run-perf";
import { notePrep } from "./run-prep-notes";
import {
  composeOnDelta,
  createSdkSummaryDeltaPublisher,
  createShellOutputDeltaPublisher,
} from "./shell-output-bridge";
import {
  buildAgentMessage,
  CALLER_MISMATCH_ERROR,
  cancelPending,
  cancelPendingIf,
  clearAskTakenMark,
  clearOneShotCallerTokenIf,
  getPendingAsk,
  setChatAwaitingNotifier,
  setChatTaskActionHandler,
  unsetChatAwaitingNotifierIf,
  unsetChatTaskActionHandlerIf,
  type AwaitingNotifier,
  type ChatTaskActionHandler,
} from "./chat-pending";
import { oneShotSystemToolNames } from "./one-shot-tools";
import {
  discardOneShotMemory,
  getOneShotMemoryEpoch,
  invalidateOneShotMemory,
  oneShotMemoryMatches,
  oneShotModelKey,
  peekOneShotMemory,
  rememberOneShotMemory,
  type OneShotMemory,
} from "./oneshot-session-memory";
import { createMR, getMRMergeStatus, closeOpenMR } from "./gitlab-client";
import {
  deriveHostFromRepo,
  shouldUpdateExistingMrOnReuse,
  validateOneShotTaskSubmitMr,
  validateSubmitMr,
} from "./submit-mr-guard";
import { cleanupFeHooksJson } from "./cleanup-fe-hooks";
import { shouldDisposeAfterAction } from "./mem-governance";
import { assertNoUpdatePendingRestart } from "./update-pending";
import { reapTaskOrphans } from "./kill-orphans";
import { syncCompanyEnvFileFromSettings } from "./company-env-fs";
import {
  stopPreviewsForTask,
} from "./preview-manager";
import {
  buildDepPrepareHint,
  cloneMissingTaskDepDirs,
  ensureTaskWorktrees,
  formatWorktreeCleanupNotes,
  getTaskCwd,
  getTaskWorkRepoPaths,
  isLightweightDailyTask,
  isWorktreeTask,
  removeTaskWorktrees,
  resolveOriginalRepoPath,
  WorktreeLeaseLostError,
  type DepPrepareEntry,
  type EnsureWorktreesOptions,
} from "./task-worktrees";

import { summarizeDepDirs } from "./worktree-deps";
import { repoTail, sameRepoPathList } from "@/lib/path-utils";
import {
  ADVANCE_STALE_MESSAGE,
  isAdvanceExpectationStale,
} from "./advance-expectation";
import { resetAutoAdvanceSteps } from "./advance-chain";
import {
  SDK_CREATE_RESUME_TIMEOUT_MS,
  SDK_SEND_TIMEOUT_MS,
  withSdkDeadline,
} from "./sdk-deadline";
import { CANCEL_WAIT_GRACE_MS, createCancelEscape } from "./run-wait";
import type { SteerableRun } from "./steer-race";
import { loadSkillsForTask, renderSkillsForPrompt, type SkillEntry } from "./skills-loader";
import {
  readAppRulesForPrompt,
  resolveTaskMcpServers,
} from "./cursor-config";
import { resolveEffectiveGitHost } from "./gitlab-host";
import {
  syncGitTokenEnv,
  syncGitTokenEnvFromSettingsResult,
} from "./git-token-env";
import { readSettingsFile, type SettingsReadResult } from "./settings-fs";
import {
  assertTrustedGitHost,
  pinTrustedGitHostIfAbsent,
  resolveGitHostForPrompt,
} from "./trusted-git-host";
import { enrichMcpServersWithOAuth } from "./mcp-oauth";

import {
  isTestingRequirementTask,
  testingTaskConfiguredBranchRepoPaths,
} from "@/lib/testing-task";
import { filterHealthyMcp, invalidateMcpProbeCache } from "./mcp-probe";
import { getCustomAction } from "./custom-action-fs";
import { wkCommandForAction } from "@/lib/wk-command";
import { resolveFlowLock } from "@/lib/flow-mutex";
import { planResumeModel, resolveSessionModel } from "@/lib/task-model";
import { resolveWkWorktreeBranchInfos } from "./wk-source-branch";
import { setTaskSessionAgentId } from "./task-fs";
import {
  isPerfRotationDue,
  registerMidRunRotationTrigger,
  rotationUsageOf,
  SESSION_ROTATION_INFO_TEXT,
  shouldRotateSession,
  unregisterMidRunRotationTrigger,
} from "./session-rotate";
import { appendTimingLog } from "./timing-log";
import { assertHeapOk, HeapPressureError, heapPressure } from "./sdk-store-gc";
import {
  agentSessions,
  allocTaskRunInstanceId,
  beginTaskStarting,
  cancelRestrictedQuestions,
  claimTaskOp,
  endTaskStarting,
  forceClearStaleRunnerState,
  forkPendingTasks,
  getTaskOpGeneration,
  isTaskOpCurrent,
  isTaskStarting,
  pendingStopRequests,
  publish,
  publishIfCurrent,
  releaseTaskOpIf,
  revokeTaskOps,
  runningChecks,
  runningTasks,
  snapshotTaskOp,
  waitForRestrictedQuestionsToStop,
  waitForTaskToStop,
  writeEventAndPublish,
  writeOwnedEventAndPublish,
  truncate,
  stringifyMeta,
  type AgentSessionRecord,
  type TaskOpHandle,
} from "./task-stream";
import {
  beginNonOwnerTurn,
  clearNonOwnerTurn,
  endMidRunForeignContent,
  endNonOwnerTurn,
  isGroupNonOwnerTurnActive,
  isNonOwnerTurnActive,
  type NonOwnerTurnScope,
} from "./non-owner-turn-guard";
import { buildScheduleInfoMeta, SCHEDULE_ONE_SHOT_BOUNDARY_LINES } from "@/lib/schedule";
import { findOwnerNote } from "@/lib/owner-note";
import { buildMrNoticeEvent } from "@/lib/task-event-text";
import { restoreArchiveCancelledSchedulesDetailed } from "./schedule-store";
import {
  collectWorktreeRemoval,
  emptyArchiveReport,
  newDeleteWorktreeReport,
  restoreScheduleParts,
  type ArchiveReport,
} from "@/lib/worktree-report";
import {
  beginChatLifecycle,
  endChatLifecycle,
  getChatLifecycle,
} from "./chat-gate";
import { failpoint } from "./failpoints";
import { finalizeOpenToolCalls } from "./finalize-open-tools";
import { clearCorrelatedEntries } from "./feishu-bridge/group-outbound-registry";
import { clearGroupQuestionQueue } from "./feishu-bridge/group-shared";
import { clearTalkQueue } from "./task-talk-queue";
import {
  CURSOR_ACCOUNT_RULES_NOTE,
  annotateSkillsWithActions,
  buildGitlabAccessDirective,
  buildLarkCliAuthMissingRule,
  buildNextActionBody,
  buildResumeActionInstruction,
  buildSuperPromptWithBudget,
  buildTaskUpdateHint,
  captureTaskFieldsSnapshot,
  findProjectRulesFile,
  formatProjectRulesSection,
  loadActionPrompt,
  renderCustomActionRosterLine,
  renderReadonlyRepoDirective,
  renderScriptRepoDirective,
  selectProjectRulesFiles,
  type ResumeActionWakeReason,
} from "./task-prompts";
import type { MemoryTrigger } from "./memory/contracts";
import {
  preMarkTurnMemoryDelivered,
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  resolveEffectiveMemorySection,
  resolveMemoryTriggerFromOptions,
  settleTurnMemory,
  type PreparedTurnMemory,
} from "./memory/turn-bridge";

export interface TaskMemoryHandoff {
  originalText: string;
  eventId?: string;
  trigger: MemoryTrigger;
  excludeThisTurn?: boolean;
  skipExplicitCommand?: boolean;
  inheritedExplicitCommandNote?: string;
  noMemoryThisTurn?: boolean;
}

export interface OneShotMemoryHandoff {
  prepared: PreparedTurnMemory | null;
  allowMemory: boolean;
  explicitCommandNote?: string;
}
import {
  BROWSER_SAFETY_SECTION,
  COMPUTER_USE_SAFETY_SECTION,
  buildCompanyEnvSafetyFallback,
  buildGitlabSafetyFallback,
  normalizeGitlabAccessState,
  shortStableHash,
  type BackendContextKind,
} from "./prompts/context-blocks";
import { formatRepoSectionForPrompt } from "@/lib/path-utils";
import { isBrowserBridgeAvailable } from "./browser/bridge";
import { browserPromptSection } from "./browser/prompt";
import { getComputerUseEnabledSync } from "./computer/settings";
import { mediaDisplayPromptSection } from "./media-display-prompt";
import {
  contextDocsSignature,
  formatDeliveredContextDocsSig,
  matchesDeliveredContextDocsSig,
} from "@/lib/context-docs-signature";
import { renderContextDocsSection } from "./context-docs-prompt";
import {
  applyPromptBudget,
  PROMPT_BUDGET_BYTES,
  promptBytesOf,
  type PromptSection,
} from "./prompt-budget";
import { LARK_CLI_GROUP_SCOPE_QRCODE_BULLET } from "./prompts/lark-cli-rules";
import {
  RECONNECT_BACKOFF_MS,
  RECONNECT_MAX,
  registerCloseTaskSessionHandler,
  sleepWithCancel,
} from "./runner-shared";
import { resolveUserIdentityForPrompt } from "./meegle-cli";
import {
  checkActionPrerequisites,
  planBranchesForBuild,
} from "./action-gates";
import {
  flushAssistantSegment,
  flushThinkingBuffer,
  handleSdkMessage,
  maybeEmitSubmitFixedText,
  type AssistantBufferCtx,
} from "./sdk-message-handler";
import {
  TASK_OP_STALE_HTTP_MESSAGE,
  runAdvanceExclusive,
  runWithTaskSendSerial,
} from "./task-run-queue";
import {
  abortRunningCheck,
  runActionPostCheck,
  runWkAdvanceGate,
} from "./task-post-check";
import {
  ensureWorkspaceReady,
  guardTaskBranchForUserTurn,
  runPrepareTestingTaskBranches,
} from "./task-branch-ops";
import {
  TaskCleanupInProgressError,
  cancelSchedulesWithNotice,
  joinTerminalOpResources,
  reopenTask,
} from "./task-lifecycle-helpers";

export {
  TASK_OP_STALE_HTTP_MESSAGE,
  TaskCleanupInProgressError,
  abortRunningCheck,
  ensureWorkspaceReady,
  guardTaskBranchForUserTurn,
  reopenTask,
  runWithTaskSendSerial,
};
import type {
  ActionRecord,
  ActionType,
  DevPushMode,
  Task,
} from "@/lib/types";
import {
  ACTION_FRESH_AGENT_DEFAULT,
  defaultModelForProvider,
  isAntigravityProvider,
  isCursorProvider,
  MCP_HEALTH_LABEL,
} from "@/lib/types";
import {
  findCustomProvider,
  isApiKeyFieldPresent,
  isPendingAntigravityAgentId,
  isSameProvider,
  migrateProviderSettings,
  resolveTaskProvider,
  sessionMatchesProvider,
} from "@/lib/agent-provider";
import {
  actionDisplayLabel,
  mrTargetBranchOf,
} from "@/lib/task-display";
import { buildSkillDirective } from "@/lib/protocol-signals";
import { TASK_RESUME_HINT, resumeHintFor } from "@/lib/stop-copy";
import { supersedePendingAsks } from "./ask-supersede";
import { closeBrowserSession } from "./browser/bridge";
import {
  beginComputerUserTurn,
  cancelComputerTask,
  releaseComputerTurn,
} from "./computer/controller";

const log = createLogger("task-runner");

/**
 * V1：在途请求是否已因 stop/DELETE/finalize 作废。
 * gen 不匹配 = 取消方已 revoke（即使 lifecycle 已释放）；lifecycle 非空 = 取消进行中。
 * export 供单测钉扎 ABA / deferred 时序。路由准入仍用 gen 快照比对。
 */
export const isTaskOpStale = (taskId: string, opGen: number): boolean =>
  getTaskOpGeneration(taskId) !== opGen || getChatLifecycle(taskId) !== null;

/**
 * V12 唯一 owner 判定入口：op 仍是当前 + lifecycle 无 stop/DELETE 在飞。
 * 全文件所有共享状态写门控只允许经由它（可加盘上结构条件、不可再加别的维度子集）。
 */
const isOpOwner = (h: TaskOpHandle): boolean =>
  isTaskOpCurrent(h) && getChatLifecycle(h.taskId) === null;

/**
 * 对齐 chat-runner 的 SendChatMessageResult——调用方必须区分
 * 「本请求已被 stop 作废」与「无会话 / send 失败」，不得把 stale 当 false 去 fallback。
 */
export type SendTaskSessionResult =
  | "sent"
  | "stale"
  | "no_session"
  | "send_failed";

// TASK_OP_STALE_HTTP_MESSAGE / runPrepareTestingTaskBranches 已拆至 task-run-queue.ts & task-branch-ops.ts

/**
 * advance / resume 在关键 await 后复查——stale 方**只抛错让位**，不再补偿写
 * cancelled/idle（旧补偿会误伤 stop 后同 actionId 的后继 B）。
 * 终态收尾由 stop/revoke owner 在锁内重读负责。
 */
const abortIfTaskOpStale = async (
  taskId: string,
  opGen: number,
): Promise<void> => {
  if (!isTaskOpStale(taskId, opGen)) return;
  const life = getChatLifecycle(taskId);
  if (life === "deleting") throw new Error("任务正在删除");
  if (life === "stopping") throw new Error("正在停止、请稍后再试");
  if (life === "finalizing") throw new Error("任务正在终结、请稍后再试");
  throw new Error("任务已被停止/删除、本次推进中止");
};

/**
 * 终态 repoStatus 拒推进——用盘上 fresh 值，
 * 不吃 hydrate 前陈旧 developing 快照（action-gates 无此闸、core 入口硬拦）。
 */
const assertTaskNotTerminalForAdvance = async (taskId: string): Promise<void> => {
  const repoStatus = await readTaskRepoStatusFresh(taskId);
  if (repoStatus === "merged") {
    throw new Error("任务已合入、不能再推进");
  }
  if (repoStatus === "abandoned") {
    throw new Error("任务已放弃、不能再推进");
  }
};

/**
 * 启动意图上下文——inner 在 claim / append 后回填，导出入口的 catch 据此收尾。
 * claim 之后、internalStartAgent handoff 之前的任何 await 抛错（appendAction / baseline /
 * worktree / 分支 / supersede / workspace / MCP …）都会走 finalizeFailedStartIntent；
 * handoff 之后（fire-and-forget IIFE）的失败由 handleRunFailure / consume finally 负责。
 */
interface StartIntentCtx {
  /** V12：claim 拿到的 owner handle；贯穿失败收尾 */
  opHandle?: TaskOpHandle;
  actionId?: string;
}

/**
 * 未完成 handoff 的启动意图失败收尾——
 * - 仍是完整 owner（isOpOwner）且已有绑定 action → 条件事务把
 *   action+task 收成 error（结构条件：currentActionId 仍指向自己、action 仍 running），
 *   不留「盘上 running、实际无 owner」的僵尸；
 * - 已被更晚 owner 覆盖 / stop 已接管 → 不写任何共享状态；
 * - releaseTaskOpIf 匹配才清（防误删后继的号）。
 * 错误事件不在这里写——路由层 catch 已负责给用户报错，避免双报。
 */
const finalizeFailedStartIntent = async (
  taskId: string,
  ctx: StartIntentCtx,
): Promise<void> => {
  const handle = ctx.opHandle;
  // 还没 claim 就抛（准入 / auto-approve 段）——没有接管副作用要收
  if (!handle) return;
  try {
    // 唯一组合判定——op 仍 current + 无 lifecycle
    const isOwner = (): boolean => isOpOwner(handle);
    if (isOwner() && ctx.actionId) {
      const updated = await patchActionAndRunStatusIfOpFresh(
        taskId,
        ctx.actionId,
        "error",
        "error",
        isOwner,
        { currentActionId: ctx.actionId, actionStatus: "running" },
      );
      if (updated) publish(taskId, { kind: "task", task: updated });
    }
  } catch {
    /* 任务目录可能已被 DELETE——尽力收尾 */
  }
  releaseTaskOpIf(handle);
};

// runWithTaskSendSerial 已拆至 task-run-queue.ts 并从本模块 re-export

// ----------------- 配置 -----------------

// 整轮 run 硬顶 24h（ask-wait 挂着等答案也算在内）。超时未答会 expire 提问。
const TASK_HARD_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** 对外保持 task-runner 原路径可 import（实现在 ask-supersede.ts） */
export { supersedePendingAsks };

// ----------------- 公开 query API -----------------

// SDK Agent 实例类型（AgentSessionRecord 里存的是结构化最小面、runner 内部用这个收窄）
type AgentInstance = Awaited<ReturnType<typeof Agent.create>>;
type SessionRun = Awaited<ReturnType<AgentInstance["send"]>>;

// V0.11.1：续会话 / resume 需要的凭据（ack / ask-reply 路由随 bootArgs 带来、advance 本来就有）
export interface SessionCreds {
  apiKey?: string;
  // resume 后的 send 必须有显式 model（恢复的本地 agent 不保留 model、实测踩过）；
  // 服务端优先用 task 自己记的模型（最近 action 的 agentModel）、这里是兜底
  model?: ModelSelection;
  // PAT 仍来自 settings；host 不进凭据——buildSessionBridges 按 task.repoPaths 现推
  gitToken?: string;
}

/**
 * V0.11：关掉某 task 的跨 run agent 会话（agent close + 注销 notifier/handler + 清孤儿进程）。
 * agentId 传了就只在「当前会话确实是它」时才关（异步收尾路径防误关新会话）、不传 = 关当前的。
 *
 * `expectedSessionInstanceId` 传了则必须与 session.instanceId 精确匹配才关——
 * Agent.resume 恢复同一持久化 agentId 时，旧 A 仅靠 agentId 会误关后继 B 的新内存实例。
 *
 * 契约（fail-closed）：
 * - `expectedSessionInstanceId` 是精确实例门禁；异步旧 owner 拿不到精确实例号时必须
 *   no-op / 只关本地 agent 对象，绝不能传 `undefined` 退化成「按 agentId 关当前」。
 * - `undefined` 仅限用户主动关「当前会话」的同步调用方（cancelTaskRun / force-new 等）。
 * - 内存 session 已不存在、但调用方传了 `expectedSessionInstanceId` → 期望实例已被
 *   接管/清理，锚点归当前 owner，不得清持久化 `sessionAgentId`。
 *
 * @param opts.keepPersisted true = 保留落盘的 sessionAgentId（空闲回收用——下次操作 Agent.resume
 *   接回来）；缺省 false = 连持久化锚点一起清（停止 / 终结 / 报错 / 换新 agent 是真结束）
 * @param opts.keepNonOwnerTurn true = 关会话时**不**顺手清这个 task 的「非属主轮 / 外来内容」标记。缺省 false = 真关到会话就清
 *   （会话关了、这一轮不再存在：停止 / 终结 / 报错 / 换新 agent）；没有会话（带 / 不带 `expectedSessionInstanceId` 各一个 `return`）/ agentId 不符 / 实例号不符——
 *   **三种情形、共四个 `return false`**——都在清除之前，那几种情形标记不动（第十四轮评审 P3-6 ①：此前写「无条件清」偏满；第十五轮评审 P3-6：再改「三处」为「三种情形四个 return」，源码契约数的是四个 return）。**同一轮的续接**是例外，要自己处理，忘了处理就是 fail-open（续上的那一轮没有标记地跑：
 *   desktop_* / 写所有者备注 / 新建定时 / 自动推进全放开）。目前有两处：
 *   ① **自动重连链传 true**（{@link tryAutoReconnect} 的三处）：重连是「同一轮的续接」——旧的坏会话摘掉、`Agent.resume` 接回、发一句「从断点继续」，
 *   续上的那一轮仍是别人（或别人写的内容）在驱动，标记要留给它，由 consumeSessionRun 最外层的 finally 按 token / 按名收口
 *   （与 chat 侧一致：chat-runner 里 reconnect 只摘表、不清标记，只有 restart 才清；第十三轮评审 P2-2）。失主让位的那一支
 *   （刚 resume 出的记录要摘、op 已换主）同样不碰标记：它可能已是后继自己登记的。
 *   ② **run 内水位的「自动压缩续接」不靠这个参数**（第十四轮评审 P2）：它 `void` 出去接力、旧 consume 随后 `return` 进 finally 按旧 token / 按名清，
 *   只保留标记没用——所以由 `consumeSessionRun` 里 `rotationRequested` 的接力分支在关会话**之前**读 `isGroupNonOwnerTurnActive` / `isNonOwnerTurnActive`，为真就给
 *   `resumeCurrentActionWithMessage` 传 `foreignContentTurn: true` 与旧标记的范围（`foreignContentScope`，第十五轮评审 P3-2），让新启动在首次 send 之前重新登记。
 *   其余调用方（用户停止 / 终结 / 报错 / 换新 agent / 空闲回收 / 失主清理）都是「这一轮确实结束」，该清。
 * @returns 是否真的关了一个会话
 */
export const closeTaskSession = (
  taskId: string,
  agentId?: string,
  opts: {
    reap?: boolean;
    keepPersisted?: boolean;
    /** 会话内存实例号；传了则精确匹配才关（fail-closed） */
    expectedSessionInstanceId?: number;
    /** 见上：自动重连链专用，关会话时保留「非属主轮 / 外来内容」标记 */
    keepNonOwnerTurn?: boolean;
  } = {},
): boolean => {
  const session = agentSessions.get(taskId);
  if (!session) {
    // 带了精确实例号却找不到内存会话 → 已被接管/清理，锚点归当前 owner
    if (opts.expectedSessionInstanceId !== undefined) {
      return false;
    }
    // 不带 expected = 调用方语义是「关当前 / 真结束」→ 持久化锚点也要清
    if (!opts.keepPersisted) void setTaskSessionAgentId(taskId, undefined);
    return false;
  }
  if (agentId && session.agentId !== agentId) return false;
  // resume 同 agentId 时只能靠 instanceId 区分新旧内存实例
  if (
    opts.expectedSessionInstanceId !== undefined &&
    session.instanceId !== opts.expectedSessionInstanceId
  ) {
    return false;
  }
  agentSessions.delete(taskId);
  // 会话没了，其上的「非属主轮」工具硬拒标记也没有意义——到这里（前面四个 `return false` 都没拦下）就清，不看 token（宁多清别漏清）。
  // 例外：自动重连链（keepNonOwnerTurn）——那是同一轮的续接，标记要留给续上的新会话（第十三轮评审 P2-2，见上面的参数说明）；
  // 压缩续接则由调用方重新登记（第十四轮评审 P2）
  if (!opts.keepNonOwnerTurn) clearNonOwnerTurn(taskId);
  // 会话是当前的 → 注册表里的 notifier / handler 必属于它、无条件注销安全
  setChatAwaitingNotifier(taskId, null);
  setChatTaskActionHandler(taskId, null);
  try {
    session.agent.close();
  } catch {
    /* noop */
  }
  if (!opts.keepPersisted) void setTaskSessionAgentId(taskId, undefined);
  // 清孤儿进程（要 task.repoPaths、异步读、fire-and-forget）。
  // 换新 agent（fork）场景传 reap:false——新 agent 马上在同一 worktree 拉 shell、
  // reap 的 2.5s 二次扫会误杀（V0.6.8 老坑、语义沿用）
  if (opts.reap !== false) {
    void getTaskMeta(taskId)
      .then((t) => {
        if (t) reapTaskOrphans(getTaskWorkRepoPaths(t));
      })
      .catch(() => {});
  }
  return true;
};

// ----------------- V0.11.1：会话空闲回收（省内存 / 进程数、resume 兜恢复） -----------------
//
// 每个未终结任务的 agent 子进程会随会话常驻；空闲超 TTL 自动 close（keepPersisted——
// sessionAgentId 还在、用户下次操作 Agent.resume 无缝接回、体感无差）。
// mem-governance① [设计决策]：空闲 TTL 2h → 12min。2h 常驻 × N 会话是 OOM 乘法器的宿主侧一半；
// 12min 内追问走热会话（零延迟），超期走 Agent.resume 从持久化 checkpoint 接回（1~2s）。
// sweeper 每 10min 扫一次 → 空闲会话实际存活 12~22min（TTL + 扫描间隔），注释按区间写。
// 不做 60~90s 宽限期（按体感后续再补）。宽限期内的内存上限仍有界，见开工清单。
const SESSION_IDLE_TTL_MS = 12 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
/**
 * 「启动中」豁免的上限（第十五轮评审 P3-2 ③）：`isTaskStarting` 是没有时间戳的全局引用计数——启动链若挂死（某个 await 永不返回、
 * 计数永不归零），这个会话就永远不会被回收（子进程 / 内存泄漏）。豁免最多认这么久：从 sweeper **第一次看到**这个 task 处于「启动中」起算，
 * 超过就不再豁免、照常按空闲 TTL 回收（宁可让一次真的超长启动降级一次——send 失败后会走 resume / 新起 agent——也不让悬挂泄漏）。
 * 取 3 个扫描间隔（30 分钟）：正常的启动飞行窗最长是 agent.send 的 120 秒、加上 create / resume / worktree 准备的几分钟，远低于它。
 * 不改 `isTaskStarting` 本身的形状（引用计数有很多调用方，别处也在用）；起算点是 sweeper 自己记的（见下面的 startingSeenAt）。
 */
const SESSION_STARTING_EXEMPT_MAX_MS = 3 * SESSION_SWEEP_INTERVAL_MS;
const SESSION_SWEEPER_KEY = "__flowshipSessionSweeperV1__";
{
  const g = globalThis as unknown as Record<string, NodeJS.Timeout | undefined>;
  if (!g[SESSION_SWEEPER_KEY]) {
    /** taskId → sweeper 第一次看到它处于「启动中」的时刻；一次 sweep 里没看到「启动中」（或 run 已在跑）就清掉，下次重新起算 */
    const startingSeenAt = new Map<string, number>();
    g[SESSION_SWEEPER_KEY] = setInterval(() => {
      const now = Date.now();
      for (const [taskId, s] of agentSessions) {
        if (runningTasks.has(taskId)) {
          startingSeenAt.delete(taskId);
          continue; // run 在跑不算空闲
        }
        // 启动飞行窗里（sendToTaskSession 等已受理、run 还没占上 runningTasks；agent.send 最长 120 秒）同样不算空闲：
        // lastActiveAt 要等 send resolve 才刷新，闲置超 TTL 的会话刚收到消息、恰好撞上整点，就会在 send 进行中被关掉
        // （这一次 send 失败降级；外来内容那一轮的标记也被 closeTaskSession 默认清掉）。与 DELETE / 停止 / 群唤醒同一把尺子（第十四轮评审 P3-7）。
        // 豁免有上限（SESSION_STARTING_EXEMPT_MAX_MS）：启动链悬挂时计数永不归零，不能让它永远豁免下去（第十五轮评审 P3-2 ③）。
        // 近似：「起算点」是第一次看到，两次 sweep 之间若有一次启动结束又来了另一次，会被当成同一次——要连续 4~5 次 sweep 都撞上启动中才会超限，现实里不会。
        // 判界是 `<=`（上限含边界）：名义上（间隔恰好 10 分钟，如 fake timers）距首次看到 0 / 10 / 20 / 30 分钟的前 4 次都在豁免内、第 5 次（40 分钟）才回收；
        // 真实的 setInterval 每次触发都比名义时刻晚几毫秒（Node 从回调触发的时刻重新计时，漂移只增不减），第 4 次的间隔会略大于 30 分钟，线上通常第 4 次就不再豁免
        // （第十六轮评审 P3-T5：此前写「连续 4 次（≥ 30 分钟）」差一；tests/task-session-sweeper-starting.test.ts 的「豁免有上限」用例用 fake timers 钉的是名义口径）
        if (isTaskStarting(taskId)) {
          const since = startingSeenAt.get(taskId) ?? now;
          startingSeenAt.set(taskId, since);
          if (now - since <= SESSION_STARTING_EXEMPT_MAX_MS) continue;
          console.warn(
            `[task-runner] task=${taskId} 的「启动中」已被 sweeper 连续看到 ${Math.round((now - since) / 60000)} 分钟（疑似启动链悬挂），不再豁免、按空闲 TTL 判回收`,
          );
        } else {
          startingSeenAt.delete(taskId);
        }
        if (now - s.lastActiveAt > SESSION_IDLE_TTL_MS) {
          log.info(`会话空闲回收 task=${taskId} agentId=${s.agentId}（闲置 ${Math.round((now - s.lastActiveAt) / 60000)} 分钟、可 resume 接回）`);
          closeTaskSession(taskId, s.agentId, {
            reap: false,
            keepPersisted: true,
            expectedSessionInstanceId: s.instanceId,
          });
        }
      }
      // 会话已不在表里的 task：别让起算点残留（Map 有界：只含「有会话且被看到启动中」的 task，会话摘了就清）
      for (const taskId of startingSeenAt.keys()) {
        if (!agentSessions.has(taskId)) startingSeenAt.delete(taskId);
      }
    }, SESSION_SWEEP_INTERVAL_MS);
    // 不阻止进程退出
    g[SESSION_SWEEPER_KEY]?.unref?.();
  }
}

/**
 * 停止 task：取消活 run（如有）+ 关会话。
 * 启动窗口（runningTasks 尚未 set）点停止时记入 pendingStopRequests，
 * 由 internalStartAgent / consumeSessionRun 在 create/send 后自裁——否则
 * closeTaskSession 杀不掉飞行中的 send，agent 仍会注册并继续跑。
 * @returns 是否有活的 run / 会话被停掉（pending 标记不计入、语义不变）
 */
export const cancelTaskRun = (taskId: string): boolean => {
  const rec = runningTasks.get(taskId);
  if (rec) {
    rec.cancel();
  } else {
    // 无活 run = 可能在 Agent.create→runningTasks.set 窗口；记标记让启动链消费
    pendingStopRequests.add(taskId);
  }
  const closed = closeTaskSession(taskId);
  return !!rec || closed;
};

/**
 * 归档释放会话缓存用（见 session-cache-release.ts）：任务没在跑 / 没在启动才关内存会话，
 * keepPersisted——盘上锚点由调用方随后条件清（本函数不 fire-and-forget 清，保证调用方 await 得到确定结果）。
 * reap:false：会话空闲、没有要收的孤儿进程，也不去碰非隔离任务的真仓库目录。
 */
export const closeIdleTaskSessionForArchive = (
  taskId: string,
): "busy" | "closed" | "none" => {
  if (runningTasks.has(taskId) || isTaskStarting(taskId)) return "busy";
  return closeTaskSession(taskId, undefined, { reap: false, keepPersisted: true })
    ? "closed"
    : "none";
};

/**
 * 释放一个**已归档**任务的会话缓存：关空闲内存会话 → 条件清盘上锚点 → 无人引用的 pi 会话文件一并删。
 * 在忙的会话不动（busy）；永不抛。chat / task 两种会话各走各的内存表（chat-runner / agentSessions）。
 * 动态 import：与 archiveTaskWithReport 里的 task-fs 同理（模块间有循环依赖，别在顶层拉进来）。
 */
export const releaseArchivedTaskSessionCache = async (
  task: {
    id: string;
    mode: "chat" | "task";
    sessionAgentId?: string;
  },
  opts: import("./session-cache-release").ReleaseOptions = {},
): Promise<import("./session-cache-release").ReleaseResult> => {
  const { releaseTaskSessionCache } = await import("./session-cache-release");
  if (task.mode === "chat") {
    const chat = await import("./chat-runner");
    return releaseTaskSessionCache(
      task,
      {
        closeIdleSession: chat.closeIdleChatSessionForArchive,
        hasLiveSession: chat.hasChatSession,
      },
      opts,
    );
  }
  return releaseTaskSessionCache(
    task,
    {
      closeIdleSession: closeIdleTaskSessionForArchive,
      hasLiveSession: (id) => agentSessions.has(id),
    },
    opts,
  );
};

// broadcastActionToGroup / runActionPostCheck / abortRunningCheck / runWkAdvanceGate 已拆至 task-post-check.ts

// ----------------- 公开 mutation API -----------------

/**
 * V0.6 主推进入口
 *
 * 行为分支：
 *  1. 已有保活会话 → agent.send 续接
 *  2. 没有会话 / 用户选 forceNewAgent → Agent.create
 *
 * 调用方应保证：
 *  - task 已 hydrate（getTask 拿到非 null）
 *  - settings.apiKey / model 已校验
 *（MCP 不再由调用方传：runner 自己读全局 ~/.cursor/mcp.json + 按 task.disabledMcpServers 过滤）
 */
export interface AdvanceTaskInput {
  task: Task;
  actionType: ActionType;
  userInstruction: string;
  attachedImagePaths?: string[];
  attachedFilePaths?: string[];
  /**
   * v1.1.x 推进弹窗富输入：用户 `/` 引用到的 skill。
   * 跟 chat / question 通道同语义——指引只拼进发给 agent 的 [NEXT_ACTION] 载荷，
   * **不**并进 action.userInstruction（否则每条 action 历史都会重复一段指引）。
   */
  skillRefs?: Array<{ name: string; absPath: string }>;
  apiKey: string;
  model: ModelSelection;
  // V0.6.27 语义反转：默认每 action 起新 Agent（context 截断治跑偏）、勾「续用当前 agent」才续接。
  // true = 续用内存里活着的 agent entry（续接 [NEXT_ACTION]、省 send 配额）；
  // 注：ACTION_FRESH_AGENT_DEFAULT 里 true 的 action（review）勾了续用也强起 fresh。
  reuseAgent?: boolean;
  // V0.6.1 ship action 用：GitLab PAT（来自 settings.gitToken、agent 启动时快照）
  // Host 不由调用方传——一律 resolveEffectiveGitHost(task.repoPaths) 现推
  gitToken?: string;
  // V0.x：联调推送方式（仅 dev、推进 dialog 选）——direct 直推 / mr 提 PR
  devPushMode?: DevPushMode;
  // V0.x A 方案：client 随推进带来的设置页最新分支配置（per-repo、只含设置页找得到 + 非空的仓）。
  //   advanceTask 起 agent 注入前调 refreshRepoBranches 刷新 task 快照——设置页改了、老 task 下次推进就生效。
  //   只覆盖传来的仓、没传的保留原快照（防误清）。不含 feature 分支（git 已建、必须固化）。
  repoBaseBranches?: Record<string, string>;
  repoTestBranches?: Record<string, string>;
  repoDevBranches?: Record<string, string>;
  // V0.9：自定义 action 指向的定义 id（仅 actionType="custom" 传）
  customActionId?: string;
  /**
   * R14 Q7a-04：客户端点「推进」时看到的当前 action id（null = 当时没有当前 action）。
   * 带了就在串行队列出队后、做任何副作用之前对照盘上最新 `currentActionId`，不一致 → 抛 `ADVANCE_STALE_MESSAGE`
   * （重复提交 / 页面陈旧，不能再起第二条 action、更不能把刚起的那条标 cancelled）。
   * `undefined` = 没带（老客户端 / 飞书群路径）→ 不校验、保持旧行为。语义见 advance-expectation.ts。
   */
  expectedCurrentActionId?: string | null;
  /**
   * 路由入场时同步捕获的 admission token。
   * 缺省则 advanceTask 导出入口在进串行队列前同步取。
   */
  opGen?: number;
  /**
   * 来自「AI 按用户的话自动推进」（advance-chain-runner）。只有一个作用：不清零自动推进的连续计数。
   * 其余调用方（UI 路由 / 飞书群推进 / 选择卡）都是人手推进、不带它——人手推进一次计数就清零，
   * 这是 review → build → review 自动回环的轮数上限能「重新给额度」的唯一入口。
   */
  viaAutoChain?: boolean;
}

/**
 * 收尾 task 里所有「卡在非终态」（running / awaiting_ack）的 action（V0.6.12）
 *
 * 全表扫语义**只保留给 stop/DELETE/归档 owner**（advance
 * force-new 显式排除后继 actionId）。consumeSessionRun / 启动链收尾不得再调本函数——
 * 前驱 cancelled 时全表扫会把后继 B 刚 append 的 running action 一并 cancelled。
 *
 * 曾靠全表扫兜漏的合法场景：force-new 时旧 agent 可能留下多个残留非终态 action
 * （单 Run 多 action 时代）。advance force-new 仍用本函数 + exceptActionId 排除新 action；
 * 普通 cancel/error 改为 {@link finalizeOwnAction} 只 patch 本 run 绑定的那一个。
 *
 * @param status 收尾成的终态：agent 异常退出 → error；用户主动停 / 换 agent / abandon → cancelled
 * @param exceptActionId 排除某个 action（force-new-agent 时刚 appendAction 的新 action 还要继续跑、别误伤）
 */
const finalizeStaleActions = async (
  taskId: string,
  status: "error" | "cancelled",
  exceptActionId?: string,
): Promise<void> => {
  const fresh = await getTaskMeta(taskId);
  if (!fresh) return;
  const stale = fresh.actions.filter(
    (a) =>
      a.id !== exceptActionId &&
      (a.status === "running" || a.status === "awaiting_ack"),
  );
  for (const a of stale) {
    await patchAction(taskId, a.id, { status });
  }
};

/**
 * 前驱收尾只碰自己绑定的 action（errorActionId / action.id）。
 * 无绑定 action（one-shot questionRun）→ 不碰任何 action。
 */
const finalizeOwnAction = async (
  taskId: string,
  actionId: string | undefined,
  status: "error" | "cancelled",
): Promise<void> => {
  if (!actionId) return;
  // R14 Q7b-01：只收「仍 running」的 action——已交卷（awaiting_ack）/ 已通过（completed）的不再被 cancel / error 收尾打回。
  // 触发场景：agent 已 submit_work、check 通过（action=awaiting_ack、runStatus 刻意保持 running，收尾旁白还在流），
  // 旁白阶段卡 >20s 时用户发消息 → abortStuckRunForSend → consume 的 cancelled 分支，旧实现无条件打成 cancelled，
  // 待审阅位丢了、路由随后因「不再是 awaiting_ack」回 409、用户那条消息也丢。
  // 用户点「停止」由 stop-task 自己落终态（Q7a-05），不依赖本函数；handleRunFailure 早就带同款前置条件（actionStatus: "running"）。
  // isOwner 传恒 true：保持原有「无 lease」语义（调用点各自在前面做过 yieldIfSuperseded / 失主复查），只加结构前置条件。
  await patchActionIfOwner(taskId, actionId, { status }, () => true, {
    actionStatus: "running",
  });
};

// ----------------- 同一 task 的 advanceTask 串行化 -----------------
//
// runAdvanceExclusive 已拆至 task-run-queue.ts

/**
 * v1.1.x 提速：建任务后立刻后台预热隔离工作区（fire-and-forget、/api/tasks POST 调）。
 * worktree 首建（fetch / worktree add / 依赖克隆）动辄十几秒到分钟级、原先全部串行
 * 算在第一次推进的「agent 启动时间」里——提前到建任务后台做、推进时 ensure 幂等秒过。
 *
 * - 走 runAdvanceExclusive 与「建完秒推进」串行：ensureTaskWorktrees 幂等但不可与自己并发
 *  （两边同时 `git worktree add` 会撞）；预热先拿到锁时推进排队等它、后拿到时 ensure 秒过。
 * - 失败只 log 不写 error 事件：推进入口的 ensure 是权威兜底、届时给出带处置建议的报错。
 */
export const prewarmTaskWorkspace = (taskId: string): void => {
  void runAdvanceExclusive(taskId, async () => {
    // 入场拍 observer + fresh 终态——finalize 后不得重建 worktree / 写 gitBranches
    const opHandle = snapshotTaskOp(taskId);
    // prewarm 全程登记 starting——finalize 的 5s join 轮询只等 startingTasks、
    // 不登记就 join 不到本预热；登记后 join 覆盖预热主窗口（lease 仍是权威闸）
    beginTaskStarting(taskId);
    try {
    const stillPrewarm = async (): Promise<boolean> => {
      if (!isTaskOpCurrent(opHandle) || getChatLifecycle(taskId) !== null) {
        return false;
      }
      const st = await readTaskRepoStatusFresh(taskId);
      return st !== null && st !== "merged" && st !== "abandoned";
    };
    // 同步 resource lease——传进 ensureTaskWorktrees 内部（fetch 后 / rm 前 / add 前后）
    const lease = (): boolean =>
      isTaskOpCurrent(opHandle) && getChatLifecycle(taskId) === null;
    if (!(await stillPrewarm())) return;
    const task = await getTaskMeta(taskId);
    if (!task || !isWorktreeTask(task)) return;
    if (!(await stillPrewarm())) return;
    try {
      // worktree add 前插桩 + 复查（finalize 期间/之后放弃预热）
      await failpoint("prewarm.beforeWorktreeAdd");
      if (!(await stillPrewarm())) return;

      // lease 进资源函数内部——失效抛 WorktreeLeaseLostError 让位（不吞）
      const ensured = await ensureTaskWorktrees(task, lease, {
        // 新任务只预热物理隔离；首个主流程 action 再决定由 Flowship 还是 WK 绑定分支。
        branchSelection:
          task.actions.length === 0 ? { kind: "detached" } : undefined,
        // 预热全程握着 runAdvanceExclusive：依赖初始化命令（最长 15 分钟）若在这里同步跑，
        // 「建完任务立刻推进」会被卡满一个超时。秒级克隆照做；命令留给推进后 internalStartAgent
        // 的后台补齐（kickoffDeferredDepClone → cloneMissingTaskDepDirs）去跑，不占推进锁。
        skipDepSetup: true,
      });

      // worktree add 返回后再复查——终态后不 upsert、不写 info
      if (!(await stillPrewarm())) return;

      // 同 advanceTaskInner：仅新仓 upsert gitBranches（老条目保留 baseBranch 历史值）
      // prewarm 的 upsert 也带 lease finalGuard——stillPrewarm 检查后
      // 的 await 期间 revoke/接管时提交点拒写
      const existingRepos = new Set(
        (task.gitBranches ?? []).map((b) => b.repoPath),
      );
      for (const info of ensured.infos) {
        if (!existingRepos.has(info.repoPath)) {
          await upsertGitBranch(task.id, info, lease);
        }
      }
      if (ensured.createdRepos.length > 0) {
        const clonedText = describeClonedDirs(ensured.clonedDeps);
        const setupNotes = ensured.clonedDeps
          .filter((c) => c.setup)
          .map(
            (c) =>
              `${repoTail(c.repoPath)} 依赖初始化命令${c.setup?.ok ? "已执行完成" : "执行失败（agent 可自行 install）"}`,
          );
        const cloneNote = [
          clonedText ? `依赖目录已从原仓库秒级克隆（${clonedText}）` : "",
          ...setupNotes,
        ]
          .filter(Boolean)
          .map((s) => `；${s}`)
          .join("");
        // 事件写带 lease——失主不落盘
        await writeOwnedEventAndPublish(
          task.id,
          lease,
          {
            kind: "info",
            text: `已后台预热任务隔离工作区（git worktree）${ensured.infos.length > 0 ? "并检出任务分支" : "（分支将在首次流程操作时绑定）"}：${ensured.createdRepos
              .map((p) => repoTail(p))
              .join("、")}${cloneNote}——推进时无需再等待创建`,
          },
    );
      }
    } catch (err) {
      // lease 失效让位是预期路径（finalize/stop 接管）、静默即可
      if (err instanceof WorktreeLeaseLostError) {
        log.info(`task=${taskId} 预热让位（lease 失效）`);
        return;
      }
      console.warn(
        `[task-runner] task=${taskId} 后台预热 worktree 失败（推进时会重试并报具体原因）：`,
        err,
      );
    }
    } finally {
      // 与 beginTaskStarting 配对（任何出口都归零）
      endTaskStarting(taskId);
    }
  });
};

export const advanceTask = async (
  input: AdvanceTaskInput,
): Promise<{ action: ActionRecord }> => {
  // admission token 在进任何 promise chain（含 runAdvanceExclusive 排队）之前同步捕获——
  // 否则 A2 排队期间 stop bump，出队后才取会拍到新值、冒充 stop 后的新意图
  const opGen = input.opGen ?? getTaskOpGeneration(input.task.id);
  // 人手推进入口同步清零自动推进连续计数（保留既有 advance-chain 契约）
  if (!input.viaAutoChain) resetAutoAdvanceSteps(input.task.id);
  return runAdvanceExclusive(input.task.id, () =>
    advanceTaskInner({ ...input, opGen }),
  );
};

const advanceTaskInner = async (
  input: AdvanceTaskInput,
): Promise<{ action: ActionRecord }> => {
  // claim 之后、handoff 之前的任何 await 抛错都要收尾自己的启动意图
  // （已 append 的 action 不留僵尸 running、token 匹配才 release），否则
  // 「盘上 running、实际无 owner、token 无人释放」。
  const ctx: StartIntentCtx = {};
  try {
    return await advanceTaskCore(input, ctx);
  } catch (err) {
    await finalizeFailedStartIntent(input.task.id, ctx);
    throw err;
  }
};

const advanceTaskCore = async (
  input: AdvanceTaskInput,
  ctx: StartIntentCtx,
): Promise<{ action: ActionRecord }> => {
  const {
    actionType,
    userInstruction,
    attachedImagePaths,
    attachedFilePaths,
    skillRefs,
    apiKey,
    model,
    reuseAgent,
    gitToken,
    devPushMode,
    repoBaseBranches,
    repoTestBranches,
    repoDevBranches,
    customActionId,
  } = input;
  // `/` skill 指引段：只进发给 agent 的载荷、不进 action.userInstruction（历史不重复）
  const skillDirective = buildSkillDirective(skillRefs);
  // task 用 let：去掉「通过」后、推进开头会隐式认可当前 awaiting_ack action、之后重读最新 task 供准入 / appendAction 用
  let task = input.task;
  // 由 advanceTask 导出入口传入（禁止在此自取——出队后取会踩）
  const opGen = input.opGen!;

  // R14 Q7a-04：推进 CAS——必须在一切副作用之前（下面的 abortRunningCheck 会掐掉上一个 action 的后置检查、
  // refreshRepoBranches / ensureTaskWorktrees 都会写盘）。读盘上最新 meta（不信路由入场时那份快照：
  // 排队期间前一个推进可能已经改了 currentActionId）；任务已被删（读不到）同样按「已变更」让位。
  // 文案用专门的 ADVANCE_STALE_MESSAGE、不复用 TASK_OP_STALE_HTTP_MESSAGE：后者的「请重发」会诱导重复提交。
  if (input.expectedCurrentActionId !== undefined) {
    const latest = await getTaskMeta(input.task.id);
    if (
      !latest ||
      isAdvanceExpectationStale(
        latest.currentActionId,
        input.expectedCurrentActionId,
      )
    ) {
      throw new Error(ADVANCE_STALE_MESSAGE);
    }
  }

  // V0.10.1：壳自更新就位但用户没重启 → 老进程起新 run 必挂死（shell 永久卡住）、入口硬拦
  await assertNoUpdatePendingRestart();

  // 自定义 action：提前读定义（拿 label 快照）。读不到不致命——
  //   loadActionPrompt 会兜底提示、appendAction 的 customLabel 留空。
  const customDef =
    actionType === "custom" && customActionId
      ? await getCustomAction(customActionId)
      : null;
  const upcomingWkCommand = wkCommandForAction(customDef);

  // V0.8.18：推进新 action 前、取消上一 action 可能还在后台跑的 check（结果对新 action 无意义、且防状态交错）
  abortRunningCheck(task.id);

  // V0.x A 方案：用 client 随推进带来的设置页最新分支配置刷新 task 分支快照。
  //   必须放在准入（checkActionPrerequisites 读 repoDevBranches）/ appendAction /
  //   agent 注入（renderRepoBranchSection 读 repoXxxBranches）之前——否则用的还是建 task 旧快照。
  //   只覆盖传来的仓、没传的保留（refreshRepoBranches 内 allowed + 非空过滤、防误清）。
  if (repoBaseBranches || repoTestBranches || repoDevBranches) {
    const refreshed = await refreshRepoBranches(task.id, {
      base: repoBaseBranches,
      test: repoTestBranches,
      dev: repoDevBranches,
    });
    if (refreshed) task = refreshed;
  }

  // 测试任务直接使用原仓库，但不能把「当前随便停在哪个分支」当成被测实现。
  // 已填写的被测业务分支在每个 Action 前由 runner 硬校验 + 检出；未填写的仓库不切换，
  // prompt 会限制为需求分析 / 测试设计，且绝不沿用 build 的自动建 feature 分支逻辑。
  if (
    isTestingRequirementTask(task) &&
    testingTaskConfiguredBranchRepoPaths(task).length > 0
  ) {
    await writeOwnedEventAndPublish(
      task.id,
      () => !isTaskOpStale(task.id, opGen),
      { kind: "info", text: "正在准备被测业务分支…" },
    );
    const infos = await runPrepareTestingTaskBranches(
      task,
      () => !isTaskOpStale(task.id, opGen),
    );
    for (const info of infos) {
      await upsertGitBranch(
        task.id,
        info,
        () => !isTaskOpStale(task.id, opGen),
      );
    }
    task = (await getTaskMeta(task.id)) ?? task;
  }

  // V0.10：隔离工作区 task → 推进前确定性建 / 复用 worktree（幂等、已存在秒过）。
  //   分支检出由 runner 硬保证（替代 build checkout hint 的 prompt 软约束）；
  //   创建失败直接抛（带处置建议）、不带病起 agent。
  // 本段在 beginTaskStarting / claim 之前——靠 ensure 内 beginResourceJob
  // 登记；stop/DELETE join 已扩 hasResourceJobs，无需前移 starting 登记。
  if (isWorktreeTask(task)) {
    // advance 链的 resource lease（此处尚未 claim、用 admission gen + lifecycle；
    // lease 失效抛 WorktreeLeaseLostError → 转 stale、不得 upsert / 写事件）
    // deferDepClone：worktree/分支先就绪，依赖拷贝交给 internalStartAgent 后台
    let ensured;
    let branchSelection: EnsureWorktreesOptions["branchSelection"];
    try {
      await writeOwnedEventAndPublish(
        task.id,
        () => !isTaskOpStale(task.id, opGen),
        {
          kind: "info",
          text: "正在准备工作区…",
          meta: { subkind: "boot" },
        },
      );
      if (upcomingWkCommand && resolveFlowLock(task.actions) === null) {
        branchSelection = { kind: "detached" };
      }
      if (
        upcomingWkCommand === "wk:repo-execute" ||
        upcomingWkCommand === "wk:repo-review"
      ) {
        // 有现成业务分支就帮切；解析不到不硬拦——分支门禁交给团队规范 / AI
        const wkInfos = await resolveWkWorktreeBranchInfos(task);
        if (wkInfos.length > 0) {
          branchSelection = { kind: "explicit", infos: wkInfos };
        }
      }
      ensured = await ensureTaskWorktrees(task, () => !isTaskOpStale(task.id, opGen), {
        deferDepClone: true,
        branchSelection,
      });
    } catch (err) {
      // 让位不吞——显式终态，不继续 upsertGitBranch / info
      if (err instanceof WorktreeLeaseLostError) {
        throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
      }
      throw err;
    }
    // Flowship 仍只补新仓；WK 显式绑定以 status/REQ-ID 结果覆盖旧记录，作为重开/续跑快照。
    // finalGuard = admission lease（失主拒写）
    const existingRepos = new Set((task.gitBranches ?? []).map((b) => b.repoPath));
    for (const info of ensured.infos) {
      if (branchSelection?.kind === "explicit" || !existingRepos.has(info.repoPath)) {
        await upsertGitBranch(
          task.id,
          info,
          () => !isTaskOpStale(task.id, opGen),
        );
      }
    }
    // defer 后 clonedDeps 恒空——依赖完成事件由 kickoffDeferredDepClone 落
    if (ensured.createdRepos.length > 0) {
      // owner 语境（advance 启动链、claim 前）——admission lease
      await writeOwnedEventAndPublish(
        task.id,
        () => !isTaskOpStale(task.id, opGen),
        {
          kind: "info",
          text: `已创建任务隔离工作区（git worktree）${ensured.infos.length > 0 ? "并检出任务分支" : "（分支将在 WK 代码阶段绑定）"}：${ensured.createdRepos
            .map((p) => repoTail(p))
            .join("、")}；依赖目录后台准备中`,
        },
      );
    }
    task = (await getTaskMeta(task.id)) ?? task;
  }

  // V0.6.27 默认反转：每 action 默认起新 agent（context 截断是治跑偏的根、artifact 是唯一接力棒）。
  // 用户勾「续用当前 agent」（reuseAgent）才续接——除了 ACTION_FRESH_AGENT_DEFAULT 里 true 的
  // action（review = 换人复审铁律）、勾了也压不掉。
  // 自定义 action 恒走内置默认（ACTION_FRESH_AGENT_DEFAULT.custom、定义里不再有 freshAgent 开关）
  // 仓列表变了（编辑任务解绑 / 加仓）不能续旧会话：旧 agent cwd 指向已拆的 worktree。
  const memSessionForRepos = agentSessions.get(task.id);
  // 只有「内存里确有会话」才有资格判漂移：
  // - 会话在、但没记 repoPaths（老会话）：不能当成「没漂」续旧 cwd，保守强制新 agent；
  // - 会话在、列表不一致：真漂移，强制新 agent；
  // - **内存无会话**（空闲 12 分钟被回收 / 服务重启后必然如此）：是「未知」不是「已漂移」。
  //   仓库集合真变化时 updateTaskFields 会同步清掉盘上 sessionAgentId、编辑路由还关内存会话，
  //   所以「内存没有 + 盘上锚点还在」只可能是锚点建立后仓库没动过——续用（Agent.resume）安全。
  //   之前把它也当漂移（a6b0ce1），用户勾了「续用当前 agent」会被静默无视、恒起新 agent。
  const reposDrifted =
    !!memSessionForRepos &&
    (!memSessionForRepos.repoPaths ||
      !sameRepoPathList(memSessionForRepos.repoPaths, task.repoPaths));
  // task 保命轮换（OOM 根治 + 2026-09-07 双条件防过矫）：增量水位超线 **并且**
  // 堆过半才强制起新 agent。新 agent 走正常 fresh 路径（artifact + 任务元信息
  // 就是接力棒），只扔 SDK 会话缓存；sessionInputTokens 在
  // setTaskSessionAgentId(新 id) 时清零，见 task-fs。
  // 2026-09-24 加速度水位：只认 sessionInputTokens（老任务 total 再大也不误杀），
  // run 内探针（mid-run）不动，只收边界这两处。
  const rotationDue =
    shouldRotateSession(rotationUsageOf(task)) ||
    isPerfRotationDue(rotationUsageOf(task));
  if (rotationDue) {
    log.info(`task=${task.id} 会话累计 input 超水位、推进强制起新 agent`);
    // 轮换频率取证（速度水位校准用）。mem/perf 双旗 + 堆值见 rotation.log 注释。
    appendTimingLog("rotation.log", [
      `${new Date().toISOString()} [rotation] task=${task.id} via=advance-force-new mem=${shouldRotateSession(rotationUsageOf(task))} perf=${isPerfRotationDue(rotationUsageOf(task))} heap=${heapPressure().ratio.toFixed(2)} sessionInputTokens=${rotationUsageOf(task).sessionInputTokens ?? -1}`,
    ]);
  }
  let effectiveForceNewAgent =
    !reuseAgent ||
    ACTION_FRESH_AGENT_DEFAULT[actionType] ||
    reposDrifted ||
    rotationDue;

  const currentTaskProviderId = await resolveProviderIdFromDisk(task);

  // V2a 复用防线（审稿必查）：切提供方后内存旧会话还在。
  // 下轮用户若勾着「续用当前 agent」，不拦就会往旧提供方的会话里 send（拿旧凭据干活）。
  // 只认阳性信号：会话记了 providerId 且跟当前对不上 → 关旧会话、强制 fresh，无视 reuse 勾选。
  // 没记 providerId 的老会话不猜（锚点缺失也可能是正常空闲态，乱 fresh 会打断复用单测与正常续接）；
  // 切提供方时 setTaskProvider 会同步关掉内存旧会话，所以老会话也漏不掉。
  {
    const memSession = agentSessions.get(task.id);
    const memProviderId = memSession?.providerId;
    if (memSession && memProviderId) {
      if (!isSameProvider(memProviderId, currentTaskProviderId)) {
        console.warn(
          `[task-runner] task=${task.id} 提供方已切（${memProviderId}→${currentTaskProviderId}）、复用强制 fresh`,
        );
        closeTaskSession(task.id, memSession.agentId, {
          expectedSessionInstanceId: memSession.instanceId,
        });
        effectiveForceNewAgent = true;
      }
    }
  }

  // 续用要求「本轮选的模型与参数（含 fast / thinking）== 会话实际在用的模型」：
  // 只要模型 id 或参数变了就强制 fresh，确保下一次推进立即生效，不会沿用旧模型或旧参数。
  {
    const memSession = agentSessions.get(task.id);
    const wantedModel = model ?? resolveSessionModel(task);
    const sessionModel = memSession?.model;
    const sessionModelId = memSession?.modelId;
    const modelMismatch = wantedModel?.id?.trim()
      ? sessionModel
        ? !modelEquals(sessionModel, wantedModel)
        : Boolean(sessionModelId && sessionModelId !== wantedModel.id)
      : false;
    if (modelMismatch && wantedModel) {
      console.warn(
        `[task-runner] task=${task.id} 模型或参数已切（${sessionModelId ?? sessionModel?.id ?? "?"}→${wantedModel.id}）、复用强制 fresh`,
      );
      effectiveForceNewAgent = true;
    }
  }
  // V0.x：去掉手动「通过」按钮后、推进吸收认可——若当前 action 还在等 ack、推进时先隐式认可它。
  //   放在准入之前 + 认可后重读 task：下面 checkActionPrerequisites 看到的就是
  //   「认可后」状态（当前 action 已 completed）、原准入逻辑一行不用动。
  // V0.11：approve 纯服务端落状态（agent 不需要收信号）、续接 / force-new 同一条路径。
  // 锁内条件写——admission gen + lifecycle + 结构条件；stop 已 cancelled 则拒写、不落「已通过」。
  const pendingAck = task.actions.find(
    (a) => a.id === task.currentActionId && a.status === "awaiting_ack",
  );
  if (pendingAck) {
    const patched = await patchActionIfOwner(
      task.id,
      pendingAck.id,
      { status: "completed" },
      // 此时尚未 claim：用 admission gen + lifecycle 当 owner 门（与 isOpOwner 同形）
      () =>
        getTaskOpGeneration(task.id) === opGen &&
        getChatLifecycle(task.id) === null,
      { currentActionId: pendingAck.id, actionStatus: "awaiting_ack" },
    );
    if (patched) {
      publish(task.id, { kind: "task", task: patched });
      const a = patched.actions.find((x) => x.id === pendingAck.id);
      if (a) publish(task.id, { kind: "action", action: a });
      // owner 语境（advance 启动链、claim 前）——admission lease
      await writeOwnedEventAndPublish(
        task.id,
        () => !isTaskOpStale(task.id, opGen),
        {
          kind: "action_ack",
          actionId: pendingAck.id,
          text: `Action ${pendingAck.type} n=${pendingAck.n} 已通过（推进时自动认可）`,
          meta: { decision: "approve" },
        },
      );
    }
    // 条件失败（stop 已 cancelled / 并发处理）或成功：都重读最新 task 继续
    task = (await getTaskMeta(task.id)) ?? task;
  }

  // 终态 repoStatus 拒推进（须在准入前；盘上 fresh）
  await assertTaskNotTerminalForAdvance(task.id);

  // 堆内存门（OOM 根治）：高压直接拒本次推进、保服务不死。友好错误上浮到 UI。
  assertHeapOk("本次推进");

  // 1) 准入条件（V0.6 门槛 1）：host 按任务仓库 remote 现推（多实例不一致会 throw）
  //    脚本仓不参与推导（不 ship、origin 可能挂在别的实例）
  const effectiveGitHost =
    (await resolveEffectiveGitHost(task.repoPaths, task.scriptRepoPaths)) ??
    undefined;
  // 入口没带 gitToken（飞书群推进的 bootArgs 就没有）≠ 没配：回落服务端 config.json 再判，
  // 否则群里「推进 提测」会被「ship 需要配 PAT」拦下，尽管设置页明明配了；
  // 与会话启动 / 恢复（internalStartAgent / resumeTaskSession）同口径。两头都没有才真拒。
  const admissionGitToken = await resolveSessionGitToken({ gitToken });
  const pre = checkActionPrerequisites(task, actionType, {
    gitHost: effectiveGitHost,
    gitToken: admissionGitToken,
  });
  if (!pre.ok) {
    throw new Error(`准入条件不满足：${pre.reason}`);
  }

  // 1.5) wk-harness 前置门禁（只对团队 wk 系 action 生效）：
  //   context-init 幂等初始化仓库级上下文 → command preflight。
  //   preflight 非 0 = 规范里的 fallback preflight 硬拦——**不 append action、不起 agent**。
  //   其余一切降级（没配 doc_repo / 没装 python3 / 文档仓无该 REQ-ID 目录）只写一条提示。
  //   放在 appendAction 之前：拦下时盘上不留 running action、任务状态干净。
  await runWkAdvanceGate(task, customDef, () => !isTaskOpStale(task.id, opGen));

  // 2) appendAction：写一条新 ActionRecord、task.runStatus 自动转 running
  // 新推进 = 新意图：作废上一轮残留的停止请求，避免误杀本次启动。
  // V1：lifecycle 进行中或 gen 已 bump（stop 已完成）都不得继续 append。
  await abortIfTaskOpStale(task.id, opGen);
  // owner 在第一个接管副作用（appendAction 写 running）之前
  // 同步 claim——覆盖前任 = 换主，在飞旧启动链的中间检查点会发现失主让位。
  // claim 失败（admissionGen 已被 revoke）= stop 已 bump、语义同 abortIfTaskOpStale。
  // 的线性化前提「claimant 在 claim 之后必有过锁状态写」由紧随的 appendAction
  // （withTaskLock 内写 running）保证：即使前任的 commit rename 落在 claim 之后，
  // 本次 appendAction 的写也排在同一把锁之后覆盖它。
  const opHandle = claimTaskOp(task.id, opGen);
  if (!opHandle) throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
  ctx.opHandle = opHandle;
  await failpoint("advance.afterClaim");
  pendingStopRequests.delete(task.id);
  // P2：锁内 guard=isOpOwner——claim 后、拿锁前若 stop 已 revoke，
  // 拒写、不产生幽灵 action（与 stop 重读收尾互斥闭环，见 stop-task）。
  const created = await appendAction(
    task.id,
    {
      type: actionType,
      userInstruction,
      agentModel: model,
      // 跑在哪家快照：只记确定的（task.provider 为空不记、不猜）；
      // 切家后旧 action 认得出来，resolveSessionModel 自动回退新家默认
      agentProvider: task.provider?.trim() || undefined,
      // V0.x：仅 dev 带推送方式（appendAction 内部也按 type 过滤）
      devPushMode: actionType === "dev" ? devPushMode : undefined,
      // V0.9：仅 custom 带定义 id + label 快照（appendAction 内部也按 type 过滤）
      customActionId: actionType === "custom" ? customActionId : undefined,
      customLabel: actionType === "custom" ? customDef?.label : undefined,
    },
    { guard: () => isOpOwner(opHandle) },
  );
  if (!created) {
    // guard 拒写 / task 不存在 → 统一按 stale 让位
    throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
  }
  const { task: taskAfterAppend, action } = created;
  // action 已落盘——此后任何抛错由 finalizeFailedStartIntent 收尾
  ctx.actionId = action.id;
  // 保命轮换提示：水位强制起新 agent 时给事件流留一条灰字，用户有预期。
  if (rotationDue) {
    await writeOwnedEventAndPublish(task.id, () => isOpOwner(opHandle), {
      kind: "info",
      text: SESSION_ROTATION_INFO_TEXT,
    });
  }
  await failpoint("advance.afterAppend");
  publish(task.id, { kind: "task", task: taskAfterAppend });
  publish(task.id, { kind: "action", action });
  // owner 语境（已 claim）——opHandle lease
  // 日常轻量态（无飞书链接）：首次推进落一条 info，告知用户直接在原仓当前分支干活（只写一次、不刷屏）
  if (
    action.n === 1 &&
    isLightweightDailyTask(taskAfterAppend) &&
    !isWorktreeTask(taskAfterAppend)
  ) {
    await writeOwnedEventAndPublish(
      task.id,
      () => isOpOwner(opHandle),
      {
        kind: "info",
        actionId: action.id,
        text: "日常任务：直接工作在原仓当前分支",
      },
    );
    await abortIfTaskOpStale(task.id, opGen);
  }
  await writeOwnedEventAndPublish(
    task.id,
    () => isOpOwner(opHandle),
    {
    kind: "action_start",
    actionId: action.id,
    text: `开始 ${actionDisplayLabel(action)}（${action.type}）n=${action.n}${
      userInstruction.trim().length > 0 ? `\n用户指令：${truncate(userInstruction, 200)}` : ""
    }`,
    meta: { type: actionType, n: action.n, artifactPath: action.artifactPath },
    },
  );
  await abortIfTaskOpStale(task.id, opGen);

  // 3) branch checkout 挂接（仅 build action、V0.6.1 每次都 inject 多仓 idempotent hint）
  //    V0.10：隔离工作区 task 不注入——分支已由 runner 在 worktree 里确定性检出、
  //    agent 不需要（也不该）自己 checkout
  let branchCheckoutHint: string | undefined;
  if (actionType === "build" && !isWorktreeTask(taskAfterAppend)) {
    const planned = planBranchesForBuild(taskAfterAppend);
    if (planned) {
      // 仅新仓 upsert（已存在的保留 baseBranch 历史值、不覆盖）
      // 非 worktree build 的 upsert 同样带 admission lease finalGuard
      const existingRepos = new Set(
        (taskAfterAppend.gitBranches ?? []).map((b) => b.repoPath),
      );
      for (const info of planned.infos) {
        if (!existingRepos.has(info.repoPath)) {
          await upsertGitBranch(task.id, info, () => isOpOwner(opHandle));
        }
      }
      branchCheckoutHint = planned.promptHint;
    }
    await abortIfTaskOpStale(task.id, opGen);
  }

  // 4) 决定路由（V0.11：续接 = 对存活会话 agent.send [NEXT_ACTION]、没会话 / force-new = 起新 agent；
  //    V0.11.1：内存会话丢了但有落盘锚点 → sendToTaskSession 内部 Agent.resume 接回）
  const existingSession = agentSessions.get(task.id);
  const activeRun = runningTasks.get(task.id);
  if (
    (existingSession || task.sessionAgentId) &&
    !activeRun &&
    !effectiveForceNewAgent
  ) {
    // V0.6.6 热更：agent 会话期间用户可能在详情页改了 role / title / feishuStoryUrl
    // diff 启动快照、有变才拼一段 [TASK_UPDATED] 注入；注入后把快照推进到当前值、避免下次重复告知同一变更
    //（resume 场景没有旧快照可 diff、跳过 hint——resume 后的快照即当前值）
    // A4: 计算差量但不提前推进快照；只有 sendResult === "sent" 才提交，防止发送失败吞掉变更。
    const nextSnapshot = captureTaskFieldsSnapshot(taskAfterAppend);
    const taskUpdateHint = existingSession
      ? buildTaskUpdateHint(taskAfterAppend, existingSession.startSnapshot)
      : undefined;
    // V0.6.27：续接载荷附本 action 的完整 playbook——super prompt 只注入了启动时那个
    // action 的指令、续接的新 action（哪怕同类型）以载荷这份为准
    const actionPlaybook = await loadActionPrompt(action, taskAfterAppend);
    await abortIfTaskOpStale(task.id, opGen);
    // B1: buildAgentMessage 作为唯一信封（负责 [NEXT_ACTION] 头与附件块），内层只传正文
    const sendResult = await sendToTaskSession(
      taskAfterAppend,
      buildAgentMessage({
        kind: "next_action",
        text: buildNextActionBody({
          action,
          userInstruction,
          skillDirective,
          branchCheckoutHint,
          taskUpdateHint,
          actionPlaybook,
        }),
        nextActionId: action.id,
        nextActionType: action.type,
        nextN: action.n,
        nextArtifactPath: action.artifactPath ?? "",
        imagePaths: attachedImagePaths,
        attachmentPaths: attachedFilePaths,
      }),
      { errorActionId: action.id, creds: { apiKey, gitToken }, opGen },
    );
    // stale ≠ 无会话——绝不能降级 force-new（会再起一个 agent 覆盖后继）
    if (sendResult === "sent") {
      if (existingSession) {
        existingSession.startSnapshot = nextSnapshot;
      }
      // 续接 run 的共享写由 consume 的 observer handle 门控；
      // owner 号立即释放——不许挂着违反 I4（owner 要么属活 op、要么 null）。
      releaseTaskOpIf(opHandle);
      return { action };
    }
    if (sendResult === "stale") {
      await abortIfTaskOpStale(task.id, opGen);
    }

    // no_session / send_failed → 降级 force-new
    console.warn(
      `[task-runner] advanceTask: task=${task.id} 会话续接失败（${sendResult}）、降级 force-new-agent`,
    );
  }

  // 5) 没会话 / forceNewAgent / 续接失败：起新 agent
  await abortIfTaskOpStale(task.id, opGen);
  if (activeRun) {
    forkPendingTasks.add(task.id);
    activeRun.cancel();
    const stopped = await waitForTaskToStop(task.id, 5000);
    if (!stopped) {
      console.warn(
        `[task-runner] advanceTask: task=${task.id} 旧 agent 没在 5s 内停、强清 runner state 继续`,
      );
      forceClearStaleRunnerState(task.id);
    }
    // 收尾被新 agent 取代的旧非终态 action（排除本次刚 appendAction 的新 action、否则误伤）
    await finalizeStaleActions(task.id, "cancelled", action.id);
  }
  // 旧会话（如有）关掉：新 agent 马上在同一 worktree 起 shell、不 reap（V0.6.8 误杀坑）
  closeTaskSession(task.id, undefined, { reap: false });
  // 起新 agent 跑新 action 前、作废上一个 agent 没答完的孤儿 ask（不清掉
  // 前端会弹失效的旧问题弹窗、用户答了必报错；严重时还把 runStatus 打回 error 死循环）。
  // 推进是「开新 action」语义、不续传旧问题（用户主动换方向 = 放弃旧断点）、只清孤儿、忽略返回值。
  cancelPending(task.id);
  await supersedePendingAsks(task.id, "推进新阶段");
  await abortIfTaskOpStale(task.id, opGen);
  await failpoint("advance.beforeHandoff");
  await internalStartAgent({
    task: taskAfterAppend,
    action,
    userInstruction,
    skillDirective,
    attachedImagePaths,
    attachedFilePaths,
    branchCheckoutHint,
    apiKey,
    model,
    gitToken,
    opGen,
    opHandle,
  });

  return { action };
};

/**
 * V0.11.9「输入条唤醒当前 action」（原「重启当前阶段」按钮退役后的替身、用户拍板
 * 「底部输入条就能覆盖重启、别多一条 action 链」）：
 *
 * 场景：当前 action 停在 error / cancelled（会话接不回）、用户在输入条说话 →
 * 起新 agent **原地续同一个 action**（不 append 新 action）、用户消息进指令
 * （纯提问先答疑、指令按它执行、最后交卷）。question 路由的恢复分支调用。
 */
export interface ResumeCurrentActionInput {
  task: Task;
  userMessage: string;
  imagePaths?: string[];
  /** 用户随消息附的文件 / 目录绝对路径（v1.1.x 任务输入条也能附路径） */
  attachmentPaths?: string[];
  apiKey: string;
  /** 模型优先级：forceModel → 同家 action.agentModel → task.model → 这里的兜底（bootArgs.model） */
  fallbackModel: ModelSelection;
  /** 用户在输入条显式选的模型（V0.13.x：换模型唤醒、最高优先——用户意图就是换个模型继续干） */
  forceModel?: ModelSelection;
  gitToken?: string;
  /**
   * 路由入场时同步捕获的 admission token。
   * 缺省则导出入口在进串行队列前同步取。
   */
  opGen?: number;
  /**
   * 状态已写成 running 并 publish 之后立刻回调（Agent.create / worktree 之前）。
   * question 路由用它让 HTTP 在输入条该锁的时候就返回 running 快照；
   * 缺省不阻塞。回调里不要 throw——后面还要起 agent。
   */
  onRunningCommitted?: (task: Task) => void;
  /** 来自 task-question-inject 的回合记忆接力，避免在外层与 internalStartAgent 之间重复注入或重复结算 */
  memoryHandoff?: TaskMemoryHandoff;
  /**
   * 「别人写的内容在驱动」的一轮（所有者空 @ 引用了别人的消息等）：唤醒出来的新 agent 这一轮登记「群成员触发」标记
   * （scope 见 {@link foreignContentScope}，缺省 desktop），见 non-owner-turn-guard。
   * 两类调用方会带它：输入条唤醒（task-question-inject，所有者空 @ 引用别人）、run 内水位的「自动压缩续接」接力（consumeSessionRun，
   * 那是**同一轮**的续接，标记跟着新 agent 走）。
   */
  foreignContentTurn?: boolean;
  /**
   * 配合 {@link foreignContentTurn}：新启动登记的标记范围。缺省 `desktop`（输入条唤醒：所有者自己的会话、只拒电脑操作）；
   * 压缩续接要**原样沿用**旧一轮的范围——旧标记是 `all`（提示词开关开着的群非属主轮：系统工具整体硬拒）时，续上的那一轮也得是 `all`，
   * 不能被降成 desktop（第十五轮评审 P3-2）。
   */
  foreignContentScope?: NonOwnerTurnScope;
  /** A3：写入 running 前锁定的唤醒原因（review / interrupted / rotate） */
  wakeReason?: ResumeActionWakeReason;
}

export const resumeCurrentActionWithMessage = async (
  input: ResumeCurrentActionInput,
): Promise<void> => {
  // 同 advance——进 runAdvanceExclusive 排队前同步捕获 admission token
  const opGen = input.opGen ?? getTaskOpGeneration(input.task.id);
  return runAdvanceExclusive(input.task.id, () =>
    resumeCurrentActionInner({ ...input, opGen }),
  );
};

const resumeCurrentActionInner = async (
  input: ResumeCurrentActionInput,
): Promise<void> => {
  // 同 advance——claim 后、handoff 前抛错要收尾启动意图
  const ctx: StartIntentCtx = {};
  try {
    return await resumeCurrentActionCore(input, ctx);
  } catch (err) {
    await finalizeFailedStartIntent(input.task.id, ctx);
    throw err;
  }
};

const resumeCurrentActionCore = async (
  input: ResumeCurrentActionInput,
  ctx: StartIntentCtx,
): Promise<void> => {
  // 由导出入口传入（禁止出队后自取）
  const opGen = input.opGen!;
  await assertNoUpdatePendingRestart();
  abortRunningCheck(input.task.id);
  const fresh = await getTaskMeta(input.task.id);
  if (!fresh) throw new Error("task 不存在、无法唤醒当前 action");
  // 终态拒唤醒（盘上 fresh）
  await assertTaskNotTerminalForAdvance(fresh.id);

  const actionId = fresh.currentActionId;
  const action = fresh.actions.find((a) => a.id === actionId);
  if (!action) throw new Error("当前没有可唤醒的 action");

  // owner 必须在**第一个接管副作用之前**取得（同步、无 await）——
  // 下面马上要关旧会话 / 写 running；claim 太晚（旧实现在 create/send 串行段才领）
  // 会留下「本唤醒已接管改状态、owner 仍是前任」的长窗口：前任 create/send
  // 失败的 catch 仍认为自己是 owner、把共用 action/task 写成 error。
  // claim 覆盖前任 = 换主；handle 贯穿传给 internalStartAgent。
  const opHandle = claimTaskOp(fresh.id, opGen);
  if (!opHandle) throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
  ctx.opHandle = opHandle;
  await failpoint("resume.afterClaim");
  // resume 复用当前 action——claim 起它就归本意图收尾
  ctx.actionId = action.id;

  // 旧 run 残留（理论上没有、调用方已判）→ 停干净再起
  const existingRecord = runningTasks.get(fresh.id);
  if (existingRecord) {
    forkPendingTasks.add(fresh.id);
    existingRecord.cancel();
    const stopped = await waitForTaskToStop(fresh.id, 5000);
    if (!stopped) forceClearStaleRunnerState(fresh.id);
  }
  // 换新 agent、旧会话关掉（reap 下一行显式扫）
  closeTaskSession(fresh.id, undefined, { reap: false });
  cancelPending(fresh.id);
  // 只即时扫、跳过 2.5s 二次扫——新 agent 马上会在同仓拉 shell，延迟扫会误杀
  reapTaskOrphans(getTaskWorkRepoPaths(fresh), { delayedRescan: false });

  // 作废旧 agent 没答完的 ask（返回未答问题、新 agent 断点续传重问）
  const pendingQuestions = await supersedePendingAsks(fresh.id, "输入条唤醒当前阶段");

  // 唤醒 = 新启动意图：作废残留停止标记（同 advanceTask appendAction）。
  // V1：lifecycle / gen bump 任一命中都不得继续。
  await abortIfTaskOpStale(fresh.id, opGen);
  pendingStopRequests.delete(fresh.id);

  await failpoint("resume.beforeStatusWrite");
  // 两段裸写合一——锁内条件事务复查 isOpOwner；返 null = 让位（不留 running 复活窗）
  const patchedTask = await patchActionAndRunStatusIfOpFresh(
    fresh.id,
    action.id,
    "running",
    "running",
    () => isOpOwner(opHandle),
    { currentActionId: action.id },
  );
  if (!patchedTask) {
    releaseTaskOpIf(opHandle);
    throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
  }
  const patchedAction =
    patchedTask.actions.find((a) => a.id === action.id) ?? action;
  publish(fresh.id, { kind: "task", task: patchedTask });
  publish(fresh.id, { kind: "action", action: patchedAction });
  // 先 publish 再通知 HTTP：同一客户端 SSE 至少已经入队 running 帧。
  try {
    input.onRunningCommitted?.(patchedTask);
  } catch (err) {
    console.warn(
      `[task-runner] onRunningCommitted 抛错（忽略）task=${fresh.id}`,
      err,
    );
  }
  let startTask = patchedTask;

  // 唤醒当前 Action 也重新确认测试任务所在分支；否则用户在两轮之间手动切仓库，
  // 新 agent 会在错误分支继续。这里已有 opHandle，直接用 owner lease。
  if (
    isTestingRequirementTask(startTask) &&
    testingTaskConfiguredBranchRepoPaths(startTask).length > 0
  ) {
    const infos = await runPrepareTestingTaskBranches(
      startTask,
      () => isOpOwner(opHandle),
      () => releaseTaskOpIf(opHandle),
    );
    for (const info of infos) {
      await upsertGitBranch(fresh.id, info, () => isOpOwner(opHandle));
    }
    startTask = (await getTaskMeta(fresh.id)) ?? startTask;
    await abortIfTaskOpStale(fresh.id, opGen);
  }

  // owner 语境（resume 链已 claim）——opHandle lease
  await writeOwnedEventAndPublish(
    fresh.id,
    () => isOpOwner(opHandle),
    {
      kind: "info",
      actionId: action.id,
      text: `已唤醒当前 ${actionDisplayLabel(action)} 阶段（n=${action.n}）、新 agent 接手继续`,
      meta: {
        resumedActionId: action.id,
        actionType: action.type,
        n: action.n,
        subkind: "boot",
      },
    },
  );
  await abortIfTaskOpStale(fresh.id, opGen);

  // 隔离工作区 task → 确保 worktree 在（可能被手删过）；依赖拷贝 defer 给 internalStartAgent
  if (isWorktreeTask(startTask)) {
    // resume 链已 claim——resource lease 用 opHandle；让位不吞
    let ensured;
    try {
      await writeOwnedEventAndPublish(
        fresh.id,
        () => isOpOwner(opHandle),
        { kind: "info", actionId: action.id, text: "正在准备工作区…", meta: { subkind: "boot" } },
      );
      ensured = await ensureTaskWorktrees(startTask, () => isOpOwner(opHandle), {
        deferDepClone: true,
      });
    } catch (err) {
      if (err instanceof WorktreeLeaseLostError) {
        releaseTaskOpIf(opHandle);
        throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
      }
      throw err;
    }
    // resume 链 upsert 带 opHandle finalGuard
    const existingRepos = new Set(
      (startTask.gitBranches ?? []).map((b) => b.repoPath),
    );
    for (const info of ensured.infos) {
      if (!existingRepos.has(info.repoPath)) {
        await upsertGitBranch(fresh.id, info, () => isOpOwner(opHandle));
      }
    }
    startTask = (await getTaskMeta(fresh.id)) ?? startTask;
    await abortIfTaskOpStale(fresh.id, opGen);
  }

  let branchCheckoutHint: string | undefined;
  if (action.type === "build" && !isWorktreeTask(startTask)) {
    const planned = planBranchesForBuild(startTask);
    if (planned) {
      const existingRepos = new Set(
        (startTask.gitBranches ?? []).map((b) => b.repoPath),
      );
      for (const info of planned.infos) {
        if (!existingRepos.has(info.repoPath)) {
          // resume 的非 worktree build upsert 同样带 opHandle finalGuard
          await upsertGitBranch(fresh.id, info, () => isOpOwner(opHandle));
        }
      }
      branchCheckoutHint = planned.promptHint;
      startTask = (await getTaskMeta(fresh.id)) ?? startTask;
    }
    await abortIfTaskOpStale(fresh.id, opGen);
  }
  const startAction =
    startTask.actions.find((a) => a.id === action.id) ?? patchedAction;

  // 模型：用户显式选的（forceModel）最优先——V0.13.x 修「换模型说话被锁进只读答疑」：
  // 换模型唤醒 = 用户想换个模型继续干活；没显式选才沿用该 action 当初的 agentModel
  //（唤醒是「接着干」、不该悄悄换模型）、再退 task.model、最后兜 bootArgs 默认
  // 选哪个、要不要连提供方戳一起写回，统一走 planResumeModel——跟说话条的
  // resolveSessionModel 同一道跨家守卫（异家戳的旧模型 id 不拿来起新家 agent）。
  const { model, writeBack } = planResumeModel({
    forceModel: input.forceModel,
    action: startAction,
    task: startTask,
    fallbackModel: input.fallbackModel,
  });

  // 把本次实际启动的模型写回 action.agentModel：换模型唤醒（forceModel）跟当初的
  // agentModel 不同、不写回的话说话条会一直显示该 action 当初的旧模型、
  // 与实际在跑的模型不符（task-model.resolveSessionModel 以 agentModel 为单一来源）。
  // 模型和 agentProvider 戳必须一起写：只写模型的话，切过家的老任务里旧家戳会让
  // 刚写回的新家模型被跨家守卫跳过，说话条照样回退成 task.model（v1.9.26 线上实录）。
  if (writeBack) {
    const modelPatched = await patchActionIfOwner(
      fresh.id,
      action.id,
      writeBack,
      () => isOpOwner(opHandle),
    );
    if (modelPatched) {
      publish(fresh.id, { kind: "task", task: modelPatched });
      const modelPatchedAction = modelPatched.actions.find(
        (a) => a.id === action.id,
      );
      if (modelPatchedAction) {
        publish(fresh.id, { kind: "action", action: modelPatchedAction });
      }
    }
  }

  await abortIfTaskOpStale(fresh.id, opGen);
  await internalStartAgent({
    task: startTask,
    action: startAction,
    userInstruction: buildResumeActionInstruction(
      startTask,
      startAction,
      pendingQuestions,
      input.userMessage,
      input.imagePaths,
      input.attachmentPaths,
      {
        wakeReason: input.wakeReason ?? (action.status === "awaiting_ack" ? "review" : "interrupted"),
        omitNoKeepAliveLine: true,
      },
    ),
    branchCheckoutHint,
    apiKey: input.apiKey,
    model,
    gitToken: input.gitToken,
    opGen,
    opHandle,
    ...(input.foreignContentTurn
      ? { foreignContentTurn: true, ...(input.foreignContentScope ? { foreignContentScope: input.foreignContentScope } : {}) }
      : {}),
    ...(input.memoryHandoff ? { memoryHandoff: input.memoryHandoff } : {}),
  });
};

/**
 * V0.6 ack：approve / revise 当前 action（V0.11 改 send 送达）
 *
 * - approve：纯服务端落状态（action → completed）、agent 不需要收信号
 * -（历史）revise 通道已并入 question route 统一消息、见 V0.13.x
 *   续同一会话让 agent 处理；没有可续接的会话（已退出 / 服务重启）→ 抛错让用户重启 / 推进
 */
// V0.13.x：acknowledgeAction 已退役——「再聊聊」（revise）并入 question route 统一消息
//（AI 自主二分类）；approve 语义由推进时自动认可（advanceTask 开头的隐式 approve）承担。

// joinTerminalOpResources / cancelSchedulesWithNotice 已拆至 task-lifecycle-helpers.ts

/** 归档收尾：释放会话缓存。回报「是否放掉了」给客户端 toast；永不抛。 */
const releaseSessionCacheForArchive = async (task: Task): Promise<boolean> => {
  try {
    const res = await releaseArchivedTaskSessionCache({
      id: task.id,
      mode: task.mode === "chat" ? "chat" : "task",
      sessionAgentId: task.sessionAgentId,
    });
    return res.status === "released";
  } catch (err) {
    console.warn(`[task-runner] archiveTask: 释放会话缓存失败（忽略）task=${task.id}`, err);
    return false;
  }
};

/**
 * 归档 / 取消归档，并回报「服务端实际做了什么」（第三轮 review D2b-06 / D2b-03）：
 * 归档（task 模式 + 隔离 worktree）：停机 → 取消定时 → 停预览 → WIP 快照后删 worktree（feature 分支保留）→ 落标记；取消归档只翻标记，下次推进自动重建。
 *
 * - `report.worktree`：工作区清理的真实结果（清了 / 快照失败而保留了哪些目录）。此前归档 toast 由客户端按
 *   任务形状预测「已清理隔离工作区」，服务端快照失败时其实保留了目录——文案与行为不同源；
 * - `report.cancelledSchedules` / `restoredSchedules`：归档取消了几条定时、取消归档还原了几条。
 */
export const archiveTaskWithReport = async (
  taskId: string,
  archived: boolean,
): Promise<{ task: Task; report: ArchiveReport } | null> => {
  const { setTaskPinArchive } = await import("./task-fs");
  const report = emptyArchiveReport();
  // false 分支只是翻标记、不重建 worktree（下次推进重建）；别在这里加“恢复即重建”，会拖慢取消归档并引入并发写竞态。
  if (!archived) {
    const restoredTask = await setTaskPinArchive(taskId, { archived: false });
    if (!restoredTask) return null;
    // 先翻标记再还原定时：还原后若恰好到点，投递时不能再被「会话已归档」永久失败兜住
    try {
      const outcome = await restoreArchiveCancelledSchedulesDetailed(taskId);
      report.restoredSchedules = outcome.restored;
      // Q9-06：已过点（记为已错过）/ 已用满次数（记为已结束）的也要如实回报——归档时承诺过「取消归档可恢复」
      report.missedSchedules = outcome.missed;
      report.endedSchedules = outcome.ended;
      const restoreParts = restoreScheduleParts(report);
      if (restoreParts.length > 0) {
        // eslint-disable-next-line no-restricted-syntax -- 豁免：取消归档是用户直接操作，非 owner 语境、无 lease 可带；事件只是「定时已恢复 / 已过点」的提示
        await writeEventAndPublish(taskId, {
          kind: "info",
          text: `已取消归档，${restoreParts.join("、")}`,
          meta: buildScheduleInfoMeta("*", "restored"),
        });
      }
    } catch (err) {
      console.warn(`[task-runner] 取消归档：还原定时失败（忽略）task=${taskId}`, err);
    }
    return { task: restoredTask, report };
  }
  const task = await getTaskMeta(taskId);
  if (!task) return null;
  // R14 Q7a-03：要清隔离工作区的归档，先占 finalizing lifecycle（与 finalize 同一套互斥）——
  // 期间 isOpOwner 全 false，新推进 / 问答 / 预热拿不到合法 claim；stop / DELETE / finalize / reopen 在飞则占不到 → 409，
  // 而且此时还没动定时（占不到就整个归档不发生，不留「定时已取消、任务没归档」的半截状态）。
  // chat / 非 worktree 的归档只翻标记、不清任何东西，不占。
  const needsCleanup = task.mode !== "chat" && isWorktreeTask(task);
  if (needsCleanup && !beginChatLifecycle(taskId, "finalizing")) {
    throw new TaskCleanupInProgressError(
      getChatLifecycle(taskId) === "deleting"
        ? "任务正在删除、请稍后再试"
        : "任务正在停止 / 终结 / 恢复、请稍后再试",
    );
  }
  try {
    // 归档 = 这个会话不再「活着」：定时一起取消（否则归档的会话会被定时消息悄悄唤醒）。
    // 取消不是永久的：被取消的记录带还原信息，取消归档时恢复（D2b-03）。
    // 放在所有分支之前：chat / 非 worktree 的早退路径也要取消。best-effort，失败不挡归档
    report.cancelledSchedules = await cancelSchedulesWithNotice(
      taskId,
      "会话已归档",
      "archived",
      (n) => `会话已归档，${n} 个定时一并取消（取消归档时会恢复）`,
      { restorable: true },
    );
    // 内置浏览器会话（标签页 / 登录态之外的运行时：视图、CDP、缓冲）随归档释放；best-effort、无桌面壳时无操作。
    // 放在取消定时之后、早退分支之前：chat / 非 worktree 的早退路径同样要释放
    closeBrowserSession(taskId);
    // 电脑操作控制权与悬浮条同样随归档释放，避免任务归档后继续占锁
    cancelComputerTask(taskId);
    // 非任务模式 / 非隔离工作区任务：只翻标记（chat 沿用“后台继续跑”语义）
    // （条件字面保持原样：tests/schedule-wiring-contract 钉着「取消定时在这个早退之前」）
    if (task.mode === "chat" || !isWorktreeTask(task)) {
      const flagged = await setTaskPinArchive(taskId, { archived: true });
      if (!flagged) return null;
      // 归档后的收尾（best-effort、先翻标记再做：失败也不影响归档本身）：
      // ① 停预览——chat / 非隔离任务一样能起过 dev server，原先这条早退路径漏了；
      // ② 释放会话缓存——会话空闲才动，在忙（仍在后台跑）的不碰
      try {
        await stopPreviewsForTask(taskId);
      } catch (err) {
        console.warn(`[task-runner] archiveTask: 停预览失败（忽略）task=${taskId}`, err);
      }
      report.sessionCacheReleased = await releaseSessionCacheForArchive(task);
      return { task: flagged, report };
    }
    return await archiveWorktreeTaskLocked(task, report);
  } finally {
    if (needsCleanup) endChatLifecycle(taskId, "finalizing");
  }
};

/**
 * 归档的「停机 + 清隔离工作区」段——调用方（archiveTaskWithReport）已占 finalizing lifecycle。
 * 协议：revoke 在途启动意图 → cancel → join 启动链 / 资源 job（超时 quarantine）→ 等真停 → 收尾 action → 停预览 → 删 worktree（原先与 finalizeTask 共用，finalizeTask 已随 A2 删除、归档是唯一的终结路径）。
 */
const archiveWorktreeTaskLocked = async (
  task: Task,
  report: ArchiveReport,
): Promise<{ task: Task; report: ArchiveReport } | null> => {
  const taskId = task.id;
  // 分段计时：归档 PATCH 是同步链路、用户在等——哪一段慢要能从日志里直接看出来（总耗时 ≥2s 才打、不刷屏）
  const stepStartedAt = Date.now();
  const stepMarks: Array<[string, number]> = [];
  let stepLast = stepStartedAt;
  const markStep = (name: string): void => {
    const now = Date.now();
    stepMarks.push([name, now - stepLast]);
    stepLast = now;
  };
  // R14 Q7a-03：revoke 在途启动意图——归档前入场的推进 / 预热 / 依赖克隆拿的是旧 opGen，此后再 claim 一律失败；
  // 没有这一步它们会和下面的 removeTaskWorktrees 并行写同一批目录。
  revokeTaskOps(taskId);
  // 与 archiveTaskWithReport 同款动态 import（task-fs ↔ task-runner 有循环依赖，见 Q7a-09，本轮不动）
  const { setTaskPinArchive } = await import("./task-fs");
  // 有活就停：cancel 只是发信号、下面等真停再删（原先与已删的 finalizeTask 同协议）。
  // pendingStopRequests：cancel 在 Agent.create→runningTasks.set 窗口走的是“记标记让启动链自裁”分支——启动链还在飞（isTaskStarting）时
  // 删等于亲手掐信号，迟到的 create 会注册成功又不自裁、然后边写边删，所以那种情况留着（迟到链自裁时自己消费）。
  // 但启动链已退场（常态：下面 join 已等它归零）还留着就是残留：取消归档后第一次答疑 / 问一问会在 consume 起点被当「启动期停止」静默取消
  //（R14 Q7a-02）——与 stop-task 同口径：无飞行消费者才清（见下面 join 之后）。
  cancelTaskRun(taskId);
  cancelRestrictedQuestions(taskId);
  // 归档同清排队：休眠任务的问题不等它醒，醒了重问（条目带 boot.apiKey，不留内存）
  clearGroupQuestionQueue(taskId);
  clearTalkQueue(taskId);
  clearCorrelatedEntries(taskId);
  // R14 Q7a-03：join 启动链 + 资源 job——kickoffDeferredDepClone 等最长 15 分钟的依赖初始化就在 worktree 里跑，
  // 先 revoke 掉它们的子进程再等退场；等满仍没退 → quarantine，下面不删目录（fail-closed，与 finalize 同契约）。
  const quarantined = await joinTerminalOpResources(taskId);
  markStep("join");
  // 两个 wait 相互独立、失败都吞，并行等（串行最长挂 16s，归档 PATCH 一直悬着体验差）
  await Promise.all([
    waitForTaskToStop(taskId, 8000).catch(() => {}),
    waitForRestrictedQuestionsToStop(taskId, 8000).catch(() => {}),
  ]);
  markStep("stop");
  // R14 Q7a-02：启动链已退场才清标记（与 stop-task 同口径）；还在飞（join 超时）则留给它自裁
  if (!isTaskStarting(taskId)) pendingStopRequests.delete(taskId);
  // 只收 running、awaiting_ack 留给恢复后 ack；顺带把问一问留下的 running 状态回 idle
  await finalizeStaleAndIdleLocked(taskId, { toStatus: "cancelled", leaveAwaitingAck: true }).catch(() => null);
  markStep("finalize");
  try {
    await stopPreviewsForTask(taskId);
  } catch (err) {
    console.warn(`[task-runner] archiveTask: 停预览失败（忽略）task=${taskId}`, err);
  }
  markStep("preview");
  // 会话缓存：上面 cancelTaskRun 已关内存会话并（fire-and-forget）清锚点；这里补上「确定清掉 + 删无主 pi 会话文件」
  report.sessionCacheReleased = await releaseSessionCacheForArchive(task);
  markStep("cache");
  // quarantine（join 超时、旧事务还可能写盘）→ fail-closed 不删目录，并如实告诉用户没清
  //（目录原样保留；取消归档后下次推进继续用，或稍后再归档一次清理）
  const removed = quarantined
    ? null
    : await removeTaskWorktrees(task).catch((err) => {
        console.warn(`[task-runner] archiveTask: 清理 worktree 失败 task=${taskId}`, err);
        return null;
      });
  markStep("worktree");
  if (quarantined) {
    // eslint-disable-next-line no-restricted-syntax -- 豁免：归档清理 owner 无条件语义
    await writeEventAndPublish(taskId, {
      kind: "info",
      text: "已归档，但后台还有依赖初始化 / 预热没退出，本次没清理隔离工作区（目录原样保留；取消归档后下次推进会继续用）",
    });
  }
  // 回报给客户端 toast：服务端实际结果（清了 / 保留了哪些），不让客户端再按任务形状预测
  const wtReport = newDeleteWorktreeReport();
  collectWorktreeRemoval(wtReport, removed);
  report.worktree = {
    removed: removed?.removedAny ?? false,
    kept: wtReport.kept,
    snapshotCount: removed?.snapshotRepos.length ?? 0,
  };
  if (removed?.removedAny || (removed?.snapshotFailedRepos.length ?? 0) > 0) {
    // 文案与行为同源（review #2）：快照成功 → 说明落在哪个 ref；快照失败 → 该仓 worktree 已保留、没删
    const { snapshotNote, failedNote } = removed
      ? formatWorktreeCleanupNotes(removed, repoTail)
      : { snapshotNote: "", failedNote: "" };
    // eslint-disable-next-line no-restricted-syntax -- 豁免：归档清理 owner 无条件语义
    await writeEventAndPublish(taskId, {
      kind: "info",
      text: `已归档并清理任务隔离工作区（feature 分支保留在原仓库、取消归档后下次推进会自动重建${snapshotNote}${failedNote}）`,
    });
  }
  const archivedTask = await setTaskPinArchive(taskId, { archived: true });
  markStep("marker");
  const stepTotal = Date.now() - stepStartedAt;
  if (stepTotal >= 2000) {
    console.log(
      `[archive-perf] task=${taskId} total=${stepTotal} ${stepMarks.map(([n, ms]) => `${n}=${ms}`).join(" ")}`,
    );
  }
  return archivedTask ? { task: archivedTask, report } : null;
};

// TaskCleanupInProgressError / reopenTask 已拆至 task-lifecycle-helpers.ts 并从本模块 re-export

// ----------------- 内部：起新 Agent + 消息循环 -----------------

interface StartAgentInput {
  task: Task;
  action: ActionRecord;
  userInstruction: string;
  /** v1.1.x：`/` skill 指引段（已由调用方 buildSkillDirective 拼好、空串 = 没引用） */
  skillDirective?: string;
  attachedImagePaths?: string[];
  attachedFilePaths?: string[];
  branchCheckoutHint?: string;
  apiKey: string;
  model: ModelSelection;
  // V0.6.1 ship action 用：注册 task-scoped action handler 时闭包 PAT
  // Host 在 buildSessionBridges / prompt 注入时按 task.repoPaths 现推
  gitToken?: string;
  /** V1：调用方入场时的 opGen 快照；缺省则在本函数入口取一次 */
  opGen?: number;
  /**
   * / V12：调用方（advance / resume 唤醒）在第一个接管副作用之前 claim 的
   * owner handle——贯穿整条启动链；缺省则受理段自 claim（其它入口路径）。
   */
  opHandle?: TaskOpHandle;
  /**
   * 「别人写的内容在驱动」的一轮（resumeCurrentActionWithMessage 的两类调用方会带：输入条唤醒、run 内水位的压缩续接接力）：
   * agent 起跑（send）前登记「群成员触发」标记（scope 见 {@link foreignContentScope}）、整轮 run 结束后摘。
   * **没带这个标志 = 属主自己的新启动**：首次 send 之前把这个 task 上残留的旧标记清掉（见 internalStartAgent 里 send 之前那一段）。
   */
  foreignContentTurn?: boolean;
  /** 来自 task-question-inject 的回合记忆接力，作为本次新启动的唯一记忆准备与结算入口 */
  memoryHandoff?: TaskMemoryHandoff;
  /** 配合 {@link foreignContentTurn}：登记的标记范围，缺省 `desktop`（压缩续接会原样沿用旧标记的范围，见 ResumeCurrentActionInput.foreignContentScope） */
  foreignContentScope?: NonOwnerTurnScope;
  /** A3：写入 running 前锁定的唤醒原因（review / interrupted / rotate） */
  wakeReason?: ResumeActionWakeReason;
}

// ----------------- V0.11.1：会话桥工厂（handler + notifier、create / resume 共用） -----------------
//
// taskActionHandler（submit_mr / set_feishu_testers 同步 RPC）+
// awaitingNotifier（交卷跑后置 check / ask 弹窗事件 / 切 awaiting）原来是 internalStartAgent
// 的内联闭包；V0.11.1 抽出来：Agent.resume 恢复会话时也必须重注册这两座桥、否则恢复后的
// agent 调 submit_mr / submit_work 全部落空。闭包持 gitToken 快照（会话期不可变）；
// host 在 submit_mr 时按 task.repoPaths 现推（不吃历史 settings.gitHost）。
/** session bridge 闭包对（构造与注册分离；安装走 installSessionIfCurrent） */
export type SessionBridges = {
  taskActionHandler: ChatTaskActionHandler;
  awaitingNotifier: AwaitingNotifier;
};

/**
 * 只构造 bridge 闭包、不注册——注册延到 {@link installSessionIfCurrent}
 * （与 agentSessions.set 同点原子安装，堵死「bridge 已装、session 未装」半状态）。
 * create 期间 agent 尚未跑起来不会调 MCP，确认可挪注册到 create 后。
 */
export const buildSessionBridges = (
  task: Task,
  opts: {
    gitToken?: string;
    /**
     * agent 实例身份（create/resume 前分配）。写入 chat-pending 注册表的
     * expectedCallerToken；MCP 工具执行前核对。必传（缺省仅防御路径）。
     */
    callerToken: string;
  },
): SessionBridges => {
  // callerToken 只在 install/register 时写入 expectedCaller；闭包内靠 ctx.callerStillValid
  const { gitToken } = opts;
  const taskActionHandler: ChatTaskActionHandler = async (taskAction, ctx) => {
    const { callerStillValid } = ctx;
    if (taskAction.kind === "submit_mr") {
      let gitHost: string | null = null;
      try {
        gitHost = await resolveEffectiveGitHost(
          task.repoPaths,
          task.scriptRepoPaths,
        );
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      // 每个外部 await 后复查——host 解析期间 B 可换主
      if (!callerStillValid()) {
        return { ok: false, error: CALLER_MISMATCH_ERROR };
      }
      // Host / Token 分开报：合在一句还写着「ship 准入应该已被拦」，会把排查带去错的方向
      //（2026-10-08 真实事故：设置页 Token 一直在，是会话恢复时没把它带进桥的快照）。
      if (!gitHost) {
        return {
          ok: false,
          error:
            "没能从任务仓库的 origin remote 推出 GitLab Host（仓库没配 origin、或 origin 不是 GitLab 地址）、无法提 MR",
        };
      }
      if (!gitToken) {
        return {
          ok: false,
          error:
            "当前会话里没有 GitLab Token（设置页可能已经填了、是会话启动 / 恢复时没带进来）、无法提 MR。请到设置页确认 Token 已填写，再点「推进」重开会话（别勾「续用当前 Agent」）",
        };
      }
      // PAT 只发往可信 host：gitHost 来自仓库 origin remote，而 remote 在 agent 可写的 `.git/config`
      // （worktree 与主仓共享）里——被提示注入的 agent 可以 `git remote set-url origin https://evil/…`
      // 再调 submit_mr，不拦 PAT 就发给攻击者了（S02-03 / S03-03）。放在 validateSubmitMr 之前：
      // validateSubmitMr 的 project_path 对账读的是同一份被篡改的 remote，拦不住 host 层面的替换。
      // 失败不会有任何网络请求（createMR 在更后面，且 gitlab-client 内还有一道兜底）。
      try {
        assertTrustedGitHost(gitHost);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (!callerStillValid()) {
          return { ok: false, error: CALLER_MISMATCH_ERROR };
        }
        // 写一条事件让用户看得见（这是安全拦截、不能只留在 agent 的工具结果里）
        await writeOwnedEventAndPublish(task.id, callerStillValid, {
          kind: "error",
          actionId: taskAction.actionId,
          text: `提测被拦截（${taskAction.repoPath}）：${reason}`,
          meta: { repoPath: taskAction.repoPath },
        });
        return { ok: false, error: reason };
      }
      // 起 createMR 前、server 端按 task 权威数据 + 该仓真实 git remote 校验 agent 上报。
      // agent 幻觉 / prompt 被污染 / remote 解析出错时、防它用 server PAT 给越权 project 提 MR。
      // 读 fresh task（闭包 task 是启动时快照、不含本轮 ship 刚 upsert 的 MR、且校验要最新 gitBranches）。
      const fresh = await getTaskMeta(task.id);
      if (!fresh) {
        return { ok: false, error: "task 不存在、无法校验 submit_mr" };
      }
      // V0.10：隔离 task 的 agent 在 worktree 里 `pwd`、上报的是 worktree 路径——
      // 归一回原仓库路径再校验 / 落库（task.repoPaths / gitBranches / MR 记录全按原路径记）。
      // 用新 const（不是重赋值参数）：参数一旦被赋值、TS 在下面的闭包里会丢 narrowing。
      const mr = {
        ...taskAction,
        repoPath: resolveOriginalRepoPath(fresh, taskAction.repoPath),
      };
      const valid = await validateSubmitMr(fresh, mr);
      if (!valid.ok) {
        if (!callerStillValid()) {
          return { ok: false, error: CALLER_MISMATCH_ERROR };
        }
        await writeOwnedEventAndPublish(
          task.id,
          callerStillValid,
          {
            kind: "error",
            actionId: mr.actionId,
            text: `提测被拦截（${mr.repoPath}）：${valid.error}`,
            meta: {
              repoPath: mr.repoPath,
              projectPath: mr.projectPath,
            },
          },
    );
        return { ok: false, error: valid.error };
      }

      // action lease——session caller 只认证 agent、action 权限单独验。
      // 每个外部副作用前复查 = callerStillValid && 锁内 fresh 读 currentActionId/status 仍匹配
      const actionLeaseValid = async (): Promise<boolean> =>
        callerStillValid() &&
        (await isCurrentRunningAction(task.id, mr.actionId));

      // V0.x：submit_mr 共用 ship / dev / custom（dev = 联调提 PR→dev 分支、custom = 自定义 action、target 由 playbook 决定）、下面按 action 类型分流。
      const submitAction = fresh.actions.find((x) => x.id === mr.actionId);
      const isDevSubmit = submitAction?.type === "dev";
      // custom（任意自定义 action）提的 MR 跟 dev 一样源 feature 绝不删（MR 还没合、feature 还要继续用）
      const isCustomSubmit = submitAction?.type === "custom";

      // V0.6.8：AI 智能解冲突会换 source 分支（feature → feature__conflict）、
      // 先读出该仓「上一次同目标分支 MR 的 source 分支」、待新 MR 建好后把旧 MR 关掉（防双 MR 垃圾）。
      // V0.x：按 (repoPath, 目标分支) 找——提测 MR（→test）和联调 MR（→dev）各找各的、互不误关。
      const prevMrBranch = fresh.mrs?.find(
        (m) =>
          m.repoPath === mr.repoPath &&
          mrTargetBranchOf(m, fresh.repoTestBranches) === mr.targetBranch,
      )?.branch;

      // V0.6.14：合并后是否删源分支——读 task 配置（缺省保留、用户拍板）。
      // - `<feature>__conflict` 一次性解冲突分支：必删（不留垃圾、不受开关影响）。
      // - dev（联调）/ custom（任意自定义 action 提的 MR）：feature 源分支绝不删（合入后还要继续开发 / 提测、删了就没分支了）。
      // - ship（提测）：按 task 配置 removeSourceBranchOnMerge（缺省保留）。
      const isConflictBranch = mr.sourceBranch.endsWith("__conflict");
      const removeSourceBranch = isConflictBranch
        ? true
        : isDevSubmit || isCustomSubmit
          ? false
          : (fresh.removeSourceBranchOnMerge ?? false);

      // createMR（不可逆外部副作用）前验 action lease——历史 action 的迟到/重试拒
      if (!(await actionLeaseValid())) {
        return {
          ok: false,
          error: `该 action 已结束（不是当前 running action）、不能再提 MR：${mr.actionId}`,
        };
      }

      // 单一 claim 状态机——已有 mr/postcheck claim 一律拒入；拿到唯一 handle
      const mrClaim = tryClaimSideEffect(task.id, mr.actionId, "mr");
      if (!mrClaim) {
        return {
          ok: false,
          error:
            "该 action 正有其它副作用进行（MR 提交或收尾检查）、稍后重试",
        };
      }
      try {
        // host/getTask/校验 await 之后、caller 复查之前插桩——
        // 测试可在此前一个 await 注入换主，断言复查拦住 createMR
        await failpoint("mcp.submitMr.beforeCreateMR");
        if (!callerStillValid()) {
          return { ok: false, error: CALLER_MISMATCH_ERROR };
        }
        if (!(await actionLeaseValid())) {
          return {
            ok: false,
            error: `该 action 已结束（不是当前 running action）、不能再提 MR：${mr.actionId}`,
          };
        }

        const result = await createMR({
          config: { host: gitHost, token: gitToken },
          projectPath: mr.projectPath,
          sourceBranch: mr.sourceBranch,
          targetBranch: mr.targetBranch,
          title: mr.title,
          description: mr.description,
          removeSourceBranch,
          // 再次提测 / 再次联调复用已有 MR 时，把 AI 传来的新标题 / 描述更新上去（R21-02：否则测试看到的永远是第一版）。
          // 只在「task.mrs 里已有同仓 + 同目标 + 同源分支的记录」时才覆盖（R22-02）：首次提交撞上人手建的 MR、
          // 或 custom 技能提的新 MR，只复用、不改别人写的文字
          updateExistingOnReuse: shouldUpdateExistingMrOnReuse(fresh, mr),
        });
        if (!result.ok) {
          if (!callerStillValid()) {
            return { ok: false, error: CALLER_MISMATCH_ERROR };
          }
          await writeOwnedEventAndPublish(
            task.id,
            callerStillValid,
            {
              kind: "error",
              actionId: mr.actionId,
              text: `提 MR 失败（${mr.repoPath}）：${result.error}`,
              meta: { repoPath: mr.repoPath, projectPath: mr.projectPath },
            },
          );
          return { ok: false, error: result.error };
        }

        // 复用已有 MR 时的「标题 / 描述更新」结果：只在复用路径才有。失败不挡 ship（MR 已在、代码已推），
        // 但要让 AI 知道「MR 页面没变」，由它写进 artifact（见 action-ship-update.md「MR description」）。
        if (result.updateError) {
          console.warn(
            `[task-runner] 复用 MR 后更新标题 / 描述失败（${mr.projectPath} !${result.iid}）：${result.updateError}`,
          );
        }
        const mrUpdateData: { mr_updated?: boolean; mr_update_error?: string } = {};
        if (result.updated !== undefined) mrUpdateData.mr_updated = result.updated;
        if (result.updateError) mrUpdateData.mr_update_error = result.updateError;

        // createMR 成功后、closeOpenMR / 本地写之前复查——
        // MR 已建不可撤销，但关旧 MR + 本地落盘仍是可阻止的副作用
        await failpoint("mcp.submitMr.beforeCloseOpenMR");
        // 升级为 caller + action lease——action 已切换也跳过 closeOpenMR 及后续本地写
        if (!(await actionLeaseValid())) {
          return {
            ok: true,
            data: {
              mr_url: result.url,
              mr_iid: result.iid,
              mr_version: 1,
              has_conflicts: false,
              merge_status: "unknown",
              merge_undetermined: true,
              skipped_local: true,
            },
          };
        }

        // 新 MR 建好后、若 source 分支跟上一次不同（= 走了 __conflict 智能解冲突流程）、
        // 把被取代的旧 `<旧分支>→test` MR 关掉。失败只记日志、不阻塞 ship（新 MR 已建好、旧的留着也只是脏）。
        if (prevMrBranch && prevMrBranch !== mr.sourceBranch) {
          const closed = await closeOpenMR({
            config: { host: gitHost, token: gitToken },
            projectPath: mr.projectPath,
            sourceBranch: prevMrBranch,
            targetBranch: mr.targetBranch,
          });
          if (!closed.ok) {
            console.warn(
              `[task-runner] 关旧 MR 失败（${mr.projectPath} ${prevMrBranch}→${mr.targetBranch}）：${closed.error}`,
            );
          } else if (closed.closed && callerStillValid()) {
            await writeOwnedEventAndPublish(
              task.id,
              callerStillValid,
              {
                kind: "info",
                actionId: mr.actionId,
                text: `已关闭被取代的旧 MR（${prevMrBranch} → ${mr.targetBranch}、冲突废弃）`,
                meta: { repoPath: mr.repoPath, projectPath: mr.projectPath },
              },
            );
          }
        }

        // merge-status 轮询前再复查（caller + action lease、各段重新授权）
        if (!(await actionLeaseValid())) {
          return {
            ok: true,
            data: {
              mr_url: result.url,
              mr_iid: result.iid,
              mr_version: 1,
              has_conflicts: false,
              merge_status: "unknown",
              merge_undetermined: true,
              skipped_local: true,
            },
          };
        }

        // V0.6.1.1：MR 建好后 poll GitLab 可合性、检测 feature↔test 冲突
        // GitLab 建 MR 不管有没有冲突都返回成功、冲突要单独查 detailed_merge_status；
        // 且 GitLab 异步算 mergeability、刚建完可能还在 checking、getMRMergeStatus 内部 poll 到稳定
        const mergeStatus = await getMRMergeStatus({
          config: { host: gitHost, token: gitToken },
          projectPath: mr.projectPath,
          iid: result.iid,
        });
        // poll 失败 / 超时未定时、保守按「无冲突」处理（不误拦 ship、detailed 记 unknown 供审计）
        const hasConflicts = mergeStatus.ok ? mergeStatus.hasConflicts : false;
        const detailedStatus = mergeStatus.ok
          ? mergeStatus.detailedStatus
          : "unknown";
        const mergeUndetermined = mergeStatus.ok
          ? mergeStatus.undetermined
          : true;

        // poll 返回后、本地写前再复查（caller + action lease）
        if (!(await actionLeaseValid())) {
          return {
            ok: true,
            data: {
              mr_url: result.url,
              mr_iid: result.iid,
              mr_version: 1,
              has_conflicts: hasConflicts,
              merge_status: detailedStatus,
              merge_undetermined: mergeUndetermined,
              skipped_local: true,
            },
          };
        }

        // 单事务提交前插桩——测试可在此注入 stop/action 切换，断言双投影都不落
        await failpoint("mcp.submitMr.beforeLocalCommit");
        if (!(await actionLeaseValid())) {
          return {
            ok: true,
            data: {
              mr_url: result.url,
              mr_iid: result.iid,
              mr_version: 1,
              has_conflicts: hasConflicts,
              merge_status: detailedStatus,
              merge_undetermined: mergeUndetermined,
              skipped_local: true,
            },
          };
        }

        // task.mrs + action.sideEffects.mrs 同一条件事务（关半状态窗口）
        const upserted = await upsertMRWithActionSideEffect(
          task.id,
          mr.actionId,
          {
            repoPath: mr.repoPath,
            targetBranch: mr.targetBranch,
            url: result.url,
            title: mr.title,
            branch: mr.sourceBranch,
            status: "open",
            lastCommitHash: mr.lastCommitHash,
            hasConflicts,
            mergeStatus: detailedStatus,
          },
          callerStillValid,
          { requireCurrentRunning: true },
        );
        const mrVersion = upserted?.mr.version ?? 1;
        if (upserted) {
          publish(task.id, { kind: "task", task: upserted.task });
          const a = upserted.task.actions.find((x) => x.id === mr.actionId);
          if (a) publish(task.id, { kind: "action", action: a });
        }

        // 有冲突也走 info（MR 已经建好 / 推上去了，是成功的事——原先写成 error 会出红卡 + 重试，V12-03），
        // 但带 meta.notice：行动指引形态（默认展开）、用户一眼看到「这条 MR 要手动解冲突」
        // 失主则跳过事件（MR 已在 GitLab、本地审计留给新主）
        if (!callerStillValid()) {
          return {
            ok: true,
            data: {
              mr_url: result.url,
              mr_iid: result.iid,
              mr_version: mrVersion,
              has_conflicts: hasConflicts,
              merge_status: detailedStatus,
              merge_undetermined: mergeUndetermined,
            },
          };
        }
        const mrVerb = mrVersion > 1 ? `推送（v${mrVersion}）` : "创建";
        await writeOwnedEventAndPublish(
          task.id,
          callerStillValid,
          buildMrNoticeEvent({
            actionId: mr.actionId,
            mrVerb,
            targetBranch: mr.targetBranch,
            url: result.url,
            hasConflicts,
            meta: {
              repoPath: mr.repoPath,
              projectPath: mr.projectPath,
              mrUrl: result.url,
              mrIid: result.iid,
              mrVersion,
              mergeStatus: detailedStatus,
            },
          }),
        );
        return {
          ok: true,
          data: {
            mr_url: result.url,
            mr_iid: result.iid,
            mr_version: mrVersion,
            // agent 据此决策：true → ask_user 让用户解冲突、且本仓「不」发飞书评论
            has_conflicts: hasConflicts,
            merge_status: detailedStatus,
            merge_undetermined: mergeUndetermined,
            // 复用已有 MR 时才有：mr_updated=true 已更新标题 / 描述；mr_update_error 有值 = 更新失败、MR 页面没变
            ...mrUpdateData,
          },
        };
      } finally {
        // 只 release 本轮 mrClaim——stop clear 后同 action resume 的新 claim 不受影响
        releaseSideEffect(mrClaim);
      }
    }

    if (taskAction.kind === "set_feishu_testers") {
      // 结构条件——须是当前 running action（ship 进行中）；验收点名原先无此闸
      const freshFeishu = await getTaskMeta(task.id);
      if (!callerStillValid()) {
        return { ok: false, error: CALLER_MISMATCH_ERROR };
      }
      const feishuAction = freshFeishu?.actions.find(
        (a) => a.id === taskAction.actionId,
      );
      if (
        !freshFeishu ||
        freshFeishu.currentActionId !== taskAction.actionId ||
        !feishuAction ||
        feishuAction.status !== "running"
      ) {
        return {
          ok: false,
          error: "当前 action 状态不允许设置飞书测试人员（须为 current + running）",
        };
      }
      // 外层 fresh 检查补 type === "ship"（非 ship 明确拒，文案含类型语义）
      if (feishuAction.type !== "ship") {
        return {
          ok: false,
          error: `set_feishu_testers 只允许 ship 类型（当前 ${feishuAction.type} 不允许）`,
        };
      }
      // 结构条件真正进锁内 expected/finalGuard（外层检查与拿锁之间可切 action）
      const patched = await setFeishuTesterUserKeys(
        task.id,
        taskAction.userKeys,
        callerStillValid,
        { actionId: taskAction.actionId, types: ["ship"] },
      );
      // patched===null 返失败、不写「已记忆」成功事件
      if (!patched) {
        return {
          ok: false,
          error: callerStillValid()
            ? "设置飞书测试人员失败（状态已变或已被接管）"
            : CALLER_MISMATCH_ERROR,
        };
      }
      publish(task.id, { kind: "task", task: patched });
      await writeOwnedEventAndPublish(
        task.id,
        callerStillValid,
        {
          kind: "info",
          actionId: taskAction.actionId,
          text: `已记忆飞书测试人员（${taskAction.userKeys.length} 人、同 task 后续 ship 直接复用）`,
          meta: { userKeys: taskAction.userKeys },
        },
    );
      return { ok: true };
    }

    return { ok: false, error: "未知 task action kind" };
  };

  // 具名化：create 失败 / 旧会话迟到清理走 conditional unset，防 force-new-agent race 误清新 handler
  // 结构化返回 accepted | stale | busy——scope no-op 不再被工具层当「已交卷」
  const awaitingNotifier: AwaitingNotifier = async (signal, ctx) => {
    const { callerStillValid } = ctx;
    // bridge 有效期 = callerToken 仍匹配；lifecycle 进行中拒写
    if (!callerStillValid() || getChatLifecycle(task.id) !== null) {
      return "stale";
    }

    if (signal.kind === "ask_user_request") {
      // ask lease 含 askId——同 caller 并发/重试的旧 ask（pending map 已被
      // 新 ask 顶掉）在 supersede/event/status/publish 每个 sink 都被拦，
      // 关闭「UI 最新卡片是 A、pending map 指向 B、答 A 必失败」的分裂路径
      const askLease = (): boolean =>
        callerStillValid() &&
        getChatLifecycle(task.id) === null &&
        getPendingAsk(task.id)?.askId === signal.askId;
      // 新提问落盘前、先作废旧的未了结提问（同事踩坑根因）：
      //   agent 重问 / 断线重挂时 pendingMap 单例被新 ask 顶掉、旧 ask 的 token 已死——
      //   不补作废标记、前端答完新弹窗后旧弹窗会复活、答了必失败（严重时误标任务 error）。
      // supersede 带 lease——接管发生在其 IO 内时旧 A 不再对新世界写作废标记
      await supersedePendingAsks(task.id, "被新提问顶替", askLease);
      // supersede await 后、落 ask event 前复查；失主反登记防孤儿弹窗
      await failpoint("mcp.askUser.afterSupersede");
      if (!askLease()) {
        // 按本次 askId 反登记并返 stale——wrapper 透传后工具不得报 ASK_SUBMITTED
        cancelPendingIf(task.id, signal.askId);
        return "stale";
      }
      const previewText = signal.questions
        .map((q, idx) => `Q${idx + 1}: ${q.question}`)
        .join("\n");
      await writeOwnedEventAndPublish(
        task.id,
        askLease,
        {
          kind: "ask_user_request",
          actionId: signal.actionId,
          text: previewText,
          meta: {
            askId: signal.askId,
            token: signal.token,
            questions: signal.questions,
          },
        },
    );
      if (!askLease()) {
        cancelPendingIf(task.id, signal.askId);
        return "stale";
      }
      // 同一轮 curl 还挂着等答案：runStatus 保持 running（shell 确实没结束）。
      // 输入条能不能打字由 UI 看 pending ask，不靠切 awaiting_user。
      const fresh = await getTaskMeta(task.id);
      if (fresh && askLease()) publish(task.id, { kind: "task", task: fresh });
      return "accepted";
    }

    // awaiting_start：agent 完成一个 action 调 submit_work(action_id) → 后台收尾（wk 门禁）+ 切 awaiting_ack
    //                 或 agent 待命 submit_work(待命态、不带 action_id) → 只切 runStatus=awaiting_user
    if (signal.actionId) {
      // V0.8.18：收尾改后台异步跑——
      // 这样 notifier 立即返回、agent 的 submit_work 工具秒回引导、第一时间挂上 curl long-poll 等 ack
      // （以前同步 await 会把工具调用阻塞到超时、agent 收到「submit_work 失败」乱来、线上踩过）。
      // 收尾跑完由 runActionPostCheck 切 awaiting_ack
      // （固定收尾文案由平台在回合结束时补发、不再写里程碑事件）。
      // 收尾用独立租约、不传 run opHandle
      // waitAndClaimPostCheck 等 mr 清空后同 tick claim / 换 token——关交接空窗与 ABA
      await failpoint("mcp.submitWork.beforeCheckStart");
      if (!callerStillValid()) return "stale";
      const claim = await waitAndClaimPostCheck(task.id, signal.actionId, {
        stillValid: async () =>
          callerStillValid() &&
          getChatLifecycle(task.id) === null &&
          (await isCurrentRunningAction(task.id, signal.actionId!)),
        // 重交卷换 token 前同步 abort 旧 check（摘表、不 release——随即换新 claimId；
        // claimHandle 随 entry 摘掉，旧 dropSelf 因 runningChecks 已无 self 而 no-op）
        onReplacePostCheck: () => {
          const prev = runningChecks.get(task.id);
          if (!prev) return;
          prev.controller.abort();
          runningChecks.delete(task.id);
        },
      });
      if (claim.result === "timeout") {
        // busy（非 throw）——工具层返回重试文案，不再假「已交卷」
        return "busy";
      }
      if (claim.result === "invalid") return "stale";
      const postCheckHandle = claim.handle;
      // claimed： failpoint 窗口内 submit_mr 必被 postcheck claim 拒
      await failpoint("mcp.submitWork.beforeAbortCheck");
      if (!callerStillValid()) {
        releaseSideEffect(postCheckHandle);
        return "stale";
      }
      const scopeOk = await isCurrentRunningAction(task.id, signal.actionId);
      if (!scopeOk || !callerStillValid()) {
        releaseSideEffect(postCheckHandle);
        return "stale";
      }
      runActionPostCheck(
        task.id,
        signal.actionId,
        signal.artifactPath,
        postCheckHandle,
      );
      return "accepted";
    }

    // 待命态：agent ack 完、调 submit_work(空 action_id) 等下一 action 指令 → 切 awaiting_user。
    // 用 setTaskAwaitingIfIdle（锁内 compare-set）防 force-new 秒推 race：approve 后用户秒推下一 action、
    //   advanceTask 已把 runStatus 设 running 且新 action 在跑时、此处被取消的旧 agent 迟到的待命通知
    //   不能把 running 覆盖回 awaiting_user（否则新 action 在跑却显示「等待回复」、推进按钮误亮、僵尸组合）。
    if (!callerStillValid() || getChatLifecycle(task.id) !== null) {
      return "stale";
    }
    const updated = await setTaskAwaitingIfIdle(task.id);
    if (updated) publish(task.id, { kind: "task", task: updated });
    return "accepted";
  };
  return { taskActionHandler, awaitingNotifier };
};

/**
 * session record + bridge + caller token 的唯一原子安装点（同步、无 await）。
 * lease 失效则什么都不装、返 false（调用方自己关 agent）。
 * 线性化：同步验 lease → set session + 两座 bridge 一次完成，无「bridge 已装、session 未装」半状态。
 */
export const installSessionIfCurrent = (
  lease: () => boolean,
  taskId: string,
  record: AgentSessionRecord,
  bridges: SessionBridges,
  callerToken: string,
): boolean => {
  if (!lease()) return false;
  // 正式会话（有 action 的那条）装进来 = 上下文边界：聊天通道（一次性 agent）之前攒的对话记忆作废，
  // 之后会话断了再聊也是重新起头（见 oneshot-session-memory.ts）
  invalidateOneShotMemory(taskId);
  agentSessions.set(taskId, record);
  setChatTaskActionHandler(taskId, bridges.taskActionHandler, callerToken);
  setChatAwaitingNotifier(taskId, bridges.awaitingNotifier, callerToken);
  return true;
};

// ensureWorkspaceReady / guardTaskBranchForUserTurn 已拆至 task-branch-ops.ts 并从本模块 re-export

/**
 * 依赖准备结果 → 事件流文案（prewarm / 后台补齐共用）。
 * 克隆：`repo: node_modules + 子包 node_modules ×3`；初始化命令另列、成败分开说。
 */
const describeClonedDirs = (entries: DepPrepareEntry[]): string =>
  entries
    .filter((c) => c.dirs.length > 0)
    .map((c) => `${repoTail(c.repoPath)}: ${summarizeDepDirs(c.dirs)}`)
    .join("、");

/**
 * 依赖目录后台克隆（与 Agent.create 重叠）。
 * 无缺失秒过不刷事件；有克隆才落完成 info；配了依赖初始化命令并执行了则另落一条成败事件。失主静默。
 */
const kickoffDeferredDepClone = (
  task: Task,
  lease: () => boolean,
): void => {
  if (!isWorktreeTask(task)) return;
  void (async () => {
    try {
      const cloned = await cloneMissingTaskDepDirs(task, lease);
      if (cloned.length === 0) return;
      const clonedText = describeClonedDirs(cloned);
      if (clonedText) {
        await writeEventAndPublish(
          task.id,
          { kind: "info", text: `依赖目录已后台克隆完成（${clonedText}）` },
          lease,
        );
      }
      for (const c of cloned) {
        if (!c.setup) continue;
        await writeEventAndPublish(
          task.id,
          {
            kind: "info",
            text: c.setup.ok
              ? `依赖初始化命令执行完成（${repoTail(c.repoPath)}：${c.setup.command}）`
              : `⚠️ 依赖初始化命令执行失败（${repoTail(c.repoPath)}：${c.setup.command}），agent 可自行 install：${c.setup.detail ?? ""}`,
          },
          lease,
        );
      }
    } catch (err) {
      if (err instanceof WorktreeLeaseLostError) return;
      console.warn(
        `[task-runner] 后台依赖克隆失败（回退 agent 自装）task=${task.id}`,
        err,
      );
      await writeEventAndPublish(
        task.id,
        {
          kind: "info",
          text: `依赖目录后台克隆失败（agent 可自行 install）：${
            err instanceof Error ? err.message : String(err)
          }`,
        },
        lease,
      ).catch(() => {});
    }
  })();
};

const internalStartAgent = async (input: StartAgentInput): Promise<void> => {
  const {
    task,
    action,
    userInstruction,
    skillDirective,
    attachedImagePaths,
    attachedFilePaths,
    branchCheckoutHint,
    apiKey,
    model,
    gitToken,
  } = input;
  // V1：调用方传入场快照；没传则入口自取（其它入口路径）
  const opGen = input.opGen ?? getTaskOpGeneration(task.id);
  // 真实启动链 lease——有 opHandle 用 isOpOwner；否则退 admission gen
  const workspaceLease = (): boolean =>
    input.opHandle
      ? isOpOwner(input.opHandle)
      : !isTaskOpStale(task.id, opGen);

  // 打点（v1.1.x「SDK 比 IDE 慢」排查）：启动链路各段耗时、[perf] 前缀统一可 grep 统计
  const perfStart = Date.now();

  // V2：refcount 标记启动飞行窗（须在第一个 await 前）。fire-and-forget IIFE 才是真正消费者，
  // outer finally 只在未移交时清；移交后由 IIFE finally 清。
  beginTaskStarting(task.id);
  let handedOffToRunner = false;
  try {
    // 兜底：调用方约定已 ensure；依赖拷贝 defer 不挡首包（与 MCP/create 重叠）
    try {
      await ensureWorkspaceReady(task, workspaceLease, { deferDepClone: true });
    } catch (err) {
      // 让位 → 抛 stale（advance / resume 调用方不得当作启动成功）
      if (err instanceof WorktreeLeaseLostError) {
        log.info(`internalStartAgent: task=${task.id} 工作区 ensure 让位（lease 失效）`);
        throw new Error(TASK_OP_STALE_HTTP_MESSAGE);
      }
      throw err;
    }
    // 依赖准备状态提示（克隆中 / 初始化命令 / 锁文件漂移）——必须在 kickoff 之前算：
    // 此刻「缺失」才等价于「即将后台克隆」；纯读盘、失败返 undefined 不挡启动
    const depPrepareHint = await buildDepPrepareHint(task);
    // worktree 就绪后后台补依赖（与后续 MCP/create 重叠）
    kickoffDeferredDepClone(task, workspaceLease);
    // V1：ensure 可能用 stale task 重建了已删目录——立刻发现作废则不再 create
    await abortIfTaskOpStale(task.id, opGen);
    const perfWorkspaceMs = Date.now() - perfStart;

    // host 按任务仓库 remote 现推（多实例不一致会 throw、起 agent 失败可见）
    // 脚本仓不参与推导（不 ship、origin 可能挂在别的实例）
    const effectiveGitHost =
      (await resolveEffectiveGitHost(task.repoPaths, task.scriptRepoPaths)) ??
      undefined;
    // 可信时机：本会话的 agent 还没起（Agent.create 在后面），此刻读到的 origin 还没被它动过——
    // 把 host 固定为 PAT 的可信目的地（首次绑定；已固定则不改）。之后 submit_mr / 收件箱等出站
    // 一律拿目标 host 跟它比（trusted-git-host.ts）。更早的时机是启动 / 设置保存，这里是第三道。
    if (effectiveGitHost) {
      pinTrustedGitHostIfAbsent(effectiveGitHost, "session");
    }
    // token 走环境变量给 agent shell（不再让 agent 去读 config.json，见 git-token-env.ts）。
    // 必须在 Agent.create 之前：SDK 本地 agent 的 shell 继承 server 的 process.env。
    // 入口没带 token 时回落服务端 config.json（与 resume 同口径），避免「入口没带」把已配置的 env 清掉。
    await syncSessionGitTokenEnv({ gitToken });
    // submit_mr 桥的 Token 快照 + 「GitLab 访问」提示词判定：入口带的优先，没带回落服务端 config.json
    // （与 resumeTaskSession 同口径）。桥闭包持的是会话期不可变快照，这里漏了整个会话里每次
    // submit_mr 都报「当前会话里没有 GitLab Token」且不会自愈——飞书群里推进（bootArgs 不带 gitToken）
    // 起的新 agent 就是这么中招的（10-08 事故只修了 resume 路径）。
    // 只给桥 / 提示词判定用：不进 argv、不进日志 / 事件；env 同步仍只吃入口原值（上一行，读失败 ≠ 确定没有）。
    const sessionGitToken = await resolveSessionGitToken({ gitToken });

    // advance 在步骤 4 只 snapshot 一次 activeRun——one-shot 可能在
    // 那之后、走到这里之前才完成 send 预登记。持 opHandle 的正式启动意图
    // **不得**在此按「幂等」吞掉（会让新 action 永不启动、one-shot 结束后还把
    // task 恢复成 idle）：迟到的 record 交给串行受理段的 predecessor handoff
    // （forkPendingTasks + cancel + 等清表）处理。无 handle 的调用（防御路径）
    // 保持原幂等语义。
    if (runningTasks.has(task.id)) {
      if (input.opHandle === undefined) {
        console.warn(
          `[task-runner] internalStartAgent: task=${task.id} 已有 running entry、跳过（幂等）`,
        );
        return;
      }
      console.warn(
        `[task-runner] internalStartAgent: task=${task.id} 已有 running entry（迟到的 one-shot 预登记）、交给受理段接管`,
      );
    }

    // create 前发 caller token（寿命 = agent 实例、跨多轮 send 复用）
    const callerToken = String(allocTaskRunInstanceId());

    // 1) merge MCP（V0.11.1 抽成共用 helper、resume 会话时也要重传 inline MCP）
    const perfMcpStart = Date.now();
    const { mergedMcp, cursorMcpNames, droppedMcp, mcpStats } =
      await buildMergedMcpForTask(task);
    const perfMcpMs = Date.now() - perfMcpStart;
    const mcpDesc =
      cursorMcpNames.length > 0
        ? `系统工具 + MCP: ${cursorMcpNames.join(", ")}`
        : "系统工具";

    // owner 语境（启动链、claim 前）——admission lease
    await writeOwnedEventAndPublish(
      task.id,
      () => !isTaskOpStale(task.id, opGen),
      {
        kind: "info",
        actionId: action.id,
        text: `正在启动 agent…（model: ${model.id}、${mcpDesc}）`,
        meta: { subkind: "boot" },
      },
    );

    // V0.6.11：有被剔除的 MCP → 写一条提示、让用户知道为什么少了能力（不再「莫名其妙报错」）
    if (droppedMcp.length > 0) {
      // owner 语境（启动链、claim 前）——admission lease
      await writeOwnedEventAndPublish(
        task.id,
        () => !isTaskOpStale(task.id, opGen),
        {
          kind: "info",
          actionId: action.id,
          meta: { subkind: "boot" },
          text: `⚠️ 已跳过 ${droppedMcp.length} 个不可用的 MCP：${droppedMcp
            .map((d) => `${d.name}（${d.detail?.split("\n")[0] ?? MCP_HEALTH_LABEL[d.status]}）`)
            .join("、")}——相关能力本次不可用、去设置页检查 / 授权`,
        },
      );
    }

    // 2) 只构造 bridge 闭包——注册延到 create 后 installSessionIfCurrent
    //    （create 期间 agent 未跑、不会调 MCP；半状态根源是「create 前注册 + create 后 set session」分步）
    const bridges = buildSessionBridges(task, {
      gitToken: sessionGitToken,
      callerToken,
    });

    // 4) 启动 Agent + 首个 run（在独立 Promise 里跑、advanceTask 立即返回）
    // fire-and-forget：外部 waitForTaskToStop 靠 poll runningTasks.has 收敛、不依赖此 promise
    handedOffToRunner = true;
    void (async () => {
      // 用 box 承载——串行回调里给外层 let 赋值会被 TS CFA 当成「从未赋值」收窄成 never
      const agentBox: { current: AgentInstance | null } = { current: null };
      // V12：本条启动链的 owner handle（受理段 claim / 沿用调用方；失败/收尾靠它门控）
      let opHandle: TaskOpHandle | undefined;
      // 「别人的内容在驱动」（input.foreignContentTurn）时登记的标记 token：send 前登记、下面的 finally 按 token 摘
      let foreignContentToken: string | undefined;
      try {
        // V0.10：隔离 task 的 cwd = worktree（入口 ensureWorkspaceReady 已保证目录在盘上）
        // 存量清理：以前 inject 的 fe hooks.json 删掉（hooks 链路已退役、交卷改 send 追问）
        const effectiveCwd = getTaskCwd(task);
        await cleanupFeHooksJson(effectiveCwd);

        // prompt 素材与 Agent.create 并行（v1.1.x 提速）：skills 读盘、identity 走
        // meegle CLI 都可达秒级——create 冷启动本身要数秒、重叠后首 token 提前。
        // 侧挂 catch 防「create 期间先 reject」的 unhandledRejection 噪音（await 时仍抛）。
        const skillsPromise = loadSkillsForTask(task.repoPaths ?? [])
          .catch((err) => {
            console.error("[task-runner] loadSkillsForTask failed", err);
            return [] as SkillEntry[];
          })
          // 给「挂成了推进 action」的 skill 标上 label + custom_action_id（fail-open、同样与 create 并行）：
          // AI 才知道用户点名的「上线审查」是哪个 action、advance_next 该填什么 id（聊天会话没有 advance_next，不走这里）
          .then(annotateSkillsWithActions);
        const identityPromise = resolveUserIdentityForPrompt();
        identityPromise.catch(() => {});
        const companyEnvPromise = import("./company-env-fs")
          .then((m) => m.loadCompanyEnvBriefSection())
          .catch((err) => {
            console.warn("[task-runner] loadCompanyEnvBriefSection failed", err);
            return "";
          });

        // create→send 受理段进 per-task 串行链（与 one-shot / follow-up send 互斥）。
        // stream 消费（consumeSessionRun）留链外——否则 follow-up send 全排到整轮 run 结束。
        // ⚠️ 死锁自查：本回调绝不嵌套 runWithTaskSendSerial / sendToTaskSession
        // （internalStartAgent 本身也不调 sendToTaskSession）。
        type AdmitOk = { run: SessionRun; instanceId: number; perfCreateMs: number; perfPromptMs: number; perfSendMs: number; promptBytes: number };
        const admitted = await runWithTaskSendSerial(
          task.id,
          async (): Promise<AdmitOk | null> => {
            // / V12：优先沿用调用方在接管副作用前 claim 的 handle（advance /
            // resume 唤醒都已前移）；无调用方 handle 的入口才在此自 claim。
            // claim 返 null / handle 已失主 → 本启动链在开工前就让位。
            if (input.opHandle) {
              opHandle = input.opHandle;
            } else {
              const claimed = claimTaskOp(task.id, opGen);
              if (!claimed) {
                console.warn(
                  `[task-runner] internalStartAgent: task=${task.id} claim 失败（admission 已作废）、让位`,
                );
                return null;
              }
              opHandle = claimed;
            }
            // 传入 handle 已被更晚的接管者覆盖 → 开工前让位
            if (!isOpOwner(opHandle)) {
              console.warn(
                `[task-runner] internalStartAgent: task=${task.id} op owner 已被后继接管（受理段入口）、让位`,
              );
              return null;
            }
            // 不再 create 前重注册桥——installSessionIfCurrent 在 create 后与 session 同点安装
            await abortIfTaskOpStale(task.id, opGen);

            // 出队后若前驱（常是 one-shot question run）仍占 runningTasks——
            // 推进意图优先：取消前驱、等其清表，再起正式 agent（不可「幂等跳过」把新 action 晾着）。
            const predecessor = runningTasks.get(task.id);
            if (predecessor) {
              console.warn(
                `[task-runner] internalStartAgent: task=${task.id} 链上已有 run（agentId=${predecessor.agentId}）、取消前驱再起正式 agent`,
              );
              // cancel 前先建 fork handoff——对齐 advanceTaskInner force-new。
              // 否则前驱 cancelled 分支看不见 forkPendingTasks，会走「普通停止收尾」
              // 把后继刚 append 的 action 一并 cancelled + 写 idle。
              forkPendingTasks.add(task.id);
              predecessor.cancel();
              const deadline = Date.now() + 5000;
              while (runningTasks.has(task.id) && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 50));
              }
              if (runningTasks.has(task.id)) {
                console.warn(
                  `[task-runner] internalStartAgent: task=${task.id} 前驱 5s 未清、强清 runner 后继续`,
                );
                forceClearStaleRunnerState(task.id);
              }
            }

            // Agent.create 前再验盘上终态——route/core 陈旧快照不能冒充 developing
            {
              const repoStatus = await readTaskRepoStatusFresh(task.id);
              if (repoStatus === "merged" || repoStatus === "abandoned") {
                console.warn(
                  `[task-runner] internalStartAgent: task=${task.id} 盘上已终态 ${repoStatus}、让位不启动`,
                );
                return null;
              }
            }
            const perfCreateStart = Date.now();
            // SDK local 无 env 透传 → 启动前把 companyEnv 同步到固定路径供 skill 读
            await syncCompanyEnvFileFromSettings();
            // V2a：记下本会话绑定的提供方，切提供方后复用防线靠它（对不上强制 fresh）。
            // 绑定的自定义提供方已被删除时这里直接报错（不静默落回 Cursor，D1-03）
            const createdProviderId = await resolveProviderIdForCreate(task);
            const created = await withSdkDeadline(
              Agent.create({
                apiKey,
                model,
                providerId: createdProviderId,
                callerToken,
                taskId: task.id,
                // settingSources:[] = 不加载任何 .cursor/（彻底脱离 Cursor 安装 / 项目配置）。
                // rules / skills / mcp 全部由 fe 自管注入（readAppRulesForPrompt / loadSkills /
                // inline mcpServers）；曾用 ["project"] 时 chat 未绑目录 cwd=homedir 会把
                // ~/.cursor MCP 整包漏进 agent（实锤 bug）。
                // 系统工具由 facade 按 callerToken 挂 local.customTools。
                local: { cwd: effectiveCwd, settingSources: [] },
                mcpServers: mergedMcp,
                onAgentIdResolved: (resolvedId) => {
                  const s = agentSessions.get(task.id);
                  if (s && s.agent === created) {
                    s.agentId = resolvedId;
                    void setTaskSessionAgentId(task.id, resolvedId, () => {
                      const curSess = agentSessions.get(task.id);
                      return !!curSess && curSess.agent === created;
                    });
                  }
                },
              }),
              SDK_CREATE_RESUME_TIMEOUT_MS,
              "Agent.create",
            );
            await failpoint("start.afterCreate");
            agentBox.current = created;
            const perfCreateMs = Date.now() - perfCreateStart;
            log.info(`task=${task.id} Agent.create OK agentId=${created.agentId}`);

            // 让位 helper——失去 op owner（后继在接管副作用前已 claim 覆盖）时
            // 只关本地资源：自己注册的会话按 instanceId 精确关、未注册则裸 close agent；
            // 绝不碰 pendingStopRequests（那可能是用户发给后继的停止信号）、不写任何共享状态。
            // 锚点：super prompt 已送达 → keepPersisted（会话可被后继 resume 续用）；
            // 未送达 → 连锚点一起清——留着会让后继续接 resume 到一个没收过 prompt 的裸 agent。
            let promptDelivered = false;
            const yieldStartIfLostOwner = (): boolean => {
              // / V12：唯一组合判定——失主即让位
              if (!opHandle || isOpOwner(opHandle)) {
                return false;
              }
              console.warn(
                `[task-runner] internalStartAgent: task=${task.id} op owner 已被后继接管、启动链让位`,
              );
              const sess = agentSessions.get(task.id);
              if (sess?.agent === created) {
                closeTaskSession(task.id, created.agentId, {
                  expectedSessionInstanceId: sess.instanceId,
                  keepPersisted: promptDelivered,
                  reap: false,
                });
              } else {
                try {
                  created.close();
                } catch {
                  /* noop */
                }
              }
              unsetChatAwaitingNotifierIf(task.id, bridges.awaitingNotifier);
              unsetChatTaskActionHandlerIf(task.id, bridges.taskActionHandler);
              return true;
            };

            // create await 期间后继可能已接管（claim 已前移到接管副作用之前）
            if (yieldStartIfLostOwner()) return null;

            // 启动窗口停止：create 返回后、尚未 register / send——无 run、直接关 agent + 收尾
            // V1：opGen 不匹配（stop 已完成并释放）同样只关资源
            if (
              await applyPendingStopIfRequested(
                task,
                created,
                undefined,
                opGen,
                action.id,
                undefined,
                opHandle,
              )
            ) {
              unsetChatAwaitingNotifierIf(task.id, bridges.awaitingNotifier);
              unsetChatTaskActionHandlerIf(task.id, bridges.taskActionHandler);
              return null;
            }

            // session + bridge 原子安装（同步 CAS）；插桩在调用方 install 之前
            await failpoint("session.beforeInstall");
            const sessionRecord: AgentSessionRecord = {
              instanceId: allocTaskRunInstanceId(),
              agent: created,
              agentId: created.agentId,
              callerToken,
              createdAt: Date.now(),
              lastActiveAt: Date.now(),
              startSnapshot: captureTaskFieldsSnapshot(task),
              repoPaths: [...task.repoPaths],
              providerId: createdProviderId,
              // 续用防线：记录完整 ModelSelection（含 fast / thinking 参数），供推进与热会话发送比对
              ...(model?.id ? { model, modelId: model.id } : {}),
            };
            if (
              !installSessionIfCurrent(
                () => !!opHandle && isOpOwner(opHandle),
                task.id,
                sessionRecord,
                bridges,
                callerToken,
              )
            ) {
              console.warn(
                `[task-runner] internalStartAgent: task=${task.id} installSession 失主、关本地 agent`,
              );
              try {
                created.close();
              } catch {
                /* noop */
              }
              return null;
            }
            // agentId 同步落盘（V0.11.1 会话持久化）：服务重启后 Agent.resume 无缝接回
            // finalGuard = 本 session 仍是当前注册（防迟到 set 盖后继锚点）
            if (!isPendingAntigravityAgentId(created.agentId)) {
              void setTaskSessionAgentId(task.id, created.agentId, () => {
                const s = agentSessions.get(task.id);
                return (
                  !!s &&
                  s.agentId === created.agentId &&
                  s.agent === created
                );
              });
            }

            // 收割 create 前发起的并行加载（见上）——skills 注入 prompt、identity 拼发起人行
            const perfPromptStart = Date.now();
            const skills = await skillsPromise;
            const userIdentityLine = await identityPromise;
            // settings 配了 gitToken 才注入「GitLab 访问」段（token 走环境变量，agent 不读 config.json）。
            // host 展示可信 host：origin 被篡改成别的地址时，别让提示词教 agent 把 token 发过去。
            const gitTrust = resolveGitHostForPrompt(effectiveGitHost);
            const gitlabState = normalizeGitlabAccessState(gitTrust);
            // 判定用回落后的 sessionGitToken：入口没带（飞书群推进）但设置页配了，env 已同步、该段也该注入
            const gitlabAccessSection =
              sessionGitToken && sessionGitToken.trim().length > 0
                ? buildGitlabAccessDirective(gitTrust.host, dataRoot(), {
                    status: gitTrust.status,
                    untrustedOriginHost: gitTrust.untrustedOriginHost,
                  })
                : "";
            const companyEnvBriefSection = await companyEnvPromise;
            const taskBackendKind: BackendContextKind = isCursorProvider(createdProviderId)
              ? "cursor"
              : isAntigravityProvider(createdProviderId)
                ? "antigravity"
                : "pi";
            const superPromptBuilt = await buildSuperPromptWithBudget(
              task,
              skills,
              {
                action,
                userInstruction,
                skillDirective,
                attachedImagePaths,
                attachedFilePaths,
                // 依赖准备提示与分支检出提示同走「末尾提示」位（无则不加）
                branchCheckoutHint:
                  [branchCheckoutHint, depPrepareHint]
                    .filter((s): s is string => !!s && s.trim().length > 0)
                    .join("\n\n") || undefined,
              },
              userIdentityLine,
              gitlabAccessSection,
              buildLarkCliAuthMissingRule(),
              companyEnvBriefSection,
              undefined, // budget：用默认
              // 「账号级 User Rules 忽略声明」只有 Cursor 后端带；「项目规则（必读）」Cursor 与 Antigravity 全列、pi 只补够不着的（多仓）
              isCursorProvider(createdProviderId),
              { backendKind: taskBackendKind, gitlabState },
            );
            // 正式任务动作：异步注入已确认的全局记忆（仅非外源/属主轮，fail-open）
            let superPrompt = superPromptBuilt.prompt;
            const actionInstanceKey = String(sessionRecord.instanceId);
            let actionMem: Awaited<ReturnType<typeof prepareMemoryForTurn>> | null = null;
            let actionMemAllow = false;
            let actionMemSettled = false;
            const settleActionMem = (outcome: "delivered" | "failed"): void => {
              if (!actionMem || actionMemSettled) return;
              actionMemSettled = true;
              settleTurnMemory(actionMem, outcome, actionInstanceKey);
            };
            try {
              const handoff = input.memoryHandoff;
              const actionMemTrigger = handoff
                ? handoff.trigger
                : resolveMemoryTriggerFromOptions({
                    foreignContentTurn: input.foreignContentTurn,
                    isInternal: input.wakeReason === "rotate",
                    text: userInstruction || task.title || "",
                  });
              const remainingPromptBytes = Math.max(
                0,
                PROMPT_BUDGET_BYTES - Buffer.byteLength(superPrompt, "utf-8") - 2,
              );
              actionMem = await prepareMemoryForTurn({
                task,
                channel: "task-action",
                trigger: actionMemTrigger,
                originalText: handoff ? handoff.originalText : (userInstruction || task.title || ""),
                eventId: handoff?.eventId,
                providerId: createdProviderId,
                remainingPromptBytes,
                ...(handoff?.excludeThisTurn ? { excludeThisTurn: true } : {}),
                ...(handoff?.skipExplicitCommand ? { skipExplicitCommand: true } : {}),
                ...(handoff?.inheritedExplicitCommandNote
                  ? { inheritedExplicitCommandNote: handoff.inheritedExplicitCommandNote }
                  : {}),
                ...(handoff?.noMemoryThisTurn ? { noMemoryThisTurn: true } : {}),
              });
              const actionMemGate = await reserveAndCheckMemoryBeforeSend(
                actionMem,
                actionInstanceKey,
                created.agentId,
                { taskId: task.id },
              );
              actionMemAllow = actionMemGate.decision === "allow";
              const effectiveActionMem = resolveEffectiveMemorySection(actionMemGate);
              if (effectiveActionMem) {
                superPrompt = `${superPrompt}\n\n${effectiveActionMem}`;
              }
            } catch {
              // fail-open：不影响任务主流程
            }
            await failpoint("start.afterPrompt");
            const perfPromptMs = Date.now() - perfPromptStart;

            // prompt 素材 await 期间后继可能已接管
            if (yieldStartIfLostOwner()) {
              settleActionMem("failed");
              return null;
            }

            // V1：prompt await 后再查一次——此间 stop 完成则不得 send
            if (
              await applyPendingStopIfRequested(
                task,
                created,
                undefined,
                opGen,
                action.id,
                agentSessions.get(task.id)?.instanceId,
                opHandle,
              )
            ) {
              settleActionMem("failed");
              unsetChatAwaitingNotifierIf(task.id, bridges.awaitingNotifier);
              unsetChatTaskActionHandlerIf(task.id, bridges.taskActionHandler);
              return null;
            }

            const perfSendStart = Date.now();
            const promptBytes = Buffer.byteLength(superPrompt, "utf-8");
            // 受理前各阶段耗时 + MCP 探活统计 → 并进本 run 的汇总记录（run-perf.jsonl）
            notePrep(task.id, {
              stages: {
                workspace: perfWorkspaceMs,
                mcp: perfMcpMs,
                create: perfCreateMs,
                prompt: perfPromptMs,
              },
              mcp: mcpStats,
              tags: { path: "create" },
            });
            // SDK onDelta/onStep 细粒度耗时（thinking / tool / step / turn）——与下方 start-chain 汇总互补
            const perfTracker = createRunPerfTracker({
              taskId: task.id,
              agentId: created.agentId,
              runKind: "task-first",
              promptBytes,
              model,
              promptBudgetDropped: superPromptBuilt.dropped.map((d) => d.name),
              promptBudgetCompressed: superPromptBuilt.compressed,
            });
            // 标记收口点（第十五轮评审 P3-1）：与下面的 `created.send` 之间不得有 await——这是新启动「接管这个 task 上标记」的唯一位置。
            //  · 「别人写的内容在驱动」（所有者空 @ 引用了别人的消息 / 压缩续接接力）：agent 一开口就可能调工具，标记必须在 send 之前就位；
            //    登记会覆盖 task 上残留的旧标记（含被强清的旧 run 留下的），范围沿用调用方给的（压缩续接 = 旧标记的范围，缺省 desktop）；
            //  · 属主自己的新启动（没带 foreignContentTurn）：清掉 task 上残留的旧标记。前面强清（forceClearStaleRunnerState）不再清标记——
            //    被强清的旧 run 并没有停（一次性前驱不在 agentSessions、agent 不会被关），desktop 闸只认 taskId 上的标记，在这之前清了它就能调电脑；
            //    推迟到后继真要 send 的这一刻才清，旧 run 在建 agent 的这段时间里始终受限。与 task 型属主 send 起点（sendToTaskSessionBody 的
            //    `if (!opts.nonOwnerTurn) clearNonOwnerTurn`）、一次性问答的属主启动（startOneShotQuestion 首次 sendTurn 之前的
            //    `if (!foreignContent) clearNonOwnerTurn`，第十六轮评审 P3-T1）同口径。
            //    残余的收口（第十八轮，第十六轮评审 P3-T2；用户授权按推荐处理；第十九轮评审 R19-3 订正此前「已收口」偏满的说法，第二十轮评审 R20-6 补齐这一处）：清掉之后，被强清放弃、但并没真停的旧 run 本来不再受限（强清前已 cancel 并等了 5 秒；而 CANCEL_WAIT_GRACE_MS（30 秒）只罩取消之后的 run.wait()——
            //    计时要等 stream 循环结束才开始，流阶段没有这个上限、只有 24h 硬顶，第十七轮评审 N1）——现在由咽喉的过期会话闸（flowship-tools.ts 的 isStaleSessionRestrictedCall + matchExpectedCallerToken）按 callerToken 拒：
            //    本处（internalStartAgent）的后继 token 在这里清标记之前就已装好（installSessionIfCurrent），旧 run 的受限调用得到 CALLER_MISMATCH_ERROR；
            //    task 的属主 send 起点（sendToTaskSessionBody）不是这样——它先清标记、续接时才装 token，靠强清当场同步作废旧 token（R19-3）兜住。
            //    **仍有一条更窄的残留**：闸只圈 desktop_* 与 groupOpenTurnToolDenied 那批（圈外的 browser_navigate / click / type / upload 等 handler 不核对 token，旧 run 清标记之后仍不受限，R20-7）；
            //    abortStuckRunForSend（假死恢复）刻意保留会话给后继 send 复用、新旧 run 共用同一个 token，闸区分不了。详见 non-owner-turn-guard.ts 头注释。
            if (actionMemAllow) {
              preMarkTurnMemoryDelivered(actionMem);
            }
            if (input.foreignContentTurn) {
              foreignContentToken = beginNonOwnerTurn(task.id, Date.now(), input.foreignContentScope ?? "desktop");
            } else {
              clearNonOwnerTurn(task.id);
            }
            let run: SessionRun;
            try {
              run = await withSdkDeadline(
                created.send(superPrompt, {
                  onDelta: composeOnDelta(
                    perfTracker.onDelta,
                    // shell delta 绑本启动链 op lease——失主迟到 flush 丢弃
                    createShellOutputDeltaPublisher(
                      task.id,
                      () => !!opHandle && isTaskOpCurrent(opHandle),
                    ),
                    createSdkSummaryDeltaPublisher(
                      task.id,
                      () => !!opHandle && isTaskOpCurrent(opHandle),
                    ),
                  ),
                  onStep: perfTracker.onStep,
                }),
                SDK_SEND_TIMEOUT_MS,
                "agent.send",
              );
            } catch (sendErr) {
              settleActionMem("failed");
              throw sendErr;
            }
            settleActionMem("delivered");
            await failpoint("start.afterSend");
            perfTracker.attachRun(run);
            const perfSendMs = Date.now() - perfSendStart;
            promptDelivered = true;

            // send await 期间后继接管 → cancel 刚受理的 run 再让位，
            // 绝不预登记 runningTasks（会把后继的 record 覆盖 / 干扰其可见性）
            if (opHandle && !isOpOwner(opHandle)) {
              void run.cancel().catch(() => {
                /* noop */
              });
              yieldStartIfLostOwner();
              return null;
            }

            // send 受理成功后、出链前预登记 runningTasks（带 instanceId）——
            // 否则出链→consume.set 窗口内另一入口仍看不到本 run。
            // consumeSessionRun 入口会复用同 agentId 的 instanceId 并换上带 cancelled 闭包的 cancel。
            const instanceId = allocTaskRunInstanceId();
            runningTasks.set(task.id, {
              instanceId,
              agentId: created.agentId,
              startedAt: Date.now(),
              startSnapshot: captureTaskFieldsSnapshot(task),
              cancel: () => {
                void run.cancel().catch(() => {
                  /* noop */
                });
              },
            });

            return {
              run,
              instanceId,
              perfCreateMs,
              perfPromptMs,
              perfSendMs,
              promptBytes,
            };
          },
        );

        const liveAgent = agentBox.current;
        if (!admitted || !liveAgent) {
          // 受理未成（pending stop / stale）——匹配才释放，防误删后继 B 的 op
          if (opHandle) releaseTaskOpIf(opHandle);
          return;
        }

        // 单行汇总（不写 events、纯日志）：workspace=worktree 确保、mcp=健康探测+merge、
        // create=SDK 冷启动、prompt=素材收割+拼装（含首包字节数）、send=Run 受理、total=自点推进起
        console.log(
          `[perf] task=${task.id} action=${action.type} start-chain ` +
            `workspace=${perfWorkspaceMs}ms mcp=${perfMcpMs}ms create=${admitted.perfCreateMs}ms ` +
            `prompt=${admitted.perfPromptMs}ms/${Math.round(admitted.promptBytes / 1024)}KB ` +
            `send=${admitted.perfSendMs}ms total=${Date.now() - perfStart}ms`,
        );
        // stream 消费在串行链外（链只护启动受理互斥）；opHandle 传到 consume 收尾释放
        await consumeSessionRun(task, liveAgent, admitted.run, {
          errorActionId: action.id,
          opHandle: opHandle!,
          // 「别人的内容在驱动」的标记交给 consume 在 run 结束时先于一切收尾摘掉（与 sendToTaskSession 同口径）：
          // agent 交卷后会话是刻意保留的，不能指望「关会话」顺带清它
          nonOwnerTurnToken: foreignContentToken,
        });
      } catch (err) {
        const failedAgent = agentBox.current;
        // 启动窗口点停止可能先 close 了会话 → send 抛错；按 cancelled 收尾、别标 error 覆盖
        if (failedAgent) {
          if (
            await applyPendingStopIfRequested(
              task,
              failedAgent,
              undefined,
              opGen,
              action.id,
              agentSessions.get(task.id)?.agent === failedAgent
                ? agentSessions.get(task.id)?.instanceId
                : undefined,
              opHandle,
            )
          ) {
            unsetChatAwaitingNotifierIf(task.id, bridges.awaitingNotifier);
            unsetChatTaskActionHandlerIf(task.id, bridges.taskActionHandler);
            if (opHandle) releaseTaskOpIf(opHandle);
            return;
          }
          // Agent.create / 首次 send 阶段失败（consumeSessionRun 内部错误它自己处理、不会抛）
          // / V12：传 opHandle——失主或 stop revoke 则不得伤共用状态
          await handleRunFailure(task.id, action.id, err, { opHandle });
          if (opHandle) releaseTaskOpIf(opHandle);
          // 当前 session 不是 failedAgent → 只关本地对象，绝不调 closeTaskSession
          // （旧代码传 undefined =「不校验实例」，同 agentId 的 B 会被误关）
          const failedSess = agentSessions.get(task.id);
          if (failedSess?.agent === failedAgent) {
            closeTaskSession(task.id, failedAgent.agentId, {
              expectedSessionInstanceId: failedSess.instanceId,
            });
          } else {
            try {
              failedAgent.close();
            } catch {
              /* noop */
            }
          }
        } else {
          await handleRunFailure(task.id, action.id, err, { opHandle });
          if (opHandle) releaseTaskOpIf(opHandle);
          // create 都没成：会话没注册——条件注销，防 force-new 后新 agent 已注册时误清
          unsetChatAwaitingNotifierIf(task.id, bridges.awaitingNotifier);
          unsetChatTaskActionHandlerIf(task.id, bridges.taskActionHandler);
        }
      } finally {
        // 没进 consume 的早退（让位 / send 抛错 / stale）在这里收口；进了 consume 的由它的 finally 按同一 token 先收
        endNonOwnerTurn(task.id, foreignContentToken);
        endTaskStarting(task.id);
      }
    })();
  } finally {
    if (!handedOffToRunner) endTaskStarting(task.id);
  }
};

// ----------------- V0.11：run 消费管道（首个 run + 后续 send 共用） -----------------

// ----------------- V0.13.x：run 网络断自动重连（用户拍板「重试 5 次、显示重连中」） -----------------


/**
 * 服务端凭据兜底（自动重连时没有 client bootArgs 可用）：直接读 config.json。
 * 跟 client settings 同一份文件、apiKey / 默认模型 / git 凭据都在。
 */
const readServerCreds = async (task: Task): Promise<SessionCreds> => {
  try {
    const raw = await fs.readFile(
      path.join(dataRoot(), "config.json"),
      "utf-8",
    );
    const cfg = JSON.parse(stripBom(raw)) as Record<string, unknown>;
    const migrated = migrateProviderSettings(cfg);
    const settings = {
      apiKey: typeof cfg.apiKey === "string" ? cfg.apiKey : "",
      defaultModel: (cfg.defaultModel as ModelSelection | undefined) ?? { id: "" },
      antigravityDefaultModel: cfg.antigravityDefaultModel as ModelSelection | undefined,
      customProviders: migrated.customProviders,
    };
    const providerId = resolveTaskProvider(task, settings);
    const model = defaultModelForProvider(settings, providerId);
    const gitToken = typeof cfg.gitToken === "string" ? cfg.gitToken : undefined;
    if (isCursorProvider(providerId)) {
      if (!settings.apiKey.trim()) return { gitToken };
      return {
        apiKey: settings.apiKey,
        model: model?.id ? model : undefined,
        gitToken,
      };
    }
    if (isAntigravityProvider(providerId)) {
      return {
        apiKey: "",
        model: model?.id ? model : undefined,
        gitToken,
      };
    }
    const cp = findCustomProvider(settings, providerId);
    if (!cp?.baseUrl.trim()) return { gitToken };
    return {
      apiKey: cp.apiKey ?? "",
      model: model?.id ? model : undefined,
      gitToken,
    };
  } catch {
    return {};
  }
};

/**
 * 只读 config.json 里的 gitToken（会话恢复的兜底）。
 * 读不到 / JSON 坏 / 字段缺失 / 全空白 → undefined，从不抛：调用方当「没有」处理，
 * 真要提 MR 时由 submit_mr 桥给出明确报错。
 * 不复用 readServerCreds：那个要解析提供方设置、还会因缺 apiKey 提前返空，这里只要一个字段。
 */
export const readServerGitToken = async (): Promise<string | undefined> => {
  try {
    const raw = await fs.readFile(
      path.join(dataRoot(), "config.json"),
      "utf-8",
    );
    const cfg = JSON.parse(stripBom(raw)) as Record<string, unknown>;
    const token = typeof cfg.gitToken === "string" ? cfg.gitToken.trim() : "";
    return token || undefined;
  } catch {
    return undefined;
  }
};

/**
 * 会话恢复时要装进 submit_mr 桥的 GitLab Token：入口随 bootArgs 带来的优先（trim 后非空），
 * 缺了回落服务端 config.json。
 *
 * 为什么必须在 resumeTaskSession 里兜底：桥闭包持有的是**会话期不可变的快照**，
 * 恢复时漏了，这个会话里之后每次 submit_mr 都失败、也不会自愈（要等会话被重建）。
 * 入口并不都带 Token——飞书群里属主发消息 / 飞书答 ask 的 bootArgs 根本没有 gitToken，
 * 任务页输入条也只是「前端带了才有」。会话空闲 12 分钟就会被回收，所以这条路径是高频的。
 */
export const resolveSessionGitToken = async (
  creds: Pick<SessionCreds, "gitToken">,
  readFallback: () => Promise<string | undefined> = readServerGitToken,
): Promise<string | undefined> => {
  const given = creds.gitToken?.trim();
  if (given) return given;
  return (await readFallback())?.trim() || undefined;
};

/**
 * 会话启动 / 恢复时把 GitLab Token 同步进 process.env（给 agent shell 引用 `$FLOWSHIP_GITLAB_TOKEN`）。
 *
 * 为什么不能再写 `syncGitTokenEnv(await resolveSessionGitToken(...))`：
 * 这个变量是**进程级全局**，所有并行 task / chat 的 agent shell 共用；而 `readServerGitToken` 会把
 * 「读失败」（权限 / 被杀软占用的 EBUSY / JSON 读到一半）和「确定没有」都吞成 undefined，
 * 于是一次瞬时读失败就会把变量 delete 掉——正在跑的**别的会话**下一条命令就拿不到凭据（401）。
 * 所以这里按三态处理，与 chat-runner / instrumentation 用的 `syncGitTokenEnvFromSettingsResult` 同口径：
 *   - 入口带了 token → 直接用（不读盘）；
 *   - 没带 → 读 config.json：ok → 以盘上为准；missing → 确定没有、清掉；**error → 不动 env**。
 * 提 MR 的桥快照仍走 `resolveSessionGitToken`（读失败时拿不到 = undefined，由 submit_mr 给明确报错，行为不变）。
 * 必须在 Agent.create / resume 之前调：SDK 本地 agent 的 shell 在拉起时继承 server 的 process.env。
 */
export const syncSessionGitTokenEnv = async (
  creds: Pick<SessionCreds, "gitToken">,
  read: () => Promise<SettingsReadResult> = readSettingsFile,
): Promise<void> => {
  const given = creds.gitToken?.trim();
  if (given) {
    syncGitTokenEnv(given);
    return;
  }
  syncGitTokenEnvFromSettingsResult(await read());
};


/**
 * run 网络类失败的自动重连：写「重连中 n/5」事件 → 退避 → Agent.resume 接回同一会话 →
 * send 系统提示「从断点继续」→ 递归消费新 run（attempt 计数随 opts 传递、防无限）。
 *
 * @returns handled = 已接管（重连成功、新 run 消费完毕）；cancelled = 用户停止；
 *          give-up = 不可重试 / 次数烧完（调用方走原报错路径）
 */
const tryAutoReconnect = async (
  task: Task,
  err: unknown,
  opts: {
    errorActionId?: string;
    questionRun?: boolean;
    reconnectAttempt?: number;
    /**
     * S1b-04：本条 consume 链累计的重连总次数——**不随「重连恢复后归零」重置**，
     * 只做「每圈都先吐一点再断」这种无限环的硬上限兜底（RECONNECT_TOTAL_MAX）。
     */
    reconnectTotal?: number;
    /** V12：透传给递归 consume——状态写门控仍认同一把 handle */
    opHandle: TaskOpHandle;
    /**
     * 首轮入场捕获的会话 instanceId——递归退避不得重抓（否则可能抓到 B）。
     */
    reconnectSessionInstanceId?: number;
  },
  isCancelled: () => boolean,
): Promise<"handled" | "cancelled" | "give-up"> => {
  const attempt = (opts.reconnectAttempt ?? 0) + 1;
  if (attempt > RECONNECT_MAX) return "give-up";
  // S1b-04：attempt 会在「重连后真有产出」时归零（见 consumeSessionRun 的 reconnectBudget），
  // 这里另记一个不归零的总次数——「每圈都先吐一点再断」也不能无限重连下去
  const total = (opts.reconnectTotal ?? 0) + 1;
  if (total > RECONNECT_TOTAL_MAX) return "give-up";
  const msg = err instanceof Error ? err.message : String(err);
  if (!isRetryableRunError(msg, err, attempt)) return "give-up";
  if (isCancelled()) return "cancelled";
  // 只认首轮入场的自己会话号——close 必须带号，绝不 undefined 关「当前」
  const myReconnectSessionId =
    opts.reconnectSessionInstanceId ?? agentSessions.get(task.id)?.instanceId;
  const nextOpts = {
    ...opts,
    reconnectAttempt: attempt,
    reconnectTotal: total,
    reconnectSessionInstanceId: myReconnectSessionId,
  };
  /** 失主让位：不 give-up 标 error、不碰共享状态 */
  const yieldIfOpLost = (): "cancelled" | null =>
    isTaskOpCurrent(opts.opHandle) ? null : "cancelled";

  // 任务已终结（用户重连期间 finalize / 删除）不再折腾
  const fresh = await getTaskMeta(task.id);
  {
    const y = yieldIfOpLost();
    if (y) return y;
  }
  if (!fresh || fresh.repoStatus === "merged" || fresh.repoStatus === "abandoned") {
    return "give-up";
  }
  await writeOwnedEventAndPublish(
    task.id,
    () => isTaskOpCurrent(opts.opHandle),
    {
      kind: "info",
      actionId: opts.errorActionId,
      text: `连接中断、正在自动重连（第 ${attempt}/${RECONNECT_MAX} 次）…`,
      // 事件流按 reconnecting 渲染成过程行（spinner、同 thinking / 工具调用一档）
      meta: { kind: "reconnecting", attempt, max: RECONNECT_MAX },
    },
    );
  {
    const y = yieldIfOpLost();
    if (y) return y;
  }
  if (await sleepWithCancel(RECONNECT_BACKOFF_MS[attempt - 1], isCancelled)) {
    return "cancelled";
  }
  {
    const y = yieldIfOpLost();
    if (y) return y;
  }
  // 退避结束、close/resume 之前插桩——矩阵在此注入 advance claim
  await failpoint("reconnect.beforeResume");
  {
    const y = yieldIfOpLost();
    if (y) return y;
  }
  // 旧 agent 连接已死：只关自己入场时的会话实例、保留持久化锚点。
  // keepNonOwnerTurn：重连是同一轮的续接（下面 resume 之后发「从断点继续」、递归 consumeSessionRun 接着消费），
  // 驱动这一轮的「非属主轮 / 外来内容」标记要留给续上的新会话——closeTaskSession 缺省会无条件清它，续上的那一轮就没有标记地跑了
  // （desktop_* / 写所有者备注 / 新建定时 / 自动推进全放开；第十三轮评审 P2-2，chat 侧 reconnect 早就是只摘表不清标记）。
  // 标记由 consumeSessionRun 最外层的 finally 收口（按 token / 按名）：续上的那一轮跑完、放弃重连、用户停止都走它，不会残留。
  if (myReconnectSessionId !== undefined) {
    closeTaskSession(task.id, undefined, {
      reap: false,
      keepPersisted: true,
      expectedSessionInstanceId: myReconnectSessionId,
      keepNonOwnerTurn: true,
    });
  }
  const creds = await readServerCreds(task);
  // 透传入场 opHandle——resume 禁止自行重拍 identity
  const record = await resumeTaskSession(fresh, creds, {
    closedSessionInstanceId: myReconnectSessionId,
    opHandle: opts.opHandle,
  }).catch(() => null);
  {
    const y = yieldIfOpLost();
    if (y) {
      // 失主必须关掉刚 resume 出的 agent/record——旧实现只 return 会泄漏 A。
      // keepNonOwnerTurn：失主 = op 已换主，标记可能已是后继自己登记的，这里不碰；本 consume 自己的标记由它的 finally 按 token 收口
      if (record) {
        const closed = closeTaskSession(task.id, undefined, {
          reap: false,
          keepPersisted: true,
          expectedSessionInstanceId: record.instanceId,
          keepNonOwnerTurn: true,
        });
        if (!closed) {
          try {
            record.agent.close();
          } catch {
            /* noop */
          }
        }
      }
      return y;
    }
  }
  if (!record) {
    // resume 没成（多半仍断网 / 被 CAS 让位）：算一次、继续下一轮退避
    return tryAutoReconnect(fresh, err, nextOpts, isCancelled);
  }
  try {
    // AgentSessionRecord.agent 是结构化最小面、这里收窄回完整实例（同 sendToTaskSession 口径）
    const resumedAgent = record.agent as AgentInstance;
    const reconnectPrompt =
      "（系统消息：刚才网络连接中断、你上一轮回复被打断。请从中断的地方继续当前工作——已完成的部分不用重做；处理完按正常流程交卷 / 提问 / 结束回复。）";
    const perfTracker = createRunPerfTracker({
      taskId: fresh.id,
      agentId: resumedAgent.agentId,
      runKind: "task-reconnect",
      promptBytes: Buffer.byteLength(reconnectPrompt, "utf-8"),
    });
    const run = await withSdkDeadline(
      resumedAgent.send(reconnectPrompt, {
        onDelta: composeOnDelta(
          perfTracker.onDelta,
          // 重连 send 绑入场 opHandle
          createShellOutputDeltaPublisher(task.id, () =>
            isTaskOpCurrent(opts.opHandle),
          ),
          createSdkSummaryDeltaPublisher(task.id, () =>
            isTaskOpCurrent(opts.opHandle),
          ),
        ),
        onStep: perfTracker.onStep,
      }),
      SDK_SEND_TIMEOUT_MS,
      "agent.send(reconnect)",
    );
    {
      const y = yieldIfOpLost();
      if (y) {
        void run.cancel().catch(() => {
          /* noop */
        });
        return y;
      }
    }
    perfTracker.attachRun(run);
    await writeOwnedEventAndPublish(
      task.id,
      () => isTaskOpCurrent(opts.opHandle),
      {
        kind: "info",
        actionId: opts.errorActionId,
        text: `重连成功（第 ${attempt} 次）、AI 继续工作`,
        meta: { kind: "reconnected", attempt },
      },
    );
    {
      const y = yieldIfOpLost();
      if (y) return y;
    }
    await consumeSessionRun(fresh, resumedAgent, run, {
      ...opts,
      // 已用次数带进新 run；新 run 收到首条真有产出的消息后会在 consume 内归零（S1b-04）
      reconnectAttempt: attempt,
      reconnectTotal: total,
    });
    return "handled";
  } catch (sendErr) {
    // send 又失败（网络还没恢复）：继续下一轮
    {
      const y = yieldIfOpLost();
      if (y) return y;
    }
    // 先把本轮 resume 刚装进表里的新会话摘掉（对齐 chat 版 runReconnectAttempt 的 catch）：
    // 不摘的话，下一轮 closeTaskSession(expected=旧坏会话) 门控关不掉它，resumeTaskSession 又把表里这条
    // 死会话当「别的实例已登记」CAS 让位——后面几轮全部空转、白白退避到放弃，死会话还一直占着位子。
    // 离线 / VPN 重连 / 刚唤醒笔记本最容易撞上（resume 靠本地存储能成功、send 要联网）。
    // 按 instanceId 门控只关自己装的那条（用户 / 推进已换主则 no-op）；keepPersisted 留锚点给下一轮 resume；
    // reap:false——它还没跑过任何 shell。keepNonOwnerTurn：同上，下一轮重连还要续这一轮、标记要留着。
    closeTaskSession(task.id, undefined, {
      reap: false,
      keepPersisted: true,
      expectedSessionInstanceId: record.instanceId,
      keepNonOwnerTurn: true,
    });
    // 递归的「旧会话实例号」也换成刚摘掉的这条：它才是本轮之后「我关过的实例」，
    // 下一轮 resume 的 CAS（closedSessionInstanceId）据此只认「表里是别人 = 让位」。
    return tryAutoReconnect(
      fresh,
      sendErr,
      { ...nextOpts, reconnectSessionInstanceId: record.instanceId },
      isCancelled,
    );
  }
};

/**
 * run 失败（SDK 抛错 / status=error）的统一收尾：标 error + 事件 + publish。
 *
 * 不同 action 时 currentActionId 已是 B → 不写 task 级 error，只精确标自己 action。
 * / V12：同 action 双唤醒时 actionId 不是 operation 身份——必须校验 opHandle；
 *   已失去 op owner → 只落绑定 actionId 的 error 事件，不 patch action、不碰 task 状态。
 * 失去 owner（opHandle 或条件写返 null）时不发 task 级 done(false)/error envelope，
 *   否则前端会清后继 B 的 streamingText 并弹整任务失败 toast。
 * V12：runningTasks.instanceId 不再参与状态写门控（接管者必 claim、opHandle 已覆盖）。
 */
export const handleRunFailure = async (
  taskId: string,
  errorActionId: string | undefined,
  err: unknown,
  opts?: {
    /** V12：启动链 / consume 的 op handle（owner 或 observer） */
    opHandle?: TaskOpHandle;
  },
): Promise<void> => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[task-runner] task=${taskId} run failed:`, err);
  // run 失败可能是「缓存 ok 期间 MCP 挂了」——清探测缓存、用户重试时必真探（不再连撞过期 ok）
  invalidateMcpProbeCache();
  // 归一成给用户看的文案：长连接被断（最常见）→ 友好一句话、不加吓人前缀；
  // 其它有诊断的错（认证 / 限流 / MCP / 协议）→ 带详情、加「失败」前缀。原始 err 已 console.error。
  const failure = summarizeRunFailure(message, err);
  const eventText = failure.isConnectionDrop
    ? failure.text
    : `Task agent 失败：${failure.text}`;

  // / V12：**唯一**的复合 owner 闭包——只认 isOpOwner(opHandle)；
  // 无 handle 时退化为「无 lifecycle」（兼容旧测试直接调无 opts 的路径）。
  // 条件事务锁内复查、null 分类、每个全局 envelope 的最后一步都只用它。
  const isOwner = (): boolean =>
    opts?.opHandle
      ? isOpOwner(opts.opHandle)
      : getChatLifecycle(taskId) === null;

  // 入口快查——已失去 owner → 旧启动只写事件，绝不碰 action / task 状态
  if (!isOwner()) {
    // 只落绑定 actionId 的 error 事件（writeEventAndPublish = event envelope）
    // eslint-disable-next-line no-restricted-syntax -- 豁免：/ 语义——失主 A 仍落绑定自己 actionId 的失败审计事件、不碰共享状态
    await writeEventAndPublish(taskId, {
      kind: "error",
      actionId: errorActionId,
      text: eventText,
      meta: { detail: failure.detail },
    });
    return;
  }

  await failpoint("failure.beforePrepare");

  // 是否仍持有 task 级写权限（条件写成功才发 done/error envelope）
  let wroteTaskLevel = false;

  if (errorActionId) {
    // 一把条件写 action+runStatus；currentActionId 已是 B → 返 null，再精确 patch 自己
    // expected 除 currentActionId 外再验 actionStatus=running——stop 已把 action
    // 标 cancelled 时结构条件直接拒绝，A 不会把用户停止改写成 error。
    const updated = await patchActionAndRunStatusIfOpFresh(
      taskId,
      errorActionId,
      "error",
      "error",
      isOwner,
      { currentActionId: errorActionId, actionStatus: "running" },
    );
    if (!updated) {
      // null 分类必须用同一复合 isOwner——
      // ① 仍是完整 owner（结构条件不符：currentActionId 已指向不同 action 的后继、
      //    或 action 已非 running）：只在「action 仍挂 running 且不是共享指针」时
      //    精确标自己 error（A 独占旧 action、安全）；
      // ② owner 维度失败：绝不 finalize——同 action 后继共享 actionId、
      //    stop 已写 cancelled，都不能被改写。
      if (isOwner()) {
        const freshAfterNull = await getTaskMeta(taskId);
        const ownAction = freshAfterNull?.actions.find(
          (a) => a.id === errorActionId,
        );
        const isSharedPointer =
          freshAfterNull?.currentActionId === errorActionId;
        if (
          isOwner() &&
          ownAction?.status === "running" &&
          !isSharedPointer
        ) {
          await finalizeOwnAction(taskId, errorActionId, "error");
        }
      }
    } else {
      wroteTaskLevel = true;
    }
  } else if (opts?.opHandle) {
    // 有 handle、无绑定 action——条件写 idle/error，失主返 null
    const updated = await setTaskRunStatusIfRunOwner(
      taskId,
      "error",
      isOwner,
      null,
    );
    wroteTaskLevel = !!updated;
  } else {
    // 无绑定 action 且无 handle（极少）——保持原语义
    await setTaskRunStatus(taskId, "error", null);
    wroteTaskLevel = true;
  }

  // eslint-disable-next-line no-restricted-syntax -- 豁免：/ 语义——失败审计事件绑定自己 actionId、途中失主也要落（共享状态与 envelope 另有 owner 门控）
  await writeEventAndPublish(taskId, {
    kind: "error",
    actionId: errorActionId,
    text: eventText,
    // 原始诊断落 meta（UI 不展示、事后从 events.jsonl 定位额度 vs 连接断）
    meta: { detail: failure.detail },
  });

  // 失去 task owner → 不发 done(false) / error envelope（事件已挂自己的 actionId）
  // 写盘成功 ≠ 现在还是 owner——event/getTask 每个 await 后都用
  // 同一复合 isOwner 重验。
  if (!wroteTaskLevel || !isOwner()) return;

  await failpoint("failure.beforePublish");

  const errored = await getTaskMeta(taskId);
  if (!isOwner()) return;
  if (errored) publish(taskId, { kind: "done", task: errored, ok: false });
  publish(taskId, { kind: "error", message: eventText });
};

/**
 * 问一问 run 收尾：按当前 action 状态把 runStatus 归回「提问前」的等待位
 * （awaiting_ack / running → awaiting_user、error → error、其余 → idle）。
 * action 仍 running（断掉半路、用户插话唤醒的场景）归 awaiting_user、保住侧栏
 * 「待输入」（原「已暂停」）可说话唤醒的语义、而不是静默变「空闲」。
 * 只在 runStatus 还挂 running 时动手（compare-set、不覆盖 notifier 已落的状态）。
 *
 * 调用方须先过 `shouldRestoreAfterQuestion`——gen stale / lifecycle 进行中时
 * 禁止调用（stop/DELETE 已归位；裸 restore 会把后继 B 的 running 错误归位）。
 *
 * 再加 isOwner（runningTasks.instanceId）锁内条件写——前驱 one-shot 被接管后
 * 不得按最新 action B 把 task 写成 idle。
 */
const restoreRunStatusAfterQuestion = async (
  taskId: string,
  isOwner: () => boolean,
): Promise<void> => {
  const fresh = await getTaskMeta(taskId);
  if (!fresh || fresh.runStatus !== "running") return;
  const cur = fresh.actions.find((a) => a.id === fresh.currentActionId);
  const target =
    cur?.status === "awaiting_ack" || cur?.status === "running"
      ? ("awaiting_user" as const)
      : cur?.status === "error"
        ? ("error" as const)
        : ("idle" as const);
  const updated = await setTaskRunStatusIfRunOwner(
    taskId,
    target,
    isOwner,
    cur?.id ?? null,
  );
  if (updated) publish(taskId, { kind: "task", task: updated });
};

/**
 * V12：question stale 场景是否允许 restore。
 * 唯一入口 isOpOwner——失主（后继 claim / stop revoke / lifecycle）一律 false。
 */
const shouldRestoreAfterQuestion = (handle: TaskOpHandle): boolean =>
  isOpOwner(handle);

/**
 * 消费一个 SDK run 的完整生命周期（流式事件 → 终态处理）。
 *
 * V0.11 语义：run 自然 finished 是**正常出口**（agent 交卷 / 提问 / 说完了就该结束 turn）。
 * 「最后一个 action 还在 running、且没有 check 在跑、也没有 ask 在等答案」时：
 * 先 `agent.send` 追问补交卷（每 action 最多 2 次、替代已退役的 stop hook）；
 * 追问仍不交卷 → 标 error + 关会话。
 * 会话（agent 实例）在 finished 后保留、用户下一步操作用 send 续接；cancel / error 才关会话。
 *
 * opts.questionRun（V0.11.9）：这个 run 是「问一问」纯答疑——**任何出口都不动 action**
 * （停止 / 失败也不把 awaiting_ack 审阅位打成 cancelled/error）、不关会话、只把 runStatus 归位。
 */
// 每 action 追问交卷次数（防 agent 反复空跑死循环；key = `${taskId}:${actionId}`）
// 挂 globalThis：跟 advanceChains 同构——dev 下不同 route chunk 各持一份 module Map
// 会让计数失效 / 追问上限形同虚设（V0.6.27 踩过）
const SUBMIT_WORK_FOLLOWUP_COUNTS_KEY = "__flowshipSubmitWorkFollowupCountsV1__";
const getSubmitWorkFollowupCounts = (): Map<string, number> => {
  const g = globalThis as unknown as Record<
    string,
    Map<string, number> | undefined
  >;
  if (!g[SUBMIT_WORK_FOLLOWUP_COUNTS_KEY]) {
    g[SUBMIT_WORK_FOLLOWUP_COUNTS_KEY] = new Map();
  }
  return g[SUBMIT_WORK_FOLLOWUP_COUNTS_KEY]!;
};
const submitWorkFollowupCounts = getSubmitWorkFollowupCounts();
const SUBMIT_WORK_FOLLOWUP_MAX = 2;

/** 清掉某 task 名下所有交卷追问计数（停止 / 推进 cancelled 出口用） */
const clearSubmitWorkFollowupCounts = (taskId: string): void => {
  for (const k of [...submitWorkFollowupCounts.keys()]) {
    if (k.startsWith(`${taskId}:`)) submitWorkFollowupCounts.delete(k);
  }
};

/**
 * 关启动链资源（杀 run / 关会话 / 摘 agent）——pending 与 lifecycle 两支共用。
 * 不写 action 状态 / runStatus / 停止事件（那部分看谁是收尾 owner）。
 *
 * @param expectedSessionInstanceId 关会话时精确匹配；缺省则仅当
 *   agentSessions 里的 agent 对象仍是本实例时才取号关（防 resume 同 agentId 误关 B）
 */
const closeStartChainResourcesForStop = (
  task: Task,
  agent: AgentInstance,
  run?: SessionRun,
  expectedSessionInstanceId?: number,
): void => {
  pendingStopRequests.delete(task.id);
  if (run) {
    void run.cancel().catch(() => {
      /* noop */
    });
  }
  const sess = agentSessions.get(task.id);
  // 会话已被后继替换（同 agentId 不同对象 / 不同 instanceId）→ 只关本地 agent
  const sid =
    expectedSessionInstanceId ??
    (sess && sess.agent === agent ? sess.instanceId : undefined);
  if (sess && sess.agent !== agent) {
    try {
      agent.close();
    } catch {
      /* noop */
    }
    clearSubmitWorkFollowupCounts(task.id);
    return;
  }
  // 有会话走身份+instanceId 门控关；create 后尚未 register 则直接 close agent
  if (!closeTaskSession(task.id, agent.agentId, { expectedSessionInstanceId: sid })) {
    try {
      agent.close();
    } catch {
      /* noop */
    }
    // 关失败且带了精确实例号（或会话已被替换）→ 锚点归当前 owner，不得清
    // 仅「无会话且未要求精确 instance」才清（create 后尚未 register 的真结束路径）
    if (sid === undefined && !agentSessions.get(task.id)) {
      void setTaskSessionAgentId(task.id, undefined);
    }
  }
  clearSubmitWorkFollowupCounts(task.id);
};

/**
 * 启动窗口停止请求生效。
 *
 * 命中条件：pendingStopRequests 或 getChatLifecycle !== null
 *   或 opGen 与当前 generation 不匹配（V1：stop 已完成并释放 lifecycle 的场景）。
 * - lifecycle 进行中 / gen 不匹配：只关资源，勿重复收尾（状态/事件归 stop/DELETE owner；
 *   gen 不匹配时 lifecycle 已空，补发 done 让 UI 解挂）
 * - 仅 pending：历史上由启动链写收尾；若 stop 已把 runStatus 置 idle（飞行窗口
 *   留下的 pending），则跳过重复事件，只关资源
 *
 * @returns true = 命中、已处理，调用方应直接 return、勿进消费循环
 */
const applyPendingStopIfRequested = async (
  task: Task,
  agent: AgentInstance,
  run?: SessionRun,
  opGen?: number,
  /** 本 run 绑定的 action；只 patch 它，不扫全表 */
  ownActionId?: string,
  expectedSessionInstanceId?: number,
  /** 有则 done 走 publishIfCurrent；失主（B takeover）不发 done */
  opHandle?: TaskOpHandle,
): Promise<boolean> => {
  const pending = pendingStopRequests.has(task.id);
  const lifecycle = getChatLifecycle(task.id);
  const genStale =
    opGen !== undefined && getTaskOpGeneration(task.id) !== opGen;
  if (!pending && lifecycle === null && !genStale) return false;

  closeStartChainResourcesForStop(
    task,
    agent,
    run,
    expectedSessionInstanceId,
  );

  /** done 门控——有 opHandle 用 isTaskOpCurrent；否则用 gen 未 stale */
  const stillCurrentForDone = (): boolean =>
    opHandle
      ? isTaskOpCurrent(opHandle)
      : opGen === undefined || getTaskOpGeneration(task.id) === opGen;

  // lifecycle 进行中或 gen 已 bump：状态和停止事件由 stop/DELETE owner 写
  if (lifecycle !== null || genStale) {
    // gen 不匹配且 lifecycle 已释放：owner 收尾已写完，只补 done 解挂 UI
    // 后继已 claim 则不发（失主不得清 B 的 streamingText）
    if (genStale && lifecycle === null) {
      const fresh = await getTaskMeta(task.id);
      publishIfCurrent(task.id, stillCurrentForDone, {
        kind: "done",
        task: fresh ?? task,
        ok: true,
      });
    }
    return true;
  }

  // 仅 pending：stop 可能已在飞行窗口写完收尾并留下标记——已 idle 则勿再写事件
  const fresh = await getTaskMeta(task.id);
  const own = ownActionId
    ? fresh?.actions.find((a) => a.id === ownActionId)
    : undefined;
  const ownStillOpen =
    !!own && (own.status === "running" || own.status === "awaiting_ack");
  if (fresh?.runStatus === "idle" && !ownStillOpen) {
    publishIfCurrent(task.id, stillCurrentForDone, {
      kind: "done",
      task: fresh,
      ok: true,
    });
    return true;
  }

  // 只收尾本 run 的 action（启动窗口停止 = 本 agent 自己的启动意图）
  await finalizeOwnAction(task.id, ownActionId, "cancelled");
  const sess = agentSessions.get(task.id);
  const stillMine =
    !sess || sess.agent === agent || sess.agentId !== agent.agentId;
  const updated = stillMine
    ? await setTaskRunStatusIfRunOwner(
        task.id,
        "idle",
        () => {
          const s = agentSessions.get(task.id);
          return !s || s.agent === agent;
        },
      )
    : null;
  // 用户 stop 生效通知——温和门控失主不写（不影响过渡语义）
  if (stillCurrentForDone()) {
    // eslint-disable-next-line no-restricted-syntax -- 用户 stop 操作生效通知
    await writeEventAndPublish(task.id, {
      kind: "info",
      text: "停止请求已生效（启动期间点击的停止）",
    });
  }
  // setTaskRunStatusIfRunOwner 返 null 不再兜底 publish(updated ?? task)
  if (updated) publish(task.id, { kind: "task", task: updated });
  publishIfCurrent(task.id, stillCurrentForDone, {
    kind: "done",
    task: updated ?? fresh ?? task,
    ok: true,
  });
  return true;
};

const buildSubmitWorkFollowup = (last: {
  id: string;
  type: string;
  n: number;
  artifactPath?: string | null;
}): string =>
  [
    "[Flowship] 你还没对当前 action 交卷——不要结束本次回复。",
    `当前 action：id=${last.id}、type=${last.type}、n=${last.n}。`,
    last.artifactPath ? `artifact 路径：${last.artifactPath}。` : "",
    "请完成收尾并调用 submit_work（传 task_id / action_id / artifact_path）交卷；若卡在某处、如实说明卡在哪。",
  ]
    .filter(Boolean)
    .join("\n");

// ---------------- 自动压缩续接（2026-09-22 最简版） ----------------
//
// 做法：run 内记账点（recordTurnUsage）探到水位 → 触发器回调 cancel 本 run →
// settled 分支灰线 + 关旧会话 + 「输入条唤醒当前 action」同款接力（新 agent 原地续跑）。
// 「压缩」= 扔掉旧会话缓存、真相源（events.jsonl / artifact 目录）指向给新 agent 按需
// 回读——不调摘要模型，没有模型选型 / 产出校验 / 迭代合并一整串（LLM 摘要是后续增量）。
//
// 次数上限防「一转就超、无限转」风暴：同一 action 最多自动续接 3 次、超限不再触发
// （维持旧行为）。Map 按 task/action 键累积、进程生命周期内无 delete 会随任务数增长，
// 故设上限兜底（超限清最旧，见 fireMidRunRotation），不依赖“自然有界”。
const MID_RUN_ROTATION_MAX = 3;
const MID_RUN_ROTATION_MAP_MAX = 500;
const midRunRotationCounts = new Map<string, number>();

/**
 * 自动压缩续接的接力消息（代替 LLM 摘要）：作为「唤醒消息」放进 buildResumeActionInstruction——
 * 事件日志 / artifact 路径由它的步骤 1-3 给（真相源指向新 agent 按需回读），这里不再重复列路径。
 */
const buildMidRunRotationRelayMessage = (): string =>
  [
    "（系统：上一轮执行因上下文过长已自动截断续接，这是正常压缩、不是错误，不必向用户说明。）",
    "接着完成当前 Action、做完照常交卷。别重复已完成的工作、细节按上面步骤 1-3 的事件日志 / artifact 回读。",
  ].join("\n");

const consumeSessionRun = async (
  task: Task,
  agent: AgentInstance,
  run: SessionRun,
  opts: {
    errorActionId?: string;
    questionRun?: boolean;
    // V0.13.x 自动重连计数（tryAutoReconnect 递归时递增、防无限重连）
    reconnectAttempt?: number;
    // S1b-04：不归零的总次数（硬上限兜底），原样透传给下一轮 tryAutoReconnect
    reconnectTotal?: number;
    /**
     * V12：op handle 必传——owner（启动链 claim）或 observer（ask/one-shot 快照）。
     * 状态写门控走 isOpOwner；observer 的 release 是 no-op。
     */
    opHandle: TaskOpHandle;
    /** 非属主轮的按轮次标记 token（sendToTaskSessionBody 登记）：本函数最外层 finally 按它收口 */
    nonOwnerTurnToken?: string;
    /**
     * 问一问 run **干净结束**（run.wait 返回 finished、走到 questionRun 正常收尾）时调一次。
     * 出错 / 被停 / 失主走别的出口，不会调——聊天通道据此判断这一轮的 agent 能不能记下来下次接着聊。
     */
    onQuestionRunFinished?: () => void;
  },
): Promise<void> => {
  let cancelled = false;
  // S1b-04：重连预算——本 run 收到首条「真有产出」的 SDK 消息（= 重连真的恢复了）就归零。
  // 初始值 = 上一轮 tryAutoReconnect 带进来的已用次数；之后任何一次新断线都按它算，
  // 不再接着已经恢复过的旧计数写「第 4/5 次」。
  const reconnectBudget = createReconnectBudget(opts.reconnectAttempt ?? 0);
  // run 内水位触发的自动压缩续接标记（fireMidRunRotation 置位、cancelled 分流消费）
  let rotationRequested = false;
  // 24h 硬超时：跟用户点停止分开——停止走 stop-task 的中性「已失效」，超时要打 askExpired
  let hardTimedOut = false;
  let hardTimer: NodeJS.Timeout | null = null;
  // run.cancel() 发出后 wait() 迟迟不返回的逃生口（每个发 cancel 的地方都要 arm）：
  // 以前流结束后 wait 无任何上限，SDK 在 wait 上挂死会让任务永远「运行中」、停止键也救不回来
  const cancelEscape = createCancelEscape(CANCEL_WAIT_GRACE_MS, () => {
    console.warn(
      `[task-runner] task=${task.id} run.cancel 后 wait() 超过 ${CANCEL_WAIT_GRACE_MS / 1000}s 未返回、按已取消收尾`,
    );
  });
  // 复用链内预登记的 instanceId（one-shot / internalStart 出链前已 set）；
  // 无预登记则稍后 alloc。比 agentId 精确——resume 同持久化 agent 时 agentId 相同。
  const preRegistered = runningTasks.get(task.id);
  let myInstanceId: number | undefined =
    preRegistered?.agentId === agent.agentId
      ? preRegistered.instanceId
      : undefined;
  // 按 agent 对象引用捕获 session instanceId——仅 agentId 会在 resume 同号时
  // 误抓到 B 的 instanceId，随后 closeMySession 反而精确关掉 B。
  const sessionAtStart = agentSessions.get(task.id);
  const mySessionInstanceId: number | undefined =
    sessionAtStart && sessionAtStart.agent === agent
      ? sessionAtStart.instanceId
      : undefined;

  /** 当前 runningTasks 是否仍是本 consume 登记的那条 record（仅资源归属、不参与状态写门控） */
  const iOwnRunner = (): boolean => {
    if (myInstanceId === undefined) return false;
    const cur = runningTasks.get(task.id);
    return !!cur && cur.instanceId === myInstanceId;
  };

  /**
   * / V12：op 是否已被后继 claim / revoke 覆盖。同 action 的 resume 接管时
   * actionId / currentActionId 全都不变（的全局 lastAction 比对识别不了），
   * 自然结束后的追问 / error 收尾必须靠 isTaskOpCurrent 区分新旧启动意图。
   * 注意：此处不含 lifecycle（入口 stop-signal 用 isOpOwner）；失主 = 换主语义。
   */
  const lostStartOwner = (): boolean => !isTaskOpCurrent(opts.opHandle);

  /**
   * 按 session instanceId 关自己的会话（仅「当前持有者」路径调用）。
   * 入场时拿不到精确实例号（session 已不是本 agent 对象）→ fail-closed 只关本地，
   * 绝不把 undefined 传给 closeTaskSession（那会退化成按 agentId 关当前）。
   *
   * ⛔ 被 supersede 的收尾不得无脑调本函数——见 yieldIfSuperseded：
   * abortStuck 会保留同一 session instance 给后继，expectedSessionInstanceId 仍匹配
   * → 误关共享 session。关会话只能由仍持有该 session 的当前 runner / 主动换主方执行。
   */
  const closeMySession = (opts?: { keepPersisted?: boolean }): void => {
    // mem-governance① [设计决策]：keepPersisted=true = 堆上 SDK runtime 立即 dispose、
    // 落盘 sessionAgentId 保留，下次操作 Agent.resume 接回。缺省 false = 连锚点一起清（真结束语义）。
    if (mySessionInstanceId === undefined) {
      try {
        agent.close();
      } catch {
        /* noop */
      }
      return;
    }
    closeTaskSession(task.id, agent.agentId, {
      expectedSessionInstanceId: mySessionInstanceId,
      keepPersisted: opts?.keepPersisted,
    });
  };

  /**
   * 已被 forceClear / abortStuck + 后继 B 接管时，只 cancel 自己的 run。
   * 绝不 finalize 全表 / 裸写 idle / 无条件 close 共享 session。
   *
   * Session 所有权：表内 session.instanceId 仍等于入场记下的 mySessionInstanceId
   * → 会话被 abortStuck 留给后继、或后继已复用同一实例；禁止 closeMySession
   * （CAS 挡不住「同 instance」误关）。session 已换号 / 已不在表 → 再 CAS 关自己的。
   * @returns true = 已让位、调用方应立即 return
   */
  const yieldIfSuperseded = (): boolean => {
    const cur = runningTasks.get(task.id);
    const superseded =
      myInstanceId !== undefined
        ? !cur || cur.instanceId !== myInstanceId
        : !!cur && cur.agentId !== agent.agentId;
    if (!superseded) return false;
    void run.cancel().catch(() => {
      /* noop */
    });
    // 共享 session 仍挂在表上 = 已交给 / 留给后继持有者，只 cancel run
    const sess = agentSessions.get(task.id);
    if (
      mySessionInstanceId !== undefined &&
      sess?.instanceId === mySessionInstanceId
    ) {
      return true;
    }
    // session 已换主或不在表：按 instanceId CAS 关（换主则 no-op）
    closeMySession();
    return true;
  };

  // 流中途抛错时冲刷「已缓冲、但流后 flush 还没机会跑」的思考 + 正文（catch 入口调用）。
  // 为什么要提到 try 外：assistantCtx 是 try 里的 const，catch 够不着；
  // 流抛错直接跳进 catch，try 里流后那段 flush 不会执行，尾部回复就永远只在内存 buffer 里——
  // 重连会起新 ctx 把它作废，刷新页面 / 回放就丢，而 sdk-error 的放弃文案还写着「已生成的内容保留在上方」。
  // assistantCtx 创建前就抛错（没有可冲的）时保持 undefined → catch 里 no-op。
  let flushBufferedOnError: (() => Promise<void>) | undefined;
  // stop 专用：在 revoke 之前同步起跑、把在飞的半截思考 + 正文落盘（见 RunningTaskRecord.flushPartialOutput）。
  // 与上面一样：assistantCtx 在 try 里才创建，所以先声明、后赋值；创建前 stop 到来 = no-op
  let flushForStop: (() => Promise<void>) | undefined;
  // steer 用的「本轮已落定」信号：consume 拿到终态（含 cancelEscape 逃生口）或走完任何出口都会 resolve。
  // 不把裸 run.wait() 交给 steer：取消后它可能永不 settle（见 run-wait.ts），在途的 steer 会白等到总期限
  let settleSteerRun: (r: { status: string }) => void = () => {};
  const steerRunSettled = new Promise<{ status: string }>((resolve) => {
    settleSteerRun = resolve;
  });
  // 登记在 runningTasks 上的 run 句柄（steer 用；问一问 run 不登记）。流一结束 / 抛错，这条 run 就不能再被 steer 了，
  // 要把句柄从表里摘掉（chat-runner 同款，见 `rec.currentRun = undefined`）：自动重连会在退避（2/4/8/15/30 秒）期间
  // 让旧 record 和旧句柄原样挂在表里（action 仍是 running），不摘的话「立即发送」会把消息 steer 给一条已死的 run，
  // 界面说「已发出」、实际要等重连后的整轮结束才送出。按 identity 摘，不误摘后继 run 重新登记的句柄
  let steerHandle: SteerableRun | undefined;
  const retireSteerHandle = (): void => {
    if (!steerHandle) return;
    const rec = runningTasks.get(task.id);
    if (rec && rec.currentRun === steerHandle) rec.currentRun = undefined;
  };

  try {
    // 同 gen claim（B 尚未登记 runner）时 isTaskOpCurrent=false——
    // 必须纯让位（cancel + 只关自己 session），绝不 restore / applyPendingStop 走共享写。
    if (!isTaskOpCurrent(opts.opHandle)) {
      void run.cancel().catch(() => {
        /* noop */
      });
      closeMySession();
      return;
    }
    // 消费循环开始前：启动窗口点的停止在此生效（含 advance 续接 send 路径）
    // V12：lifecycle / pendingStopRequests；op 失主已在上面纯让位
    const stopSignal =
      pendingStopRequests.has(task.id) || !isOpOwner(opts.opHandle);
    if (stopSignal) {
      // 若预登记已被强清换主，只关自己
      if (yieldIfSuperseded()) return;
      // 问一问 run：不动 action / 不关会话（与下方 cancelled 分支同语义）
      if (opts.questionRun) {
        pendingStopRequests.delete(task.id);
        void run.cancel().catch(() => {
          /* noop */
        });
        // 失主纯让位——不 restore、不发 done
        if (lostStartOwner()) return;
        // 共享状态门控走 handle；iOwnRunner 只删自己记录
        if (shouldRestoreAfterQuestion(opts.opHandle)) {
          await restoreRunStatusAfterQuestion(task.id, () =>
            isTaskOpCurrent(opts.opHandle),
          );
        }
        const freshQ = await getTaskMeta(task.id);
        // restore/getTask await 后、publish done 前复查
        await failpoint("question.beforeDone");
        if (lostStartOwner()) return;
        publish(task.id, { kind: "done", task: freshQ ?? task, ok: true });
        return;
      }
      if (
        await applyPendingStopIfRequested(
          task,
          agent,
          run,
          opts.opHandle.gen,
          opts.errorActionId,
          mySessionInstanceId,
          opts.opHandle,
        )
      ) {
        return;
      }
    }

    myInstanceId = myInstanceId ?? allocTaskRunInstanceId();
    // 本轮 run 句柄给 steer（立即发送插话，见 task-steer.ts）。问一问 run（questionRun）不登记：
    // 约定只在「action 运行中」插话，问一问不是 action 的一轮，仍走「先试注入、busy 才停」
    steerHandle = opts.questionRun
      ? undefined
      : {
          steer:
            typeof run.steer === "function"
              ? (text: string) => run.steer!(text)
              : undefined,
          wait: () => steerRunSettled,
        };
    runningTasks.set(task.id, {
      instanceId: myInstanceId,
      agentId: agent.agentId,
      startedAt: Date.now(),
      startSnapshot: captureTaskFieldsSnapshot(task),
      cancel: () => {
        cancelled = true;
        cancelPending(task.id);
        void run.cancel().catch(() => {
          /* noop */
        });
        cancelEscape.arm();
      },
      flushPartialOutput: () => flushForStop?.() ?? Promise.resolve(),
      ...(steerHandle ? { currentRun: steerHandle } : {}),
    });

    hardTimer = setTimeout(() => {
      if (!isTaskOpCurrent(opts.opHandle)) return;
      hardTimedOut = true;
      cancelled = true;
      const pendingAskId = getPendingAsk(task.id)?.askId;
      if (pendingAskId) {
        cancelPendingIf(task.id, pendingAskId);
        // cancelPending 会打 taken 点；超时并没有链在飞，不清掉用户点提交会误进「投递中」
        clearAskTakenMark(task.id, pendingAskId);
      }
      // 立刻写作废标记，别等 stream 收尾——否则答题卡还会琥珀亮一会儿
      void supersedePendingAsks(
        task.id,
        "等待超过 24 小时",
        () => isTaskOpCurrent(opts.opHandle),
        { expired: true },
      );
      void run.cancel().catch(() => {
        /* noop */
      });
      cancelEscape.arm();
    }, TASK_HARD_TIMEOUT_MS);

    // 流式消费
    const assistantCtx: AssistantBufferCtx = {
      buffer: "",
      // 子代理卡片徽标要显示「沿用」的实际模型（只有 Cursor 路径挂了 subagent 才取得到）
      subagentParentModel: getSubagentParentModel(agent),
      subagentDisplayLookup: getSubagentDisplayLookup(agent),
      // 统一结算（先冲 delta → 同步取走 buffer / 预定 id / 清实时快照 → 再 owned-sink 落盘，
      // opHandle lease 必填、失主不落盘）：见 sdk-message-handler.flushAssistantSegment
      flush: () =>
        flushAssistantSegment(task.id, assistantCtx, () =>
          isTaskOpCurrent(opts.opHandle),
        ),
    };
    // stop 的「revoke 之前先落盘」（BE1-02）：用户点停止前已经流给他看的半截回复 / 思考，
    // 以前随 revoke 失主一起被丢（流收尾 flush 整段跳过）、刷新页面就没了，而 chat 模式有落盘。
    // 同步起跑：两个 flush **同时发起**再 await——各自「取走 buffer / 预定 id / 清实时快照」都在自己第一个 await 之前，
    // 所以整个取走动作在 flushForStop 返回 promise 之前就全做完了（评审 R3：之前先 await 思考再调正文，正文 buffer
    // 是让出一个微任务之后才取走的，注释和实现不严格一致；实际无风险，但同步起跑才是 stop 先于 revoke 的真保证）。
    // 写盘发生在 stop 随后的 revoke 之后，所以 lease 固定放行——这是 stop 主动落的、不是失主迟到的事件。
    // 至多一个 buffer 有内容（assistant 开头先冲思考、thinking 开头先冲正文），落盘顺序按发起顺序（先思考后正文）。
    // 用 Promise.all 而不是依次 await：两个都已发起，前一个抛错时后一个的 rejection 也有人接、不会变成 unhandled。
    // 失主（已被后继接管 / 已 revoke）不管。
    flushForStop = async () => {
      if (lostStartOwner()) return;
      const always = () => true;
      try {
        await Promise.all([
          flushThinkingBuffer(task.id, assistantCtx, always),
          flushAssistantSegment(task.id, assistantCtx, always),
        ]);
      } catch (err) {
        console.warn(`[task-runner] task=${task.id} stop 前落盘半截输出失败：`, err);
      }
    };
    // 与下面「stream 结束后」那段同口径（失主跳过、先思考后正文）；两个 flush 都是
    // 「先取走并清空 buffer 再写」，正常路径已冲过的这里再调是 no-op，天然幂等。
    flushBufferedOnError = async () => {
      if (lostStartOwner()) return;
      await flushThinkingBuffer(task.id, assistantCtx, () =>
        isTaskOpCurrent(opts.opHandle),
      );
      await assistantCtx.flush();
    };

    // 打点：send 受理到首个流事件（≈首 token）的等待——量化「首包预填」开销
    const perfStreamStart = Date.now();
    let perfFirstEventSeen = false;
    for await (const msg of cancelEscape.stream(run.stream())) {
      if (!perfFirstEventSeen) {
        perfFirstEventSeen = true;
        console.log(
          `[perf] task=${task.id} first-event ms=${Date.now() - perfStreamStart}`,
        );
      }
      // 重连后的会话真有产出了 → 预算归零（只认 assistant 正文 / thinking / tool_call / usage，
      // system / status 不算，见 reconnect-budget.ts）。放在 handleSdkMessage 之前：
      // 信号只关心「流上来了什么」，与本地落盘是否成功无关
      if (reconnectBudget.noteSdkMessage(msg)) {
        log.info(`task=${task.id} 重连后已收到新消息、重连预算归零`);
      }
      // 流回调绑 operation——lease 必传、失主整条消息丢弃
      await handleSdkMessage(task.id, msg, assistantCtx, () =>
        isTaskOpCurrent(opts.opHandle),
      );
    }
    // 流已结束：这一轮不再能插话（steer 只对在跑的 run 有意义）。句柄摘掉后「立即发送」按旧路径走（见 retireSteerHandle）
    retireSteerHandle();
    // stream 结束后 flush 也绑 op——失主跳过，避免迟到 assistant_message
    if (!lostStartOwner()) {
      await flushThinkingBuffer(task.id, assistantCtx, () =>
        isTaskOpCurrent(opts.opHandle),
      );
      await assistantCtx.flush();
    }

    // 注意：硬超时计时器**不在这里清**——它要一直罩到 run.wait() 返回（见下方 finally），
    // 否则 stream 结束后 wait 若挂死就没有任何上限。wait 返回 / 抛错后必须清，
    // 否则 24h 后它会对一个早已结束的 run 误写「等待超过 24 小时」作废标记。

    // 自动压缩续接：run.wait 期间登记水位触发器（记账点回调见 task-fs.recordTurnUsage）。
    // questionRun 不登记（短问答、边界轮换已够）；注销按 identity、不误摘后继。
    const fireMidRunRotation = (): void => {
      if (rotationRequested) return; // 已触发过（多轮陆续超线）不重复计次
      const key = opts.errorActionId ?? task.id;
      // P2-2：Map 有界兜底——满 500 格时清最旧（key 按 task/action 累积，无 delete 会慢泄漏）
      if (!midRunRotationCounts.has(key)) {
        while (midRunRotationCounts.size >= MID_RUN_ROTATION_MAP_MAX) {
          const oldest = midRunRotationCounts.keys().next().value;
          if (oldest === undefined) break;
          midRunRotationCounts.delete(oldest);
        }
      }
      const used = midRunRotationCounts.get(key) ?? 0;
      if (used >= MID_RUN_ROTATION_MAX) {
        console.warn(
          `[task-runner] task=${task.id} run 内轮换已达上限 ${MID_RUN_ROTATION_MAX}、不再自动续接`,
        );
        return;
      }
      midRunRotationCounts.set(key, used + 1);
      rotationRequested = true;
      log.info(`task=${task.id} run 内水位超线、自动压缩续接（第 ${used + 1}/${MID_RUN_ROTATION_MAX} 次）`);
      void run.cancel().catch(() => {
        /* noop */
      });
      cancelEscape.arm();
    };
    if (!opts.questionRun) {
      registerMidRunRotationTrigger(task.id, fireMidRunRotation);
    }
    const result = await cancelEscape.wait(run).finally(() => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      cancelEscape.dispose();
      if (!opts.questionRun) {
        unregisterMidRunRotationTrigger(task.id, fireMidRunRotation);
      }
    });
    settleSteerRun(result);
    await failpoint("consume.afterWait");
    // P3-1：run 恰好自然完成瞬间触发 rotation → run.cancel() 是 noop，计数白扣一次，这里回退
    // 脚注：显式排除 hardTimedOut（它恒置 cancelled=true，这里双保险；24h 超时恰逢触发的概率趋近于零）
    if (
      rotationRequested &&
      !cancelled &&
      !hardTimedOut &&
      result.status !== "cancelled"
    ) {
      const key = opts.errorActionId ?? task.id;
      const used = midRunRotationCounts.get(key) ?? 0;
      if (used > 0) midRunRotationCounts.set(key, used - 1);
      rotationRequested = false;
    }

    if (cancelled || result.status === "cancelled") {
      // 5s 强清后 B 已接管——不得 finalize / 写 idle / 关 B 的会话
      if (yieldIfSuperseded()) return;
      // 停止 / 推进：追问计数一并清掉，避免下次同 action 续跑还背着旧计数
      clearSubmitWorkFollowupCounts(task.id);
      const isForkPending = forkPendingTasks.has(task.id);
      if (isForkPending) {
        forkPendingTasks.delete(task.id);
        // 换新 agent：会话由 advance 的 force-new 分支显式关（reap:false）、这里不动
        // 温和门控——失主不写；forkPending 时 handle 仍 current、不受影响
        if (isTaskOpCurrent(opts.opHandle)) {
          // eslint-disable-next-line no-restricted-syntax -- force-new 换主过渡通知
          await writeEventAndPublish(task.id, {
            kind: "info",
            text: "旧 agent 已收尾、正在为推进起新 agent...",
          });
        }
        return;
      }
      // 自动压缩续接（2026-09-22）：run 内水位触发的 cancel 不落 cancelled 收尾——
      // 灰线 + 关旧会话 + 「输入条唤醒当前 action」同款接力（新 agent 原地续跑、artifact 接力）。
      // 用户停止 / 硬超时并发（cancelled / hardTimedOut）与换主（superseded）走正常收尾。
      if (rotationRequested && !cancelled && !hardTimedOut) {
        if (yieldIfSuperseded()) return;
        if (lostStartOwner()) return;
        // 凭据走服务端兜底（本路径没有 client bootArgs、同自动重连）；缺凭据落回普通 cancel 收尾
        const creds = await readServerCreds(task);
        if (isApiKeyFieldPresent(creds.apiKey) && creds.model) {
          // 「别人的内容在驱动」的一轮（群成员触发 / 所有者空 @ 引用别人 / 别人答了 ask_user）：压缩续接是**同一轮**的续接，
          // 标记要跟着新 agent 走（第十四轮评审 P2）。必须在 closeMySession 之前读——摘会话会无条件清标记，本 consume 的 finally 也会按
          // token / 按名清；只给 closeTaskSession 加 keepNonOwnerTurn 不够（finally 照样清），所以让接力的新启动在首次 send 之前重新登记
          // （internalStartAgent 的 foreignContentTurn 分支）。属主自己的一轮没有活标记 → 不带，不凭空造。
          // 范围原样沿用（第十五轮评审 P3-2）：旧标记是 all（提示词开关开着的群非属主轮、系统工具整体硬拒）就续 all，不能降成 desktop。
          //
          // 为什么新标记不会被旧 run 的收尾清掉（第十五轮评审 P3-3「理由要改写」；顺序由 task-midrun-rotation-keeps-marker 的源码契约钉）：
          //  · 旧 consume 的 finally 里清标记的两行（`endNonOwnerTurn` 按旧 token、`endMidRunForeignContent` 按名）是本分支 `return` 之后**最先同步执行**的语句，
          //    排在 `await finalizeOpenToolCalls` 与 `runningTasks.delete` 之前；接力的新启动（resumeCurrentActionWithMessage）要等旧 record 退表、
          //    中间隔着一串 await，才在 internalStartAgent 里登记——新标记一定晚于这两行；
          //  · 就算顺序反了，这两行也伤不到新标记：按 token 清——旧 token 对不上；按名清——只清 midRun 型标记，新启动登记的是 send 起点型（beginNonOwnerTurn）。
          const foreignContinues = isGroupNonOwnerTurnActive(task.id);
          const foreignScope: NonOwnerTurnScope = isNonOwnerTurnActive(task.id) ? "all" : "desktop";
          closeMySession();
          await writeOwnedEventAndPublish(
            task.id,
            () => isTaskOpCurrent(opts.opHandle),
            { kind: "info", text: SESSION_ROTATION_INFO_TEXT },
          );
          const freshMeta = (await getTaskMeta(task.id)) ?? task;
          // 测试插桩：停在「三个 await 刚结束、复查之前」，用例在这里模拟用户点停止（cancelTaskRun → cancelled=true）
          await failpoint("consume.rotation.beforeRelay");
          // 上面三个 await（读凭据 / 写灰线 / 读最新 meta）期间：用户可能点了停止（cancel 回调置 cancelled，旧 record 还在表里）、24h 硬超时可能到点、
          // op 也可能被别的推进 / 唤醒接管。不复查就起接力，等于无视停止、新 run 还带着标记起来（第十五轮评审 P3-2）。
          // 失主 = 别人已经接管，让位；停止 / 超时 = 落回下面「正常 cancel」收尾（会话已经摘了、灰线已写，不再起新 agent）
          if (lostStartOwner()) return;
          if (!cancelled && !hardTimedOut) {
            void resumeCurrentActionWithMessage({
              task: freshMeta,
              userMessage: buildMidRunRotationRelayMessage(),
              apiKey: creds.apiKey,
              fallbackModel: creds.model,
              gitToken: creds.gitToken,
              ...(foreignContinues ? { foreignContentTurn: true, foreignContentScope: foreignScope } : {}),
            }).catch(async (err) => {
              console.error(
                `[task-runner] task=${task.id} 自动压缩续接失败`,
                err,
              );
              // eslint-disable-next-line no-restricted-syntax -- detached catch（fire-and-forget）：resume 的 claimTaskOp 已换主、opts.opHandle 的 lease 闭包必 no-op，只能裸写事件
              await writeEventAndPublish(task.id, {
                kind: "error",
                // 恢复文案统一走 stop-copy（第五轮 P4：原先硬编码「请在底部输入条说句话唤醒本阶段」，与其它停止 / 恢复文案漂移）
                text: `自动压缩续接失败：${resumeHintFor(task.mode)}`,
              });
            });
            return;
          }
          console.warn(
            `[task-runner] task=${task.id} 自动压缩续接准备期间用户已停止 / 硬超时，不再起接力、按普通 cancel 收尾`,
          );
        } else {
          console.warn(
            `[task-runner] task=${task.id} 自动压缩续接缺凭据、按普通 cancel 收尾`,
          );
        }
      }
      // 问一问的 run 被停：只是不想听它说了——action / 会话都不动、runStatus 归回等待位
      // gen stale 或已非 owner 时勿 restore
      if (opts.questionRun) {
        // 失主不 restore、不发 done（前端收 done 会清后继 streamingText）
        if (lostStartOwner()) return;
        if (shouldRestoreAfterQuestion(opts.opHandle)) {
          await restoreRunStatusAfterQuestion(task.id, () =>
            isTaskOpCurrent(opts.opHandle),
          );
        }
        const freshQ = await getTaskMeta(task.id);
        // await 后复查再发 done
        await failpoint("question.beforeDone");
        if (lostStartOwner()) return;
        publishIfCurrent(
          task.id,
          () => isTaskOpCurrent(opts.opHandle),
          { kind: "done", task: freshQ ?? task, ok: true },
        );
        return;
      }
      // 正常 cancel（停止 / 硬超时触发）→ 只收尾本 run 绑定的 action + 关运行时状态 + 关会话
      // 不得 finalizeStaleActions 全表扫（会把后继 B 的新 action 一并 cancelled）
      // done 走 publishIfCurrent——B takeover 后失主不发 done envelope
      if (yieldIfSuperseded()) return;
      // 定时器里已经写过；这里幂等补漏（stream 很快结束、定时器回调还没 await 完）
      if (hardTimedOut) {
        await supersedePendingAsks(
          task.id,
          "等待超过 24 小时",
          () => isTaskOpCurrent(opts.opHandle),
          { expired: true },
        );
      }
      await finalizeOwnAction(task.id, opts.errorActionId, "cancelled");
      // 锁内 instanceId CAS——await 期间被接管则不写 idle
      const updated = await setTaskRunStatusIfRunOwner(
        task.id,
        "idle",
        () => isTaskOpCurrent(opts.opHandle),
      );
      if (updated) publish(task.id, { kind: "task", task: updated });
      publishIfCurrent(
        task.id,
        () => isTaskOpCurrent(opts.opHandle),
        { kind: "done", task: updated ?? task, ok: true },
      );
      closeMySession();
      return;
    }

    if (result.status !== "finished") {
      const resultDump = stringifyMeta(result).slice(0, 1500);
      const sdkErr = assistantCtx.sdkErrorMessage
        ? `\n--- SDK stream error message ---\n${assistantCtx.sdkErrorMessage}`
        : "";
      // result.result 是 SDK 给的最终文本/诊断：非空就 inline 到 status 后、
      // 这样 summarizeRunFailure 的「裸 error」正则自然不命中、诊断不会被当连接断吞掉
      const inlineResult =
        typeof result.result === "string" && result.result.trim()
          ? `: ${result.result.slice(0, 200)}`
          : "";
      // SDK 的终态错误（result.error）作 cause 保留——不再只剩一段被截断的 dump 文本
      throw buildRunNotFinishedError(
        `agent run status=${result.status}${inlineResult}${sdkErr}\n--- SDK result dump ---\n${resultDump}`,
        result,
      );
    }

    // 交卷成功后的固定收尾在流内 submit_work 返回那一刻已补发（见 handleSdkMessage）；
    // 这里仅作 run 自然结束时的兜底——once 守卫（fixedSent）保证不会重复。
    await maybeEmitSubmitFixedText(assistantCtx, (ev) =>
      writeOwnedEventAndPublish(
        task.id,
        () => isTaskOpCurrent(opts.opHandle),
        ev,
      ),
    );

    // V0.11：run 自然 finished = 正常出口。判定 agent 这轮是否「有交代」：
    //   - 交卷了（notifier 同步注册的后置 check 在跑 / action 已 awaiting_ack）→ 正常
    //   - 提问了（pendingAsk 在等用户答）→ 正常
    //   - 问一问 / 终态 task → 不动 action、不追问
    //   - 都没有、最后一个 action 还挂 running → send 追问补交卷（每 action ≤2 次）；
    //     追问仍不交卷 → 标 error + 关会话（语义对齐原 stop-check）
    await failpoint("consume.beforeFinalize");
    const fresh = await getTaskMeta(task.id);
    // 同 action 的后继（resume 双唤醒）接管时 actionId 完全相同、下面的
    // 全局 lastAction 比对识别不了——wait/getTask 的 await 期间 startToken 被
    // 覆盖 → 本 run 的自然结束不做任何业务收尾（不追问、不标 error、不写状态），
    // 直接让位给新启动意图。
    // questionRun 也让位（不 restore、不发 done）——旧实现被 !questionRun 排除
    if (lostStartOwner()) {
      console.warn(
        `[task-runner] task=${task.id} run finished 但 start owner 已被后继接管、让位（不追问 / 不收尾${opts.questionRun ? " / 不发 done" : ""}）`,
      );
      return;
    }
    const globalLastAction = fresh?.actions[fresh.actions.length - 1];
    // 业务收尾只认入场绑定的 opts.errorActionId，不认全局 actions.at(-1)——
    // advance B 先 append 新 action、之后才 cancel 旧 run A；A 在这个窗口自然 finished
    // 时全局最后一条已是 B，旧逻辑会拿 B 当「自己的 lastAction」：用 A 的旧 session
    // 追问「为 B 交卷」、追问失败还把 B patch 成 error + 关会话。
    // 全局最新 action 已不是自己绑定的 → 立即让位：只收自己的 action、不追问、
    // 不写 task 级状态、不发全局 envelope（B 的启动链接管一切）。
    if (
      !opts.questionRun &&
      opts.errorActionId &&
      globalLastAction &&
      globalLastAction.id !== opts.errorActionId
    ) {
      console.warn(
        `[task-runner] task=${task.id} run finished 但全局最新 action=${globalLastAction.id} 已非本 run 绑定的 ${opts.errorActionId}、让位后继`,
      );
      const ownAfterFinish = fresh?.actions.find(
        (a) => a.id === opts.errorActionId,
      );
      // 自己的 action 还挂 running 且没有在飞的交卷 check → 收成 cancelled
      // （后继 append 后没人替它收；patch 的是 A 独占的旧 action、不伤 B）。
      // 交卷 check 在飞则不动——postCheck 会把它落到 awaiting_ack / completed。
      const ownCheckInFlight =
        runningChecks.get(task.id)?.actionId === opts.errorActionId;
      if (
        ownAfterFinish &&
        ownAfterFinish.status === "running" &&
        !ownCheckInFlight
      ) {
        await finalizeOwnAction(task.id, opts.errorActionId, "cancelled");
      }
      submitWorkFollowupCounts.delete(`${task.id}:${opts.errorActionId}`);
      return;
    }
    const lastAction = opts.errorActionId
      ? (fresh?.actions.find((a) => a.id === opts.errorActionId) ??
        globalLastAction)
      : globalLastAction;
    const checkInFlight =
      !!lastAction && runningChecks.get(task.id)?.actionId === lastAction.id;
    const askPending = !!getPendingAsk(task.id);
    const taskTerminal =
      fresh?.repoStatus === "merged" || fresh?.repoStatus === "abandoned";
    if (
      !opts.questionRun &&
      !taskTerminal &&
      lastAction &&
      lastAction.status === "running" &&
      !checkInFlight &&
      !askPending
    ) {
      const followupKey = `${task.id}:${lastAction.id}`;
      const used = submitWorkFollowupCounts.get(followupKey) ?? 0;
      // 会话还活着才追问（被关则走下面的 error 收尾）
      // 按 session instanceId 判活——resume 同 agentId 的后继不算本会话
      const sessionAlive = (() => {
        const s = agentSessions.get(task.id);
        if (!s) return false;
        if (mySessionInstanceId !== undefined) {
          return s.instanceId === mySessionInstanceId;
        }
        return s.agentId === agent.agentId;
      })();
      if (used < SUBMIT_WORK_FOLLOWUP_MAX && sessionAlive) {
        submitWorkFollowupCounts.set(followupKey, used + 1);
        const followup = buildSubmitWorkFollowup(lastAction);
        log.info(`task=${task.id} action#${lastAction.n}(${lastAction.type}) 未交卷 → send 追问 ${used + 1}/${SUBMIT_WORK_FOLLOWUP_MAX}`);
        // owner 语境（consume 链）——opHandle lease（验收点名残留）
        await writeOwnedEventAndPublish(
          task.id,
          () => isTaskOpCurrent(opts.opHandle),
          {
            kind: "info",
            actionId: lastAction.id,
            text: `未交卷，正在追问 agent 补调 submit_work（${used + 1}/${SUBMIT_WORK_FOLLOWUP_MAX}）…`,
          },
        );
        // 写事件 ↔ send 之间有 1~3s 窗口：用户此刻点「停止」会 closeTaskSession，
        // 推进 force-new 会换 agentId / session instanceId。
        const stillOwnSession = (() => {
          const s = agentSessions.get(task.id);
          if (!s) return false;
          if (mySessionInstanceId !== undefined) {
            return s.instanceId === mySessionInstanceId;
          }
          return s.agentId === agent.agentId;
        })();
        // 同 action 后继在写事件的 await 期间 claim——session/actionId 都
        // 分不出新旧，追问前一并验 startToken、失主即让位
        if (lostStartOwner()) return;
        if (cancelled || !stillOwnSession) {
          submitWorkFollowupCounts.delete(followupKey);
          // 强清换主后不得走普通停止收尾
          if (yieldIfSuperseded()) return;
          if (forkPendingTasks.has(task.id)) {
            forkPendingTasks.delete(task.id);
            // 温和门控——失主不写
            if (isTaskOpCurrent(opts.opHandle)) {
              // eslint-disable-next-line no-restricted-syntax -- force-new 换主过渡通知
              await writeEventAndPublish(task.id, {
                kind: "info",
                text: "旧 agent 已收尾、正在为推进起新 agent...",
              });
            }
            return;
          }
          // 只 patch 本 action + 锁内 owner 写 idle；done 走 publishIfCurrent
          await finalizeOwnAction(task.id, opts.errorActionId, "cancelled");
          const updated = await setTaskRunStatusIfRunOwner(
            task.id,
            "idle",
            () => isTaskOpCurrent(opts.opHandle),
          );
          if (updated) publish(task.id, { kind: "task", task: updated });
          publishIfCurrent(
            task.id,
            () => isTaskOpCurrent(opts.opHandle),
            { kind: "done", task: updated ?? task, ok: true },
          );
          closeMySession();
          return;
        }
        let nextRun: SessionRun;
        try {
          const perfTracker = createRunPerfTracker({
            taskId: task.id,
            agentId: agent.agentId,
            runKind: "task-submit-followup",
            promptBytes: Buffer.byteLength(followup, "utf-8"),
          });
          nextRun = await withSdkDeadline(
            agent.send(followup, {
              onDelta: composeOnDelta(
                perfTracker.onDelta,
                // 交卷追问绑 consume 的 opHandle
                createShellOutputDeltaPublisher(task.id, () =>
                  isTaskOpCurrent(opts.opHandle),
                ),
                createSdkSummaryDeltaPublisher(task.id, () =>
                  isTaskOpCurrent(opts.opHandle),
                ),
              ),
              onStep: perfTracker.onStep,
            }),
            SDK_SEND_TIMEOUT_MS,
            "agent.send(followup)",
          );
          perfTracker.attachRun(nextRun);
        } catch (err) {
          console.error(
            `[task-runner] task=${task.id} 交卷追问 send 失败`,
            err,
          );
          // stop / force-new 导致的 send 失败：按 cancelled 收尾，绝不能标 error 覆盖
          if (cancelled || forkPendingTasks.has(task.id)) {
            submitWorkFollowupCounts.delete(followupKey);
            // 强清换主后不得走普通停止收尾
            if (yieldIfSuperseded()) return;
            if (forkPendingTasks.has(task.id)) {
              forkPendingTasks.delete(task.id);
              // 温和门控——失主不写
              if (isTaskOpCurrent(opts.opHandle)) {
                // eslint-disable-next-line no-restricted-syntax -- force-new 换主过渡通知
                await writeEventAndPublish(task.id, {
                  kind: "info",
                  text: "旧 agent 已收尾、正在为推进起新 agent...",
                });
              }
              return;
            }
            await finalizeOwnAction(task.id, opts.errorActionId, "cancelled");
            const updated = await setTaskRunStatusIfRunOwner(
              task.id,
              "idle",
              () => isTaskOpCurrent(opts.opHandle),
            );
            if (updated) publish(task.id, { kind: "task", task: updated });
            publishIfCurrent(
              task.id,
              () => isTaskOpCurrent(opts.opHandle),
              { kind: "done", task: updated ?? task, ok: true },
            );
            closeMySession();
            return;
          }
          // 真·网络 / SDK 失败 → 跟追问耗尽一样收尾
          submitWorkFollowupCounts.delete(followupKey);
          if (yieldIfSuperseded()) return;
          // 同 action 后继已 claim → 不得把共享 action 标 error
          if (lostStartOwner()) return;
          // 入口查过 lostStartOwner 但 patch 是 await——owner 闭包进锁内/
          // finalGuard 复查（B 在 await 期间 claim 时不标共享 action error）
          await patchActionIfOwner(
            task.id,
            lastAction.id,
            { status: "error" },
            () => isTaskOpCurrent(opts.opHandle),
            { actionStatus: "running" },
          );
          await setTaskRunStatusIfRunOwner(
            task.id,
            "error",
            () => isTaskOpCurrent(opts.opHandle),
            lastAction.id,
          );
          // owner 语境（consume 链）——opHandle lease（验收点名残留）
          await writeOwnedEventAndPublish(
            task.id,
            () => isTaskOpCurrent(opts.opHandle),
            {
              kind: "error",
              actionId: lastAction.id,
              text: [
                `agent 在 action ${lastAction.type} n=${lastAction.n} 没交卷就结束了，且追问失败`,
                "",
                `下一步：${TASK_RESUME_HINT}`,
              ].join("\n"),
            },
          );
          const updated = await getTaskMeta(task.id);
          if (updated) publish(task.id, { kind: "task", task: updated });
          // 迟到 done(ok=false) 不得清后继 B 的 streaming——publishIfCurrent
          publishIfCurrent(task.id, () => isTaskOpCurrent(opts.opHandle), {
            kind: "done",
            task: updated ?? task,
            ok: false,
          });
          closeMySession();
          return;
        }
        // 追问本身也是一轮 run、走同一管道（计数已 +1、再未交卷会再追或标 error）
        await consumeSessionRun(task, agent, nextRun, {
          ...opts,
          // 追问 run 接着本 run 的预算现状（已恢复过就是 0），别回退成入场时的旧值
          reconnectAttempt: reconnectBudget.used,
        });
        return;
      }
      // 追问次数用尽 / 会话已死 → 标 error + 关会话
      submitWorkFollowupCounts.delete(followupKey);
      if (yieldIfSuperseded()) return;
      // 同 action 后继已 claim → 不得把共享 action 标 error
      if (lostStartOwner()) return;
      // 同上——owner 闭包进锁内复查、不靠入口一次性检查
      await patchActionIfOwner(
        task.id,
        lastAction.id,
        { status: "error" },
        () => isTaskOpCurrent(opts.opHandle),
        { actionStatus: "running" },
      );
      await setTaskRunStatusIfRunOwner(
        task.id,
        "error",
        () => isTaskOpCurrent(opts.opHandle),
        lastAction.id,
      );
      // owner 语境（consume 链）——opHandle lease（验收点名残留）
      await writeOwnedEventAndPublish(
        task.id,
        () => isTaskOpCurrent(opts.opHandle),
        {
          kind: "error",
          actionId: lastAction.id,
          text: [
            `agent 在 action ${lastAction.type} n=${lastAction.n} 没交卷（没调 submit_work）就结束了回复`,
            "",
            `下一步：${TASK_RESUME_HINT}`,
          ].join("\n"),
        },
      );
      const updated = await getTaskMeta(task.id);
      if (updated) publish(task.id, { kind: "task", task: updated });
      // 同上——迟到 done(ok=false) 门控
      publishIfCurrent(task.id, () => isTaskOpCurrent(opts.opHandle), {
        kind: "done",
        task: updated ?? task,
        ok: false,
      });
      closeMySession();
      return;
    }
    // 交卷 / ask / 终态成功路径：清掉该 action 的追问计数（若有）
    if (lastAction) {
      submitWorkFollowupCounts.delete(`${task.id}:${lastAction.id}`);
    }

    // 问一问 run 答完：按当前 action 状态归回等待位（含 error 位、比下面的通用兜底全）
    // 答完期间若 stop bump 或已被接管 → 跳过 restore
    if (opts.questionRun) {
      // run 本身是干净结束的（和后面是否失主无关）：先报一声，聊天通道据此记下这轮的 agent
      opts.onQuestionRunFinished?.();
      // 失主不发 done（正常结束路径；lostStartOwner 早退已覆盖、此处双保险）
      if (lostStartOwner()) return;
      if (shouldRestoreAfterQuestion(opts.opHandle)) {
        await restoreRunStatusAfterQuestion(task.id, () =>
          isTaskOpCurrent(opts.opHandle),
        );
      }
      const freshQ = await getTaskMeta(task.id);
      // await 后复查再发 done
      await failpoint("question.beforeDone");
      if (lostStartOwner()) return;
      publish(task.id, { kind: "done", task: freshQ ?? task, ok: true });
      return;
    }

    // 正常结束：交卷已入 check 管道（awaiting_ack / awaiting_user 由 check、notifier 落）、
    // 或 ask 在等答案。
    // mem-governance① [设计决策]：action 已终态（completed / cancelled）且无 pending
    // 追问/ask/check 在飞 → 堆上会话即用即还（keepPersisted=true，锚点保留、下次
    // Agent.resume 接回）。有 pending 则保留热会话等答案。questionRun 不动。
    // 兜底：最后 action 已终态（completed / cancelled / error）而 runStatus 还挂 running → 归 idle
    // 共享状态写一律锁内 owner 条件写
    // 同 action 后继已 claim → 兜底写也让位（iOwnRunner 在接管早期分不出）
    if (lostStartOwner()) return;
    if (
      !lastAction ||
      lastAction.status === "completed" ||
      lastAction.status === "cancelled"
    ) {
      const freshest = await getTaskMeta(task.id);
      if (freshest?.runStatus === "running") {
        const updated = await setTaskRunStatusIfRunOwner(
          task.id,
          "idle",
          () => isTaskOpCurrent(opts.opHandle),
          null,
        );
        if (updated) publish(task.id, { kind: "task", task: updated });
      }
    } else if (lastAction.status === "awaiting_ack") {
      // 交卷 check 已落 awaiting_ack、但收尾旁白当时还在跑 → runStatus 仍是 running。
      // 话说完才切 awaiting_user（系统通知 / 侧栏琥珀点对齐「可以回来看了」）。
      // 检查比旁白慢时，post-check 自己会切 awaiting_user，这里 compare-set 不动。
      const freshest = await getTaskMeta(task.id);
      if (freshest?.runStatus === "running") {
        const updated = await setTaskRunStatusIfRunOwner(
          task.id,
          "awaiting_user",
          () => isTaskOpCurrent(opts.opHandle),
          lastAction.id,
        );
        if (updated) publish(task.id, { kind: "task", task: updated });
      }
    }
    // 普通 consume done——getTask/条件写 await 后复查再发；A 的迟到 done 不得清 B 的 streamingText
    await failpoint("consume.beforeDone");
    const freshDone = await getTaskMeta(task.id);
    publishIfCurrent(
      task.id,
      () => isTaskOpCurrent(opts.opHandle),
      { kind: "done", task: freshDone ?? task, ok: true },
    );
    // mem-governance① [设计决策]：正常结束 + action 终态 + 无 pending → 即用即还。
    // [待实验] dispose 三级（agent/executor/store）是否真释放由实验 A heap 快照判定；
    // 若 store 级残留，这里只能释放 agent/executor，②仍必要。
    // P1-1：判定收敛到 mem-governance.shouldDisposeAfterAction（单测锁定的契约），禁止内联复刻。
    if (
      shouldDisposeAfterAction({
        lastActionStatus: lastAction?.status,
        askPending,
        checkInFlight,
        questionRun: opts.questionRun ?? false,
      })
    ) {
      closeMySession({ keepPersisted: true });
    }
  } catch (err) {
    if (hardTimer) clearTimeout(hardTimer);
    cancelEscape.dispose();
    // 这条 run 已经死了：在途的 steer 现在就落定。不能等 finally——自动重连会在下面递归消费完整个新 run 才回到 finally，
    // 那样 steer 要白等一整轮（甚至到总期限）、而它本该立刻排回队首。
    // 句柄也要现在就摘：重连退避期间旧 record 还挂在表里，句柄不摘，「立即发送」会往死 run 上 steer（见 retireSteerHandle）
    retireSteerHandle();
    settleSteerRun({ status: "error" });
    // 流中途抛错 / 断线：先把已缓冲、用户屏幕上早已看到的尾部回复和思考落成事件，
    // 再走下面任何分支（问一问失败 error / 自动重连「连接中断」info / 放弃时的 error / cancel 收尾）。
    // 必须先于这些事件写入，才能保持时序（正文在前、错误在后）；
    // best-effort：落盘失败只告警，绝不能挡住后面的重连 / 错误收尾。失主由 flushBufferedOnError 自己跳过。
    if (flushBufferedOnError) {
      try {
        await flushBufferedOnError();
      } catch (flushErr) {
        console.warn(
          `[task-runner] task=${task.id} 流异常时冲刷已缓冲回复失败:`,
          flushErr,
        );
      }
    }
    if (opts.questionRun) {
      // 失主不发「答疑失败」error / done envelope；写前再复查
      if (lostStartOwner()) return;
      // 问一问失败（网络抖动 / SDK 报错）：只报错误事件 + 归位 runStatus——
      // 绝不把 awaiting_ack 审阅位 / 半路 action 打成 error（答疑失败不该伤任务本体）
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[task-runner] task=${task.id} 问一问 run 失败：`, err);
      if (lostStartOwner()) return;
      // owner 语境（questionRun 收尾）——opHandle lease（验收点名残留）
      await writeOwnedEventAndPublish(
        task.id,
        () => isTaskOpCurrent(opts.opHandle),
        {
          kind: "error",
          text: `答疑失败：${summarizeRunFailure(message, err).text}`,
        },
      );
      // 失败收尾同答完——gen stale / 非 owner 跳过
      if (shouldRestoreAfterQuestion(opts.opHandle)) {
        await restoreRunStatusAfterQuestion(task.id, () =>
          isTaskOpCurrent(opts.opHandle),
        );
      }
      const freshQ = await getTaskMeta(task.id);
      await failpoint("question.beforeDone");
      if (lostStartOwner()) return;
      publish(task.id, { kind: "done", task: freshQ ?? task, ok: false });
    } else {
      // V0.13.x：网络类失败先自动重连（重试 5 次、事件流显示「重连中」）——
      // 网络波动一下聊天就断、以前每次都要用户手动唤醒（用户拍板加的）。
      // cancelled = 用户点过停止（run 抛错与 cancel 可能同时到达）→ 按停止语义收尾、
      // 绝不标 error（审计 P1：原来 cancelled 走 give-up 会把用户主动停止标成失败）
      const outcome = cancelled
        ? ("cancelled" as const)
        : await tryAutoReconnect(
            task,
            err,
            { ...opts, reconnectAttempt: reconnectBudget.used },
            () => cancelled,
          );
      if (outcome === "handled") {
        // 重连成功、新 run 已在递归调用里消费完毕——这里什么都不用做
      } else if (outcome === "cancelled") {
        clearSubmitWorkFollowupCounts(task.id);
        // 强清后 B 已接管——只关自己，绝不 finalize 全表 / 裸 close
        if (yieldIfSuperseded()) {
          /* 已让位 */
        } else if (forkPendingTasks.has(task.id)) {
          // force-new 在飞（cancel 旧 run 引发的抛错路径）：新 agent 由 advance 分支管、
          // 这里不动状态、更不能关会话（会误关刚起的新会话）
          forkPendingTasks.delete(task.id);
        } else {
          // 用户在重连期间点了停止：按停止语义收尾（不标 error）。
          // 只 patch 本 action + 锁内 owner 写 + session instanceId 关
          if (yieldIfSuperseded()) return;
          await finalizeOwnAction(task.id, opts.errorActionId, "cancelled");
          const updated = await setTaskRunStatusIfRunOwner(
            task.id,
            "idle",
            () => isTaskOpCurrent(opts.opHandle),
          );
          // 返 null 不兜底 publish；done 走 publishIfCurrent
          if (updated) publish(task.id, { kind: "task", task: updated });
          publishIfCurrent(
            task.id,
            () => isTaskOpCurrent(opts.opHandle),
            { kind: "done", task: updated ?? task, ok: true },
          );
          closeMySession();
        }
      } else {
        // / V12：error 收尾按 opHandle 门控（不再传 iOwnRunner 作状态写门控）
        if (yieldIfSuperseded()) return;
        await handleRunFailure(task.id, opts.errorActionId, err, {
          opHandle: opts.opHandle,
        });
        closeMySession();
      }
    }
  } finally {
    // 任何出口都让在途的 steer 落定（已 resolve 过则 no-op）：它不该一直挂到总期限
    settleSteerRun({ status: "error" });
    // 非属主轮结束：先于一切收尾释放按轮次的工具硬拒标记（按 token，不误清后继）
    endNonOwnerTurn(task.id, opts.nonOwnerTurnToken);
    // 本轮进行中才补登的标记（非属主答了 agent 挂着的 ask_user、答案写进 curl stdout 同一轮继续）：没有 send 起点、没有 token，
    // 这里按名清（只清 midRun 那种；send 起点登记的标记已在上一行按 token 收了）。
    // 按名清不看归属：本 run 若已被 forceClear / abortStuck 摘出表、后继 B 占了 runningTasks 并为自己这一轮补登了中途标记，
    // 本 run 迟到的收尾（卡住的 run 天然比后继收尾得晚）按名清会把 B 的标记一并清掉——B 后半段的 desktop_* / 写所有者备注 / 新建定时恒拒就失效了
    // （第八轮评审 P3-4，与 chat 侧第七轮 N1 / 第八轮 N2 同类；chat 侧的判据见 chat-runner 的 isChatSlotHeldByOtherInstance）。
    // 所以和下面摘 runningTasks 一样看归属：表里是别的 run 就不碰（B 的标记归 B 自己的收尾清）；表空 / 还是本 run 才清。
    // myInstanceId 为空 = 本 consume 没登记过 record，表里有谁都算别人
    {
      const slotNow = runningTasks.get(task.id);
      if (!(slotNow !== undefined && slotNow.instanceId !== myInstanceId)) {
        endMidRunForeignContent(task.id);
      }
    }
    // 收尾持有者闭合未配对 tool running（cancel / error / finished 共用入口）
    // 必须在 release 之前；失主（已被后继 claim）lease 拒写、不伤 B
    // R14 Q7b-02：闭合本身抛错（读事件尾部 / 停后台 shell 跟踪失败：Windows 杀软 / 句柄占用 / EIO / ENOSPC）不能挡住下面的释放——
    // 否则 runningTasks 永久占位（任务永远「运行中」，停止 / 推进都要走强清）+ unhandledRejection（调用方 void consume 没 catch）。
    // 所以这里吞错只告警，释放动作放进内层 finally 保证一定执行。
    try {
      if (isTaskOpCurrent(opts.opHandle)) {
        await finalizeOpenToolCalls(task.id, () =>
          isTaskOpCurrent(opts.opHandle),
        );
      }
    } catch (finalizeErr) {
      console.warn(
        `[task-runner] task=${task.id} 收尾闭合未配对 tool 失败（忽略、照常释放占位）：`,
        finalizeErr,
      );
    } finally {
      // 按 instanceId 删——forceClear 后 B 换了新号，旧 finally 不得抹掉 B
      if (iOwnRunner()) {
        // R14 Q7b-04：force-new 标志（forkPendingTasks）只在「被取消」分支消费；旧 run 自然结束的收尾期被唤醒 / 推进
        // add 之后若没走到那些分支就会永久残留，之后任何不经 stop 的 cancel（abortStuckRunForSend / 24h 硬超时 / mid-run 轮换）
        // 都会被当成「旧 agent 已收尾」吞掉、task 僵在 running 且没有 run。本 record 退场 = 这个标志的使命结束，随它一起清
        //（读标志的地方全在本函数 finally 之前；只在仍是自己的 record 时清，不碰后继的）。
        forkPendingTasks.delete(task.id);
        runningTasks.delete(task.id);
        // 本轮任务结束同步释放未归还的桌面控制权与悬浮条（不锁死后续新轮次）
        releaseComputerTurn(task.id);
      }
      // V12：正常 / 失败收尾都 release——owner 匹配才删；observer 内部 no-op
      releaseTaskOpIf(opts.opHandle);
      // 会话活跃时间戳（空闲回收 TTL 从「最后一个 run 结束」起算）
      // 按 session instanceId 刷——同 agentId 的后继会话不碰
      const session = agentSessions.get(task.id);
      if (
        session &&
        (mySessionInstanceId !== undefined
          ? session.instanceId === mySessionInstanceId
          : session.agentId === agent.agentId)
      ) {
        session.lastActiveAt = Date.now();
      }
    }
  }
};

/**
 * V0.11.1：merge 本 task 的用户 MCP（全局 cursor mcp 按黑名单过滤 + OAuth 注入 +
 * 健康剔除）——Agent.create 和 Agent.resume 共用（inline MCP 不随 resume 持久化、
 * 恢复会话必须重传）。系统工具不再塞进 mcpServers，走 SDK customTools。
 */
const buildMergedMcpForTask = async (
  task: Task,
): Promise<{
  mergedMcp: Record<string, McpServerConfig>;
  cursorMcpNames: string[];
  droppedMcp: Awaited<ReturnType<typeof filterHealthyMcp>>["dropped"];
  /** 探活缓存命中 / 等待统计（观测用；测试里 mock 的 filterHealthyMcp 没有这个字段） */
  mcpStats: Awaited<ReturnType<typeof filterHealthyMcp>>["stats"];
}> => {
  const enrichedMcp = await enrichMcpServersWithOAuth(
    await resolveTaskMcpServers(task.disabledMcpServers),
  );
  const {
    servers: cursorMcp,
    dropped: droppedMcp,
    stats: mcpStats,
  } = await filterHealthyMcp(enrichedMcp);
  return {
    mergedMcp: { ...cursorMcp },
    cursorMcpNames: Object.keys(cursorMcp),
    droppedMcp,
    mcpStats,
  };
};

/**
 * V0.11.1：从落盘的 sessionAgentId 恢复会话（服务重启 / 空闲回收后）。
 * 成功 = agent 接回 + 桥重注册 + 会话表就位；失败 = 清锚点返 null（调用方降级 fresh agent）。
 *
 * 终态/lifecycle 准入下沉到本 sink；session+bridge 走
 * {@link installSessionIfCurrent} 原子安装；失主必须 close 刚 resume 出的 agent。
 */
export const resumeTaskSession = async (
  task: Task,
  creds: SessionCreds,
  /**
   * 调用方刚 close 掉的会话 instanceId——set 前若表里已有**别的**
   * instance（B 已登记）→ CAS 让位返 null，绝不覆盖。
   * opHandle 必须由 caller 入场快照透传——本函数禁止自行 snapshotTaskOp
   * （重拍会在 Agent.resume await 期间拍成后继 B 的 observer、把 A 的 agent 绑到 B）。
   */
  opts?: {
    closedSessionInstanceId?: number;
    opHandle?: TaskOpHandle;
    /** Agent.resume 的超时（毫秒），缺省 {@link SDK_CREATE_RESUME_TIMEOUT_MS}（180s）。群消息唤醒传短一些，见 wakeTaskSessionForGroup */
    resumeTimeoutMs?: number;
  },
): Promise<AgentSessionRecord | null> => {
  // 自定义允许空 Key（本地无鉴权）；缺字段才 resume 不了。Cursor 空 Key 由 SDK 自己失败。
  if (!task.sessionAgentId || !isApiKeyFieldPresent(creds.apiKey)) return null;
  // resume 后 send 必须有显式 model：跟说话条 / 推进同一套 resolveSessionModel、
  // 再兜底 client 传来的 settings 默认模型
  const model = resolveSessionModel(task) ?? creds.model;
  if (!model) return null;

  /** 终态 / lifecycle / opHandle 综合准入（每个 await 后复用） */
  const mayResume = async (): Promise<boolean> => {
    if (opts?.opHandle && !isTaskOpCurrent(opts.opHandle)) return false;
    if (getChatLifecycle(task.id) !== null) return false;
    const st = await readTaskRepoStatusFresh(task.id);
    return st !== null && st !== "merged" && st !== "abandoned";
  };

  // 入口拒——finalize 后不得复活 session / 重建 worktree
  if (!(await mayResume())) return null;

  const providerId = await resolveProviderIdFromDisk(task);
  if (
    task.sessionAgentId &&
    !sessionMatchesProvider(task.sessionAgentId, providerId)
  ) {
    console.warn(
      `[task-runner] task=${task.id} 落盘会话与当前提供方不一致，跳过 resume`,
    );
    return null;
  }

  // 放 try 外：ensure 失败（分支被占等）应冒泡给调用方；try 只兜 Agent.resume 失败降级
  // resume 传 opHandle 闭包（无 handle 时退 lifecycle + 终态）
  const resumeLease = (): boolean => {
    if (opts?.opHandle && !isTaskOpCurrent(opts.opHandle)) return false;
    if (getChatLifecycle(task.id) !== null) return false;
    return true;
  };
  try {
    await ensureWorkspaceReady(task, resumeLease, { deferDepClone: true });
  } catch (err) {
    // 让位 → 静默 return null（不起 session）
    if (err instanceof WorktreeLeaseLostError) return null;
    throw err;
  }
  // resume 只保证 cwd；依赖补齐由后续 internalStartAgent / 已有 worktree 承担，避免与 create 双开 clone
  if (!(await mayResume())) return null;

  try {
    // resume 也发新 caller（新内存 agent 实例 = 新 MCP 身份）
    const callerToken = String(allocTaskRunInstanceId());
    const { mergedMcp } = await buildMergedMcpForTask(task);
    // submit_mr 桥的 Token 快照：入口没带就回落服务端 config.json（见 resolveSessionGitToken）。
    // 放在 Agent.resume 之前：这一步是纯读盘，下面的 mayResume / CAS / install 复查照常兜住它的 await。
    const gitToken = await resolveSessionGitToken(creds);
    // 同一份 token 也放进 process.env 给 agent shell 用（恢复出的 agent 靠它调 GitLab API、不读 config.json）。
    // 在 mayResume 复查之前就同步：resolve 出的就是「设置页当前值」、与是否让位无关，且必须先于 Agent.resume。
    // 不直接 syncGitTokenEnv(gitToken)：gitToken 为 undefined 可能只是读盘瞬时失败，会把并行会话的 env 清掉
    await syncSessionGitTokenEnv(creds);
    if (!(await mayResume())) return null;

    await writeOwnedEventAndPublish(
      task.id,
      () =>
        (!opts?.opHandle || isTaskOpCurrent(opts.opHandle)) &&
        getChatLifecycle(task.id) === null,
      { kind: "info", text: "正在恢复会话…" },
    );

    const agent = await withSdkDeadline(
      Agent.resume(task.sessionAgentId, {
        apiKey: creds.apiKey,
        providerId,
        callerToken,
        taskId: task.id,
        model,
        // 本地 agent 按 cwd 定位持久化存储、必须跟 create 时一致（不传会 AgentNotFoundError、实测踩过）
        // settingSources:[] 同 create——不加载 .cursor/、全部 fe 自管注入
        local: { cwd: getTaskCwd(task), settingSources: [] },
        mcpServers: mergedMcp,
      }),
      opts?.resumeTimeoutMs ?? SDK_CREATE_RESUME_TIMEOUT_MS,
      "Agent.resume",
    );
    const closeLocal = (): void => {
      try {
        agent.close();
      } catch {
        /* noop */
      }
    };

    // Agent.resume 返回后复查 opHandle + fresh 终态——失效则关 agent
    if (!(await mayResume())) {
      closeLocal();
      return null;
    }

    // Agent.resume await 期间 B 可能已登记会话——CAS：表里已有且不是自己刚关的 → 让位
    const existing = agentSessions.get(task.id);
    if (
      existing &&
      (opts?.closedSessionInstanceId === undefined ||
        existing.instanceId !== opts.closedSessionInstanceId)
    ) {
      console.warn(
        `[task-runner] task=${task.id} resume CAS 让位（表内已有 session instance=${existing.instanceId}）`,
      );
      closeLocal();
      return null;
    }

    // 只构造 bridge——注册延到 installSessionIfCurrent
    const bridges = buildSessionBridges(task, {
      gitToken,
      callerToken,
    });
    // resume 出的新内存实例拿新 instanceId（持久化 agentId 可能与旧 A 相同）
    const record: AgentSessionRecord = {
      instanceId: allocTaskRunInstanceId(),
      agent,
      agentId: agent.agentId,
      callerToken,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      startSnapshot: captureTaskFieldsSnapshot(task),
      repoPaths: [...task.repoPaths],
      providerId,
      ...(model?.id ? { model, modelId: model.id } : {}),
    };

    // install 前插桩；lease = handle current + 非终态（lifecycle）
    await failpoint("resume.beforeInstall");
    if (!(await mayResume())) {
      closeLocal();
      return null;
    }
    const existing2 = agentSessions.get(task.id);
    if (
      existing2 &&
      (opts?.closedSessionInstanceId === undefined ||
        existing2.instanceId !== opts.closedSessionInstanceId)
    ) {
      console.warn(
        `[task-runner] task=${task.id} resume CAS 让位（install 前被后继占据）`,
      );
      closeLocal();
      return null;
    }

    const lease = (): boolean =>
      (!opts?.opHandle || isTaskOpCurrent(opts.opHandle)) &&
      getChatLifecycle(task.id) === null;

    if (
      !installSessionIfCurrent(lease, task.id, record, bridges, callerToken)
    ) {
      console.warn(
        `[task-runner] task=${task.id} resume installSession 失主、关本地 agent`,
      );
      closeLocal();
      return null;
    }
    log.info(`task=${task.id} 会话已恢复（Agent.resume agentId=${agent.agentId}）`);
    return record;
  } catch (err) {
    // V0.13.x：网络类失败**不清锚点**——自动重连还要靠它再试；只有确定性失败
    //（会话真没了 / 认证错）才清、防重启后 resume 回已死会话死循环
    const m = err instanceof Error ? err.message : String(err);
    if (isRetryableRunError(m, err)) {
      console.warn(
        `[task-runner] task=${task.id} Agent.resume 网络类失败（保留锚点、可重试）`,
        err,
      );
      return null;
    }
    console.warn(
      `[task-runner] task=${task.id} Agent.resume 失败（条件清锚点、降级 fresh agent）`,
      err,
    );
    // 条件清——finalGuard 每次 rename 前复查本闭包。
    // 必须现查（非入场快照）：本链 lease 仍 current + 内存无后继 session。
    // B 可复用同一 agentId 装新实例——只比盘上 agentId 不够。
    if (task.sessionAgentId) {
      void clearTaskSessionAgentIdIf(
        task.id,
        task.sessionAgentId,
        () =>
          (!opts?.opHandle || isTaskOpCurrent(opts.opHandle)) &&
          agentSessions.get(task.id) === undefined,
      );
    }
    return null;
  }
};

/**
 * 群消息唤醒的 Agent.resume 上限。常态秒级；比属主自己 send 的 180s 短得多——唤醒发生在飞书入向的**全进程单链**里，
 * 卡住会拖慢所有群与所有者命令（含 /stop）。
 */
const GROUP_WAKE_RESUME_TIMEOUT_MS = 30_000;
/** 唤醒失败后同一任务的冷却：期间不再尝试（直接落旁路），免得陌生人每发一条就把入向链再卡一轮 */
const GROUP_WAKE_FAIL_COOLDOWN_MS = 3 * 60_000;
const groupWakeFailedAt = new Map<string, number>();

const rememberGroupWakeFailure = (taskId: string): void => {
  const now = Date.now();
  // 有界：过期项在写入时顺手清（任务多时也不会无限涨）
  if (groupWakeFailedAt.size >= 64) {
    for (const [id, at] of groupWakeFailedAt) {
      if (now - at >= GROUP_WAKE_FAIL_COOLDOWN_MS) groupWakeFailedAt.delete(id);
    }
  }
  groupWakeFailedAt.set(taskId, now);
};

/** 仅测试：清空唤醒失败冷却 */
export const __resetGroupWakeCooldownForTest = (): void => {
  groupWakeFailedAt.clear();
};

/**
 * 群里**非属主真人**的消息撞上休眠会话、且（设置「限制群里非宿主成员」已关，**或任务写了「所有者备注」**）时，
 * 由群入向调用：把落盘锚点的会话接回来（{@link resumeTaskSession}），之后这条消息按「活会话」的既有路径并入——
 * 开关关 = 和属主在群里说话同一个标准；有备注 = 所有者留的授权跟着任务走，不能随会话被空闲回收而失效（接回后备注在约束段里现读生效）。
 *
 * 为什么不放进注入链：task-question-inject 对非属主「绝不唤醒、不带 creds」是硬契约，那里不读开关 / 备注才不会误唤醒。
 * 唤醒由群入向在**送进去之前**单独做（且只在开关关或有备注时），注入链原样不动。
 *
 * 任一条件不满足 / 任何一步失败都返回 false，调用方落回只读旁路（行为与没有本函数时一致）：
 * - 只 resume，**绝不**起新 agent / 一次性 agent / 唤醒模式：没有落盘锚点、凭据缺、任务已归档、在跑 / 启动中 / 终态 / 停止中、
 *   堆内存高压、resume 让位或抛错，都算「没唤醒」；
 * - 与 {@link sendToTaskSession} 走同一条串行链（runWithTaskSendSerial）：并发唤醒、与属主同时说话都排队，
 *   排到时会话已在就直接 true，不会 resume 两次；
 * - 「启动中」标记（begin/endTaskStarting）覆盖整个 resume：DELETE / 停止 / 收尾会等它落地再清工作区，
 *   否则 resume 的 await 窗口里这些路径看不到「有人在起会话」（评审）；
 * - opHandle 入场快照：排队期间 stop / 重发会让它失效，resume 各个 await 之后都会复查；
 * - 短超时 + 失败冷却：群入向是**全进程单链**，resume 卡住会拖慢所有群与所有者命令（含 /stop），
 *   所以只给 {@link GROUP_WAKE_RESUME_TIMEOUT_MS}；失败后同一任务 {@link GROUP_WAKE_FAIL_COOLDOWN_MS} 内不再尝试
 *   （直接 false），免得陌生人每发一条就再卡一轮。没有更多限流——「无额外限流」是有意的，见 docs/feishu-group-collab.md。
 *
 * 凭据由调用方给（群入向用服务端设置里的 apiKey / 模型）：只用于 resume，不回显给发言人。
 */
export const wakeTaskSessionForGroup = async (
  taskId: string,
  creds: SessionCreds,
): Promise<boolean> => {
  if (agentSessions.has(taskId)) return true;
  const failedAt = groupWakeFailedAt.get(taskId);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < GROUP_WAKE_FAIL_COOLDOWN_MS) return false;
    groupWakeFailedAt.delete(taskId);
  }
  const opHandle = snapshotTaskOp(taskId);
  try {
    return await runWithTaskSendSerial(taskId, async () => {
      if (agentSessions.has(taskId)) return true;
      // 在跑 / 启动中 / 一次性 agent 占着：这不是「休眠」，别碰
      if (runningTasks.has(taskId) || isTaskStarting(taskId)) return false;
      // 上面的判断与这里之间没有 await：「启动中」标记同步挂上，resume 期间 DELETE / 停止 / 收尾都能看见
      beginTaskStarting(taskId);
      try {
        const task = await getTaskMeta(taskId);
        if (!task || task.mode === "chat" || task.archived || !task.sessionAgentId) return false;
        if (task.runStatus === "running") return false;
        // 与 sendToTaskSession 同一道堆内存门：高压时不新增一个常驻 agent
        try {
          assertHeapOk("群消息唤醒会话");
        } catch (err) {
          if (err instanceof HeapPressureError) return false;
          /* 探针失败不挡 */
        }
        const record = await resumeTaskSession(task, creds, {
          opHandle,
          resumeTimeoutMs: GROUP_WAKE_RESUME_TIMEOUT_MS,
        });
        if (!record) {
          rememberGroupWakeFailure(taskId);
          return false;
        }
        groupWakeFailedAt.delete(taskId);
        return true;
      } finally {
        endTaskStarting(taskId);
      }
    });
  } catch (err) {
    rememberGroupWakeFailure(taskId);
    console.warn(
      `[task-runner] task=${taskId} 群消息唤醒休眠会话失败（落回只读旁路）`,
      err,
    );
    return false;
  }
};

/**
 * V0.11：ask_user 答案送达（ask-reply 路由用）——`agent.send([ASK_USER_REPLY]…)` 续会话。
 * @returns 见 {@link SendTaskSessionResult}；只有 `sent` 表示送达
 */
export const deliverAskReply = async (
  task: Task,
  replyText: string,
  imagePaths?: string[],
  errorActionId?: string,
  creds?: SessionCreds,
  /** 路由入场 admission token；缺省则 send 入口同步取 */
  opGen?: number,
  /** 路由已在 fulfillAskWait 之前守过分支（guardTaskBranchForUserTurn）、这里别再守一遍 */
  skipBranchGuard?: boolean,
  /**
   * 答案是别人写的（群里非属主答了属主会话挂着的 ask_user）：以 [ASK_USER_REPLY] 的形式进属主会话、没有任何抬头区分，
   * 所以这一轮要登记「群成员触发」标记（scope=desktop）——desktop_* / 写所有者备注 / 新建定时 / 自动推进恒拒，
   * 与关联回执喂会话、所有者空 @ 引用别人的消息同一套（见 non-owner-turn-guard / group-route 的 foreignContentTurn）。
   */
  foreignContent?: boolean,
): Promise<SendTaskSessionResult> =>
  sendToTaskSession(
    task,
    buildAgentMessage({ kind: "user_reply", text: replyText, imagePaths }),
    {
      errorActionId,
      creds,
      runKind: "task-ask-reply",
      opGen,
      ...(skipBranchGuard ? { skipBranchGuard: true } : {}),
      ...(foreignContent ? { groupNonOwnerOpenTurn: true } : {}),
    },
  );

/**
 * V0.13.x 统一消息：把任务页输入条的消息 send 给存活会话（AI 自主二分类、见
 * buildAgentMessage user_message 分支）。无会话时凭 creds resume、接不回返 no_session。
 *
 * @param ackContext 当前产出在等审阅时传（route 判定 awaiting_ack 后附上）：
 *   消息里附「处理完重新交卷」提示（原 revise 语义）、且这个 run 不按 questionRun
 *   处理（agent 会 submit_work、run 出口要走正常 action 状态机）
 */
export const deliverTaskQuestion = async (
  task: Task,
  text: string,
  imagePaths?: string[],
  creds?: SessionCreds,
  ackContext?: { actionId: string; artifactPath?: string; actionType?: ActionType },
  attachmentPaths?: string[],
  /** 路由入场 admission token；缺省则 send 入口同步取 */
  opGen?: number,
  /** 分节计时收集器（question-timing 行透出 resume/agentSend 子阶段） */
  timing?: (entry: string) => void,
  /** 定时到点的消息（不是用户插话）：封装脚注换成「系统定时触发」版本，见 buildAgentMessage.scheduled */
  scheduled?: boolean,
  /**
   * 群里**非属主**触发的一轮（并入同会话路径）。`guard` 为真（提示词开关开、或发言人是机器人且没开「机器人与真人同权」）时：
   * 脚注换成「只答疑」约束段，且这一轮的 Flowship 系统工具被硬拒（non-owner-turn-guard）。
   * 开关关时传 `{ guard: false }`——只是不加约束，仍不带 ackContext / 不 resume（调用方保证）；
   * 其中发言人是机器人（`isBot`）时仍追加防互 @ 成环的克制提示；发言人是真人时追加「限制已关闭」声明
   * （buildNonOwnerOpenNote：不能只靠「缺席」表示关，见 group-non-owner-prompt 文件头）。
   */
  groupNonOwner?: {
    name: string;
    guard: boolean;
    isBot?: boolean;
    /** 发言人 open_id：机器人变体提示词里给出 @ 标签的写法 */
    openId?: string;
    /**
     * 只登记「群成员触发」标记（scope=desktop）、**不改提示词**：这一轮以所有者语义注入（关联回执喂会话 /
     * 所有者空 @ 引用别人的消息），但 AI 读到的指令性内容出自别人——desktop_* / 写所有者备注 / 新建定时 / 自动推进
     * 不能放行。此时 name 无意义、guard 恒为 false。
     */
    markerOnly?: boolean;
  },
  /** 调用方已在更早处守过分支（见 guardTaskBranchForUserTurn）、这里别再守一遍 */
  skipBranchGuard?: boolean,
  /** P1-6: 调用方显式传入保活态，不再嗅探正文子串 */
  keepAliveActive?: boolean,
): Promise<SendTaskSessionResult> =>
  sendToTaskSession(
    task,
    buildAgentMessage({
      kind: "user_message",
      text,
      imagePaths,
      attachmentPaths,
      ackContext,
      scheduled,
      keepAliveActive: keepAliveActive === true,
      ...(groupNonOwner?.markerOnly
        ? {} // 只打标记、不动提示词（见参数说明）
        : groupNonOwner?.guard
        ? {
            groupNonOwnerGuard: {
              name: groupNonOwner.name,
              ...(groupNonOwner.isBot ? { isBot: true } : {}),
              ...(groupNonOwner.openId ? { openId: groupNonOwner.openId } : {}),
              // 所有者备注每次送达现读（owner-note.ts）；机器人不吃，footnote 里也会再忽略一次
              ownerNote: groupNonOwner.isBot
                ? undefined
                : findOwnerNote(task.contextDocs),
            },
          }
        : // 机器人 + 没约束（「机器人与真人同权」开着且提示词开关关着）：同权，但仍带防互 @ 成环的克制规则
          groupNonOwner?.isBot
          ? {
              groupBotEtiquette: {
                name: groupNonOwner.name,
                ...(groupNonOwner.openId ? { openId: groupNonOwner.openId } : {}),
              },
            }
          : // 真人 + 提示词开关关着（同权）：没有约束段，但要明说「限制已关」——模型看不到开关，
            // 只剩抬头里的「非任务所有者」，不明说它会按只答疑继续保守（2026-11-19 玉灵：开关关了还是拒）
            groupNonOwner
            ? { groupNonOwnerOpen: { name: groupNonOwner.name } }
            : {}),
    }),
    ackContext
      ? {
          creds,
          errorActionId: ackContext.actionId,
          opGen,
          timing,
          // 等审阅时所有者空 @ 引用别人的话也是「别人的内容在驱动」：这条分支同样要登记标记（只有 markerOnly 会走到这里）
          ...(groupNonOwner?.markerOnly ? { groupNonOwnerOpenTurn: true } : {}),
          ...(skipBranchGuard ? { skipBranchGuard: true } : {}),
        }
      : {
          creds,
          questionRun: true,
          opGen,
          timing,
          ...(groupNonOwner?.guard ? { nonOwnerTurn: true } : {}),
          // 提示词开关关着（同权）的群非属主一轮：不加「系统工具整体硬拒」，但电脑操作照样不放行（专用标记，见 non-owner-turn-guard）
          ...(groupNonOwner && !groupNonOwner.guard ? { groupNonOwnerOpenTurn: true } : {}),
          ...(skipBranchGuard ? { skipBranchGuard: true } : {}),
        },
  );

/**
 * V0.11.9 问一问兜底：会话接不回（agent 报错过 / 停过 / 隔了几天早没了 / 任务还没推进过）时、
 * 起一个**一次性** agent 回答（用户拍板「接不回来另起一个没问题」）。
 *
 * 它是**属主自己的 agent**：用户在任务页说的话它都认真办——疑问就答、要改就改、
 * 要「之后再看」的事可以自己设定时。跟正式会话的区别只有「没有 action 这条链」（有意为之）：
 * - 不注入 action playbook；系统工具只挂不依赖 action 的（{@link oneShotSystemToolNames}：提问 / 定时 / 等待 / 自动推进 / 预览 /
 *   所有者备注，定时到点那一轮只有定时 / 等待；外加浏览器工具与子代理），交卷 / 提 MR / 群分享这类要靠 action 容器的不挂
 *   （以前一个系统工具都不挂，于是「任务没推进过」就建不了定时；提问也无从弹答题卡）
 * - 运行期间登记一个 callerToken + 一个只处理 ask_user_request 的 awaiting notifier（写真实 ask_user_request 事件），
 *   提问 / 定时这类要验身份的工具才认它；收尾只摘自己的，被正式会话接管 / stop 摘了就不动
 * - 不注册 agentSessions / 不落盘锚点——它不能被后续「续用推进」误当正式会话
 * - 答完照旧 close（不占内存、没有空闲计时器），但**干净答完**时记下它的 agentId（oneshot-session-memory.ts），
 *   下一条消息 `Agent.resume` 把同一段对话接回来——聊天不是一句一句冷启动。换了模型 / 提供方 / 工作目录、
 *   记忆过期（6 小时）/ 到顶（40 轮）、接不回或送不进去，一律退回新起一个带完整背景；正式会话装进来（action 开始）
 *   时记忆作废（上下文边界，见 installSessionIfCurrent）
 *
 * ⚠️ 本函数是**属主自己的**通道（任务页输入条）：agent 能动手改小改动，且它是这个 task
 * 的一次 run（占 runningTasks、调用方先写 runStatus=running、收尾归位）。需求群里
 * **非属主**的提问不走这里——那是完全解耦的旁路，见 `restricted-question.ts`。
 *
 * fire-and-forget：调用方写完事件 / 切 running 后调、失败在内部标回原状态 + error 事件。
 */
export const startOneShotQuestion = (
  task: Task,
  questionText: string,
  imagePaths: string[] | undefined,
  creds: { apiKey: string; model: ModelSelection },
  attachmentPaths?: string[],
  /** 路由入场 admission token；缺省则本函数入口同步取（须在任何 await 前） */
  opGen?: number,
  /** 定时到点的消息（不是用户在任务页说的话）：提示词的措辞跟着换 */
  scheduled?: boolean,
  /**
   * 「别人写的内容在驱动」的一轮（所有者空 @ 引用了别人的消息等）：这个一次性 agent 运行期间登记「群成员触发」标记
   * （scope=desktop）——desktop_* / 写所有者备注 / 新建定时 / 自动推进恒拒（见 non-owner-turn-guard）。
   */
  foreignContent?: boolean,
  /** P1-6: 调用方显式传入保活态，不再嗅探正文子串 */
  keepAliveActive?: boolean,
  /** 来自 task-question-inject 的记忆接力，由本函数在真实 agent.agentId 创建/恢复后登记暴露并结算 */
  memoryHandoff?: OneShotMemoryHandoff,
): void => {
  const prevRunStatus = task.runStatus === "running" ? "idle" : task.runStatus;
  // 同步捕获（路由可提前传入）；V2：纳入 startingTasks
  const admissionOpGen = opGen ?? getTaskOpGeneration(task.id);
  // observer 在公共入口、任何 await（含 ensureWorkspaceReady）之前同步拍——
  // ensure / 串行排队期间同 gen claim 会变 claimSeq，出队后 isTaskOpCurrent 即 false
  const oneshotOpHandle = snapshotTaskOp(task.id);
  // 聊天记忆的 epoch 同样在任何 await 前抓：收尾写记忆时对不上 = 这期间正式会话装进来过（action 已开始），不写
  const memEpoch = getOneShotMemoryEpoch(task.id);
  beginTaskStarting(task.id);
  void (async () => {
    // box：串行回调内赋值不被 TS CFA 当成「外层 let 从未赋值」
    const agentBox: { current: AgentInstance | null } = { current: null };
    // 这一轮对聊天记忆的贡献：送出去了没 / run 干净结束没 / 记忆要对的那几项（finally 据此记下或丢弃）
    const turn: {
      sent: boolean;
      clean: boolean;
      turnsBefore: number;
      boundChatId: string | null;
      scheduled: boolean;
      customActionRosterSig: string;
      contextDocsSig: string;
      hasBrowser: boolean;
      want: { providerId: string; modelKey: string; cwd: string } | null;
    } = {
      sent: false,
      clean: false,
      turnsBefore: 0,
      boundChatId: null,
      scheduled: false,
      customActionRosterSig: "",
      contextDocsSig: "",
      hasBrowser: false,
      want: null,
    };
    // instanceId 在受理段分配，catch/consume 共用——
    // 绝不再从全局 runningTasks 读（表已被 B 换掉时会误拿 B 的号）
    let oneshotInstanceId: number | undefined;
    // 本 one-shot 登记的 callerToken（受理段里分配，finally 只摘自己的）
    let oneshotCallerToken: string | undefined;
    // 本 one-shot 登记的 awaiting notifier（受理段里分配，finally 条件摘除）
    let oneshotNotifier: AwaitingNotifier | undefined;
    // 本 one-shot 登记的 action handler（submit_mr 等不依赖 action 的系统工具，finally 条件摘除）
    let oneshotActionHandler: ChatTaskActionHandler | undefined;
    // 「别人的内容在驱动」时登记的标记 token（foreignContent；finally 按 token 摘，不误清后继）
    let oneshotForeignToken: string | undefined;
    // 来自 task-question-inject 的记忆接力状态：保证只在真实 agent 创建后 reserve/preMark/settle，失败/早退时统一收尾
    let oneshotMemSettled = false;
    let oneshotMemInstanceKey: string | undefined;
    const settleOneshotMem = (outcome: "delivered" | "failed"): void => {
      if (!memoryHandoff?.prepared || oneshotMemSettled) return;
      oneshotMemSettled = true;
      settleTurnMemory(memoryHandoff.prepared, outcome, oneshotMemInstanceKey);
    };
    /**
     * stale 中止只关自己的 agent / 飞行窗——不写 task 级 runStatus。
     * 状态归 bump 方（stop/DELETE）收尾；旧 one-shot 无条件恢复 prevRunStatus
     * 会覆盖后继 B 刚置的 running（验收 时序）。
     */
    const abortStaleQuietly = (): void => {
      const a = agentBox.current;
      if (!a) return;
      try {
        a.close();
      } catch {
        /* noop */
      }
    };
    /**
     * 受理段早退收尾（**非让位**路径专用）。
     *
     * 调用方（question 注入链）在调本函数前已把 runStatus 写成 running，而这条
     * one-shot 到这一步还没登记进 runningTasks——静默 return 就是三重黑洞：
     * 群里没回音、App 侧任务永远「运行中」、`rememberGroupReply` 登记一直挂着
     * （下一轮无关的 done 会把结果错 @ 给他）。所以早退必须自己收口：
     * 写 error 事件 → 条件恢复 prevRunStatus → 发 `done(ok=false)`
     *（群出向 tap 收到 done 就把「这轮没跑成功」发回群、顺手摘掉登记）。
     *
     * 两道条件同时成立才动手，否则这个 running 是别人的、碰了就是踩后继：
     * 仍是当前 op（没被后继 claim / stop revoke）+ runningTasks 里没有别的 run 占位。
     */
    const bailOutWithoutRun = async (reason: string): Promise<void> => {
      if (!isTaskOpCurrent(oneshotOpHandle) || runningTasks.has(task.id)) return;
      await writeOwnedEventAndPublish(
        task.id,
        () => isTaskOpCurrent(oneshotOpHandle),
        { kind: "error", text: reason },
      );
      const restored = await setTaskRunStatusIfRunOwner(
        task.id,
        prevRunStatus,
        () => isTaskOpCurrent(oneshotOpHandle) && !runningTasks.has(task.id),
        undefined,
        // 只回滚「调用方为本次 one-shot 写的那个 running」；盘上已不是 running
        // 说明中途有人接管过，不许覆盖
        "running",
      );
      if (restored) publish(task.id, { kind: "task", task: restored });
      if (!isTaskOpCurrent(oneshotOpHandle)) return;
      publish(task.id, { kind: "done", task: restored ?? task, ok: false });
    };
    try {
      // 测试插桩：入口 snapshot 之后、首个 IO 之前——矩阵可在此注入 claim
      await failpoint("oneshot.beforeEnsure");
      // 绑定的自定义提供方已被删除：在准备工作区之前就拒（抛进下面 catch → error 事件 + 归位 runStatus + done(ok=false)），
      // 不静默落回 Cursor（上下文会出域，第四轮 Q2-02）。配置读不出来时 resolveProviderIdForCreate 不判「已删除」
      await resolveProviderIdForCreate(task);
      // 纯答疑：只保证 cwd 目录在，跳过依赖拷贝（不挡首包）
      await writeOwnedEventAndPublish(
        task.id,
        () => isTaskOpCurrent(oneshotOpHandle),
        { kind: "info", text: "正在准备工作区…", meta: { subkind: "boot" } },
      );
      try {
        await ensureWorkspaceReady(task, () => isTaskOpCurrent(oneshotOpHandle), {
          skipDepClone: true,
        });
      } catch (err) {
        // 工作区被别人接管 → 不起 agent。仍是当前 op（没换主）时按早退收口，
        // 别把调用方写的 running 留在盘上
        if (err instanceof WorktreeLeaseLostError) {
          abortStaleQuietly();
          await bailOutWithoutRun("答疑 agent 没启动：工作区已被其它任务接管");
          return;
        }
        throw err;
      }
      if (
        isTaskOpStale(task.id, admissionOpGen) ||
        !isTaskOpCurrent(oneshotOpHandle)
      ) {
        abortStaleQuietly();
        return;
      }

      // create→send 受理进串行链（与 advance / follow-up send 互斥）；consume 留链外。
      // ⚠️ 死锁自查：本回调绝不嵌套 runWithTaskSendSerial / sendToTaskSession。
      type AdmitOk = { run: SessionRun };
      const admitted = await runWithTaskSendSerial(
        task.id,
        async (): Promise<AdmitOk | null> => {
          // 沿用入口 oneshotOpHandle——受理段禁止重拍 snapshot
          oneshotInstanceId = allocTaskRunInstanceId();
          if (
            isTaskOpStale(task.id, admissionOpGen) ||
            !isTaskOpCurrent(oneshotOpHandle)
          ) {
            return null;
          }
          // 正式 run 在飞 → 让位（推进优先）。这条是真让位：B 的 consume 会自己
          // 收尾 runStatus，这里碰它就是踩后继，所以静默 return
          if (runningTasks.has(task.id)) {
            console.warn(
              `[task-runner] startOneShotQuestion: task=${task.id} 正式 run 已占位、one-shot 让位`,
            );
            return null;
          }
          // 活会话占位 → 让位（属主自己的消息该由那个全权限会话接）。
          // 但没有 run 在飞、那个 running 是调用方为我写的——必须自己收口，不能静默
          if (agentSessions.has(task.id)) {
            console.warn(
              `[task-runner] startOneShotQuestion: task=${task.id} 活会话已占位、one-shot 让位`,
            );
            await bailOutWithoutRun(
              "答疑 agent 没启动：任务已有活跃会话接管本轮对话、请重新发送",
            );
            return null;
          }

          // 启动副作用边界——盘上终态不 Agent.create（同样要收口 running）
          {
            const repoStatus = await readTaskRepoStatusFresh(task.id);
            if (repoStatus === "merged" || repoStatus === "abandoned") {
              console.warn(
                `[task-runner] startOneShotQuestion: task=${task.id} 盘上已终态 ${repoStatus}、让位`,
              );
              await bailOutWithoutRun(
                `答疑 agent 没启动：任务已${repoStatus === "merged" ? "合入" : "放弃"}`,
              );
              return null;
            }
          }
          const effectiveCwd = getTaskCwd(task);
          await writeOwnedEventAndPublish(
            task.id,
            () => isTaskOpCurrent(oneshotOpHandle),
            {
              kind: "info",
              // 有上一轮的聊天记忆就说「恢复」（接不回会在下面退回新起，文案差一点无碍）
              text: peekOneShotMemory(task.id) ? "正在恢复会话…" : "正在启动 agent…",
              meta: { subkind: "boot" },
            },
          );
          // SDK local 无 env 透传 → 启动前同步 company-env.json
          await syncCompanyEnvFileFromSettings();
          // 解析提供方放在登记 token 之前：它抛错时还没有任何需要收的东西
          const oneshotProviderId = await resolveProviderIdForCreate(task);
          // 与正式会话 / Chat 对齐：任务未推进时同样注入用户 MCP 与 GitLab 凭据（fail-open）
          const { mergedMcp, droppedMcp } = await buildMergedMcpForTask(task).catch(() => ({
            mergedMcp: {} as Record<string, McpServerConfig>,
            cursorMcpNames: [] as string[],
            droppedMcp: [] as Awaited<ReturnType<typeof filterHealthyMcp>>["dropped"],
            mcpStats: undefined,
          }));
          if (droppedMcp.length > 0) {
            await writeOwnedEventAndPublish(
              task.id,
              () => isTaskOpCurrent(oneshotOpHandle),
              {
                kind: "info",
                meta: { subkind: "boot" },
                text: `⚠️ 已跳过 ${droppedMcp.length} 个不可用的 MCP：${droppedMcp
                  .map((d) => `${d.name}（${d.detail?.split("\n")[0] ?? MCP_HEALTH_LABEL[d.status]}）`)
                  .join("、")}——相关能力本次不可用、去设置页检查 / 授权`,
              },
            );
          }
          await syncSessionGitTokenEnv({}).catch(() => {});
          const effectiveGitHost =
            (await resolveEffectiveGitHost(task.repoPaths, task.scriptRepoPaths).catch(() => null)) ?? undefined;
          if (effectiveGitHost) pinTrustedGitHostIfAbsent(effectiveGitHost, "session");
          const sessionGitToken = await resolveSessionGitToken({}).catch(() => undefined);
          // 登记本 one-shot 的 callerToken + awaiting notifier：本段在 per-task 串行链里，上面已验过没有正式 run / 活会话占位，
          // 正式启动也要进同一条链，所以槽是空的、不会和它互相覆盖。失败路径统一由外层 finally 摘（只摘自己的）
          oneshotCallerToken = String(allocTaskRunInstanceId());
          // 纯答疑（没有进行中的 action）也能用 ask_user 弹答题卡：notifier 只处理 ask_user_request、写真实
          // ask_user_request 事件（与正式会话 / chat 同形）；submit_work 没挂，其它信号一律 stale。
          // ask lease 含 caller 身份 + 未在收尾/删除 + pendingAsk 仍是本组 askId——
          // 防 stop / 被正式会话接管 / 新提问顶替后迟到写入。
          const oneShotAskNotifier: AwaitingNotifier = async (signal, ctx) => {
            const { callerStillValid } = ctx;
            if (!callerStillValid() || getChatLifecycle(task.id) !== null) {
              return "stale";
            }
            if (signal.kind !== "ask_user_request") return "stale";
            const askLease = (): boolean =>
              callerStillValid() &&
              getChatLifecycle(task.id) === null &&
              getPendingAsk(task.id)?.askId === signal.askId;
            await supersedePendingAsks(task.id, "被新提问顶替", askLease);
            await failpoint("mcp.askUser.afterSupersede");
            if (!askLease()) {
              cancelPendingIf(task.id, signal.askId);
              return "stale";
            }
            const previewText = signal.questions
              .map((q, idx) => `Q${idx + 1}: ${q.question}`)
              .join("\n");
            await writeOwnedEventAndPublish(task.id, askLease, {
              kind: "ask_user_request",
              ...(signal.actionId ? { actionId: signal.actionId } : {}),
              text: previewText,
              meta: {
                askId: signal.askId,
                token: signal.token,
                questions: signal.questions,
              },
            });
            if (!askLease()) {
              cancelPendingIf(task.id, signal.askId);
              return "stale";
            }
            // 同一轮 curl 还挂着等答案：runStatus 保持 running（输入条可打字由前端看 pending ask）
            const fresh = await getTaskMeta(task.id);
            if (fresh && askLease()) publish(task.id, { kind: "task", task: fresh });
            return "accepted";
          };
          oneshotNotifier = oneShotAskNotifier;
          // 同时写 notifier + expectedCallerTokens（setOneShotCallerToken 只写 token，已不够 ask_user 用）
          setChatAwaitingNotifier(task.id, oneShotAskNotifier, oneshotCallerToken);
          if (!scheduled) {
            // 任务未推进时同样支持 submit_mr（与 Chat 模式同口径安全校验）
            const oneShotActionHandler: ChatTaskActionHandler = async (action, ctx) => {
              if (action.kind !== "submit_mr") {
                return { ok: false, error: `当前无进行中的 action，不支持该操作：${action.kind}` };
              }
              if (
                !ctx.callerStillValid() ||
                !isTaskOpCurrent(oneshotOpHandle) ||
                getChatLifecycle(task.id) !== null
              ) {
                return { ok: false, error: "会话已过期或被替换，拒绝提交 MR" };
              }
              if (isGroupNonOwnerTurnActive(task.id)) {
                return { ok: false, error: "群里非属主触发的轮次禁止提交 MR" };
              }
              const fresh = await getTaskMeta(task.id);
              if (!fresh) return { ok: false, error: "任务已不存在" };
              const mr = {
                ...action,
                repoPath: resolveOriginalRepoPath(fresh, action.repoPath),
              };
              const check = await validateOneShotTaskSubmitMr(fresh, mr);
              if (!check.ok) return { ok: false, error: check.error };
              const gitToken = await resolveSessionGitToken({});
              if (!gitToken) {
                return { ok: false, error: "未配置 GitLab Personal Access Token，请先在设置页配置" };
              }
              const rawHost = await deriveHostFromRepo(mr.repoPath);
              let gitHost: string;
              try {
                gitHost = assertTrustedGitHost(rawHost);
              } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) };
              }
              const claimKey = `oneshot-mr:${mr.repoPath}:${mr.targetBranch}`;
              const mrClaim = tryClaimSideEffect(task.id, claimKey, "mr");
              if (!mrClaim) {
                return { ok: false, error: "同一仓库与目标分支正在提交 MR，请稍后重试" };
              }
              try {
                if (!ctx.callerStillValid() || isGroupNonOwnerTurnActive(task.id)) {
                  return { ok: false, error: "会话已失效或无权限，已中止提交 MR" };
                }
                const isConflictBranch = mr.sourceBranch.endsWith("__conflict");
                const result = await createMR({
                  config: { host: gitHost, token: gitToken },
                  projectPath: mr.projectPath,
                  sourceBranch: mr.sourceBranch,
                  targetBranch: mr.targetBranch,
                  title: mr.title,
                  description: mr.description,
                  removeSourceBranch: isConflictBranch
                    ? true
                    : Boolean(fresh.removeSourceBranchOnMerge),
                  updateExistingOnReuse: shouldUpdateExistingMrOnReuse(fresh, mr),
                });
                if (!result.ok) return { ok: false, error: result.error };
                const mergeRaw = await getMRMergeStatus({
                  config: { host: gitHost, token: gitToken },
                  projectPath: mr.projectPath,
                  iid: result.iid,
                }).catch(() => null);
                const mergeCheck =
                  mergeRaw && mergeRaw.ok
                    ? {
                        hasConflicts: mergeRaw.hasConflicts,
                        mergeStatus: mergeRaw.detailedStatus,
                        undetermined: mergeRaw.undetermined,
                      }
                    : { hasConflicts: false, mergeStatus: "unknown", undetermined: true };
                const mrLease = (): boolean =>
                  ctx.callerStillValid() &&
                  isTaskOpCurrent(oneshotOpHandle) &&
                  getChatLifecycle(task.id) === null;
                const saved = await upsertChatMR(
                  task.id,
                  {
                    repoPath: mr.repoPath,
                    targetBranch: mr.targetBranch,
                    url: result.url,
                    title: mr.title,
                    branch: mr.sourceBranch,
                    status: "open",
                    lastCommitHash: mr.lastCommitHash,
                    hasConflicts: mergeCheck.hasConflicts,
                    mergeStatus: mergeCheck.mergeStatus,
                  },
                  mrLease,
                );
                if (saved) publish(task.id, { kind: "task", task: saved.task });
                const mrVersion = saved?.mr.version ?? 1;
                const mrVerb = mrVersion > 1 ? `推送（v${mrVersion}）` : "创建";
                await writeOwnedEventAndPublish(
                  task.id,
                  mrLease,
                  buildMrNoticeEvent({
                    mrVerb,
                    targetBranch: mr.targetBranch,
                    url: result.url,
                    hasConflicts: mergeCheck.hasConflicts,
                    meta: {
                      repoPath: mr.repoPath,
                      projectPath: mr.projectPath,
                      mrUrl: result.url,
                      mrIid: result.iid,
                      mrVersion,
                      mergeStatus: mergeCheck.mergeStatus,
                    },
                  }),
                );
                return {
                  ok: true,
                  data: {
                    mr_url: result.url,
                    mr_iid: result.iid,
                    mr_version: mrVersion,
                    has_conflicts: mergeCheck.hasConflicts,
                    merge_status: mergeCheck.mergeStatus,
                    ...(saved
                      ? {}
                      : {
                          persisted: false,
                          warning: "MR 已创建，但会话已失效、未能写入本任务记录",
                        }),
                    ...(mergeCheck.undetermined ? { merge_undetermined: true } : {}),
                    ...(result.updated !== undefined ? { mr_updated: result.updated } : {}),
                    ...(result.updateError ? { mr_update_error: result.updateError } : {}),
                  },
                };
              } finally {
                releaseSideEffect(mrClaim);
              }
            };
            oneshotActionHandler = oneShotActionHandler;
            setChatTaskActionHandler(task.id, oneShotActionHandler, oneshotCallerToken);
          }
          // 标记在 agent 起跑（send）之前登记；整轮 run 都在 consume 里 await，外层 finally 才摘
          if (foreignContent) oneshotForeignToken = beginNonOwnerTurn(task.id, Date.now(), "desktop");
          // create / resume 共用同一份入参（resume 接回的也是这套工具面：所有不依赖 action 的系统工具 + 用户 MCP + 浏览器 + 子代理；
          // 定时到点那一轮只留 schedule / wait——清单每轮按 scheduled 现算，resume 也按本轮入参重建工具）
          const agentInput = {
            apiKey: creds.apiKey,
            model: creds.model,
            // 与入口同口径：悬空提供方直接抛（受理段排队期间设置被改也不会静默落回 Cursor）
            providerId: oneshotProviderId,
            // 系统工具挂全部不依赖 action 容器的工具（仅省略 submit_work / set_feishu_testers / notify_group_testers）——见 one-shot-tools.ts
            callerToken: oneshotCallerToken,
            systemToolNames: oneShotSystemToolNames(scheduled === true),
            taskId: task.id,
            // settingSources:[] 同正式会话——不加载 .cursor/、全部 fe 自管注入
            local: { cwd: effectiveCwd, settingSources: [] },
            mcpServers: mergedMcp,
          };
          const openFreshAgent = (): Promise<AgentInstance> =>
            withSdkDeadline(
              Agent.create(agentInput),
              SDK_CREATE_RESUME_TIMEOUT_MS,
              "Agent.create(oneshot)",
            );
          const memoWant = {
            providerId: oneshotProviderId,
            modelKey: oneShotModelKey(creds.model),
            cwd: effectiveCwd,
          };
          turn.want = memoWant;
          // 聊天不是一句一句冷启动：上一轮干净答完的 agent 只 close、记着 agentId，这一轮 resume 把同一段对话接回来。
          // 换了模型 / 提供方 / 工作目录、或接不回（存储被清 / 会话文件没了）→ 退回新起一个、带完整背景
          let resumedFrom: OneShotMemory | null = null;
          let created: AgentInstance | null = null;
          const prior = peekOneShotMemory(task.id);
          if (prior) {
            if (
              oneShotMemoryMatches(prior, memoWant) &&
              sessionMatchesProvider(prior.agentId, oneshotProviderId)
            ) {
              try {
                created = await withSdkDeadline(
                  Agent.resume(prior.agentId, agentInput),
                  SDK_CREATE_RESUME_TIMEOUT_MS,
                  "Agent.resume(oneshot)",
                );
                resumedFrom = prior;
              } catch (err) {
                console.warn(
                  `[task-runner] task=${task.id} 聊天会话接不回、新起一个：${err instanceof Error ? err.message : String(err)}`,
                );
                discardOneShotMemory(task.id);
              }
            } else {
              discardOneShotMemory(task.id);
            }
          }
          if (!created) created = await openFreshAgent();
          agentBox.current = created;
          log.info(`task=${task.id} 问一问兜底 agent ${resumedFrom ? "已接回" : "已起"} agentId=${created.agentId}`);
          // V1 / create 返回后复查——stop / 同 gen claim 都不得 send
          if (
            isTaskOpStale(task.id, admissionOpGen) ||
            !isTaskOpCurrent(oneshotOpHandle)
          ) {
            abortStaleQuietly();
            return null;
          }
          const workPaths = getTaskWorkRepoPaths(task);
          const repoSummary = formatRepoSectionForPrompt(workPaths, {
            agentCwd: effectiveCwd,
            nonGitRepoPaths: task.nonGitRepoPaths,
            originalRepoPaths: task.repoPaths,
          });
          const readonlySet = new Set(task.readonlyRepoPaths ?? []);
          const scriptSet = new Set(task.scriptRepoPaths ?? []);
          const nonGitSet = new Set(task.nonGitRepoPaths ?? []);
          const roleRows = task.repoPaths.flatMap((p, idx) => {
            const tags: string[] = [];
            if (nonGitSet.has(p)) tags.push("非 git 目录");
            if (readonlySet.has(p)) tags.push("🔒 只读");
            if (scriptSet.has(p)) tags.push("📜 脚本仓");
            return tags.length > 0 ? [`  - \`${workPaths[idx] ?? p}\`：${tags.join("、")}`] : [];
          });
          const oneshotBackendKind: BackendContextKind = isCursorProvider(oneshotProviderId)
            ? "cursor"
            : isAntigravityProvider(oneshotProviderId)
              ? "antigravity"
              : "pi";
          const foundProjectRules = workPaths
            .map((p) => findProjectRulesFile(p))
            .filter((f): f is string => f !== null);
          const oneshotProjectRules = formatProjectRulesSection(
            selectProjectRulesFiles(foundProjectRules, effectiveCwd, oneshotBackendKind === "cursor", oneshotBackendKind),
          );
          const readonlyDirLine = renderReadonlyRepoDirective(task);
          const scriptDirLine = renderScriptRepoDirective(task);
          // 与正式会话 / Chat 对齐：并行加载环境配置、Skills、用户规则、用户身份（均 fail-open）
          const [companyEnvBriefSection, skills, appRules, userIdentityLine] = await Promise.all([
            import("./company-env-fs").then((m) => m.loadCompanyEnvBriefSection()).catch(() => ""),
            loadSkillsForTask(task.repoPaths ?? [])
              .catch(() => [] as SkillEntry[])
              .then(annotateSkillsWithActions)
              .catch(() => [] as SkillEntry[]),
            readAppRulesForPrompt().catch(() => ""),
            resolveUserIdentityForPrompt().catch(() => ""),
          ]);
          const backgroundLines = [
            "# 任务背景（按需 read / grep、先查再答）",
            ...(userIdentityLine.trim() ? [`- ${userIdentityLine.trim()}`] : []),
            `- 任务 ID（调 ask_user / set_owner_note 等 Flowship 工具要传的 task_id）：${task.id}`,
            `- 任务事件日志（完整历史）：${getEventsLogPath(task.id)}`,
            `- 产出文档目录（方案 / 实现 / 复核等 artifact）：${getActionsDir(task.id)}`,
            `- ${repoSummary}`,
            ...(task.repoPaths.length === 0
              ? ["- ⚠️ 当前未绑定工作目录、cwd 是用户主目录——写文件/执行有副作用命令前必须先向用户确认。"]
              : []),
            ...(roleRows.length > 0 ? ["- 目录角色映射：", ...roleRows] : []),
            ...(readonlyDirLine ? [`- ${readonlyDirLine}`] : []),
            ...(scriptDirLine ? [`- ${scriptDirLine}`] : []),
          ];
          const appRulesBlock = [appRules.trim(), oneshotBackendKind === "cursor" ? CURSOR_ACCOUNT_RULES_NOTE : ""]
            .filter(Boolean)
            .join("\n\n");
          const skillsBlock = renderSkillsForPrompt(skills).trim();
          const gitTrust = sessionGitToken ? resolveGitHostForPrompt(effectiveGitHost) : null;
          const gitlabState = gitTrust ? normalizeGitlabAccessState(gitTrust) : null;
          const gitlabAccessSection = gitTrust
            ? buildGitlabAccessDirective(gitTrust.host, dataRoot(), {
                status: gitTrust.status,
                untrustedOriginHost: gitTrust.untrustedOriginHost,
              }).trim()
            : "";
          const gitlabFallback = gitlabAccessSection && gitlabState
            ? buildGitlabSafetyFallback(gitlabState, { dropped: true })
            : "";
          const gitlabCompressed = gitlabAccessSection && gitlabState
            ? buildGitlabSafetyFallback(gitlabState)
            : "";
          const larkCliAuthSection = buildLarkCliAuthMissingRule().trim();
          const companyEnvFallback = companyEnvBriefSection.trim()
            ? buildCompanyEnvSafetyFallback({
                companyEnvSection: companyEnvBriefSection,
                sshExecPath: path.join(process.cwd(), "scripts", "ssh-exec.mjs"),
                pgExecPath: path.join(process.cwd(), "scripts", "pg-exec.mjs"),
              })
            : "";
          const hasBrowserTools = isBrowserBridgeAvailable();
          const browserBlock = hasBrowserTools ? browserPromptSection().trim() : "";
          const oneshotDocsSection = renderContextDocsSection(task);
          const currentDocsSig = contextDocsSignature(task.contextDocs);
          let boundChatId: string | null = null;
          try {
            const { getBoundGroupChatId } = await import("./feishu-group");
            boundChatId = (await getBoundGroupChatId(task)) ?? null;
          } catch {
            boundChatId = null;
          }
          // A9: 代码问答不展开整段发群操作教程（仅保留极简群号提示 + 关键安全红线）
          const mentionsGroup = /群|@|飞书|通知|提醒|发消息|回复/i.test(questionText);
          const groupLines = [
            "# 本任务的需求群（发群@人走这里，不要说没入口）",
            boundChatId
              ? `- 已绑需求群 chat_id：${boundChatId}`
              : "- 还没绑需求群：不要编 chat_id，直接告诉用户点顶栏「需求群」建/进群，建好再发",
            ...(boundChatId && mentionsGroup
              ? [
                  "- 要@人必须发真@：先用 `lark-cli im +chat-members-list --chat-id " + boundChatId + " --page-all` 查 open_id（先默认身份，报缺 scope 再加 `--as user` 试一次），拿到 ou_xxx 后用 `lark-cli im +messages-send --chat-id " + boundChatId + " --text '... <at user_id=\"ou_xxx\">名字</at> ...'` 发 text 消息。分享卡片的 at 只认真人、@机器人不会亮，@机器人一律走这条 text 链路",
                  LARK_CLI_GROUP_SCOPE_QRCODE_BULLET,
                  "- 回复顺序（先快后慢）：①零权限兜底放最前（直接给 ou_xxx）；②用户登录授权（免审，完成后再跑 --device-code 收尾）；③后台开 scope 放最后。禁发纯文本名字假 @。",
                ]
              : boundChatId
                ? ["- 需在群里 @ 人时先用 `lark-cli im +chat-members-list` 查 open_id，再发 `<at user_id=\"ou_xxx\">` 真 @ 文本（缺权限时给出链接/二维码，禁纯文本假 @）。"]
                : []),
          ];
          const keepAliveOnFlag = keepAliveActive === true;
          const askedText = buildAgentMessage({
            kind: "user_message",
            text: questionText,
            imagePaths,
            attachmentPaths,
            scheduled,
            keepAliveActive: keepAliveOnFlag,
            unrestricted: !scheduled,
          });
          const sectionTitle = scheduled ? "# 定时触发的消息" : "# 用户的话";
          const customActionRosterLine = scheduled ? "" : await renderCustomActionRosterLine();
          const currentRosterSig = shortStableHash(customActionRosterLine);
          // A5 / A9: 统一、无矛盾且无人工限制的边界；keepAlive 开启时不再写「自然结束回复」
          const endRule = keepAliveOnFlag
            ? "- 回答后按本轮「答完保持连接」指令挂住。"
            : "- 处理完自然结束回复。";
          const boundaryLines: readonly string[] = scheduled
            ? SCHEDULE_ONE_SHOT_BOUNDARY_LINES
            : [
                "- 是疑问 → 直接回答；是修改 / 开发 / 排查 / 造数 / 提交代码 / 提 MR 等任意要求 → 直接动手完成（纯疑问 / 否定 / 致谢只读不改；修改要求就直接动手，模糊且影响范围较大时用 `ask_user` 问清楚）。",
                "- **用户点名要跑某个 action（「上线审查一下」 / 提测 / 联调等）或需要走正式流程** → 主导权在你：你判断该正式走一步了，就调 `advance_next` 登记（`instruction` 写全要点，自定义 `custom_action_id` 填 label 或 skill 名即可），用户随时也能自己点「推进」。提测（ship）/ 联调推送（dev）/ 往群里发消息这类对外动作，用户明说才登记，否则先问。",
                ...(customActionRosterLine ? [customActionRosterLine] : []),
                "- 本任务当前无进行中 action（不需要调 `submit_work` 交卷）。可直接使用 `ask_user`（弹答题卡）、`submit_mr`（提 MR）、`create_custom_action`、`share_to_group`、`expect_group_reply`、`schedule`、`wait`、`advance_next`、项目预览（preview，禁 shell 自启 dev server）、`set_owner_note`、`search_memory` 及已配置的 MCP、环境配置、浏览器与子代理工具（参数以 schema 为准）。",
                endRule,
              ];
          const introLine = scheduled
            ? `你在任务「${task.title}」里工作。下面是系统按会话里设过的定时自动触发的一条消息（不是用户刚说的话）：按其中你当时留的话处理，不要当成用户在提问或改需求。`
            : `你在任务「${task.title}」里工作。用户在任务页说了句话、按内容处理（需要之后再查可用 schedule 工具设定时）。`;
          const mkSec = (
            name: string,
            tier: PromptSection["tier"],
            content: string,
            droppedPlaceholder?: string,
            compressedContent?: string,
          ): PromptSection => ({
            name,
            tier,
            content,
            bytes: promptBytesOf(content),
            ...(compressedContent
              ? { compressedContent, compressedBytes: promptBytesOf(compressedContent) }
              : {}),
            ...(droppedPlaceholder ? { droppedPlaceholder } : {}),
          });
          const fullSections: PromptSection[] = [
            mkSec("intro", 0, introLine),
            mkSec("background", 0, backgroundLines.join("\n")),
            ...(oneshotProjectRules ? [mkSec("projectRules", 0, oneshotProjectRules)] : []),
            ...(appRulesBlock ? [mkSec("appRules", 1, `## 用户规则（必遵守）\n${appRulesBlock}`)] : []),
            ...(skillsBlock
              ? [mkSec("skills", 2, skillsBlock, "（Skills 索引因 prompt 预算裁剪，按需查 skills 目录）")]
              : []),
            ...(gitlabAccessSection
              ? [mkSec("gitlabAccess", 2, gitlabAccessSection, gitlabFallback, gitlabCompressed)]
              : []),
            ...(larkCliAuthSection
              ? [
                  mkSec(
                    "larkCliAuth",
                    2,
                    larkCliAuthSection,
                    "（lark-cli 鉴权说明因 prompt 预算裁剪，遇未登录/缺权限按 lark-shared skill 处理）",
                  ),
                ]
              : []),
            ...(companyEnvBriefSection.trim()
              ? [mkSec("companyEnvBrief", 2, companyEnvBriefSection.trim(), companyEnvFallback, companyEnvFallback)]
              : []),
            mkSec("mediaDisplay", 0, mediaDisplayPromptSection()),
            ...(browserBlock
              ? [mkSec("browserPrompt", 1, browserBlock, BROWSER_SAFETY_SECTION, BROWSER_SAFETY_SECTION)]
              : []),
            ...(getComputerUseEnabledSync()
              ? [mkSec("computerUsePrompt", 1, COMPUTER_USE_SAFETY_SECTION, COMPUTER_USE_SAFETY_SECTION, COMPUTER_USE_SAFETY_SECTION)]
              : []),
            ...(oneshotDocsSection
              ? [mkSec("contextDocs", 3, oneshotDocsSection, "（上下文文档因 prompt 预算精简，按 task 元信息读取）")]
              : []),
            mkSec(
              "groupLines",
              2,
              groupLines.join("\n"),
              "（需求群说明因 prompt 预算裁剪，需要发群时查已绑 chat_id）",
            ),
            mkSec("question", 0, `${sectionTitle}\n${askedText}`),
            mkSec("boundary", 0, ["# 边界", ...boundaryLines].join("\n")),
          ];
          const fullBudget = applyPromptBudget(fullSections, PROMPT_BUDGET_BYTES);
          const fullDocsDelivered =
            !fullBudget.dropped.some((d) => d.name === "contextDocs") &&
            !fullBudget.compressed.includes("contextDocs");
          if (fullBudget.dropped.length > 0 || fullBudget.overBudget) {
            console.warn(
              `[task-runner] startOneShotQuestion 触发预算裁剪 task=${task.id} total=${fullBudget.totalBytes}/${fullBudget.budget} dropped=${fullBudget.dropped.map((d) => d.name).join(",") || "none"}`,
            );
          }
          const fullPrompt = fullSections
            .map((s) => fullBudget.contents[s.name] ?? "")
            .filter(Boolean)
            .join("\n\n");
          // A9: 恢复会话时逐项比对来源/清单/资料/能力/群绑定；scheduled ↔ normal 切换或任一变化必须补发更新
          const modeChanged = resumedFrom !== null && resumedFrom.scheduled !== (scheduled === true);
          const rosterChanged =
            resumedFrom !== null &&
            !scheduled &&
            resumedFrom.customActionRosterSig !== currentRosterSig;
          const docsChanged =
            resumedFrom !== null &&
            !matchesDeliveredContextDocsSig(resumedFrom.contextDocsSig ?? "", currentDocsSig);
          const capsChanged =
            resumedFrom !== null && hasBrowserTools && !resumedFrom.hasBrowser;
          const groupChanged =
            resumedFrom !== null && (resumedFrom.boundChatId !== boundChatId || (boundChatId !== null && mentionsGroup));
          // P2-3: followPrompt 同样经过预算裁剪，避免 docsChanged 时绕过 100KB 上限并误记完整签名
          const followSections: PromptSection[] = [
            mkSec(
              "followIntro",
              0,
              scheduled
                ? "系统又按会话里设过的定时自动触发了一条消息（不是用户刚说的话）：按其中你当时留的话处理，不要当成用户在提问或改需求。"
                : "用户在任务页接着说了一句话（还是同一段对话，任务背景与边界同前；如有更新以下方为准）：",
            ),
            ...(groupChanged ? [mkSec("followGroup", 2, groupLines.join("\n"), "（需求群说明因 prompt 预算裁剪，需要发群时查已绑 chat_id）")] : []),
            ...(docsChanged
              ? [
                  mkSec(
                    "contextDocs",
                    3,
                    oneshotDocsSection || "（任务上下文文档已全部清空，请勿继续引用旧文档。）",
                    "（上下文文档因 prompt 预算精简，按 task 元信息读取）",
                  ),
                ]
              : []),
            ...(capsChanged
              ? [mkSec("followCaps", 1, browserBlock || BROWSER_SAFETY_SECTION, BROWSER_SAFETY_SECTION, BROWSER_SAFETY_SECTION)]
              : []),
            ...(getComputerUseEnabledSync()
              ? [mkSec("followComputerUse", 1, COMPUTER_USE_SAFETY_SECTION, COMPUTER_USE_SAFETY_SECTION, COMPUTER_USE_SAFETY_SECTION)]
              : []),
            mkSec("followQuestion", 0, `${sectionTitle}\n${askedText}`),
            ...(scheduled || modeChanged
              ? [mkSec("followBoundary", 0, ["# 边界（以本轮为准，覆盖先前轮次边界）", ...boundaryLines].join("\n"))]
              : rosterChanged && customActionRosterLine
                ? [mkSec("followRoster", 0, customActionRosterLine)]
                : []),
          ];
          const followBudget = applyPromptBudget(followSections, PROMPT_BUDGET_BYTES);
          const followDocsFullDelivered =
            !docsChanged ||
            (!followBudget.dropped.some((d) => d.name === "contextDocs") &&
              !followBudget.compressed.includes("contextDocs"));
          const followPrompt = followSections
            .map((s) => followBudget.contents[s.name] ?? "")
            .filter(Boolean)
            .join("\n\n");
          if (
            isTaskOpStale(task.id, admissionOpGen) ||
            !isTaskOpCurrent(oneshotOpHandle)
          ) {
            abortStaleQuietly();
            return null;
          }
          const sendTurn = async (
            agent: AgentInstance,
            promptText: string,
          ): Promise<SessionRun> => {
            const perfTracker = createRunPerfTracker({
              taskId: task.id,
              agentId: agent.agentId,
              runKind: "question",
              promptBytes: Buffer.byteLength(promptText, "utf-8"),
            });
            const sent = await withSdkDeadline(
              agent.send(promptText, {
                onDelta: composeOnDelta(
                  perfTracker.onDelta,
                  // one-shot 绑 observer handle
                  createShellOutputDeltaPublisher(task.id, () =>
                    isTaskOpCurrent(oneshotOpHandle),
                  ),
                  createSdkSummaryDeltaPublisher(task.id, () =>
                    isTaskOpCurrent(oneshotOpHandle),
                  ),
                ),
                onStep: perfTracker.onStep,
              }),
              SDK_SEND_TIMEOUT_MS,
              "agent.send(oneshot)",
            );
            perfTracker.attachRun(sent);
            return sent;
          };
          // 属主自己的一次性问答（没传 foreignContent）：这一轮是所有者说的话，没有「别人的内容」在驱动，task 上若还挂着前一轮遗留的标记
          // （外来内容轮没收口 / 被强清放弃的旧 run 的残留……）要在首次 send 之前清掉，否则这次问答（含定时到点那一轮）的 desktop_* / 写所有者备注 /
          // 建定时会被一个不属于这一轮的旧标记拒掉——标记的寿命跟着 run 走（守卫头注释「TTL」一节）：过了 45 分钟 TTL 时探针答「run 还活着」就续期，而这一轮自己就是那个活 run，所以会一直拒到这一轮结束
          // （只有 run 不在了才按 45 分钟兜底，绝对上限 25 小时；第十七轮评审 N2 订正此前「直到 TTL（45 分钟）」的说法——T1 这一清比旧说法的价值更大）。与 internalStartAgent 的属主新启动、task 型属主 send 起点同口径
          // （第十六轮评审 P3-T1：此前一次性问答只有外来内容那一支登记、属主这一支什么都不做，三个属主起点里唯独它不对称）。
          // 位置：紧贴首次 send——下面 `sendTurn` 的调用在它之后同步执行到 `agent.send`，中间没有 await（与 internalStartAgent 同一条纪律：
          // 清得越晚，被强清放弃的旧 run 受限的时间越长；让位 return 都在上面，让位的 one-shot 不是这一轮的主人、不碰标记）。
          // 外来内容那一支（foreignContent）已在上面 begin 过自己的标记（覆盖旧标记），不能清。
          // 残余（同 internalStartAgent 的属主新启动，见 task-forceclear-keeps-marker 与守卫头注释）：被强清放弃、但没真停的旧 run 在这里之后不再受限。
          type OneshotMemGate = Awaited<ReturnType<typeof reserveAndCheckMemoryBeforeSend>>;
          const reserveOneshotMem = async (agent: AgentInstance): Promise<OneshotMemGate> => {
            if (!memoryHandoff?.prepared || !memoryHandoff.allowMemory) {
              return {
                decision: "drop",
                ...(memoryHandoff?.explicitCommandNote
                  ? { explicitCommandNote: memoryHandoff.explicitCommandNote }
                  : {}),
              };
            }
            oneshotMemInstanceKey = `oneshot:${oneshotInstanceId ?? Date.now()}`;
            return reserveAndCheckMemoryBeforeSend(
              memoryHandoff.prepared,
              oneshotMemInstanceKey,
              agent.agentId,
              { taskId: task.id },
            );
          };
          const appendOneshotMem = (basePrompt: string, gate: OneshotMemGate): string => {
            const effectiveSec = resolveEffectiveMemorySection(gate);
            return effectiveSec ? `${basePrompt}\n\n${effectiveSec}` : basePrompt;
          };
          let oneshotMemGate = await reserveOneshotMem(created);
          if (oneshotMemGate.decision === "restart" && resumedFrom) {
            discardOneShotMemory(task.id);
            abortStaleQuietly();
            resumedFrom = null;
            if (
              isTaskOpStale(task.id, admissionOpGen) ||
              !isTaskOpCurrent(oneshotOpHandle)
            ) {
              settleOneshotMem("failed");
              return null;
            }
            created = await openFreshAgent();
            agentBox.current = created;
            oneshotMemGate = await reserveOneshotMem(created);
          }
          if (oneshotMemGate.decision === "allow" && memoryHandoff?.prepared) {
            preMarkTurnMemoryDelivered(memoryHandoff.prepared);
          }
          if (!foreignContent) clearNonOwnerTurn(task.id);
          let run: SessionRun;
          try {
            run = await sendTurn(
              created,
              appendOneshotMem(resumedFrom ? followPrompt : fullPrompt, oneshotMemGate),
            );
          } catch (err) {
            if (!resumedFrom) throw err;
            // 接回来的会话送不进去（存储被清 / 会话状态坏了）：这条记忆不再信任，关掉它，
            // 新起一个带完整背景重来——用户这条消息不能因为「接不回」就丢
            console.warn(
              `[task-runner] task=${task.id} 接回的聊天会话送不进去、新起一个重来：${err instanceof Error ? err.message : String(err)}`,
            );
            discardOneShotMemory(task.id);
            abortStaleQuietly();
            resumedFrom = null;
            if (
              isTaskOpStale(task.id, admissionOpGen) ||
              !isTaskOpCurrent(oneshotOpHandle)
            ) {
              settleOneshotMem("failed");
              return null;
            }
            created = await openFreshAgent();
            agentBox.current = created;
            const fallbackMemGate = await reserveOneshotMem(created);
            if (fallbackMemGate.decision === "allow" && memoryHandoff?.prepared) {
              preMarkTurnMemoryDelivered(memoryHandoff.prepared);
            }
            run = await sendTurn(created, appendOneshotMem(fullPrompt, fallbackMemGate));
          }
          settleOneshotMem("delivered");
          // 已经送出去：收尾时（finally）按这一轮是否干净结束决定记下 agent 还是丢掉记忆
          turn.sent = true;
          turn.turnsBefore = resumedFrom?.turns ?? 0;
          turn.boundChatId = boundChatId;
          turn.scheduled = scheduled === true;
          turn.customActionRosterSig = currentRosterSig;
          // P2-NEW-2 / P2-3 / P3-1: 裁剪后写入 truncated:<sig>（未变时保留 resume，变更后重新走预算投递）
          turn.contextDocsSig = resumedFrom
            ? docsChanged
              ? formatDeliveredContextDocsSig(currentDocsSig, followDocsFullDelivered)
              : (resumedFrom.contextDocsSig ?? "")
            : formatDeliveredContextDocsSig(currentDocsSig, fullDocsDelivered);
          turn.hasBrowser = hasBrowserTools;

          // send resolve 后插桩；失主则 cancel + 关本地、不注册 runningTasks
          await failpoint("oneshot.afterSend");
          if (
            isTaskOpStale(task.id, admissionOpGen) ||
            !isTaskOpCurrent(oneshotOpHandle)
          ) {
            void run.cancel().catch(() => {
              /* noop */
            });
            abortStaleQuietly();
            return null;
          }

          // 出链前预登记——堵住「出链→consume.set」窗口，让并发 advance 看见本 run
          runningTasks.set(task.id, {
            instanceId: oneshotInstanceId,
            agentId: created.agentId,
            startedAt: Date.now(),
            startSnapshot: captureTaskFieldsSnapshot(task),
            cancel: () => {
              void run.cancel().catch(() => {
                /* noop */
              });
            },
          });
          return { run };
        },
      );

      const liveAgent = agentBox.current;
      if (!admitted || !liveAgent) {
        abortStaleQuietly();
        return;
      }

      // questionRun：任何出口都不动 action；consume 用入场 observer（绝不重拍）
      await consumeSessionRun(task, liveAgent, admitted.run, {
        questionRun: true,
        opHandle: oneshotOpHandle,
        onQuestionRunFinished: () => {
          turn.clean = true;
        },
      });
    } catch (err) {
      // stale / 失主中止路径不写 error（abortStaleQuietly 已处理）
      if (
        isTaskOpStale(task.id, admissionOpGen) ||
        !isTaskOpCurrent(oneshotOpHandle)
      ) {
        abortStaleQuietly();
        return;
      }
      console.error(`[task-runner] task=${task.id} 问一问兜底失败：`, err);
      // owner 语境（oneshot 链、上方已验 current）——oneshot observer lease
      await writeOwnedEventAndPublish(
        task.id,
        () => isTaskOpCurrent(oneshotOpHandle),
        {
          kind: "error",
          text: `答疑 agent 启动失败：${err instanceof Error ? err.message : String(err)}`,
        },
      );
      // restore 前复查 handle；instanceId 用本地变量（不从全局表读 B）
      if (!isTaskOpCurrent(oneshotOpHandle)) return;
      const myId = oneshotInstanceId;
      // ⚠️ runningTasks 是在 send 成功之后才预登记的：Agent.create / send 抛错、
      // 或受理前（ensureWorkspaceReady 等）抛错时表里根本没有本实例——
      // 旧谓词要求「表里已是本实例」必为 false，任务就永远停在 running。
      // 现在：表里没有任何 run（本 one-shot 从未登记 / 已被 consume 清掉）→ 这个
      // running 是调用方为本次 one-shot 写的、由我归位；表里有占位则仅当它是本实例才动，
      // 否则是后继 B 的 run、碰了就是踩后继。
      const isRestoreOwner = (): boolean => {
        if (!isTaskOpCurrent(oneshotOpHandle)) return false;
        const cur = runningTasks.get(task.id);
        if (!cur) return true;
        return myId !== undefined && cur.instanceId === myId;
      };
      const restored = await setTaskRunStatusIfRunOwner(
        task.id,
        prevRunStatus,
        isRestoreOwner,
        undefined,
        // 只回滚「调用方为本次 one-shot 写的那个 running」；盘上已不是 running
        // 说明中途有人接管过，不许覆盖
        "running",
      );
      if (restored) publish(task.id, { kind: "task", task: restored });
      // 与 bailOutWithoutRun 对齐：补发 done(ok=false)——群出向 tap 收到 done 才会把
      // 「这轮没跑成功」回群并摘掉 rememberGroupReply 登记；只恢复状态不发 done，
      // 登记会一直挂着、被下一轮无关的 done 错 @。
      // 仍是当前 op 且表里没有别的 run 占位才发（有占位 = 后继 B / 本实例 consume 自己收尾）。
      if (isTaskOpCurrent(oneshotOpHandle) && !runningTasks.has(task.id)) {
        publish(task.id, { kind: "done", task: restored ?? task, ok: false });
      }
    } finally {
      if (!oneshotMemSettled) settleOneshotMem("failed");
      // 聊天记忆：干净答完 → 记下这一轮的 agentId，下一条消息 Agent.resume 接着聊；
      // 送出去了但没干净结束（出错 / 被停 / 失主）→ 这条记忆不再信任，下一条冷启动。
      // 没送出去（早退让位等）→ 什么都没变，不动。记忆是锦上添花，绝不挡收尾
      try {
        const live = agentBox.current;
        if (
          turn.clean &&
          live &&
          turn.want &&
          !isPendingAntigravityAgentId(live.agentId)
        ) {
          rememberOneShotMemory(
            task.id,
            {
              agentId: live.agentId,
              ...turn.want,
              boundChatId: turn.boundChatId,
              scheduled: turn.scheduled,
              customActionRosterSig: turn.customActionRosterSig,
              contextDocsSig: turn.contextDocsSig,
              hasBrowser: turn.hasBrowser,
              turns: turn.turnsBefore + 1,
              savedAt: Date.now(),
            },
            memEpoch,
          );
        } else if (turn.sent) {
          discardOneShotMemory(task.id);
        }
      } catch (memErr) {
        console.warn(`[task-runner] task=${task.id} 记录聊天会话失败（不影响本轮）：`, memErr);
      }
      try {
        agentBox.current?.close();
      } catch {
        /* noop */
      }
      // 摘掉自己登记的 awaiting notifier + action handler + callerToken（只摘自己的：期间被正式会话换了 / 被 stop 摘了都不动）
      if (oneshotNotifier) unsetChatAwaitingNotifierIf(task.id, oneshotNotifier, oneshotCallerToken);
      if (oneshotActionHandler) unsetChatTaskActionHandlerIf(task.id, oneshotActionHandler, oneshotCallerToken);
      if (oneshotCallerToken) clearOneShotCallerTokenIf(task.id, oneshotCallerToken);
      endNonOwnerTurn(task.id, oneshotForeignToken);
      endTaskStarting(task.id);
    }
  })();
};

/**
 * V0.11：把用户操作以新消息发给 task 的存活会话（`agent.send`）、并消费产生的新 run。
 * V0.11.1：内存没会话但有落盘 sessionAgentId 且带了凭据 → 先 Agent.resume 接回再 send。
 * V0.11.7：入口先等在飞 run 排空（几秒级协议间隙、见 waitForRunToDrain）再 send、
 * 不再直接拒——用户秒答 ask 弹窗撞上「run 还没 finished」曾被误报「没有活跃会话」。
 *
 * @returns 结构化结果——`stale` 绝不能被调用方当成「无会话」去 fallback / 写 running。
 */
// 等 task 的在飞 run 自然结束（V0.11.7）。返回 false = 超时还在跑。
// 场景：ask_user 弹窗在 agent 调工具的瞬间就弹给用户、但本回合 run 要再过几秒才 finished
// （收尾旁白；未交卷时还有 send 追问）——用户手快秒答会撞上「run 在跑」。这几秒是协议的正常间隙、
// 等它排空再 send、而不是把用户的答案拒回去（实测踩过：第一次提交报「没有活跃会话」、几秒后重试才过）。
//
// 上限 90s：正常协议间隙远短于此；超时多半是假死 run（SDK/TCP 挂死）。
// 调用方不得把超时直接折叠成「无会话」后另起一条漫长等待链——见 sendToTaskSessionBody 的中止逻辑。
const waitForRunToDrain = async (
  taskId: string,
  timeoutMs = 90_000,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (runningTasks.has(taskId)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
  return true;
};

/**
 * 假死 run：cancel → 短等 → 仍占表则 **instanceId CAS** 只清当初记下的 stuck runner
 *（保留 session 给后续带超时的 send 复用同一 agentSessions 实例）。
 *
 * ## Session 所有权协议（与 forceClearStaleRunnerState / yieldIfSuperseded 对照）
 * - 本函数**不是**当前 session 持有者的终结者：不关 session、不碰 agentSessions。
 * - 强删 runner 必须 CAS `stuck.instanceId`——await 期间后继可能已登记新 runner，
 *   裸 `runningTasks.delete` 会误删后继占位。
 * - 旧 consume 被 cancel 后走 yieldIfSuperseded：发现 runner 已非自己、但 session
 *   instance 仍在表 → **只 cancel run、禁止 close 共享 session**（否则 expectedSessionInstanceId
 *   仍匹配、把刚恢复成功的后继 send/consume 一起关掉）。
 * 铁律：session 关闭只能由当前持有者执行；完成信号只能由最终提交者发出。
 */
/** 输入条注入闸门等排空超时时的假死恢复入口（与 sendToTaskSessionBody 内部同款） */
export const abortStuckRunForSend = async (taskId: string): Promise<void> => {
  const stuck = runningTasks.get(taskId);
  if (!stuck) return;
  // 入场记下 stuck instance——后续 CAS 只删这一份，防误删后继
  const stuckInstanceId = stuck.instanceId;
  console.warn(
    `[task-runner] sendToTaskSession: task=${taskId} run 排空超时、中止假死 run（instance=${stuckInstanceId}）`,
  );
  try {
    stuck.cancel();
  } catch {
    /* noop */
  }
  const cleared = await waitForRunToDrain(taskId, 5_000);
  if (!cleared) {
    // instanceId CAS：只清当初 stuck 那条；后继已换号则不动
    const cur = runningTasks.get(taskId);
    if (cur?.instanceId === stuckInstanceId) {
      runningTasks.delete(taskId);
      forkPendingTasks.delete(taskId);
    }
  }
  await writeEventAndPublish(
    taskId,
    {
      kind: "info",
      text: "上一轮疑似假死、已中止并继续发送",
    },
    // 假死中止是系统恢复、无单一 op owner；lifecycle 空即可写
    () => getChatLifecycle(taskId) === null,
  ).catch(() => {});
};

const sendToTaskSession = async (
  task: Task,
  text: string,
  opts: {
    errorActionId?: string;
    creds?: SessionCreds;
    questionRun?: boolean;
    /** 性能埋点 runKind；默认 questionRun→question，否则 task-followup */
    runKind?: string;
    /** 调用方入场 opGen；缺省则本函数在进串行队列前同步取 */
    opGen?: number;
    /** 分节计时收集器（deliver 子阶段透出给 question-timing） */
    timing?: (entry: string) => void;
    /** 本轮由群里非属主触发且提示词开关开：send 前登记按轮次标记，系统工具硬拒（见 non-owner-turn-guard） */
    nonOwnerTurn?: boolean;
    /** 本轮由群里非属主触发但提示词开关关着（同权）：send 前登记「只拒电脑操作」的标记（scope=desktop） */
    groupNonOwnerOpenTurn?: boolean;
    /** 调用方已自己做过 guardTaskBranchForUserTurn（ask-reply 路由在 fulfillAskWait 之前就守过）：别再守一遍、免得 in-place 提醒附两次 */
    skipBranchGuard?: boolean;
  } = {},
): Promise<SendTaskSessionResult> => {
  // admission 在进 runWithTaskSendSerial 之前同步捕获——
  // 否则 排队期间 stop bump，出队后才取会拍到新值、冒充 stop 后新请求
  const opGen = opts.opGen ?? getTaskOpGeneration(task.id);
  // observer 与 opGen 同位置同步拍——排队期间同 gen claim 变 claimSeq，
  // 出队后 isTaskOpCurrent(entryOpHandle) 即 false，不得伪装成 B 的合法 observer
  const entryOpHandle = snapshotTaskOp(task.id);
  // V2 / 同步 check-and-chain——并发 send 与 one-shot/advance 启动受理串行化
  return runWithTaskSendSerial(task.id, () =>
    sendToTaskSessionBody(task, text, { ...opts, opGen, entryOpHandle }),
  );
};

const sendToTaskSessionBody = async (
  task: Task,
  text: string,
  opts: {
    errorActionId?: string;
    creds?: SessionCreds;
    questionRun?: boolean;
    runKind?: string;
    opGen?: number;
    /** 由导出入口在进串行队列前拍好，禁止出队后自取 */
    entryOpHandle: TaskOpHandle;
    /** 分节计时收集器（deliver 子阶段透出给 question-timing） */
    timing?: (entry: string) => void;
    nonOwnerTurn?: boolean;
    groupNonOwnerOpenTurn?: boolean;
    skipBranchGuard?: boolean;
  },
): Promise<SendTaskSessionResult> => {
  // 由 sendToTaskSession 入口传入（禁止出队后自取 opGen / observer）
  const opGen = opts.opGen!;
  const entryOpHandle = opts.entryOpHandle;
  // 非属主轮的按轮次标记（见 non-owner-turn-guard）：send 前登记、交给 consume 后由它收口；
  // 没走到 consume 的出口（send 失败 / stale / 让位）由本函数 finally 兜底清
  let nonOwnerToken: string | undefined;
  let nonOwnerHandedOff = false;
  beginTaskStarting(task.id);
  try {
    // 每处 stale 显式返 "stale"，不得折叠成 false/no_session
    if (isTaskOpStale(task.id, opGen)) return "stale";
    /** gen stale 或同 gen claim（claimSeq 变）都算失效 */
    const entryLost = (): boolean =>
      !isTaskOpCurrent(entryOpHandle) || isTaskOpStale(task.id, opGen);

    if (runningTasks.has(task.id)) {
      await writeOwnedEventAndPublish(
        task.id,
        () => !isTaskOpStale(task.id, opGen),
        { kind: "info", text: "上一轮尚未结束、正在等待…" },
      );
    }
    if (!(await waitForRunToDrain(task.id))) {
      // 结构性修复：超时后中止假死 run，再试一次短 drain；仍占表才放弃本 send
      await abortStuckRunForSend(task.id);
      if (!(await waitForRunToDrain(task.id, 2_000))) {
        console.warn(
          `[task-runner] sendToTaskSession: task=${task.id} 假死 run 中止后仍占位、拒绝并发 send`,
        );
        return "no_session";
      }
    }
    // drain 期间同 gen claim 也要让位（纯 gen 比对看不见）
    if (entryLost()) return "stale";
    // 上一轮已排空：属主自己的 send 起点无条件清掉可能残留的非属主标记（漏清 = 属主的 submit_work 被拒）
    if (!opts.nonOwnerTurn) clearNonOwnerTurn(task.id);
    if (!opts.nonOwnerTurn) beginComputerUserTurn(task.id);
    // 堆内存门：高压直接抛（冒到 UI，不建新 agent——no_session 分流会起新会话、反向加重内存）。
    // try/finally 会放行 starting 态，安全。调用方用 instanceof HeapPressureError 识别。
    try {
      assertHeapOk("本次发送");
    } catch (err) {
      if (err instanceof HeapPressureError) throw err;
      /* 探针失败不挡发送 */
    }
    // task 保命轮换：双条件（水位 + 堆过半）到了关旧链、走 no_session 分流
    // （唤醒新 agent 原地续同一 action / one-shot），artifact 照常接力。
    // 2026-09-24 加速度水位（同上，只认 sessionInputTokens）。
    let freshMeta: Task | null = null;
    try {
      freshMeta = await getTaskMeta(task.id);
      if (
        freshMeta &&
        (shouldRotateSession(rotationUsageOf(freshMeta)) ||
          isPerfRotationDue(rotationUsageOf(freshMeta)))
      ) {
        log.info(`task=${task.id} 会话累计 input 超水位、追问转新会话`);
        // 轮换频率取证（速度水位校准用）：记 rotation.log，终端 console 照打。
        appendTimingLog("rotation.log", [
          `${new Date().toISOString()} [rotation] task=${task.id} via=question-boundary mem=${shouldRotateSession(rotationUsageOf(freshMeta))} perf=${isPerfRotationDue(rotationUsageOf(freshMeta))} heap=${heapPressure().ratio.toFixed(2)} sessionInputTokens=${rotationUsageOf(freshMeta).sessionInputTokens ?? -1}`,
        ]);
        const old = agentSessions.get(task.id);
        if (old) {
          closeTaskSession(task.id, old.agentId, {
            expectedSessionInstanceId: old.instanceId,
          });
        }
        void setTaskSessionAgentId(task.id, undefined);
        await writeOwnedEventAndPublish(
          task.id,
          () => !isTaskOpStale(task.id, opGen),
          { kind: "info", text: SESSION_ROTATION_INFO_TEXT },
        );
        return "no_session";
      }
    } catch {
      /* 探针失败不挡发送 */
    }
    let session = agentSessions.get(task.id) ?? null;
    // 记下是否本轮 resume 刚登记——失主时必须按 instance 清掉，给 B 干净位子
    let resumedThisCall = false;
    // deliver 子阶段计时（question-timing 行透出 resume/agentSend 各自耗时）。
    // 传 thunk 而非已执行的 promise：参数求值时调用已跑到首个 await，
    // 直接传 promise 会少算同步前缀（ms 级，但对账要准）。
    const markTimed = async <T>(stage: string, thunk: () => Promise<T>): Promise<T> => {
      if (!opts.timing) return await thunk();
      const t = Date.now();
      try {
        return await thunk();
      } finally {
        opts.timing(`${stage}=${Date.now() - t}ms`);
      }
    };
    if (!session && opts.creds) {
      // creds 先接出来：thunk 闭包里 narrowing 会丢，直接读 opts.creds 过不了类型。
      const creds = opts.creds;
      session = await markTimed("resumeTaskSession", () =>
        resumeTaskSession(task, creds, {
          opHandle: entryOpHandle,
        }),
      );
      resumedThisCall = !!session;
    }
    if (!session) {
      // resume 因失主 / 终态返 null 时，resume 内部已 close agent。
      // 失主不得折叠成 no_session（调用方会误当「无会话」再 force-new）——对齐既有口径。
      if (entryLost()) return "stale";
      return "no_session";
    }
    if (entryLost()) {
      // 不能只 return "stale"——resume 刚写入的 session/bridge 会占住位子挡 B
      if (resumedThisCall) {
        closeTaskSession(task.id, session.agentId, {
          expectedSessionInstanceId: session.instanceId,
        });
      }
      return "stale";
    }
    // 存活会话：送之前确认仓库仍在任务分支（用户可能在 IDE 里切走了——见 guardTaskBranchForUserTurn）。
    // 本轮刚 resume 的会话不用再看：resumeTaskSession 里 ensureWorkspaceReady 刚硬校验过。
    // 非属主轮（群里别人的提问）不碰：它只答疑、不该顺手动属主的仓库；也不会走到改代码。
    // 放在登记非属主标记 / agent.send 之前——抛错 / 让位时没有任何需要回滚的状态，活会话原样留着。
    let branchNotice: string | undefined;
    if (!resumedThisCall && !opts.nonOwnerTurn && !opts.skipBranchGuard) {
      try {
        branchNotice = await guardTaskBranchForUserTurn(task, () => !entryLost());
      } catch (err) {
        if (err instanceof WorktreeLeaseLostError) return "stale";
        throw err;
      }
      if (entryLost()) return "stale";
    }
    const sendText = branchNotice ? `${text}\n\n${branchNotice}` : text;
    const agent = session.agent as AgentInstance;
    // 受理时记下 session instanceId——后续关会话 / restore 按号门控
    const mySessionInstanceId = session.instanceId;
    const isSendSessionOwner = (): boolean => {
      const s = agentSessions.get(task.id);
      return !!s && s.instanceId === mySessionInstanceId;
    };
    // 模型切换即时生效：比对会话当前生效模型与最新目标模型（含 fast / thinking 参数）。
    // Cursor SDK 原生支持 send(prompt, { model }) 热切换；非 Cursor 提供方不支持 send 换模型，
    // 必须关掉旧会话返回 no_session，让调用方用新模型重建。
    const wantedModel = resolveSessionModel(freshMeta ?? task) ?? opts.creds?.model;
    const modelChanged = Boolean(
      wantedModel?.id?.trim() &&
        (session.model
          ? !modelEquals(session.model, wantedModel)
          : Boolean(session.modelId && session.modelId !== wantedModel.id)),
    );
    let sendModelOverride: ModelSelection | undefined;
    if (modelChanged && wantedModel) {
      if (isCursorProvider(session.providerId)) {
        sendModelOverride = withoutHiddenModelSelection(wantedModel);
      } else {
        log.info(
          `task=${task.id} 非 Cursor 热会话模型已切（${session.modelId ?? session.model?.id ?? "?"}→${wantedModel.id}）、关旧会话转新会话`,
        );
        closeTaskSession(task.id, session.agentId, {
          expectedSessionInstanceId: mySessionInstanceId,
        });
        await setTaskSessionAgentId(task.id, undefined).catch(() => {
          /* noop */
        });
        return "no_session";
      }
    }
    /** 失效让位——cancel 刚受理的 run、只关自己 session、return stale */
    const yieldStale = async (run?: SessionRun): Promise<"stale"> => {
      if (run) {
        void run.cancel().catch(() => {
          /* noop */
        });
      }
      closeTaskSession(task.id, agent.agentId, {
        expectedSessionInstanceId: mySessionInstanceId,
      });
      if (opts.questionRun && shouldRestoreAfterQuestion(entryOpHandle)) {
        await restoreRunStatusAfterQuestion(task.id, isSendSessionOwner);
      }
      return "stale";
    };
    let run: SessionRun;
    // 非属主轮：必须在 agent.send **之前**登记（send 一返回 agent 就可能开始调工具）
    if (opts.nonOwnerTurn) nonOwnerToken = beginNonOwnerTurn(task.id);
    // 同权的群非属主轮：只拒电脑操作（系统工具照常放行）；收口复用同一个 token 通路（consume 的 finally / 本函数 finally）
    else if (opts.groupNonOwnerOpenTurn) nonOwnerToken = beginNonOwnerTurn(task.id, Date.now(), "desktop");
    try {
      const runKind =
        opts.runKind ?? (opts.questionRun ? "question" : "task-followup");
      const perfTracker = createRunPerfTracker({
        taskId: task.id,
        agentId: agent.agentId,
        runKind,
        promptBytes: Buffer.byteLength(sendText, "utf-8"),
      });
      run = await markTimed("agentSend", () =>
        withSdkDeadline(
          agent.send(sendText, {
            ...(sendModelOverride ? { model: sendModelOverride } : {}),
            onDelta: composeOnDelta(
              perfTracker.onDelta,
              // 续接 / 问一问 send 绑入场 opHandle
              createShellOutputDeltaPublisher(task.id, () =>
                isTaskOpCurrent(entryOpHandle),
              ),
              createSdkSummaryDeltaPublisher(task.id, () =>
                isTaskOpCurrent(entryOpHandle),
              ),
            ),
            onStep: perfTracker.onStep,
          }),
          SDK_SEND_TIMEOUT_MS,
          "agent.send",
        ),
      );
      if (sendModelOverride && wantedModel) {
        session.model = wantedModel;
        session.modelId = wantedModel.id;
      }
      perfTracker.attachRun(run);
    } catch (err) {
      // 续接 / 问一问 send 期间点停止会先 close 会话 → send 抛错；
      // 返 "stale" 而非 true——避免 route 当成已送达去写事件 / advance 降级 force-new
      const stopSignal =
        pendingStopRequests.has(task.id) ||
        getChatLifecycle(task.id) !== null ||
        entryLost();
      if (stopSignal) {
        // 同 gen claim 失主 → 纯让位（不走 applyPendingStop 共享写）
        if (!isTaskOpCurrent(entryOpHandle)) {
          return yieldStale();
        }
        if (opts.questionRun) {
          pendingStopRequests.delete(task.id);
          if (shouldRestoreAfterQuestion(entryOpHandle)) {
            await restoreRunStatusAfterQuestion(task.id, isSendSessionOwner);
          }
          const freshQ = await getTaskMeta(task.id);
          await failpoint("question.beforeDone");
          if (!isTaskOpCurrent(entryOpHandle)) return "stale";
          publish(task.id, { kind: "done", task: freshQ ?? task, ok: true });
          return "stale";
        }
        if (
          await applyPendingStopIfRequested(
            task,
            agent,
            undefined,
            opGen,
            opts.errorActionId,
            mySessionInstanceId,
            entryOpHandle,
          )
        ) {
          return "stale";
        }
      }
      // send 失败（会话失效 / SDK 异常）→ 关掉这个坏会话、调用方降级
      console.error(`[task-runner] sendToTaskSession: task=${task.id} send 失败`, err);
      closeTaskSession(task.id, session.agentId, {
        expectedSessionInstanceId: mySessionInstanceId,
      });
      return "send_failed";
    }
    // send resolve 后插桩再复查——同 gen claim 必须让位，永不重拍 snapshot
    await failpoint("send.afterSend");
    if (entryLost()) {
      // 同 gen claim：纯让位；stop（gen/lifecycle）：可走 pending 收尾
      if (!isTaskOpCurrent(entryOpHandle)) {
        return yieldStale(run);
      }
      if (opts.questionRun) {
        pendingStopRequests.delete(task.id);
        void run.cancel().catch(() => {
          /* noop */
        });
        if (shouldRestoreAfterQuestion(entryOpHandle)) {
          await restoreRunStatusAfterQuestion(task.id, isSendSessionOwner);
        }
        const freshQ = await getTaskMeta(task.id);
        await failpoint("question.beforeDone");
        if (!isTaskOpCurrent(entryOpHandle)) return "stale";
        publish(task.id, { kind: "done", task: freshQ ?? task, ok: true });
        return "stale";
      }
      if (
        await applyPendingStopIfRequested(
          task,
          agent,
          run,
          opGen,
          opts.errorActionId,
          mySessionInstanceId,
          entryOpHandle,
        )
      ) {
        return "stale";
      }
      void run.cancel().catch(() => {
        /* noop */
      });
      return "stale";
    }
    session.lastActiveAt = Date.now();
    // 续接 send（ask 答复 / 插话 / 唤醒）受理成功即把盘上 runStatus 刷成 running——
    // 否则 run 活跃期间盘上仍停 awaiting_user：侧栏标「待输入」、顶栏「推进」误亮
    //（点了会 claim 所有权掐掉在跑的 agent）。V12 重构删掉路由末尾兜底写后此处成空洞。
    // 写点在 consume 启动前、单线程顺序保证先于本 run 任何出口写（awaiting_user/idle/error）；
    // owner 门控 + 终态内拒（setTaskRunStatusIfRunOwner 自带），stop/接管后不盖写。
    // 已知极窄窗口（可接受）：agent 若在本写 commit 前就经 MCP notifier 落了 awaiting_user
    //（send resolve 后毫秒级调 ask_user/submit_work、现实几乎不可能），会被本写短暂盖回 running、
    // 由 consume 出口归位。
    // R14 Q7b-03：写 running 失败（EBUSY / EPERM / ENOSPC / 杀软）不能让「已受理」的 run 变孤儿——send 已把消息交给 agent、它正在后台跑，
    // 这里一抛就跳过下面的 consume：没人读流、runningTasks 没占位，用户看到「发送失败」而 agent 其实收到了（重发会二次 send）。
    // 盘上 runStatus 只是辅助显示（侧栏「运行中」），consume 的各出口会按真实结果归位，所以吞错、照常消费 run。
    try {
      const runningNow = await setTaskRunStatusIfRunOwner(
        task.id,
        "running",
        () => isTaskOpCurrent(entryOpHandle),
      );
      if (runningNow) publish(task.id, { kind: "task", task: runningNow });
    } catch (err) {
      console.warn(
        `[task-runner] sendToTaskSession: task=${task.id} send 已受理但写 running 失败（忽略、照常消费 run）`,
        err,
      );
    }
    // consume 直接用入场 entryOpHandle——禁止 send 后再 snapshotTaskOp
    // .catch 是兜底：consume 内部已 try/catch/finally 全包，万一仍有漏网也只记日志、不变 unhandledRejection（R14 Q7b-02）
    nonOwnerHandedOff = true;
    void consumeSessionRun(task, agent, run, {
      errorActionId: opts.errorActionId,
      questionRun: opts.questionRun,
      opHandle: entryOpHandle,
      nonOwnerTurnToken: nonOwnerToken,
    }).catch((err) => {
      console.error(
        `[task-runner] sendToTaskSession: task=${task.id} consume 异常退出`,
        err,
      );
    });
    return "sent";
  } finally {
    // 没交给 consume 的出口（send 抛错 / stale / 让位）：标记没人收口，这里清
    if (!nonOwnerHandedOff) endNonOwnerTurn(task.id, nonOwnerToken);
    endTaskStarting(task.id);
  }
};

// 注册给 task-fs 切换提供方时关闭内存旧会话（打破 task-fs ↔ task-runner 循环依赖）
registerCloseTaskSessionHandler(closeTaskSession);
