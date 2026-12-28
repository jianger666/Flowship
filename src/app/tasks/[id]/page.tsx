"use client";

/**
 * 任务详情页（V0.6 重写）
 *
 * V0.5 → V0.6 主要变更：
 *   - phase chain → action history（task 容器 + N 条 ActionRecord）
 *   - status（draft/running/awaiting_user/completed/failed）→ repoStatus + runStatus 双状态
 *   - mode（plan/chat）取消、所有任务统一容器
 *   - 删 chat-view / phase-progress / approve-phase-dialog（旧 phase 模型遗物）
 *   - 加 ActionTimeline、action 切换、推进 dialog 选 action 类型
 *
 * 布局（V0.7：ActionTimeline 从顶部条归位到 artifact 工作区顶部）：
 *   ┌──────────────────────────────────────────────────┐
 *   │ 顶部条：标题 + 状态徽章 + 推进 / ack 按钮         │
 *   │ ContextDocs + MCP chip                          │
 *   ├──────────────────────────┬───────────────────────┤
 *   │ ActionWorkbenchHeader     │ 右：EventStream      │
 *   │  (timeline+status+file)   │  全任务事件流        │
 *   │ 左：ArtifactPanel         │                      │
 *   │  当前 selected action     │                      │
 *   └──────────────────────────┴───────────────────────┘
 *
 */

import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { usePanelRef } from "react-resizable-panels";
import {
  ChevronLeft,
  ChevronsDown,
  ChevronsUp,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Zap,
} from "lucide-react";
import { toast } from "sonner";

import { BrowserPanel } from "@/components/browser/browser-panel";
import {
  prepareBrowserPaneEntry,
  resolveTaskLeftPaneMinSize,
} from "@/components/browser/browser-layout-memory";
import { createUserCloseIntent } from "@/components/browser/browser-auto-open";
import { registerBrowserPanelOpener } from "@/components/browser/browser-panel-bridge";
import { BrowserToggleButton } from "@/components/browser/browser-toggle-button";
import { LeftPaneSwitch, type LeftPaneTab } from "@/components/browser/left-pane-switch";
import { useBrowserAutoOpen } from "@/components/browser/use-browser-auto-open";
import { useBrowserAvailable } from "@/components/browser/use-browser-session";
import { MrInboxTaskBanner } from "@/components/mr-inbox/mr-inbox-task-banner";
import { ActionWorkbenchHeader } from "@/components/tasks/action-workbench-header";
import { AdvanceDialog } from "@/components/tasks/advance-dialog";
import { ArtifactPanel, type VerificationRunSummary } from "@/components/tasks/artifact-panel";
import { ChatView } from "@/components/tasks/chat-view";
import { ContextDocsPanel } from "@/components/tasks/context-docs-panel";
import { EditTaskDialog } from "@/components/tasks/edit-task-dialog";
import type { StreamActionsValue } from "@/components/tasks/event-stream/stream-actions";
import { TaskMcpPanel } from "@/components/tasks/task-mcp-panel";
import { TASK_SEEN_EVENT } from "@/components/tasks/task-list-item";
import { TaskChangesPanel } from "@/components/tasks/task-changes-panel";
import { TaskUtilityActions } from "@/components/tasks/task-utility-actions";
import { TalkQueueBanner } from "@/components/tasks/talk-queue-banner";
import { TaskTalkLeading } from "@/components/tasks/task-talk-leading";
import {
  buildComposerSessionValue,
  ComposerSessionProvider,
} from "@/components/composer-session";
import { ConversationPane } from "@/components/conversation-pane";
import type { TalkQueueItem } from "@/lib/talk-queue";
import type { ComposerApi } from "@/lib/composer-api";
import type { ConversationChannel } from "@/lib/conversation-channel";
import type { LiveStreamControls } from "@/lib/conversation-live";
import { stopConfirmDescription, stoppableQueuedCount } from "@/lib/stop-copy";
import { WorkspaceActions } from "@/components/tasks/workspace-actions";
import { TaskMrLinks } from "@/components/tasks/task-mr-links";
import { ArchivedNotice } from "@/components/tasks/archived-bar";
import { InterruptedActionBar } from "@/components/tasks/interrupted-action-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { EmptyHint } from "@/components/ui/empty-hint";
import { LoadingState } from "@/components/ui/loading-state";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Separator } from "@/components/ui/separator";
import { Tooltip } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { useTaskList } from "@/hooks/use-task-list";
import { useTaskWarmup } from "@/hooks/use-task-warmup";
import { useUiPerfReporter } from "@/hooks/use-ui-perf-reporter";
import { useConversationLive } from "@/hooks/use-conversation-live";
import { useReplyActions } from "@/hooks/use-reply-actions";
import { useStreamEventAppend } from "@/hooks/use-stream-event-append";
import { useStopControl } from "@/hooks/use-stop-control";
import { useTalkModel } from "@/hooks/use-talk-model";
import { useTaskChannel } from "@/hooks/use-task-channel";
import { planAdvanceBlock, planFixBugDeepLink } from "@/lib/advance-guard";
import { isKeepAliveWaitPending } from "@/lib/wait-display";
import { findPendingAskEvent } from "@/lib/ask-pending";
import { pendingAskIdOf } from "@/lib/ask-reveal";
import { useRevealOnNewAsk } from "@/hooks/use-reveal-on-new-ask";
import {
  latestActionId,
  resolveSelectedActionOnChange,
} from "@/lib/action-selection";
import { describeCorruptTask } from "@/lib/corrupt-task-display";
import {
  isTaskHeaderCompact,
  readTaskHeaderDetailsOpen,
  writeTaskHeaderDetailsOpen,
} from "@/lib/task-header-compact";
import {
  forgetTaskLeftTab,
  readTaskLeftTab,
  writeTaskLeftTab,
} from "@/lib/task-left-tab-memory";
import {
  applyTaskSplitRestore,
  collapsedPaneFromLayout,
  forgetTaskSplit,
  readTaskSplit,
  writeTaskSplit,
  type CollapsedPane,
} from "@/lib/task-split-memory";
import {
  deriveTaskHeaderRunBadge,
  taskStopButtonView,
} from "@/lib/task-header-status";
import {
  ARTIFACT_PANEL_MAX_PERCENT,
  EVENT_STREAM_MIN_PX,
  isArtifactCollapsedSize,
  isValidArtifactPanelSize,
  planSplitToggle,
  resolveArtifactDefaultPercent,
  SPLIT_TOGGLE_LABEL,
} from "@/lib/task-split-layout";
import { cn } from "@/lib/utils";

import { getSettings } from "@/lib/local-store";
import {
  BUILTIN_FIX_BUG_ACTION_ID,
  buildFixBugInstruction,
} from "@/lib/mr-inbox";
import { advanceErrorMessage, planAdvanceUi } from "@/lib/advance-submit";
import type { ResumeAdvanceInput } from "@/lib/resume-interrupted-action";
import {
  classifyTaskDetailResult,
  type LoadOutcome,
} from "@/lib/load-outcome";
import { setArtifactPaneCollapsed, setEventStreamPaneCollapsed } from "@/lib/pane-search";
import {
  createUserResizeIntent,
  isSeparatorTarget,
  shouldRecordResizePointerDown,
} from "@/lib/user-resize-intent";
import { prepareRunArgs } from "@/lib/run-args";
import { isLightweightDailyTask } from "@/lib/lightweight-task";
import {
  isTestingTask,
  isTestingRequirementTask,
  testingTaskMissingBranchRepoPaths,
} from "@/lib/testing-task";
import {
  fetchTask,
  applyRewoundResult,
  lastRewindNeedsResync,
  mergeTaskEvents,
  replaceTaskEventsWithSnapshot,
  reopenTask,
  setTaskUiLayout,
  stopTask,
  type ImagePayload,
  type RewoundResult,
} from "@/lib/task-store";
import {
  canCommitTaskSnapshot,
  commitTaskDeleted,
} from "@/lib/task-terminal";
import {
  REPO_STATUS_LABEL,
  REPO_STATUS_VARIANT,
  isStopButtonVisible,
} from "@/lib/task-display";
import {
  getEffectiveCwd,
  getRepoShortNames,
  getUniqueRepoDirNames,
  type ActionArtifactRef,
} from "@/lib/path-utils";
import { markTaskSeen, rememberLastChat, rememberLastWork } from "@/lib/view-memory";
import type {
  ActionRecord,
  ActionType,
  DevPushMode,
  ModelSelection,
  Task,
  TaskEvent,
} from "@/lib/types";

// 打开任务默认只加载最近这么多条事件（更早的上拉分页、v1.0.x 事件懒加载）
const EVENT_TAIL = 300;
// task 还没加载时喂给共享 hook 的稳定空值（别在 render 里现造数组 / 对象）
const NO_EVENTS: readonly TaskEvent[] = [];
const NO_REPO_PATHS: string[] = [];

const TaskDetailPage = () => {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const id = params.id;
  // 任务对象（V0.6 含 actions / mrs / repoStatus / runStatus 等）
  const [task, setTask] = useState<Task | null>(null);
  // 首次 fetchTask 完成、为 false 时显示加载占位
  const [loaded, setLoaded] = useState(false);
  // 首次加载失败的原因（网络错误 / 5xx / 503 等「不确定」的失败）：有值 = 画「加载失败 + 重试」，
  // 而不是「任务不存在」——只有 404 / 410（服务端确定没有）才画不存在，见 lib/load-outcome
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  // 用户当前在产物面板上看的 action（null = 没选、默认走 task.currentActionId）
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  // selectedActionId 属于哪个 task；切 task 时必须重置，避免不同 task 复用 act_1/act_2 造成误定位
  const selectedActionTaskIdRef = useRef<string | null>(null);
  // 推进按钮 loading 态
  const [starting, setStarting] = useState(false);
  // 事件流的命令式入口：逐帧变化的实时态（正文流式 / 思考 / shell 直播输出）都住在 SmoothEventStream 里，
  // **不放在页面里**——放这儿 AI 每吐一帧整个页面（含产物栏整篇 markdown）都跟着重渲（V11-07）。
  // 页面只握这个 ref、交给下面的 useConversationLive（帧 → 实时态的翻译在 lib/conversation-live，与 ChatView 共用）。
  const streamControlsRef = useRef<LiveStreamControls | null>(null);
  // 旁路（需求群受限答疑）run 在不在飞：不再进页面状态（第四轮 Q5-01）——它的过程事件整条被
  // isHiddenFromEventStream 藏起来（过程只在轮次卡的「查看过程」里），主流里没有旁路工具块要画；并进「运行中」只会让组尾冒出
  // 「处理中…」转圈。SSE 的 restricted_run 帧仍会发，只是页面不消费。
  // 「推进」dialog 开关——V0.6.0.1 末段砍掉 ActionTimeline retry 入口、所有推进都从顶部按钮进、不再有预填
  const [advanceDialogOpen, setAdvanceDialogOpen] = useState(false);
  // 收件箱「改bug」深链带来的指令 + 预选 custom action（打开 dialog 后消费掉）
  const [advancePrefill, setAdvancePrefill] = useState<{
    instruction?: string;
    customActionId?: string;
  } | null>(null);
  // 推进失败的完整原因（弹窗内展示、不截断）：失败不再关弹窗，用户在原地看原因、改了直接重试，
  // 指令 / 附图不丢。新一轮提交 / 弹窗关闭时清掉
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  // SSE 重连 epoch：任意「让 agent 又活起来」的路径 ++、useTaskWatch 重连
  const [watchEpoch, setWatchEpoch] = useState(0);
  // task 模式待送达队列（SSE talk_queue 帧维护整份快照；切任务清空，新任务 bootstrap 会补发）
  const [talkQueue, setTalkQueue] = useState<TalkQueueItem[]>([]);
  // V0.6.6「编辑任务」dialog 开关（改角色 / 标题 / 飞书链接 / 模型 / 工作分支）
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  // 全局 confirm hook（终结任务 / 停止二次确认用）
  const { confirm } = useDialog();
  // 侧栏全局任务列表：把当前任务关键状态同步进去（侧栏运行态实时 + 触发条件轮询）
  // corrupt：meta.json 损坏的任务清单——损坏任务的详情接口回 503，页面「加载失败」分支靠它认出并说人话（F3-02 尾巴）
  const { upsertTask, corrupt } = useTaskList();

  // 当前路由 id 的 ref——快切时 in-flight refresh / 旧 SSE 回调仍持旧闭包，
  // 必须用 ref 比对「响应是否仍属当前页」，不能只靠 absorbTask 的 useCallback(id)
  const routeIdRef = useRef(id);
  routeIdRef.current = id;
  // onDone 判断过期快照用：setState 里读不到最新 task
  const taskRef = useRef<Task | null>(null);
  taskRef.current = task;
  // absorbTask（deps 为空）要调后面才声明的 resyncEvents：经 ref 转一道，且 resyncEvents 随 id 变也不会拿到旧闭包
  const resyncEventsRef = useRef<(() => Promise<void>) | null>(null);
  // 最近一次因「本地没见过的回退」触发重拉的标识（task id + lastRewind.ts），同一次回退只重拉一次
  const rewindResyncKeyRef = useRef<string | null>(null);

  // 统一 terminal sink——SSE task_deleted / watch 410 / 已 hydrate 的 404
  // 只调 commitTaskDeleted（503 unavailable 不进此 sink）
  // （列表 epoch / sticky 由 coordinator 通知；本页清 state；chat pending 由 ChatView 先清）
  const handleTaskDeleted = useCallback((deletedId: string) => {
    commitTaskDeleted(deletedId);
    // 任务没了，它的左栏标签记忆一并忘掉（不是当前页的任务删除也要清）
    forgetTaskLeftTab(deletedId);
    forgetTaskSplit(deletedId);
    if (deletedId !== routeIdRef.current) return;
    streamControlsRef.current?.clearAll();
    setTask(null);
    toast.message("任务已被删除");
  }, []);

  // 侧栏 A→B 快切：立刻清本地态，避免短暂显示 A 的内容盖在 B 的 URL 上
  useEffect(() => {
    setTask(null);
    setLoaded(false);
    setLoadFailure(null);
    // 实时态（流式 / 思考 / shell 直播）、run latch、存储降级红条的切任务重置在 useConversationLive 里（taskId 变化时）
    setSelectedActionId(null);
    setTalkQueue([]);
    // 折叠态属于上一个任务的 Group（key=task.id、切任务会重挂）；新 Group 总是展开着挂
    setArtifactCollapsed(false);
    setEventStreamCollapsed(false);
    // 左栏标签同理：浏览器标签属于上一个任务的会话，先回到「产物」（仅复位 state、不写记忆）；
    // 新任务上次停在浏览器的话，等分栏挂好后由下面的「恢复上次标签」effect 切过去
    // （marker 同时清掉：A → B 还没加载完又切回 A 时，A 也要恢复）
    setLeftTab("artifact");
    restoredLeftTabFor.current = null;
    // 分栏收起态的恢复标记同理：新任务的 Group 重挂后要再按它自己的记忆恢复一次（复位只动 state，不写记忆）
    restoredSplitFor.current = null;
  }, [id]);

  // v1.0.x 事件懒加载：所有「服务端 task 快照 → 本地 state」都走 absorbTask、
  // events 按 id 并集（本地可能已上拉加载了更早分页、直接 setTask(next) 会把历史冲掉）
  // 审查发现快切竞态：丢弃 payload.id !== 当前路由 id 的迟到数据（守卫在组件层，
  // mergeTaskEvents 在 prev.id!==next.id 时 return next，不能靠它挡串任务）
  // sticky deleted → 丢弃迟到 detail / chat mutation 200，禁止复活
  const absorbTask = useCallback((next: Task | null) => {
    if (!next) {
      setTask(null);
      return;
    }
    if (!canCommitTaskSnapshot(next.id)) return;
    if (next.id !== routeIdRef.current) return;
    // 带着一次本地没见过的回退、而本地没有它的标记事件（标记被挤出了断线重连的 bootstrap 窗口）：
    // 本地事件窗口不可信，完整重新拉取并整体替换（D9-04）。必须用合并**前**的本地态判定——
    // 合并会把 lastRewind 推进到 next 的；resyncKey 再兜一层：同一次回退只重拉一次（含重拉失败后的后续帧）
    const cur = taskRef.current;
    const lr = next.lastRewind;
    if (cur && lr && lastRewindNeedsResync(cur, next)) {
      const key = `${next.id}:${lr.ts}`;
      if (rewindResyncKeyRef.current !== key) {
        rewindResyncKeyRef.current = key;
        void resyncEventsRef.current?.();
      }
    }
    setTask((prev) => mergeTaskEvents(prev, next));
  }, []);

  // v1.0.x：上拉分页拉到的更早事件、插到本地事件列表头部（按 id 去重）
  const handlePrependEvents = useCallback((older: TaskEvent[]) => {
    if (older.length === 0) return;
    setTask((prev) => {
      if (!prev) return prev;
      const known = new Set(prev.events.map((e) => e.id));
      const fresh = older.filter((e) => !known.has(e.id));
      if (fresh.length === 0) return prev;
      return { ...prev, events: [...fresh, ...prev.events] };
    });
  }, []);

  // ---- 拉一次任务详情（只带最近 EVENT_TAIL 条、更早的上拉分页）----
  const refresh = useCallback(async () => {
    if (!id) return;
    const requestedId = id;
    // 先把结果归类（ok / notFound / error）再决定画什么——
    // 以前 catch 一律 toast 后落到 task=null，页面画「任务不存在或已删除」：
    // 503 / 断网时对用户说谎（任务其实还在），且没有重试
    let fetched: Task | null = null;
    let outcome: LoadOutcome;
    try {
      fetched = await fetchTask(requestedId, { tail: EVENT_TAIL, anchored: true });
      outcome = classifyTaskDetailResult({ task: fetched });
    } catch (err) {
      outcome = classifyTaskDetailResult({ error: err });
    }
    // 快切后迟到响应：不 absorb、也不把 loaded 置 true（留给当前 id 自己的 refresh）
    if (routeIdRef.current !== requestedId) return;
    if (outcome.kind === "ok") {
      absorbTask(fetched);
      setLoadFailure(null);
    } else if (outcome.kind === "notFound") {
      // 404 / 410：服务端确定没有 / 已删除
      absorbTask(null);
      setLoadFailure(null);
    } else if (taskRef.current?.id === requestedId) {
      // 页面已有内容（只是这次刷新失败）：保留现有内容、toast 提示即可，别拿失败态盖掉能用的页面
      toast.error(`加载任务失败：${outcome.message}`);
    } else {
      // 首次加载就失败、没有内容可画：失败态 + 重试（不 toast——页面本身已说明原因）
      setLoadFailure(outcome.message);
    }
    setLoaded(true);
  }, [id, absorbTask]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 回退后本地事件窗口对不齐（见 rewind-marker.ts）：完整重新拉取一次并「整体替换」本地事件
  // （不能走 absorbTask——merge 只增不换，快照里没有回退标记时删不掉本地的过期后半段）
  const resyncEvents = useCallback(async () => {
    if (!id) return;
    const requestedId = id;
    try {
      const t = await fetchTask(requestedId, { tail: EVENT_TAIL, anchored: true });
      if (!t || routeIdRef.current !== requestedId) return;
      if (!canCommitTaskSnapshot(t.id)) return;
      setTask((prev) =>
        prev && prev.id === t.id ? replaceTaskEventsWithSnapshot(prev, t) : prev,
      );
    } catch (err) {
      if (routeIdRef.current !== requestedId) return;
      toast.error(`刷新任务失败：${(err as Error).message}`);
    }
  }, [id]);
  resyncEventsRef.current = resyncEvents;

  // 把当前任务的关键状态同步进侧栏全局列表（任务 + 对话模式都经过这里）：
  //  1) 你正在看的这个任务、侧栏的转圈 / 等你回复点实时准（不等轮询）
  //  2) 让 useTaskList「知道」有任务在跑 → 触发它的条件轮询去刷后台其它任务
  // 仅依赖影响侧栏展示 / 轮询触发的关键字段、不随 events 高频 setState 全列表重渲染
  // 对话换工作目录（ChatWorkdirPicker）= 侧栏要换仓组；不进依赖的话行会一直待在旧组（常是
  // 最底下的 Home）、直到下次整表刷新才挪走
  const repoPathsKey = task?.repoPaths?.join("\n");
  useEffect(() => {
    // deleted terminal 后不得把侧栏回灌
    if (task && canCommitTaskSnapshot(task.id)) upsertTask(task);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    task?.id,
    task?.runStatus,
    task?.repoStatus,
    task?.currentActionId,
    task?.title,
    task?.pinned,
    task?.actions.length,
    repoPathsKey,
  ]);

  // 记住「最后浏览的对话 / 工作台任务」（v1.1.x）：胶囊切回对应模式时优先落它
  // 对话 → /chats 落最后对话；工作台 → 胶囊落最后任务、而不是每次都回甘特
  useEffect(() => {
    if (!task?.id) return;
    if (task.mode === "chat") rememberLastChat(task.id);
    else rememberLastWork(task.id);
  }, [task?.id, task?.mode]);

  // 已读上报（v1.1.x「待确认」已读即清）：正在看这个任务 = 交卷动静都算已读、
  // 侧栏「待确认」标记 / 琥珀点随之熄灭（依赖 updatedAt：页内新交卷也即时算已读）
  useEffect(() => {
    if (!task?.id) return;
    markTaskSeen(task.id);
    // 同页侧栏靠此事件重读 localStorage（storage 事件不会在本 tab 触发）
    window.dispatchEvent(new Event(TASK_SEEN_EVENT));
  }, [task?.id, task?.updatedAt]);

  // 收件箱「改bug」主路径深链（命中开发中任务 / 新建引流都走这里）：
  // ?advance=fix-bug&bugTitle=&bugUrl=&storyName= → 打开推进 dialog、预填 bug 指令 + 预选「改bug」action；
  // 随后清掉 query 防刷新重复弹。用户在弹窗里确认 / 调模型后自己启动。
  // 一次性消费标记：router.replace 清参完成前 effect 可能因 task / searchParams 变化重跑，
  // 不加标记会重开用户刚关掉的弹窗、冲掉草稿（token 含 id，切 task 自动失效）
  const fixBugDeepLinkConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!id) return;
    if (searchParams.get("advance") !== "fix-bug") {
      // 清参落地后复位：同一 bug 之后再次深链（相同 query）仍能触发
      fixBugDeepLinkConsumedRef.current = null;
      return;
    }
    const token = `${id}|${searchParams.toString()}`;
    if (fixBugDeepLinkConsumedRef.current === token) return;
    // task 未加载完先等（不消费、下轮重试）
    if (!task) return;
    fixBugDeepLinkConsumedRef.current = token;
    // 与「推进」按钮的 canAdvance 同一份判定（planFixBugDeepLink → planAdvanceBlock）：
    // chat 模式 / running / 终态 / 等提问答案不开弹窗（深链不能绕过叠跑推进、也不能绕开未答的 ask）；
    // 唯一例外：「答完保持连接」正挂着等用户说话时不算「在跑」（见 canAdvance 的注释）
    const deepLink = planFixBugDeepLink(task, !!findPendingAskEvent(task.events), {
      keepAliveIdle: isKeepAliveWaitPending(task.events),
    });
    if (deepLink.kind === "open") {
      const bugTitle = searchParams.get("bugTitle") ?? "";
      const bugUrl = searchParams.get("bugUrl") ?? "";
      const storyName = searchParams.get("storyName") ?? undefined;
      setAdvancePrefill({
        instruction: buildFixBugInstruction({ bugTitle, bugUrl, storyName }),
        // 预选出厂「改bug」；弹窗内若列表没有该 id（被删）会忽略、只留指令
        customActionId: BUILTIN_FIX_BUG_ACTION_ID,
      });
      setAdvanceDialogOpen(true);
    } else if (deepLink.kind === "blocked") {
      if (deepLink.block.level === "error") toast.error(deepLink.block.message);
      else toast.info(deepLink.block.message);
    }
    // 不可推进也清 query：避免 URL 残留 ?advance=fix-bug 之后误触发
    router.replace(`/tasks/${id}`, { scroll: false });
  }, [task, id, searchParams, router]);

  // 选中态怎么跟 action 列表（判定在 lib/action-selection 的 resolveSelectedActionOnChange，有单测）：
  //  - 当前没选 / 选的 action 已被 GC：回到 currentActionId；
  //  - wasLatest（V18-03）：用户原本就选着「上一次的最新条」、现在出现了更新的 action
  //    （飞书群里推进 / 另一个窗口推进——本页推进弹窗走 handleAdvance 自己直接选新的）→ 跟到新的最新条，
  //    不然右栏事件流在输出 build、左栏产物区还停在方案；
  //  - 用户手动选了更早的 action：不动，不抢他正在看的东西。
  // prevLatestActionIdRef 记着上一次 effect 跑完时的最新条 id，用来判断「用户当时选的是不是最新」
  const prevLatestActionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!task) return;
    const latestId = latestActionId(task.actions);
    if (selectedActionTaskIdRef.current !== task.id) {
      // 切到新 task：默认选中最后一个（最近）action、直接看最新产物——
      // 不用 currentActionId（idle 时它可能为空 / 指向较早的步）
      selectedActionTaskIdRef.current = task.id;
      prevLatestActionIdRef.current = latestId;
      setSelectedActionId(latestId ?? task.currentActionId ?? null);
      return;
    }
    const next = resolveSelectedActionOnChange({
      selectedActionId,
      actions: task.actions,
      currentActionId: task.currentActionId,
      prevLatestId: prevLatestActionIdRef.current,
    });
    prevLatestActionIdRef.current = latestId;
    if (next !== undefined) setSelectedActionId(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id, task?.currentActionId, task?.actions.length]);

  // v1.9.28：进入页面 / 窗口回到前台 / 聚焦输入框时后台预热（探活缓存 + 会话存储预读），
  // 让首条消息少等一轮冷启动。页面级只挂这一处（chat / task 两种模式都渲染本页）
  useTaskWarmup(task?.id);
  // v1.9.28：前端流畅度观测（长任务 / 慢交互 / 回前台追赶 / 页面规模）→ ui-perf.jsonl，
  // 只在有信号时上报、没信号时低频抽样；任何失败都静默、不影响页面
  useUiPerfReporter(task?.id);

  // 事件追加（SSE 落盘事件 → 本地 events）：chat / task 两种会话形态共用这**一份**（规则与来历见 useStreamEventAppend）。
  // 原先 task 路径（SSE onEvent）与 chat 路径（传给 ChatView 的 onEventAppend）各内联了一份，改一处漏一处。
  const appendStreamEvent = useStreamEventAppend({ taskRef, setTask, resyncEvents });

  // ---- 自动 watch SSE ----
  // 帧 → 状态的翻译（正文流式 / 思考 / shell 直播 / done / 重连快照 / 存储降级 / 后台子代理 / toast）
  // 与 ChatView 共用同一份，见 lib/conversation-live；这里只给 sink（落到本页 task state 的出口）
  // 和「task 独有的帧」（action_update / talk_queue）。
  // 主 run 进行中 latch（live.runActive）：runStatus 一进入 running 就锁上，只在 done 帧（或重连时服务端快照校准）才松。
  // 服务端已经让「交卷后收尾旁白还在跑」期间 runStatus 保持 running（task-runner 的 runActionPostCheck 里
  // wrapUpStillGoing：交卷当下 action 变 awaiting_ack，runStatus 等旁白 consume 结束才补成 awaiting_user），
  // 所以正常路径下 runStatus 自己就跨得过这段流式窗口；这个 latch 留作兜底（漏帧 / 旧快照先到），
  // 让输入条 / 事件流的「运行中」不至于在流式尾巴里提前熄灭。
  // V0.6.0.1：chat 模式 task 走 ChatView 内部自己的 useConversationLive（避免父子两份订阅重复 setTask）、这里只在 task 模式下订阅
  const live = useConversationLive({
    kind: "task",
    taskId: task?.id,
    runStatus: task?.runStatus,
    enabled: !!task && task.mode !== "chat",
    reconnectKey: watchEpoch,
    controlsRef: streamControlsRef,
    sink: {
      absorbTask,
      appendEvent: appendStreamEvent,
      deleted: handleTaskDeleted,
      currentUpdatedAt: () => taskRef.current?.updatedAt,
    },
    extra: {
      onActionUpdate: (action) => {
        // 单独 action 更新事件（status 变 / artifact 重写）→ 合并进 task.actions
        setTask((prev) => {
          if (!prev) return prev;
          const idx = prev.actions.findIndex((a) => a.id === action.id);
          if (idx < 0) {
            return { ...prev, actions: [...prev.actions, action] };
          }
          const next = [...prev.actions];
          next[idx] = action;
          return { ...prev, actions: next };
        });
      },
      onTalkQueue: setTalkQueue,
    },
  });

  // ---- 派生状态 ----
  // 下面 selectedAction 只依赖 task.actions、不依赖整个 task：
  // 事件追加会让 task 换引用、但 actions 引用不变——依赖整个 task 的话，AI 每吐一条事件都重算一遍，
  // 还会给 ArtifactPanel 递新 props（V11-07）。⚠️ 别把 liveToolOutputs 之类逐帧变的对象喂进这些 memo
  // （HANDOFF「别进 activeStatus memo」：它们会扫全量 events）
  const taskActions = task?.actions;
  // 「答完保持连接」挂着等用户说话（runStatus 仍是 running，但本轮只卡在 wait 上）。
  // 按 events 引用缓存：不缓存的话每条 SSE 事件（流式吐字）都要全量扫一遍事件流。
  // 放在这里（第一个 hook 区）而不是用到的 1100 行附近——那边在 early return 之后，不能调 hook
  const taskEvents = task?.events;
  const keepAliveIdle = useMemo(
    () => (taskEvents ? isKeepAliveWaitPending(taskEvents) : false),
    [taskEvents],
  );
  const selectedAction = useMemo<ActionRecord | null>(() => {
    if (!taskActions || !selectedActionId) return null;
    return taskActions.find((a) => a.id === selectedActionId) ?? null;
  }, [taskActions, selectedActionId]);

  const currentAction = useMemo<ActionRecord | null>(() => {
    if (!task || !task.currentActionId) return null;
    return task.actions.find((a) => a.id === task.currentActionId) ?? null;
  }, [task]);

  // 传给 ArtifactPanel 的回调 / 数组必须身份稳定：它们进了产物 markdown components 的 useMemo 依赖，
  // 任何一项每次渲染换引用 = Streamdown 整篇重渲（V11-07）。
  // 点产物里的「#n 类型」引用跳 action：经 taskRef 读最新 actions，回调自己不依赖 task。
  const handleArtifactRefClick = useCallback((ref: ActionArtifactRef) => {
    // 找最近匹配 (n, type) 的 action、切过去
    const target = taskRef.current?.actions.find(
      (a) => a.n === ref.n && a.type === ref.type,
    );
    if (target) setSelectedActionId(target.id);
  }, []);

  // 多仓 task：仓短名清单给路径前缀校验用（agent 漏写仓名前缀的路径不渲染链接、点了必 404）；单仓 = undefined 不校验。
  // V0.10 隔离 task：cwd 是 worktrees/<taskId>、原仓库路径不在其下、短名 = worktree 子目录名
  // （getUniqueRepoDirNames、跟 server 同源）。依赖用仓路径 key（字符串）而不是 repoPaths 数组——
  // 服务端每帧 task 快照都会给一个新数组，数组身份不稳。
  const isolateWorktree = !!task?.isolateWorktree;
  const selectedActionCwd = selectedAction?.cwd;
  const artifactRepoShortNames = useMemo(() => {
    const paths = repoPathsKey ? repoPathsKey.split("\n") : [];
    if (paths.length <= 1) return undefined;
    return isolateWorktree
      ? getUniqueRepoDirNames(paths)
      : getRepoShortNames(paths, selectedActionCwd ?? getEffectiveCwd(paths));
  }, [repoPathsKey, isolateWorktree, selectedActionCwd]);

  // #07d / R02：从当前选中 action 的真实工具调用里提取验证命令摘要
  // - 仅扫描 shell 类工具调用，优先解析 ev.meta.args 中的 command/cmd（截断 JSON 时回退安全正则）
  // - 仅匹配真实执行命令，排除 cat/sed/grep/head 等只读查看（避免 cat eslint.config.js 点亮 lint）
  // - 同一检查名跨仓/多次执行不再后覆盖前：累加 pass/fail/ran，任一失败始终标红
  const verificationRunsRaw = useMemo<VerificationRunSummary[]>(() => {
    if (!selectedAction || !taskEvents) return [];
    const found: VerificationRunSummary[] = [];
    const indexByLabel = new Map<string, number>();
    const labelsByCallId = new Map<string, string[]>();
    const SHELL_TOOL_NAME_RE =
      /^(?:shell|bash|sh|zsh|terminal|exec|cmd|run_command|execute_command|exec_command|run_shell_command|run_terminal_cmd)$/i;
    const READONLY_PREFIX_RE =
      /^(?:cat|head|tail|less|more|sed|awk|grep|rg|ag|find|ls|ll|stat|wc|echo|printf|open|code|cursor|git\s+(?:diff|show|status|log|branch))\b/i;
    const patterns: Array<{ re: RegExp; label: string }> = [
      {
        re: /(?:^|[;&|]\s*)(?:(?:pnpm|npm|yarn|bun|npx)\s+(?:run\s+|exec\s+)?(?:typecheck|tsc)\b|tsc\b)/i,
        label: "typecheck",
      },
      {
        re: /(?:^|[;&|]\s*)(?:(?:pnpm|npm|yarn|bun|npx)\s+(?:run\s+|exec\s+)?(?:lint|eslint)\b|eslint\b)/i,
        label: "lint",
      },
      {
        re: /(?:^|[;&|]\s*)(?:(?:pnpm|npm|yarn|bun|npx|uv\s+run|poetry\s+run|python3?\s+-m)\s+(?:run\s+|exec\s+)?(?:vitest|jest|pytest|test)\b|(?:vitest|jest|pytest)\b)/i,
        label: "test",
      },
      {
        re: /(?:^|[;&|]\s*)(?:(?:pnpm|npm|yarn|bun|npx)\s+(?:run\s+|exec\s+)?(?:build|next\s+build)\b)/i,
        label: "build",
      },
    ];
    const isShellToolEvent = (ev: (typeof taskEvents)[number]): boolean => {
      const name = typeof ev.meta?.name === "string" ? ev.meta.name.trim() : "";
      const inner =
        typeof ev.meta?.innerToolName === "string" ? ev.meta.innerToolName.trim() : "";
      if (name || inner) {
        return SHELL_TOOL_NAME_RE.test(name) || SHELL_TOOL_NAME_RE.test(inner);
      }
      const callHeader = (ev.text ?? "").match(/^调用\s+([^\s:：]+)/);
      if (callHeader) {
        return SHELL_TOOL_NAME_RE.test(callHeader[1]!);
      }
      return true;
    };
    const extractCommandFromArgsStr = (raw: string): string | null => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          for (const key of ["command", "cmd", "script"] as const) {
            if (typeof parsed[key] === "string" && parsed[key].trim()) {
              return parsed[key];
            }
          }
        }
      } catch {
        // args 可能被 truncate 截断，回退提取 JSON 字符串里的 command/cmd 字段
        const m = trimmed.match(/"(?:command|cmd|script)"\s*:\s*"((?:\\.|[^"\\])*)/);
        if (m?.[1]) {
          return m[1]
            .replace(/\\n/g, "\n")
            .replace(/\\r/g, "\r")
            .replace(/\\t/g, "\t")
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, "\\");
        }
      }
      return null;
    };
    const extractShellCommand = (ev: (typeof taskEvents)[number]): string => {
      const metaArgs = ev.meta?.args;
      if (typeof metaArgs === "string" && metaArgs.trim()) {
        const fromArgs = extractCommandFromArgsStr(metaArgs);
        if (fromArgs) return fromArgs;
      } else if (metaArgs && typeof metaArgs === "object") {
        const rec = metaArgs as Record<string, unknown>;
        for (const key of ["command", "cmd", "script"] as const) {
          if (typeof rec[key] === "string" && rec[key].trim()) {
            return rec[key];
          }
        }
      }
      const text = ev.text ?? "";
      const callBody = text.match(/^调用\s+[^\s:：]+[:：]\s*([\s\S]+)$/);
      if (callBody?.[1]) {
        const fromTextArgs = extractCommandFromArgsStr(callBody[1]);
        if (fromTextArgs) return fromTextArgs;
        return callBody[1].trimStart().startsWith("{") ? "" : callBody[1];
      }
      return text;
    };
    const matchCommandLabels = (rawText: string): string[] => {
      if (!rawText.trim()) return [];
      // 按常见 shell 分隔符拆成子命令段，每段先跳过只读查看命令，再检测真实验证命令
      const segments = rawText
        .split(/(?:&&|\|\||;|\n)/)
        .map((s) => s.replace(/^\s*(?:cd\s+\S+\s+)?(?:[A-Z_][A-Z0-9_]*=\S+\s+)*/i, "").trim())
        .filter(Boolean);
      const matched = new Set<string>();
      for (const seg of segments) {
        if (READONLY_PREFIX_RE.test(seg)) continue;
        for (const p of patterns) {
          if (p.re.test(seg)) matched.add(p.label);
        }
      }
      return Array.from(matched);
    };
    const recordOutcome = (label: string, status: VerificationRunSummary["status"]) => {
      let existingIdx = indexByLabel.get(label);
      if (existingIdx === undefined) {
        existingIdx = found.length;
        indexByLabel.set(label, existingIdx);
        found.push({ label, status, passCount: 0, failCount: 0, ranCount: 0 });
      }
      const entry = found[existingIdx]!;
      if (status === "pass") entry.passCount += 1;
      else if (status === "fail") entry.failCount += 1;
      else entry.ranCount += 1;
      // 任一失败永远保留 fail 状态，不被其他仓的 pass 覆盖
      entry.status =
        entry.failCount > 0 ? "fail" : entry.passCount > 0 ? "pass" : "ran";
    };
    const classifyResult = (ev: (typeof taskEvents)[number]): VerificationRunSummary["status"] => {
      const meta = ev.meta ?? {};
      if (typeof meta.exitCode === "number") {
        return meta.exitCode === 0 ? "pass" : "fail";
      }
      if (meta.status === "error" || meta.isError === true) return "fail";
      const rawOutput =
        typeof meta.output === "string"
          ? `${ev.text ?? ""}\n${meta.output}`
          : (ev.text ?? "");
      // 剔除「0 errors / 0 failed / 0 failures」再判失败，避免 eslint 通过输出或含 error 的单测文件名误报失败
      const normalized = rawOutput.replace(/\b0\s+(errors?|failed|failures?)\b/gi, "");
      const hasFail =
        /exit code [1-9]\d*|ERR_|\bFAIL\b|\b[1-9]\d*\s+(errors?|failed|failures?)\b|error\s+TS\d+|Command failed/i.test(
          normalized,
        );
      if (hasFail) return "fail";
      const hasPass =
        meta.status === "success" ||
        /\b0\s+errors?\b|\bpassed\b|succeeded|✓/i.test(rawOutput);
      return hasPass ? "pass" : "ran";
    };

    const resolvedCallIds = new Set<string>();
    const unlinkedCallLabels: string[][] = [];
    // 第一遍先收集每个 shell tool_call 对应的验证标签
    for (const ev of taskEvents) {
      if (ev.actionId !== selectedAction.id) continue;
      if (ev.kind !== "tool_call") continue;
      if (!isShellToolEvent(ev)) continue;
      const callId = typeof ev.meta?.callId === "string" ? ev.meta.callId : "";
      const matched = matchCommandLabels(extractShellCommand(ev));
      if (matched.length === 0) continue;
      if (callId) labelsByCallId.set(callId, matched);
      else unlinkedCallLabels.push(matched);
    }
    // 第二遍按 tool_result 统计明确结果；无 result / 无 callId 的 tool_call 补记为 ran
    for (const ev of taskEvents) {
      if (ev.actionId !== selectedAction.id) continue;
      if (ev.kind !== "tool_result") continue;
      const callId = typeof ev.meta?.callId === "string" ? ev.meta.callId : "";
      const paired = callId ? labelsByCallId.get(callId) : undefined;
      let labels: string[] = [];
      if (paired && paired.length > 0) {
        labels = paired;
      } else if (isShellToolEvent(ev)) {
        labels = matchCommandLabels(extractShellCommand(ev));
      }
      if (labels.length === 0) continue;
      if (callId) resolvedCallIds.add(callId);
      const status = classifyResult(ev);
      for (const label of labels) recordOutcome(label, status);
    }
    for (const [callId, labels] of labelsByCallId.entries()) {
      if (resolvedCallIds.has(callId)) continue;
      for (const label of labels) recordOutcome(label, "ran");
    }
    for (const labels of unlinkedCallLabels) {
      for (const label of labels) recordOutcome(label, "ran");
    }
    return found;
  }, [selectedAction, taskEvents]);
  const verificationKey = verificationRunsRaw
    .map((r) => `${r.label}:${r.status}:${r.passCount}:${r.failCount}:${r.ranCount}`)
    .join("|");
  const verificationRuns = useMemo(
    () => verificationRunsRaw,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [verificationKey],
  );

  // ack 按钮可用态：current action 处于 awaiting_ack 且 runStatus = awaiting_user
  // （hooks 必须在早返回前、所以在这里 useMemo 算、下方渲染区直接用）
  const canAck = useMemo(
    () =>
      !!task &&
      !!currentAction &&
      currentAction.status === "awaiting_ack" &&
      task.runStatus === "awaiting_user",
    [task, currentAction],
  );

  // V0.5.10：Resizable 分栏初始 size；窄栏策略（第二轮 review V13-01/03/04/05）：
  // 默认 1280 窗口里事件流栏按 30% 只有 ~307px，所以 ① 事件流栏用像素下限 ② 默认取 max(30%, 380px)
  // ③ 产物栏可一键折叠。规则全在 lib/task-split-layout（有单测）。
  // defaultSize 写不了 CSS max()：由主区容器的 ref 回调在挂载时量一次宽度（提交阶段、绘制前），
  // 量到之前不挂 Group，免得先按旧默认 70/30 挂一遍再换。窗口之后再缩放由 Panel 的 px 下限兜住，不用 observer。
  const [mainWidth, setMainWidth] = useState<number | null>(null);
  // 同时留下元素本身：切到浏览器标签时要按「此刻」的分栏组宽度换算栏宽（mainWidth 只在挂载时量一次，窗口缩放后是旧值）
  const mainElRef = useRef<HTMLDivElement | null>(null);
  const mainWidthRef = useCallback((el: HTMLDivElement | null) => {
    if (el) setMainWidth(el.clientWidth);
    mainElRef.current = el;
  }, []);
  const artifactDefaultPercent = resolveArtifactDefaultPercent({
    persisted: task?.uiLayout?.artifactPanelSize,
    containerWidth: mainWidth,
  });
  // 产物栏折叠：Panel 命令式句柄 + 折叠态（由 Panel 的 onResize 回写，拖到最小宽度以下自动折叠时也同步）
  const artifactPanelRef = usePanelRef();
  const [artifactCollapsed, setArtifactCollapsed] = useState(false);
  // 事件流栏同样可折叠（把整行让给浏览器 / 产物）：句柄 + 折叠态，由 Panel 的 onResize 回写（拖到下限以下自动折叠时也同步）
  const eventStreamPanelRef = usePanelRef();
  const [eventStreamCollapsed, setEventStreamCollapsed] = useState(false);
  // 左栏当前内容：产物 / 内置浏览器（仅桌面端有入口）。ArtifactPanel 始终挂着、只是隐藏，切回来不丢滚动与选区
  const [leftTab, setLeftTab] = useState<LeftPaneTab>("artifact");
  // 用户 / 自动展开造成的标签切换都走这里：切 state 的同时记下「这个任务停在哪个标签」（lib/task-left-tab-memory），
  // 切走（别的任务 / 对话页）再切回来由下面的恢复 effect 定位回去。任务切换时的复位不走这里（那是复位、不是用户的选择）
  const switchLeftTab = useCallback((tab: LeftPaneTab) => {
    setLeftTab(tab);
    writeTaskLeftTab(routeIdRef.current, tab);
  }, []);
  // 分栏「哪一栏被收起」的记忆（lib/task-split-memory）：只在**用户动作**里写——点分栏按钮 / 拖分隔条 / 点浏览器的放大 / 用户动作造成的展开；
  // 库因为窗口太窄自己折叠的不写。切走（别的任务 / 对话页）再切回来由下面的恢复 effect 把那一栏重新收起。null = 两栏都展开
  const rememberSplit = useCallback((pane: CollapsedPane | null) => {
    writeTaskSplit(routeIdRef.current, pane);
  }, []);
  // 折叠态同步给「搜索此栏」路由：折叠后 Cmd/Ctrl+F 不再落进看不见的产物搜索框（R9a-01）；
  // 左栏切到浏览器时产物区同样看不见，一并算折叠；离开页面复位
  useEffect(() => {
    setArtifactPaneCollapsed(artifactCollapsed || leftTab === "browser");
  }, [artifactCollapsed, leftTab]);
  useEffect(() => () => setArtifactPaneCollapsed(false), []);
  // 事件流折叠同理：折叠后 Cmd/Ctrl+F 不再落进看不见的事件流搜索框
  useEffect(() => {
    setEventStreamPaneCollapsed(eventStreamCollapsed);
  }, [eventStreamCollapsed]);
  useEffect(() => () => setEventStreamPaneCollapsed(false), []);
  // 「用户主动收起浏览器面板」的意图（R2-14 ③）：点头部按钮 / 点「产物」标签 / 点折叠按钮时先 mark，
  // 自动展开 hook 靠它区分「用户关的」与「布局库自己折叠 / 夹取的」——后者不能记成「用户已收起」。
  // 拖分隔条（或键盘调整）的意图由下面的 userResizeIntentRef 表达，两者在 isUserClosePane 里合并
  const userCloseIntentRef = useRef(createUserCloseIntent());
  // R9a-03：只有用户在分隔条上真拖 / 按键之后产生的 onLayoutChanged 才写回；
  // 挂载 / 窗口缩放重算也会触发它，不拦的话窄窗口打开任务会把已存比例改写成「窗口校准后的值」
  // （声明提前到这里：自动展开 hook 的 isUserClosePane 也要读它）
  const userResizeIntentRef = useRef(createUserResizeIntent());
  const isUserClosePane = useCallback(() => {
    const now = Date.now();
    return userCloseIntentRef.current.isRecent(now) || userResizeIntentRef.current.isActive(now);
  }, []);
  // 头部**唯一**的分栏按钮（状态感知，三种动作见 planSplitToggle）：分栏 → 事件流占满 → 回到分栏；
  // 产物 / 浏览器占满（放大 / 拖分隔条造成的）时同一颗按钮把事件流请回来。命令式驱动 Panel，读的是句柄上「此刻」的折叠态
  const toggleSplitLayout = useCallback(() => {
    const artifact = artifactPanelRef.current;
    const eventStream = eventStreamPanelRef.current;
    const action = planSplitToggle({
      artifactCollapsed: artifact?.isCollapsed() ?? false,
      eventStreamCollapsed: eventStream?.isCollapsed() ?? false,
    });
    // 记忆跟着「实际动手的那一栏」走：句柄还没挂好（artifact / eventStream 为 null）时什么都没发生，也就不写
    if (action === "expand-event-stream") {
      eventStream?.expand();
      if (eventStream) rememberSplit(null);
    } else if (action === "expand-artifact") {
      artifact?.expand();
      if (artifact) rememberSplit(null);
    } else {
      // 折叠产物栏会连带关掉浏览器（浏览器住在产物栏里），算「用户主动收起」
      userCloseIntentRef.current.mark(Date.now());
      artifact?.collapse();
      if (artifact) rememberSplit("artifact");
    }
  }, [artifactPanelRef, eventStreamPanelRef, rememberSplit]);
  // 渲染用：按钮此刻的动作（图标 / 提示 / 读屏名都由它决定）；与上面的回调同一个纯函数、同一份状态口径
  const splitToggleAction = planSplitToggle({ artifactCollapsed, eventStreamCollapsed });
  // 浏览器面板：展开（必要时先把折叠的左栏展开）/ 头部入口开关 / 自动展开与「在内置浏览器打开」共用。
  // 顺序很关键（R2-14 ③）：先在**旧约束**仍有效时把栏展开 / 放宽到浏览器标签的像素下限，再换标签——
  // 换标签会让 minSize 变成像素下限、库随即按新约束重新校验当前宽度（< 下限一半直接折叠），
  // 而在 setLeftTab 之后再 expand() 读到的还是旧约束。决策与操作顺序见 prepareBrowserPaneEntry（纯逻辑，有单测）；
  // 真窗口里库的表现未验证
  //
  // keepCollapsed：只有「恢复上次的左栏标签」会传——用户上次是把产物栏收起之后离开的（浏览器标签还记着），回来时
  // 只把标签放回浏览器、不替他把栏展开（展开会撤销他收起的选择）。其余入口（头部按钮 / 自动展开 / 在内置浏览器打开）
  // 都不传：它们的意图就是「让浏览器看得见」，栏是收起的就展开，并把「产物栏收起」的记忆一并撤掉
  const showBrowserPane = useCallback(
    (opts?: { keepCollapsed?: boolean }) => {
      if (!opts?.keepCollapsed) {
        const entry = prepareBrowserPaneEntry(artifactPanelRef.current, mainElRef.current?.clientWidth);
        if (entry.expanded) rememberSplit(null);
      }
      switchLeftTab("browser");
    },
    [artifactPanelRef, switchLeftTab, rememberSplit],
  );
  const browserPaneOpen = leftTab === "browser" && !artifactCollapsed;
  // 头部紧凑态：浏览器真的看得见时，头部收成标题行（有预览位在跑时多一行预览胶囊），仓库 / 分支 / 测试链接 / 辅助入口 chip 收进「任务详情」展开钮（规则与持久化见 lib/task-header-compact）。
  // 惰性初始值读 localStorage：初始 leftTab 恒为 artifact、紧凑态不生效，首帧 DOM 与服务端一致，不会水合不一致
  const [headerDetailsOpen, setHeaderDetailsOpen] = useState(readTaskHeaderDetailsOpen);
  const toggleHeaderDetails = useCallback(() => {
    const next = !headerDetailsOpen;
    setHeaderDetailsOpen(next);
    writeTaskHeaderDetailsOpen(next);
  }, [headerDetailsOpen]);
  const headerCompact = isTaskHeaderCompact({ browserPaneOpen, detailsOpen: headerDetailsOpen });
  // 「放大浏览器」= 折叠事件流栏、浏览器占满整行。记下这次折叠是不是放大造成的：
  // 关闭浏览器 / 切回产物时只有「放大造成的」才自动把事件流还原；用户自己用头部按钮折叠的事件流，不替他展开
  const browserMaximizedRef = useRef(false);
  const restoreEventStreamFromMaximize = useCallback(() => {
    if (!browserMaximizedRef.current) return;
    browserMaximizedRef.current = false;
    if (eventStreamPanelRef.current?.isCollapsed()) {
      eventStreamPanelRef.current.expand();
      rememberSplit(null);
    }
  }, [eventStreamPanelRef, rememberSplit]);
  const toggleBrowserMaximize = useCallback(() => {
    const eventStream = eventStreamPanelRef.current;
    if (!eventStream) return;
    if (eventStream.isCollapsed()) {
      browserMaximizedRef.current = false;
      eventStream.expand();
      rememberSplit(null);
    } else {
      browserMaximizedRef.current = true;
      eventStream.collapse();
      rememberSplit("event-stream");
    }
  }, [eventStreamPanelRef, rememberSplit]);
  // 关闭浏览器 = 切回产物（不是把整个左栏折掉）：用户多半是想回去看产物
  const closeBrowserPane = useCallback(() => {
    userCloseIntentRef.current.mark(Date.now());
    restoreEventStreamFromMaximize();
    switchLeftTab("artifact");
  }, [restoreEventStreamFromMaximize, switchLeftTab]);
  const toggleBrowserPane = useCallback(() => {
    if (browserPaneOpen) closeBrowserPane();
    else showBrowserPane();
  }, [browserPaneOpen, closeBrowserPane, showBrowserPane]);
  // 左栏顶部的「产物 | 浏览器」分段切换：切到浏览器也要先放宽栏宽（与头部入口同一条路径），切回产物是用户收起
  const onLeftTabChange = useCallback(
    (tab: LeftPaneTab) => {
      if (tab === "browser") showBrowserPane();
      else {
        userCloseIntentRef.current.mark(Date.now());
        restoreEventStreamFromMaximize();
        switchLeftTab(tab);
      }
    },
    [showBrowserPane, restoreEventStreamFromMaximize, switchLeftTab],
  );
  // 「放大」把事件流折叠了，而 ask_user 答题卡就在事件流里：这时来了新的待回答提问，把放大造成的折叠还原（审核 R8-05 ①）。
  // 只管放大造成的（browserMaximizedRef）；用户自己折叠的事件流不替他展开。askId 的上升沿检测见 useRevealOnNewAsk
  const taskEventsForAsk = task?.events;
  const pendingAskId = useMemo(() => pendingAskIdOf(taskEventsForAsk), [taskEventsForAsk]);
  useRevealOnNewAsk(
    pendingAskId,
    () => browserMaximizedRef.current && !!eventStreamPanelRef.current?.isCollapsed(),
    restoreEventStreamFromMaximize,
  );
  const browserTaskId = task && task.mode !== "chat" ? task.id : null;
  useEffect(() => {
    if (!browserTaskId) return;
    return registerBrowserPanelOpener(browserTaskId, showBrowserPane);
  }, [browserTaskId, showBrowserPane]);
  // 恢复分栏收起态（lib/task-split-memory）：用户上次把产物栏 / 事件流栏收起之后离开的，回来时分栏一挂好就按记忆把那一栏重新收起。
  // useLayoutEffect：在首帧绘制前收起，不让用户看到「先展开、再缩回去」的一闪（chat 页的挂载修复同款，见 use-chat-browser-pane）。
  // 时机：任务已加载 + 主区宽度已量到（= ResizablePanelGroup 已挂）+ 两个 Panel 的句柄都在；每个任务只恢复一次（restoredSplitFor 记着），
  // 之后用户怎么折腾都以用户为准。与浏览器桥无关（网页版同样有这颗分栏按钮）。
  // 事件流收起有一个例外：此刻有等待回答的提问就不收——答题卡在事件流里，而 useRevealOnNewAsk 只认「新出现」的提问
  // （页面打开时就在等的不算新），收起了就没有任何东西会把它请出来
  const pendingAskIdRef = useRef(pendingAskId);
  pendingAskIdRef.current = pendingAskId;
  const restoredSplitFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const taskId = task?.id;
    if (!taskId || mainWidth == null) return;
    if (restoredSplitFor.current === taskId) return;
    const artifact = artifactPanelRef.current;
    const eventStream = eventStreamPanelRef.current;
    // Group 还没挂好 / 这个任务没有分栏（chat 模式）：不标记，等下一次依赖变化再来
    if (!artifact || !eventStream) return;
    restoredSplitFor.current = taskId;
    const pane = readTaskSplit(taskId);
    if (!pane || (pane === "event-stream" && pendingAskIdRef.current)) return;
    const collapsed = applyTaskSplitRestore(pane, { artifact, eventStream });
    // 停在浏览器标签上收起事件流 = 「放大」：记成放大，之后关浏览器 / 切回产物才会替他把事件流还原（拖出来的收起不是，保持原样）
    if (collapsed && pane === "event-stream" && readTaskLeftTab(taskId) === "browser") {
      browserMaximizedRef.current = true;
    }
  }, [task?.id, mainWidth, artifactPanelRef, eventStreamPanelRef]);
  // 恢复上次的左栏标签：这个任务上次停在「浏览器」的话，分栏挂好后切过去（走 showBrowserPane：先放宽栏宽再换标签）。
  // 时机：任务已加载（browserTaskId 非空）+ 主区宽度已量到（= ResizablePanelGroup 已挂）+ 有浏览器桥（网页版没有浏览器标签）；
  // 每个任务只恢复一次（restoredLeftTabFor 记着），之后用户怎么切都以用户为准。
  // 切回「产物」会把记忆删掉（lib/task-left-tab-memory），所以只有「最后一次停在浏览器」的任务才会被恢复。
  // 例外：用户是把**产物栏收起**之后离开的（split 记忆 = artifact；浏览器标签还记着，因为浏览器就住在产物栏里）——
  // 只把标签放回浏览器，不替他把栏展开（keepCollapsed），否则这次恢复会撤销他收起的选择
  const browserAvailable = useBrowserAvailable();
  const restoredLeftTabFor = useRef<string | null>(null);
  useEffect(() => {
    if (!browserTaskId || mainWidth == null || !browserAvailable) return;
    if (restoredLeftTabFor.current === browserTaskId) return;
    restoredLeftTabFor.current = browserTaskId;
    if (readTaskLeftTab(browserTaskId) === "browser") {
      showBrowserPane({ keepCollapsed: readTaskSplit(browserTaskId) === "artifact" });
    }
  }, [browserTaskId, mainWidth, browserAvailable, showBrowserPane]);
  // AI 开始用浏览器 / 请用户操作时自动展开（只对当前显示的任务；手动收起后本轮不再自动弹）
  useBrowserAutoOpen({
    taskId: browserTaskId,
    panelOpen: browserPaneOpen,
    onOpen: showBrowserPane,
    isUserClose: isUserClosePane,
  });

  // ---- 对话输入区（ConversationDock）+ 事件流行内动作：与 ChatView 同一套共享层 ----
  // 页面只提供「task 怎么发 / 怎么停」两个适配（useTaskChannel / stopTaskCore）；
  // 草稿 / 提交 / 失败恢复 / 补焦 / 停止键外观 / 重发 / 重新生成 / 引用 / 放回输入框……全在共享 hook 里，
  // chat 加了功能 task 自动有（hooks 必须在早返回前，所以放这里；task 为 null 时全部空转）。
  // 输入条的命令式入口：ConversationDock 挂载时填入，事件流行内动作经它触达输入框
  const composerApiRef = useRef<ComposerApi | null>(null);
  // 提交飞行锁镜像：useTaskChannel 写、useStopControl 读（state 晚一帧，读不到「刚点发送」的瞬间）
  const submittingRef = useRef(false);
  // 提供方 / 模型选择（粘住的手动覆盖，见 hooks/use-talk-model）。
  // chat 模式的 task 整页走 ChatView（它自带模型选择）：这里传 null 让本 hook 空转，别为它再拉一遍模型列表 / 读粘住覆盖
  const talkModel = useTalkModel({
    task: task && task.mode !== "chat" ? task : null,
    onTaskUpdate: absorbTask,
  });

  // 真正去停：中断当前正在跑 / 等 ack 的 action（失败自己 toast）
  const stopTaskCore = useCallback(async (): Promise<boolean> => {
    const cur = taskRef.current;
    if (!cur) return false;
    try {
      absorbTask(await stopTask(cur.id));
      return true;
    } catch (err) {
      toast.error(`停止失败：${(err as Error).message}`);
      return false;
    }
  }, [absorbTask]);
  // 停止键（页头那个和输入条里那个共用）：含「受理前点停止」的延迟兑现，见 hooks/use-stop-control
  const stopControl = useStopControl({
    taskId: id,
    stopCore: stopTaskCore,
    // 点停止、真有 run 可停时才问（提交窗口里 run 还没起来，没什么可确认的）
    confirmStop: () =>
      confirm({
        title: "停止当前 action？",
        // 文案单一来源 lib/stop-copy（D8-06）；排着的消息会被清掉要事先说（D8-04）
        description: stopConfirmDescription({
          queuedCount: stoppableQueuedCount(talkQueue),
        }),
        confirmLabel: "停止",
        destructive: true,
      }),
    isSubmitting: () => submittingRef.current,
    isRunActive: () => live.runActiveRef.current,
    isAlive: () => {
      const cur = taskRef.current;
      return !!cur && canCommitTaskSnapshot(cur.id);
    },
  });

  // task 的发送通道（submitTaskQuestion + 待送达队列 + 发送幂等键 + 乐观占位），见 hooks/use-task-channel。
  // isRunning 吃 live.mainRunActive（含 runStatus 补位）：裸 latch 初值 false，打开正在跑的 task 首帧会画「发送」键（Q5-05）
  const taskChannel = useTaskChannel({
    task,
    onTaskUpdate: absorbTask,
    isRunning: live.mainRunActive,
    getForceModel: talkModel.getForceModel,
    apiRef: composerApiRef,
    submittingRef,
    onSettled: stopControl.settleAfterSend,
  });
  const {
    precheck: taskPrecheck,
    send: taskSend,
    submitting: taskSubmitting,
    pendingLocalReplies: taskPendingReplies,
  } = taskChannel;
  const conversationChannel = useMemo<ConversationChannel>(
    () => ({
      precheck: taskPrecheck,
      send: taskSend,
      submitting: taskSubmitting,
      stop: stopControl.handleStop,
      stopping: stopControl.stopping,
    }),
    [taskPrecheck, taskSend, taskSubmitting, stopControl.handleStop, stopControl.stopping],
  );

  // 输入区在不在：已合入 / 已放弃是只读终态，没有可说的对象——Dock 隐藏输入条、行内回复动作整组不画
  const composerAvailable =
    !!task && task.repoStatus !== "merged" && task.repoStatus !== "abandoned";
  // 行内回复类动作（重发 / 重新生成 / 错误卡重试 / 引用 / 放回输入框）：与 chat 同一份实现。
  // 不给 editRewind：回退是 chat 独有的能力（登记表 `rewind`，理由写在那儿），「原地编辑」只在 chat 有
  const replyActions = useReplyActions({
    kind: "task",
    taskId: id,
    events: task?.events ?? NO_EVENTS,
    available: composerAvailable,
    channel: conversationChannel,
    apiRef: composerApiRef,
  });
  // 事件流行内动作注入（Context）。task 独有的是 onReadvance：
  // 重新推进（错误卡：推进失败 / action 跑挂）——重放用户消息对这类失败没有意义，
  // 改为打开推进弹窗、让用户自己选 action 和指令再推。口径与顶部「推进」按钮的 canAdvance 一致：
  // 运行中 / 终态 / 在等提问答案都不开（planAdvanceBlock：推进会叠跑 / 绕开未答的 ask，与顶部推进按钮同一份判定）。
  // 读 taskRef 取最新值、回调身份不随事件抖动
  const streamActions = useMemo<StreamActionsValue>(
    () => ({
      onRetryLastMessage: replyActions.retry,
      onRestoreDraft: replyActions.available ? replyActions.restoreToInput : undefined,
      reply: replyActions,
      onReadvance: () => {
        const cur = taskRef.current;
        if (!cur) return;
        const block = planAdvanceBlock(cur, !!findPendingAskEvent(cur.events), {
          keepAliveIdle: isKeepAliveWaitPending(cur.events),
        });
        if (block) {
          if (block.level === "error") toast.error(block.message);
          else toast.info(block.message);
          return;
        }
        setAdvanceDialogOpen(true);
      },
    }),
    [replyActions],
  );

  // Composer session：@ 引用 / ↑ 历史（靠 Context 注入，包住事件流与输入区；与 ChatView 同一个生成函数）
  const sessionTaskId = task?.id;
  const sessionRepoPaths = task?.repoPaths;
  const sessionEvents = task?.events;
  const sessionActions = task?.actions;
  const composerSession = useMemo(
    () =>
      buildComposerSessionValue({
        taskId: sessionTaskId ?? "",
        repoPaths: sessionRepoPaths ?? NO_REPO_PATHS,
        events: sessionEvents ?? NO_EVENTS,
        actions: sessionActions,
      }),
    [sessionTaskId, sessionRepoPaths, sessionEvents, sessionActions],
  );

  // userResizeIntentRef 的声明与 R9a-03 的说明在上面（浏览器面板那一段，自动展开 hook 也要读它）
  useEffect(() => {
    const onPointerEnd = () => userResizeIntentRef.current.pointerUp(Date.now());
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    // Q8-01：窗口失焦也复位（macOS 右键菜单 / 系统手势会吞掉 pointerup，意图不能卡在活跃）
    window.addEventListener("blur", onPointerEnd);
    return () => {
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("blur", onPointerEnd);
    };
  }, []);

  // V0.5.10：debounce 写 task.uiLayout
  const writeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const writeLayoutDebounced = useCallback(
    (taskId: string, artifactSize: number) => {
      if (writeTimerRef.current) clearTimeout(writeTimerRef.current);
      writeTimerRef.current = setTimeout(() => {
        void setTaskUiLayout(taskId, { artifactPanelSize: artifactSize }).catch(
          (err) => {
            console.warn("[uiLayout] PATCH 失败", err);
          },
        );
      }, 500);
    },
    [],
  );
  useEffect(
    () => () => {
      if (writeTimerRef.current) clearTimeout(writeTimerRef.current);
    },
    [],
  );

  if (!loaded) {
    return <LoadingState variant="hero" />;
  }

  // 首次加载失败（网络 / 5xx / 503）：不是「任务不存在」——亮出原因 + 重试
  if (!task && loadFailure) {
    // meta.json 损坏的任务：详情接口回 503（visibility=unavailable，不是 404），所以落在这个分支而不是下面的
    // 「任务不存在」。侧栏的 corrupt 清单里有它 → 用损坏原因 + 恢复说明替换干巴巴的 temporarily_unavailable（F3-02 尾巴）。
    // 只接这里、不接 404 / 410 的 notFound：那是服务端「确定没有 / 已删」，不能让一条过期的损坏记录盖过它。
    const corruptInfo = corrupt.find((c) => c.id === id);
    const corruptView = corruptInfo ? describeCorruptTask(corruptInfo) : null;
    return (
      <div className="flex min-h-[50vh] flex-1 flex-col items-center justify-center gap-4 p-8">
        {corruptView ? (
          <div className="flex max-w-md flex-col items-center gap-1.5 text-center text-sm">
            <p className="font-medium">任务数据损坏，暂时打不开</p>
            <p>{corruptView.reason}</p>
            <p className="text-muted-foreground">{corruptView.recovery}</p>
            {corruptView.metaPath ? (
              // 需要手动修复 / 排查时才给路径，附复制按钮（与侧栏「数据损坏」弹层同口径）
              <div className="mt-1 flex w-full items-start gap-1.5 text-left">
                <code className="min-w-0 flex-1 font-mono text-xs break-all text-muted-foreground">
                  {corruptView.metaPath}
                </code>
                <CopyButton
                  text={corruptView.metaPath}
                  label="复制路径"
                  className="shrink-0"
                />
              </div>
            ) : null}
          </div>
        ) : (
          <p className="max-w-md text-center text-sm text-destructive">
            加载任务失败：{loadFailure}
          </p>
        )}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            onClick={() => {
              // 回到加载态再拉一次（loaded=false 显示占位、避免失败态和结果态来回闪）
              setLoadFailure(null);
              setLoaded(false);
              void refresh();
            }}
          >
            <RefreshCw className="size-3.5" />
            重试
          </Button>
          <Button variant="ghost" onClick={() => router.push("/")}>
            回工作台
          </Button>
        </div>
      </div>
    );
  }

  // 已删 / 直开无效 URL（404 / 410）：友好空态，勿裸 notFound()（看板缓存旧 id / 侧栏删后直链都会撞）
  if (!task) {
    return (
      <div className="flex min-h-[50vh] flex-1 flex-col items-center justify-center gap-4 p-8">
        <EmptyHint variant="dashed" size="md" align="center">
          任务不存在或已删除
        </EmptyHint>
        <Button variant="outline" onClick={() => router.push("/")}>
          回工作台
        </Button>
      </div>
    );
  }

  // ---- 按钮渲染条件 ----
  // canAck 在上方 hooks 区 useMemo 算好（auto-close effect 也要用）

  // AI 提问等答案中（未答 ask 且提问还有人接）：推进藏起来——此时推进会绕开答题打断
  // 会话语境（agent 还在等答案）；用户先答题（或底部输入条说话）后按钮自然恢复。
  // runStatus=error（提问已没人接）不拦、推进是恢复手段。
  const awaitingAskAnswer = !!findPendingAskEvent(task.events);
  // 头部运行态徽标 / 停止键外观（V6-02）：等答案时徽标写「待回答」（与侧栏同词）、停止键不转圈
  const headerRunBadge = deriveTaskHeaderRunBadge(
    task.runStatus,
    awaitingAskAnswer,
    keepAliveIdle,
  );
  const stopView = taskStopButtonView(
    headerRunBadge.kind === "badge" && headerRunBadge.awaitingAnswer,
    keepAliveIdle,
  );

  // 推进按钮：任务非终结态 + agent 不在跑代码 + 不在等提问答案
  //   - idle / error：没活 agent、推进会起新 Run
  //   - awaiting_user（含当前 action 等 ack 时）：去掉「通过」按钮后、推进会隐式认可当前 action、
  //     再走 submitNextAction 续接 / force-new 起新（V0.x 去掉了原先「先 ack 才解锁」的 !canAck 限制）
  //   - 保活挂着等用户说话（keepAliveIdle）：runStatus 也是 running，但本轮只卡在 wait 上、没活要干，
  //     推进能安全接管（advance 的串行受理段会 cancel 旧轮并等它退），不把它当「在跑」拦掉
  //     —— 否则 task 页的「推进」会整块消失，用户只能先点停止
  // keepAliveIdle 在组件顶部算好（那边才能调 hook）、按 events 引用缓存
  const canAdvance =
    planAdvanceBlock(task, awaitingAskAnswer, { keepAliveIdle }) === null;

  // 恢复按钮：终态（merged / abandoned）才显示——给历史上已标「已合入 / 已放弃」的任务留出路
  // （2026-11-12：「已合入 / 放弃」按钮已去掉、归档足够用；新任务不会再进入这两个终态，但老任务里还有）
  // 终态时 canAdvance 为 false、其它操作按钮全隐藏、恢复是唯一入口
  const canReopen =
    task.repoStatus === "merged" || task.repoStatus === "abandoned";

  // ---- 推进 ----
  // 返回 true = 推进成功；false = 没成功（凭据缺失 / 准入拦截 / 页面陈旧…，原因已 toast + 写进 advanceError）。
  // 推进弹窗（handleDialogSubmit 包一层丢掉返回值）与「继续上次 Action」（handleResumeInterrupted）共用这一条提交链路
  const handleAdvance = async (input: {
    actionType: ActionType;
    userInstruction: string;
    // 本次推进是否续用当前会话（弹窗里可单次覆盖）；不给 = 服务端按设置页开关算
    reuseAgent?: boolean;
    // 用户在 advance-dialog 里临时挑的模型
    model?: ModelSelection;
    // 指令配的截图附件（选填）
    images?: ImagePayload[];
    // 指令里 `/` 引用到的 skill（选填）——服务端拼进 agent 消息、不落进 action.userInstruction
    skillRefs?: Array<{ name: string; absPath: string }>;
    // 原生 picker 选的文件 / 目录绝对路径（选填）
    attachments?: string[];
    // V0.6.14：合并后是否删源分支（advance-dialog 仅 ship 时给值、否则 undefined）
    removeSourceBranch?: boolean;
    // V0.x：联调推送方式（advance-dialog 仅 dev 时给值、direct 直推 / mr 提 PR）
    devPushMode?: DevPushMode;
    // V0.9：自定义 action 指向的定义 id（advance-dialog 仅 custom 时给值）
    customActionId?: string;
    // 弹窗内换了提供方时带上切后的 task（用它算新家的凭据、不再读旧 task.provider）
    switchedTask?: Task;
  }): Promise<boolean> => {
    setStarting(true);
    // 新一轮提交：上一次的失败原因作废（失败了会重新写入）
    setAdvanceError(null);
    try {
      // 弹窗内换了提供方 = setTaskProvider 已落盘，用切后的 task 算凭据和分支；
      // 没换就是原 task。fetch 的 id 不变（同一任务）。
      const t = input.switchedTask ?? task;
      // 统一走 prepareRunArgs：apiKey + model（task.model || settings.defaultModel）
      // MCP 由 server 端读 cursor 配置、不在此传。校验失败 helper 内部 toast.error、返 null
      const args = prepareRunArgs(t);
      if (!args) return false;
      // input.model 仅起新 agent 时由 dialog 临时挑、优先级最高、覆盖 prepareRunArgs 算的
      const model = input.model?.id ? input.model : args.model;
      // gitToken 不在 prepareRunArgs 暴露字段里、单独读 settings（host 由 server 按仓库 remote 现推）
      const settings = getSettings();
      // V0.x A 方案：带上设置页最新分支配置（只收本 task 各仓 + settings 找得到 + 非空）、
      //   server 据此刷新 task 分支快照——设置页改了 dev/test/线上分支、老 task 下次推进就生效。
      const repoBaseBranches: Record<string, string> = {};
      const repoTestBranches: Record<string, string> = {};
      const repoDevBranches: Record<string, string> = {};
      for (const p of t.repoPaths) {
        const repo = settings.repos.find((r) => r.path === p);
        if (!repo) continue;
        const ob = repo.onlineBranch?.trim();
        if (ob) repoBaseBranches[p] = ob;
        const tb = repo.testBranch?.trim();
        if (tb) repoTestBranches[p] = tb;
        const db = repo.devBranch?.trim();
        if (db) repoDevBranches[p] = db;
      }

      const res = await fetch(`/api/tasks/${t.id}/advance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionType: input.actionType,
          userInstruction: input.userInstruction,
          // 截图附件（选填）、后端落盘后把路径注入 agent prompt
          images:
            input.images && input.images.length > 0 ? input.images : undefined,
          // v1.1.x 富输入：文件 / 目录路径附件 + `/` skill 引用（跟输入条同款字段）
          attachments:
            input.attachments && input.attachments.length > 0
              ? input.attachments
              : undefined,
          skills:
            input.skillRefs && input.skillRefs.length > 0
              ? input.skillRefs
              : undefined,
          apiKey: args.apiKey,
          model,
          // 本次是否续用当前会话（undefined = 服务端按设置页「推进时保持同一会话」算）
          reuseAgent: input.reuseAgent,
          // V0.6.1 ship action 用：每次推进带上 settings 最新 PAT（host 服务端按 remote 现推）
          gitToken: settings.gitToken?.trim() || undefined,
          // V0.6.14 ship action：合并后是否删源分支（advance-dialog 仅 ship 时给值、否则 undefined）
          removeSourceBranch: input.removeSourceBranch,
          // V0.x dev action：联调推送方式（direct 直推 / mr 提 PR）
          devPushMode: input.devPushMode,
          // V0.9 custom action：指向的定义 id（仅 custom 时有值）
          customActionId: input.customActionId,
          // R14 Q7a-04：我点推进时看到的当前 action（null = 当时没有）。服务端对照盘上最新值：
          // 重复提交 / 页面陈旧 / 另一个窗口抢先推进 → 拒掉（409，文案叫用户先看最新进度），不再起第二条 action。
          // 取不到（undefined）时 JSON 会省掉该字段 = 不校验，不会误拒
          expectedCurrentActionId: t.currentActionId,
          // V0.x A 方案：设置页最新分支配置（server 据此刷新 task 分支快照、设置页改了下次推进生效）
          repoBaseBranches:
            Object.keys(repoBaseBranches).length > 0
              ? repoBaseBranches
              : undefined,
          repoTestBranches:
            Object.keys(repoTestBranches).length > 0
              ? repoTestBranches
              : undefined,
          repoDevBranches:
            Object.keys(repoDevBranches).length > 0
              ? repoDevBranches
              : undefined,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as unknown;
        // 服务端 errorResponse 返回 { error: "文字" }——error 是字符串、不是带 .message 的对象。
        // 之前写成 data.error?.message → 永远 undefined → 真实报错被吞成「HTTP 404」误导排查、必须直接读 data.error。
        throw new Error(advanceErrorMessage(data, res.status));
      }
      const data = (await res.json()) as { task: Task; action: ActionRecord };
      absorbTask(data.task);
      setSelectedActionId(data.action.id);
      // 成功：关弹窗 + 清预填。程序化关弹窗不触发 onOpenChange，这里显式清预填——
      // 否则改bug 深链推进成功后，下次手动推进仍会灌入旧 bug 指令
      const ui = planAdvanceUi({ ok: true });
      if (ui.closeDialog) setAdvanceDialogOpen(false);
      if (ui.clearPrefill) setAdvancePrefill(null);
      return true;
    } catch (err) {
      // 失败：**不关弹窗、不清预填**（契约见 lib/advance-submit）——之前一律关掉并清空，
      // 用户写好的指令 / 贴的图 / 深链预填全丢、原因只剩被截成首行的 toast。
      // 现在完整原因（多行原样）留在弹窗里，用户原地改了重试；服务端同时已把失败写进事件流留痕
      const ui = planAdvanceUi({ ok: false, error: err });
      if (ui.toastError) toast.error(ui.toastError);
      setAdvanceError(ui.inlineError);
      if (ui.closeDialog) setAdvanceDialogOpen(false);
      if (ui.clearPrefill) setAdvancePrefill(null);
      return false;
    } finally {
      setStarting(false);
    }
  };

  // 推进弹窗的 onSubmit 只要 Promise<void>：丢掉成败（失败原因已经走 advanceError 回到弹窗里）
  const handleDialogSubmit = async (input: Parameters<typeof handleAdvance>[0]) => {
    await handleAdvance(input);
  };

  // ---- 继续被服务重启打断的 action（InterruptedActionBar；只在用户点击后才会走到这里）----
  // 走与推进弹窗同一条提交链路（handleAdvance：apiKey / model / gitToken / 分支快照 / 陈旧校验都在里面），
  // 入参由 planResumeInterruptedAction 从被打断的 ActionRecord 还原。没提交成功（凭据缺失 / 准入拦截 / 页面陈旧）时
  // 把推进弹窗打开：toast 只有一句结论，完整原因（advanceError）只有弹窗里读得到，用户可以在那里改了再推。
  // 弹窗只能预填指令 / 自定义 action，action 类型还要用户自己点一下。
  const handleResumeInterrupted = async (input: ResumeAdvanceInput) => {
    if (await handleAdvance(input)) return;
    const cur = taskRef.current;
    // 失败期间任务已变成在跑 / 终态：别再弹推进弹窗（与 onReadvance 同一份判定；待答提问不算——这里是在补救一次没提交成功的推进）
    if (
      !cur ||
      planAdvanceBlock(cur, false, {
        keepAliveIdle: isKeepAliveWaitPending(cur.events),
      })
    )
      return;
    setAdvancePrefill({
      instruction: input.userInstruction,
      customActionId: input.customActionId,
    });
    setAdvanceDialogOpen(true);
  };

  // ---- 恢复：merged / abandoned → developing ----
  // 给历史终态 task（老数据里的已合入 / 已放弃）留出路（否则终态后操作按钮全隐藏、锁死只读）
  const handleReopen = async () => {
    if (!task) return;
    const ok = await confirm({
      title: "恢复任务？",
      description: "把已终结的任务拉回「开发中」、可重新推进 action。",
      confirmLabel: "恢复",
    });
    if (!ok) return;
    setStarting(true);
    try {
      const updated = await reopenTask(task.id);
      absorbTask(updated);
      // 终态时订阅已按「终态 done」停掉（V0.11.6 语义）、恢复后要强制重订阅
      setWatchEpoch((n) => n + 1);
    } catch (err) {
      toast.error(`恢复失败：${(err as Error).message}`);
    } finally {
      setStarting(false);
    }
  };

  // chat 模式：走 ChatView 单栏布局、它内部订阅 SSE、内部处理 sendChatReply
  // 父组件只把 onTaskUpdate / onEventAppend 传下去、不传任何动作按钮 callback
  if (task.mode === "chat") {
    return (
      <div className="flex h-full flex-col">
        <ChatView
          task={task}
          onTaskUpdate={absorbTask}
          onEventAppend={appendStreamEvent}
          onRewound={(r: RewoundResult) => {
            // 回退 HTTP 响应直给的标记：不依赖标记事件写入 / SSE 到达，直接把本地对齐到这次回退
            const cur = taskRef.current;
            if (!cur) return;
            const { resync } = applyRewoundResult(cur, r);
            setTask((prev) => (prev ? applyRewoundResult(prev, r).task : prev));
            if (resync) void resyncEvents();
          }}
          onPrependEvents={handlePrependEvents}
          onTaskDeleted={handleTaskDeleted}
        />
      </div>
    );
  }

  // 左右分栏的**唯一**开关（状态感知，动作与文案见 planSplitToggle / SPLIT_TOGGLE_LABEL）：
  // 分栏时点它 = 收起产物栏、事件流占满（窄窗口把整行宽度让给事件流，V13 窄栏策略）；
  // 事件流占满时点它 = 展开产物栏；产物 / 浏览器占满（浏览器「放大」或拖分隔条造成的）时点它 = 把事件流请回来。
  // 以前这里是「产物栏」「事件流栏」两颗图标几乎一样的按钮，事件流占满时两颗都在往产物那边切，用户分不清。
  // 图标与读屏名都随状态变（和侧栏开关同一套做法），不再另挂 aria-pressed / aria-expanded；拖分隔条到下限以下同样会自动折叠。
  // JSX 只在这一处定义：正常态渲染在辅助入口 chip 行最右，头部紧凑态（chip 行收起）渲染在标题行右侧——同一时刻只挂其中一处
  const splitToggleButton = (
    <Tooltip content={SPLIT_TOGGLE_LABEL[splitToggleAction]}>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        onClick={toggleSplitLayout}
        aria-label={SPLIT_TOGGLE_LABEL[splitToggleAction]}
      >
        {splitToggleAction === "collapse-artifact" ? (
          <PanelLeftClose />
        ) : splitToggleAction === "expand-artifact" ? (
          <PanelLeftOpen />
        ) : (
          <PanelRightOpen />
        )}
      </Button>
    </Tooltip>
  );

  return (
    <div className="flex h-full flex-col">
      {/* 顶部条。浏览器可见时（headerCompact）只留标题行：下面标「紧凑态收起」的块用 hidden 隐藏、不卸载，
          改动面板等的状态与已拉的数据都保留，展开时不重新请求 */}
      <div className={cn("shrink-0 px-6", headerCompact ? "py-2" : "py-3")}>
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="min-w-0">
              {/* min-w-0：让 h1 的 truncate 真正生效——否则长标题撑满、把后面的状态
                  badge（已带 shrink-0）挤到溢出 / 换行。标题省略、状态 badge 始终同一行。 */}
              <div className="flex min-w-0 items-center gap-1.5">
                {/* 面包屑返回：工作台 / 标题——跟 workitems 预览页同语义、零高度成本；
                    胶囊再点一次回甘特留着当老手快捷键 */}
                <Tooltip content="回工作台">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => router.push("/")}
                    aria-label="回工作台"
                    className="shrink-0 gap-0.5 px-1.5 text-muted-foreground hover:text-foreground"
                  >
                    <ChevronLeft className="size-4" />
                    返回
                  </Button>
                </Tooltip>
                <span className="shrink-0 text-muted-foreground/50">/</span>
                {/* 详情页顶栏标题档：与 chat 详情页（chat-view）同一规格、见 ui-conventions */}
                <h1 className="min-w-0 truncate text-sm font-medium tracking-tight">
                  {task.title}
                </h1>
                <Badge variant={REPO_STATUS_VARIANT[task.repoStatus]}>
                  {REPO_STATUS_LABEL[task.repoStatus]}
                </Badge>
                {/* 无飞书链接 = 日常轻量态；中性色、与 status badge 同排 */}
                {isLightweightDailyTask(task) && (
                  <Badge variant="secondary" size="xs" className="font-normal">
                    日常
                  </Badge>
                )}
                {isTestingTask(task) && (
                  <Tooltip
                    content={
                      isTestingRequirementTask(task) &&
                      testingTaskMissingBranchRepoPaths(task).length > 0
                        ? "被测业务分支尚未全部就绪，可先做需求分析和测试用例，之后从编辑任务补上"
                        : isTestingRequirementTask(task)
                          ? "测试任务：Action 启动前会校验并切到被测业务分支"
                          : "测试角色的日常任务"
                    }
                  >
                    <Badge
                      variant={
                        isTestingRequirementTask(task) &&
                        testingTaskMissingBranchRepoPaths(task).length > 0
                          ? "outline"
                          : "secondary"
                      }
                      size="xs"
                      className="font-normal"
                    >
                      {isTestingRequirementTask(task) &&
                      testingTaskMissingBranchRepoPaths(task).length > 0
                        ? "测试 · 待补分支"
                        : "测试"}
                    </Badge>
                  </Tooltip>
                )}
                {/* 运行态徽标：AI 在等 ask_user 答案时 runStatus 仍是 running，
                    只看 runStatus 会写「运行中」、与侧栏的「待回答」打架（V6-02）——判定见 task-header-status */}
                {headerRunBadge.kind === "error" ? (
                  <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground">
                    <span className="size-1.5 rounded-full bg-destructive/80" />
                    {headerRunBadge.label}
                  </span>
                ) : headerRunBadge.kind === "badge" ? (
                  <Badge variant={headerRunBadge.variant}>
                    {headerRunBadge.label}
                  </Badge>
                ) : null}
              </div>
              {/* V0.10.1：工作区快捷操作（IDE 打开 / 复制路径 / 单预览位）
                  ——本分支已是 task 模式（chat 模式在上面提前 return ChatView）。
                  紧凑态不能整块藏起来：它里面有预览胶囊（停止 / 重启 / 日志），点端口进内置浏览器后恰恰最需要它；
                  所以它始终挂在 hidden 容器**外面**，由 compact 让它自己只留有预览的仓的胶囊（其余入口收起） */}
              <WorkspaceActions task={task} compact={headerCompact} />
              {/* 紧凑态收起：MR 链接（仓库 / 分支在上面 WorkspaceActions 里随 compact 收起），浏览器可见时折进「任务详情」 */}
              <div className={cn(headerCompact && "hidden")}>
                {/* R14 Q3-01：MR 链接（ship / dev action 落档后出现、多仓平铺）。v1.7.1 头部重构误删，
                    做成叶子组件放回来——只吃 mrs + 两份分支快照，不传整个 task */}
                <TaskMrLinks
                  mrs={task.mrs}
                  repoTestBranches={task.repoTestBranches}
                  repoDevBranches={task.repoDevBranches}
                />
              </div>
            </div>
          </div>

          {/* 主操作区 */}
          <div className="flex items-center gap-2">
            {canAdvance && (
              <Button
                variant="default"
                size="sm"
                onClick={() => setAdvanceDialogOpen(true)}
                disabled={starting}
              >
                {starting ? <Loader2 className="animate-spin" /> : <Zap />}
                推进
              </Button>
            )}
            {!canAdvance && awaitingAskAnswer && (
              <Button
                variant="default"
                size="sm"
                onClick={() => {
                  if (eventStreamPanelRef.current?.isCollapsed()) {
                    eventStreamPanelRef.current.expand();
                    rememberSplit(null);
                  }
                  window.dispatchEvent(
                    new CustomEvent("flowship:jump-pending-ask", {
                      detail: { taskId: task.id },
                    }),
                  );
                }}
              >
                <Sparkles />
                去回答问题
              </Button>
            )}
            {/* 显隐只认 isStopButtonVisible（runStatus 单一口径，安全契约：点下去走 stopTaskAgent 核弹路径），
                这里不并 runActive / awaitingAskAnswer。 */}
            {isStopButtonVisible(task) && !canAck && (
              // 转圈 +「停止」合体：运行中一体按钮、hover 变红；stopping 防双击。
              // 等答案时（stopView.spinning=false）不转圈、挂说明：此刻 AI 没在干活、转圈会说谎，
              // 但按钮不能拿掉——等答案期间底部输入条不是停止键，这是会话卡死时唯一的停止入口（V6-02 取舍）
              <Tooltip content={stopView.tooltip} side="bottom">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void stopControl.handleStop()}
                  disabled={stopControl.stopping}
                  className="text-muted-foreground hover:text-destructive"
                >
                  {stopView.spinning ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Square />
                  )}
                  停止
                </Button>
              </Tooltip>
            )}
            {canReopen && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleReopen}
                disabled={starting}
              >
                {starting ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                恢复
              </Button>
            )}
            {/* 左栏在浏览器标签时，分栏按钮固定在标题行（不管头部此刻紧凑与否、产物栏是否折叠）：
                紧凑态下辅助入口 chip 行已收起，不然浏览器标签下就没有入口能还原事件流；
                按 leftTab 而不是 headerCompact 定位置——折叠产物栏会让 headerCompact 翻回 false，
                按钮若跟着从标题行换到 chip 行，用户刚点的按钮就在眼前消失、页面整体下移、键盘焦点丢到 body（R15-21） */}
            {leftTab === "browser" && splitToggleButton}
            {/* 浏览器可见时才有：头部详情的收起 / 展开钮（读屏名固定为「任务详情」+ aria-expanded，不随状态改名） */}
            {browserPaneOpen && (
              <>
                <Tooltip
                  content={
                    headerCompact
                      ? "展开任务详情（仓库 / 分支 / 基本信息 / MCP / 改动…）"
                      : "收起任务详情，给浏览器腾出空间"
                  }
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    onClick={toggleHeaderDetails}
                    aria-label="任务详情"
                    aria-expanded={!headerCompact}
                  >
                    {headerCompact ? <ChevronsDown /> : <ChevronsUp />}
                  </Button>
                </Tooltip>
              </>
            )}
          </div>
        </div>

        {/* 任务级辅助入口同排：弹窗触发 chip（基本信息 / 任务上下文 / MCP）+
            竖分隔线 + 执行型按钮（需求群 / 任务文件夹）——按交互类型分组。
            紧凑态收起（hidden、不卸载：改动面板的状态与已拉的数据都保留） */}
        <div className={cn("mt-3 flex flex-wrap items-center gap-2", headerCompact && "hidden")}>
          {/* 任务基本信息：编辑任务 dialog 入口（标题 / 角色 / 飞书链接 / 模型 / 分支）；
              跟标题同排会混进状态 Badge、放这排入口 chip 组首位；running 时隐藏 */}
          {task.runStatus !== "running" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEditDialogOpen(true)}
            >
              <Pencil />
              基本信息
            </Button>
          )}
          <ContextDocsPanel task={task} onTaskUpdate={absorbTask} />
          <TaskMcpPanel task={task} onTaskUpdate={absorbTask} />
          {/* 提供方切换已搬进底部输入条 + 推进弹窗，顶栏不再放（用户拍板） */}
          {/* 代码改动预览：各仓相对线上分支的净改动（数据直接读 git、不用再开 IDE 翻）；
              key=task.id：切任务时清掉上一个任务的清单 / 选中态 */}
          <TaskChangesPanel key={task.id} task={task} />
          {/* 内置浏览器入口（仅桌面端渲染；AI 在用 / 等你操作时带状态点） */}
          <BrowserToggleButton
            taskId={task.id}
            open={browserPaneOpen}
            onToggle={toggleBrowserPane}
            size="sm"
          />
          <div className="h-4 w-px shrink-0 bg-border" />
          <TaskUtilityActions task={task} onTaskUpdate={absorbTask} />
          {/* 分栏开关的定义见上面的 splitToggleButton；左栏在浏览器标签时它在标题行右侧，这里只在产物标签挂 */}
          {leftTab !== "browser" && <span className="ml-auto">{splitToggleButton}</span>}
        </div>
        {/* 提测收件箱提醒条：本需求（feishuStoryUrl 对应工作项）有未读待测 MR 时挂出 */}
        <MrInboxTaskBanner feishuStoryUrl={task.feishuStoryUrl} className="mt-3" />
      </div>

      <Separator />

      {/* 已归档提示 + 一键恢复（R14 B6-3 / Q3-03）：没归档时它自己返回 null */}
      <ArchivedNotice task={task} onTaskUpdate={absorbTask} />

      {/* 上次 Action 被服务重启打断：一键用原参数继续（必须用户点击、ship / dev / custom 先二次确认）；
          没有可继续的它自己返回 null。busy 复用推进在途态，防与顶部「推进」叠跑 */}
      <InterruptedActionBar
        task={task}
        onResume={handleResumeInterrupted}
        busy={starting}
      />

      {/* 主区 */}
      <div
        ref={mainWidthRef}
        className="flex flex-1 min-h-0"
        onPointerDownCapture={(e) => {
          // Q8-01：以库的裁决（defaultPrevented）+ 主键为准，不再只看 e.target
          if (shouldRecordResizePointerDown(e)) userResizeIntentRef.current.pointerDown();
        }}
        onKeyDownCapture={(e) => {
          if (isSeparatorTarget(e.target)) userResizeIntentRef.current.key(Date.now());
        }}
      >
        {mainWidth == null ? null : (
        <ResizablePanelGroup
          key={task.id}
          id={`task-layout-${task.id}`}
          orientation="horizontal"
          onLayoutChanged={(layout) => {
            const artifact = layout["artifact"];
            // 只存有效值：产物栏折叠时它是 0，存下去会把用户上次拖出来的宽度覆盖掉
            // （isValidArtifactPanelSize 与读取侧 resolveArtifactDefaultPercent 同一个口径）
            if (
              isValidArtifactPanelSize(artifact) &&
              userResizeIntentRef.current.isActive(Date.now())
            ) {
              writeLayoutDebounced(task.id, artifact);
            }
            // 用户在分隔条上拖的结果里哪一栏是收起的（拖到下限以下自动折叠 / 从收起态拖开）→ 记忆；
            // 同一个「只认用户意图」的闸：挂载 / 窗口缩放造成的折叠不记。布局残缺（unknown）时不写，免得冲掉记忆
            const collapsedPane = collapsedPaneFromLayout(layout);
            if (collapsedPane !== "unknown" && userResizeIntentRef.current.isActive(Date.now())) {
              rememberSplit(collapsedPane === "none" ? null : collapsedPane);
            }
          }}
        >
          <ResizablePanel
            id="artifact"
            panelRef={artifactPanelRef}
            defaultSize={`${artifactDefaultPercent}%`}
            // 产物标签 20%；浏览器标签激活时换像素下限（960px 窗口下 20% 只有 ~140px，浏览器工具栏没法用，R1-37）
            minSize={resolveTaskLeftPaneMinSize(leftTab === "browser")}
            maxSize={`${ARTIFACT_PANEL_MAX_PERCENT}%`}
            // 可折叠：拖到 minSize 以下自动折叠成 0、或点头部的折叠按钮；
            // 事件流栏不设 maxSize（默认 100%），折叠后才能把整行宽度吃满
            collapsible
            collapsedSize={0}
            onResize={(size) =>
              setArtifactCollapsed(isArtifactCollapsedSize(size.asPercentage))
            }
          >
            {/* 折叠态面板子树仍挂载（宽度 0）：加 inert 让它退出 Tab 序与读屏（R9a-06） */}
            <div className="flex h-full flex-col" inert={artifactCollapsed}>
            <LeftPaneSwitch value={leftTab} onChange={onLeftTabChange} />
            {/* 浏览器标签下产物区只是隐藏、不卸载（ArtifactPanel 内部状态 / 滚动位置保留） */}
            <div className={cn("flex min-h-0 flex-1 flex-col", leftTab === "browser" && "hidden")}>
              <ActionWorkbenchHeader
                actions={task.actions}
                selectedActionId={selectedActionId}
                onSelectAction={setSelectedActionId}
              />
              <div className="min-h-0 flex-1">
                {selectedAction ? (
                  <ArtifactPanel
                    // P1：按 action.id remount——切 action 时彻底重置内部产物状态
                    // （content/revisions/diff/filename），避免「Header 身份已切到新
                    // action、正文/filename 还停在旧 action」的错误配对。
                    key={selectedAction.id}
                    action={selectedAction}
                    taskId={task.id}
                    // V0.6.28 / V0.10：相对路径链接的解析基准回退链——
                    // 1) action.cwd 快照（写入时基准，中途加仓后也不会漂）
                    // 2) task.workCwd（hydrate 算出的当前工作区：隔离=worktree、非隔离=原仓）
                    // 3) getEffectiveCwd(repoPaths)（最老兜底）
                    // 缺 cwd 的老隔离 action 若直接跳到 3、会把链接拼到原仓而非 worktree 副本
                    baseDir={
                      selectedAction.cwd ??
                      task.workCwd ??
                      getEffectiveCwd(task.repoPaths)
                    }
                    // 多仓 task：仓短名清单给路径前缀校验用（agent 漏写仓名前缀的
                    // 路径不渲染链接、点了必 404）；单仓不传 = 不校验
                    // V0.10 隔离 task：cwd 是 worktrees/<taskId>、原仓库路径不在其下、
                    // 短名 = worktree 子目录名（getUniqueRepoDirNames、跟 server 同源）
                    repoShortNames={artifactRepoShortNames}
                    onArtifactRefClick={handleArtifactRefClick}
                    canShareToGroup
                    groupName={task.feishuGroupChatName}
                    chatId={task.feishuGroupChatId}
                    verificationRuns={verificationRuns}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                    <Sparkles className="mr-2 size-4" />
                    {task.actions.length === 0
                      ? "推进后、action 产物显示在这里"
                      : "选一个 action 查看其产物"}
                  </div>
                )}
              </div>
            </div>
            {/* 浏览器只在它的标签下渲染：没打开过的用户零开销；切走即卸载（视图 detach，会话仍在主进程里） */}
            {leftTab === "browser" && (
              <div className="min-h-0 flex-1">
                <BrowserPanel
                  taskId={task.id}
                  onClose={closeBrowserPane}
                  maximized={eventStreamCollapsed}
                  onToggleMaximize={toggleBrowserMaximize}
                  coverTarget="事件流"
                />
              </div>
            )}
            </div>
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel
            id="event-stream"
            panelRef={eventStreamPanelRef}
            defaultSize={`${100 - artifactDefaultPercent}%`}
            // 像素下限：低于 ~320px 表格 / 答题卡 / 搜索框全部失效（以前是 20%、默认窗口里实际只有 ~307px）
            minSize={`${EVENT_STREAM_MIN_PX}px`}
            // 可折叠：拖到下限一半以下自动折叠成 0、或点头部的折叠按钮；折叠后产物栏（maxSize 100%）吃满整行
            collapsible
            collapsedSize={0}
            onResize={(size) => {
              const collapsed = isArtifactCollapsedSize(size.asPercentage);
              // 不管谁展开的（拖分隔条 / 头部按钮 / 放大按钮还原）：事件流重新露出来，「放大造成的折叠」就结束了
              if (!collapsed) browserMaximizedRef.current = false;
              setEventStreamCollapsed(collapsed);
            }}
            // Panel 内层默认 overflow:auto（内联样式）：折叠成 0 宽时内容（固定 min-width）会冒出横向滚动条，折叠态改成直接裁掉
            style={eventStreamCollapsed ? { overflow: "hidden" } : undefined}
          >
            {/* 内容固定按至少 EVENT_STREAM_MIN_PX 排版、折叠时只是被外层裁掉——不重排：
                0 宽下每个字一行会让事件流的滚动位置 / 虚拟列表高度缓存全乱，展开后回不到原位。
                折叠态子树 inert：退出 Tab 序与读屏（含底部输入条） */}
            <aside
              className="flex h-full flex-col"
              style={{ minWidth: EVENT_STREAM_MIN_PX }}
              inert={eventStreamCollapsed}
            >
              {/* Composer session 包住事件流与输入区：行内编辑器 / 输入条共用 @ 引用与 ↑ 历史（与 ChatView 同款） */}
              <ComposerSessionProvider value={composerSession}>
              {/* 事件流 + 输入区的装配在 ConversationPane（与 chat 主区同一个组件）：容器只给 task 独有的那几项。
                  行内回复类动作（重发 / 重新生成 / 引用 / 放回输入框 / 错误卡重试）+ task 独有的重新推进，与 chat 同一份实现、同一条注入路径。
                  live 整体交给 Pane：运行态（必须传，漏了会让运行中的长 shell / subagent 被当成脏数据渲染成「已中断」；
                  旁路答疑的 run 不并入，Q5-01）、事件写盘失败的红条（SSE storage_degraded）、后台子代理清单。
                  输入区：V0.13.x 统一「跟 AI 说」入口——单一消息语义、AI 自主二分类（服务端按状态附交卷上下文）；
                  待送达队列条在输入区上方；会话里已设的定时条由 Dock 自带；已合入 / 已放弃（只读终态）只隐藏输入条本体，队列条 / 定时条照常 */}
              <ConversationPane
                task={task}
                live={live}
                controlsRef={streamControlsRef}
                streamActions={streamActions}
                channel={conversationChannel}
                apiRef={composerApiRef}
                stream={{
                  // 输入区乐观占位：只喂当前任务的行（hooks/use-task-channel 已按 taskId 过滤）；
                  // 与 chat 的「立即发送途中」同一分类（正式气泡 + 底部进度行），排队发送不放占位
                  pendingLocalReplies: taskPendingReplies,
                  onPrependEvents: handlePrependEvents,
                  onTaskUpdate: absorbTask,
                }}
                dock={{
                  hideComposer: !composerAvailable,
                  queue: <TalkQueueBanner task={task} talkQueue={talkQueue} />,
                  leading: (ctx) => (
                    <TaskTalkLeading
                      task={task}
                      talkModel={talkModel}
                      busy={ctx.busy}
                      isRunning={live.mainRunActive}
                      // 保活挂着时放开「换模型」（提供方仍锁：切家要重建会话）
                      keepAliveIdle={keepAliveIdle}
                      submitting={ctx.submitting}
                    />
                  ),
                }}
              />
              </ComposerSessionProvider>
            </aside>
          </ResizablePanel>
        </ResizablePanelGroup>
        )}
      </div>

      {/* V0.13.x：ask_user 答题已内联进事件流（AskUserInlineCard、EventStream 内分流）、
          模态 AskUserDialog 淘汰（用户拍板「弹窗挡整屏不合理」） */}

      {/* 推进 dialog */}
      <AdvanceDialog
        open={advanceDialogOpen}
        onOpenChange={(open) => {
          setAdvanceDialogOpen(open);
          // 关掉时清预填，避免下次手动推进仍带旧 bug 指令；上次失败原因也一并作废
          if (!open) {
            setAdvancePrefill(null);
            setAdvanceError(null);
          }
        }}
        task={task}
        prefill={advancePrefill}
        submitError={advanceError}
        onTaskUpdate={absorbTask}
        onSubmit={handleDialogSubmit}
        submitting={starting}
      />

      {/* V0.6.6 编辑任务 dialog；onSaved 走 absorbTask（直接 setTask 会被
          PATCH 响应的全量 events 冲掉已分页历史、懒加载契约打穿） */}
      <EditTaskDialog
        open={editDialogOpen}
        onOpenChange={setEditDialogOpen}
        task={task}
        onSaved={absorbTask}
      />
    </div>
  );
};

// useSearchParams 必须包 Suspense（Next 15 构建约束 missing-suspense）
const TaskDetailPageWithSuspense = () => (
  <Suspense fallback={<LoadingState variant="block" />}>
    <TaskDetailPage />
  </Suspense>
);

export default TaskDetailPageWithSuspense;
