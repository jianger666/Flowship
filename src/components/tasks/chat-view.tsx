"use client";

/**
 * ChatView：chat 模式 task 详情布局（V0.6.0.1 重新引入、对齐 V0.5 体验）
 *
 * 跟正经 task 模式（page.tsx 的 ResizablePanelGroup）的区别：
 *   - 不展示 ActionTimeline / ArtifactPanel / ContextDocs / MCP 面板 / repo / branch / role
 *   - 不展示推进 / 再聊聊 / 终结 / 删除按钮（chat 就是临时聊、删除走首页卡片入口）
 *   - 只有 ConversationPane（事件流 + 底部输入区，与 task 页右栏同一个组件）、用户随时发消息
 *
 * 跟 V0.5 ChatView 的区别：
 *   - 字段对齐 V0.6：task.runStatus 取代 task.status、不再依赖 phases
 *   - SSE 走 watchTaskStream（统一通道、复用 task-runner publish）
 *   - 客户端用 sendChatReply、后端 chat-reply 路由
 *
 * 组件高度自治：
 *   - 内部订阅 SSE（useConversationLive，与 task 页共用）、内部管 isSubmitting / 排队 ledger
 *   - 父组件只负责 task state 同步（onTaskUpdate / onEventAppend）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { toast } from "sonner";

import { BrowserToggleButton } from "@/components/browser/browser-toggle-button";
import { ChatBrowserSplit } from "@/components/browser/chat-browser-split";
import { useChatBrowserPane } from "@/components/browser/use-chat-browser-pane";
import { ChatProviderModelPicker } from "@/components/tasks/chat-provider-model-picker";
import { BranchSwitcher } from "@/components/tasks/branch-switcher";
import { TaskChangesPanel } from "@/components/tasks/task-changes-panel";
import { TaskFolderIconButton } from "@/components/tasks/task-utility-actions";
import {
  ChatWorkdirPicker,
  type ChatWorkdirPickerHandle,
} from "@/components/tasks/chat-workdir-picker";
import { ChatMcpPicker } from "@/components/tasks/chat-mcp-picker";
import { ArchivedNotice } from "@/components/tasks/archived-bar";
import { ChatQueueBanner } from "@/components/tasks/chat-queue-banner";
import type { StreamActionsValue } from "@/components/tasks/event-stream/stream-actions";
import {
  buildComposerSessionValue,
  ComposerSessionProvider,
} from "@/components/composer-session";
import { ConversationPane } from "@/components/conversation-pane";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useConversationLive } from "@/hooks/use-conversation-live";
import { useReplyActions } from "@/hooks/use-reply-actions";
import { useStopControl } from "@/hooks/use-stop-control";
import type { ComposerApi } from "@/lib/composer-api";
import { isKeepAliveWaitPending } from "@/lib/wait-display";
import { makeChatSend, type ConversationChannel } from "@/lib/conversation-channel";
import type { LiveStreamControls } from "@/lib/conversation-live";
import { useDialog } from "@/hooks/use-dialog";
import {
  clearChatOpLedger,
  dispatchChatOp,
  getChatOpLedger,
  subscribeChatOp,
} from "@/lib/chat-op-ledger";
import { fingerprintFromChatSendArgs } from "@/lib/chat-payload-fingerprint";
import { hasPendingBubbleContent } from "@/lib/chat-pending-display";
import { projectPendingForStream } from "@/lib/stream-pending";
import { runEditRewind, type EditRewindOutcome } from "@/lib/edit-rewind-flow";
import {
  REWIND_BUSY_NOTICE,
  rewindFailureToast,
  runExclusiveRewind,
} from "@/lib/rewind-failure";
import {
  allocClientChatQueueItemId,
  findReusableUncertainOperation,
  initialProductState,
  projectPendingUncertain,
  shouldHideLocalPlaceholder,
  type ChatOpState,
  type ChatOperation,
} from "@/lib/chat-pending-reconcile";
import {
  commitHttpChatReject,
  commitHttpChatReply,
  shouldApplyTaskUpdateForOperation,
  shouldReleaseSubmitLock,
} from "@/lib/chat-submit-controller";
import { effectiveQueueCount, nextQueueAutoOpenTickForPending } from "@/lib/queue-banner";
import { prepareRunArgs } from "@/lib/run-args";
import { findPendingAskEvent } from "@/lib/ask-pending";
import { pendingAskIdOf } from "@/lib/ask-reveal";
import { useRevealOnNewAsk } from "@/hooks/use-reveal-on-new-ask";
import { deriveChatHeaderRunBadge } from "@/lib/task-header-status";
import {
  ApiRequestError,
  rewindChatToEvent,
  sendChatReply,
  stopTask,
  updateTaskFields,
  type ImagePayload,
  type RewoundResult,
  type TaskEventMeta,
} from "@/lib/task-store";
import { canCommitTaskSnapshot, commitTaskDeleted } from "@/lib/task-terminal";
import { promoteSidebarChat } from "@/lib/view-memory";
import type { Task, TaskEvent } from "@/lib/types";

interface Props {
  task: Task;
  // 父组件持 task state、ChatView 把最新 task / event 推回去（SSE 增量驱动）
  onTaskUpdate: (next: Task) => void;
  /**
   * 追加一条 SSE 事件进本地 events。meta.replay = bootstrap 回放的历史尾部事件（不是刚发生的）——
   * 父组件据此丢弃「比本地窗口首条还早」的回放事件（评审 N5，见 task-store.appendTaskEvent）
   */
  onEventAppend: (ev: TaskEvent, meta?: TaskEventMeta) => void;
  /**
   * 回退成功后、响应体直给的回退标记：父级据此把本地事件窗口对齐到这次回退
   * （不依赖标记 info 事件写入 / SSE 到达）。不传 = 只靠事件流里的标记。
   */
  onRewound?: (rewound: RewoundResult) => void;
  // v1.0.x 事件懒加载：上拉分页拉到的更早事件、插到父组件事件列表头部
  onPrependEvents?: (events: TaskEvent[]) => void;
  /** task_deleted / watch 410 → 清本地态后通知父级（setTask null + 侧栏失效） */
  onTaskDeleted?: (taskId: string) => void;
}

/**
 * 本地 Operation 占位（完整 payload + fingerprint）。
 * images / attachments / skillRefs 供 uncertain 同 fingerprint 重发复用。
 * 是否隐藏占位只看 persistence；uncertain 样式派生自 network/terminal 轴。
 */
type PendingLocalReply = ChatOperation & {
  id: string;
  /** 派生投影，给 event-stream 占位行用（非事实源） */
  uncertain?: boolean;
  images?: ImagePayload[];
  attachments?: string[];
  skillRefs?: Array<{ name: string; absPath: string }>;
};

export const ChatView = ({
  task,
  onTaskUpdate,
  onEventAppend,
  onRewound,
  onPrependEvents,
  onTaskDeleted,
}: Props) => {
  // 右侧内置浏览器栏：开合 / 宽度记忆 / 自动展开都收在这个 hook 里（默认收起，没打开过零开销）
  // pendingAskId 要先于 hook 算：浏览器「放大」着切走再切回时 hook 会恢复放大，但此刻有等待回答的提问就不恢复（答题卡在对话栏里）
  // 只看 askId 的上升沿，按 events 引用缓存（流式吐字不重扫）
  const pendingAskId = useMemo(() => pendingAskIdOf(task.events), [task.events]);
  // 「答完保持连接」挂着等用户说话：runStatus 仍是 running，但本轮没在干活——
  // 那几个「运行中不能切」的 footer 选择器（提供方 / 模型 / 工作目录 / 分支 / MCP）都要放行，
  // 切了会懒重启、顺带结束保活。按 events 引用缓存（流式吐字不重扫）
  const keepAliveIdle = useMemo(
    () => isKeepAliveWaitPending(task.events),
    [task.events],
  );
  const browserPane = useChatBrowserPane(task.id, true, { hasPendingAsk: pendingAskId !== null });
  // 浏览器「放大」盖住了对话栏时来了新的待回答提问（答题卡就在被盖住的栏里）→ 自动还原（审核 R8-05 ①）
  useRevealOnNewAsk(pendingAskId, () => browserPane.chatCovered, browserPane.revealChat);
  // 事件流的命令式入口：逐帧变化的实时态（正文流式 / 思考 / shell 直播输出）都住在 SmoothEventStream 里，
  // **不放在 ChatView 里**——放这儿 AI 每吐一帧整个聊天视图都跟着重渲（V11-07，task 页同理）。
  // 帧 → 实时态的翻译（含思考实时态、重连快照对齐）在 lib/conversation-live，与 task 页共用；本组件只握这个 ref。
  const streamControlsRef = useRef<LiveStreamControls | null>(null);
  // 本地「提交中」标记：sendChatReply 飞行期间 disable 输入框、防双击
  // 区别于 task.runStatus="running"（agent 在说话）、这个是请求飞行中、通常 < 1s
  const [isSubmitting, setIsSubmitting] = useState(false);
  // 提交锁绑定 request token——旧 A finally 不得释放 B 的锁
  const submitTokenRef = useRef<string | null>(null);
  // 输入条的命令式入口（引用 / 放回输入框 / 编辑失败放回）：ConversationDock 挂载时填入、事件流行内动作经 useReplyActions 使用
  const composerApiRef = useRef<ComposerApi | null>(null);
  // P5：排队条（第 N 条）；null = 无排队
  const [queuedCount, setQueuedCount] = useState<number | null>(null);
  // 排队条「自动弹开」信号：订阅到的实时 dispatch 里发现「从无到有」时递增（恢复路径不递增，见 onLedgerLive）
  const [queueAutoOpenTick, setQueueAutoOpenTick] = useState(0);
  // Operation ledger（pending + settled + outcomes）——HTTP/SSE 同一 reducer
  const [pendingLocalReplies, setPendingLocalReplies] = useState<
    PendingLocalReply[]
  >([]);
  // 与 pending 同步：onDone 需读最新值（避免闭包陈旧）
  const pendingLocalRepliesRef = useRef(pendingLocalReplies);
  pendingLocalRepliesRef.current = pendingLocalReplies;
  // itemId → 提交那一刻 run 是否已在跑（true = 排队消息）。登记时写、渲染时读；
  // 只有事件处理器写它，写完紧跟的 ledger dispatch 会触发重渲染，读到的一定是新值
  const queuedAtSubmitRef = useRef<Map<string, boolean>>(new Map());
  // settled / outcomes 用 ref（不触发渲染）；与 pending 组成完整 ledger
  const opSettledRef = useRef<string[]>([]);
  const opOutcomesRef = useRef<ChatOpState["outcomes"]>({});
  // 闭包捕获的 taskId——卸载后异步回调先验 terminal
  const taskIdRef = useRef(task.id);
  taskIdRef.current = task.id;
  // 最新 task 快照（给稳定回调读事件窗口 / 仓库绑定，免得每来一条事件就重建回调、让消息行全部重渲）
  const latestTaskRef = useRef(task);
  latestTaskRef.current = task;
  // 回退（含编辑回退）单飞锁（第二轮 review V7-05）：确认后到服务端回退完成要几秒（还原多个仓 + 截断），
  // 期间再点一次会发出第二个 POST、换来红色「已有回退在进行中」，而第一次其实在成功。
  // ref 是锁本身（同步判重、不等渲染），state 给 UI（被回退的那一行转圈、其余行的回退按钮禁用）
  const rewindLockRef = useRef<string | null>(null);
  const [rewindingEventId, setRewindingEventId] = useState<string | null>(null);

  // 全局 prompt / confirm（重命名 / 回退）
  const { prompt, confirm } = useDialog();
  // 未绑仓警示「绑定」→ 打开工作目录选择器
  const workdirPickerRef = useRef<ChatWorkdirPickerHandle | null>(null);
  const onBindWorkdir = useCallback(() => {
    workdirPickerRef.current?.open();
  }, []);

  // Composer session：@ 引用 / ↑ 历史 / 未绑仓警示（靠 Context 注入；与 task 页同一个生成函数）
  const composerSession = useMemo(
    () =>
      buildComposerSessionValue(
        {
          taskId: task.id,
          repoPaths: task.repoPaths,
          events: task.events,
          actions: task.actions,
        },
        { showUnboundBanner: true, onBindWorkdir },
      ),
    [task.id, task.repoPaths, task.events, task.actions, onBindWorkdir],
  );

  // 把 callback ref 化、避免 SSE effect 因为父组件 re-render 反复重连
  const onTaskUpdateRef = useRef(onTaskUpdate);
  const onEventAppendRef = useRef(onEventAppend);
  const onRewoundRef = useRef(onRewound);
  const onTaskDeletedRef = useRef(onTaskDeleted);
  onTaskUpdateRef.current = onTaskUpdate;
  onEventAppendRef.current = onEventAppend;
  onRewoundRef.current = onRewound;
  onTaskDeletedRef.current = onTaskDeleted;

  /**
   * 把 ledger state 投影到组件 UI（仅当前订阅的 task）。
   * 离屏 task 的 dispatch 不会打进这里——subscribe 按 taskId 隔离。
   */
  const applyLedgerToUi = useCallback((state: ChatOpState) => {
    opSettledRef.current = state.settled;
    opOutcomesRef.current = state.outcomes;
    const nextPending: PendingLocalReply[] = state.pending.map((p) => ({
      ...p,
      id: p.id ?? p.itemId,
      uncertain: projectPendingUncertain(p),
    })) as PendingLocalReply[];
    pendingLocalRepliesRef.current = nextPending;
    setPendingLocalReplies(nextPending);
    // 排队条：未落盘的本地占位数（persisted 已有正式气泡，不计）
    const activeCount = nextPending.filter(
      (p) => !shouldHideLocalPlaceholder(p),
    ).length;
    setQueuedCount(activeCount > 0 ? activeCount : null);
  }, []);

  // 订阅到的「实时」dispatch：投影之外，判一下排队条要不要自动弹开（第三轮 review R6-01）。
  // 排队条常驻挂载（0 条返回 null），「从无到有」不能再靠它挂载时的条数比较——只有这里知道
  // 这一次是用户刚发的 / SSE 推来的实时变化；切回会话时的恢复（下面的 applyLedgerToUi 直调）不弹（N1）
  const onLedgerLive = useCallback(
    (state: ChatOpState) => {
      const prevPending = pendingLocalRepliesRef.current;
      applyLedgerToUi(state);
      const nextPending = pendingLocalRepliesRef.current;
      // 「从无到有」才递增 tick；bootstrap 从服务端重建出来的占位（无指纹）不算（Q6-01）——
      // 纯函数、连真实 ledger 的行为测试见 tests/queue-banner.test.ts
      setQueueAutoOpenTick((t) => nextQueueAutoOpenTickForPending(t, prevPending, nextPending));
    },
    [applyLedgerToUi],
  );

  // 切 task：作废提交锁 / 排队快照，订阅当前 task ledger。
  // 实时态（流式 / 思考 / shell 直播）、run latch、后台子代理、存储降级红条的切任务重置在 useConversationLive 里
  useEffect(() => {
    // 切走时作废旧提交锁，避免 A finally 误清 B、也避免 UI 锁残留
    submitTokenRef.current = null;
    setIsSubmitting(false);
    // 排队快照只对「本次挂载内登记的占位」有意义；切走后丢掉，免得越攒越多
    queuedAtSubmitRef.current = new Map();
    // 立即投影当前 ledger，再订阅后续 dispatch
    applyLedgerToUi(getChatOpLedger(task.id));
    return subscribeChatOp(task.id, onLedgerLive);
  }, [task.id, applyLedgerToUi, onLedgerLive]);

  // SSE 订阅 + 实时态（正文流式 / 思考 / shell 直播 / run latch / 重连快照 / 存储降级 / 后台子代理 / toast）：
  // 帧 → 状态的翻译与 task 页共用同一份（lib/conversation-live），这里只给 sink（落到父级 task state 的出口）
  // 和「chat 独有的帧」——operation ledger 的三种帧（queue_failed / message_op / queue_state），
  // 以及 user_reply / done / 任务被删时与 ledger 的联动。
  const live = useConversationLive({
    kind: "chat",
    taskId: task.id,
    runStatus: task.runStatus,
    enabled: true,
    controlsRef: streamControlsRef,
    sink: {
      // task 快照提交前验 sticky terminal（卸载后迟到回调也不复活）
      absorbTask: (t) => {
        if (!canCommitTaskSnapshot(t.id)) return;
        onTaskUpdateRef.current(t);
      },
      appendEvent: (ev, meta) => onEventAppendRef.current(ev, meta),
      // 父级会再调 commitTaskDeleted；此处先清本地，父级负责 sticky + 列表
      // 若父级未挂 onTaskDeleted，本处仍保证 sticky（双保险）
      deleted: (deletedId) => {
        if (onTaskDeletedRef.current) {
          onTaskDeletedRef.current(deletedId);
        } else {
          commitTaskDeleted(deletedId);
        }
      },
      currentUpdatedAt: () => latestTaskRef.current.updatedAt,
    },
    extra: {
      // user_reply → 标 persisted（非终态），不写 delivered
      // SSE 绑当前 watch task.id，显式传入（不靠可变 ref 推断）
      onEvent: (ev) => {
        if (ev.kind === "user_reply") {
          dispatchChatOp(task.id, { type: "user_reply", ev });
        }
      },
      // 整队作废 → reducer 记 failed（清占位，气泡消失）。
      // 只有磁盘写入失败这种真事故才弹 toast；「气泡消失」本身只说「没了」不说「去哪了」，
      // 所以 stop / run 出错清掉的排队消息由服务端另落一张「未送达」卡（可复制 / 放回输入框，Q6-02），
      // 不靠这里弹窗；「立即发送」不清队（其余排队条放回），也不打扰。
      onQueueFailed: (itemIds, reason) => {
        dispatchChatOp(task.id, { type: "queue_failed", itemIds });
        if (
          itemIds.length > 0 &&
          (reason === "persist_failed" || reason === "flush_error")
        ) {
          toast.error(
            reason === "persist_failed"
              ? `${itemIds.length} 条消息因磁盘写入失败未发送`
              : `${itemIds.length} 条排队消息发送失败、请重新发送`,
          );
        }
      },
      // message_op 成功/失败终态
      onMessageOp: ({ itemId, phase, outcome }) => {
        dispatchChatOp(task.id, {
          type: "message_op",
          itemId,
          phase,
          outcome,
        });
      },
      // 重连 bootstrap → 含 operationSnapshot，ghost 不写 delivered（静默对齐、不弹）
      onQueueState: (serverItemIds, recentSettled, operationSnapshot) => {
        dispatchChatOp(task.id, {
          type: "queue_state",
          serverItemIds,
          recentSettled,
          operationSnapshot,
        });
      },
      // done 帧：共享层已按 plan 清完流式 / 思考，随后吸收快照并放 run latch；这里只管 ledger——
      // done_clear 只清已有明确终态的占位，无终态保持 uncertain/persisted（静默、不弹）。
      // 旁路 run 的 done / 过期快照与本会话的 ledger 无关
      onDone: (t, _ok, plan) => {
        if (!plan.clearStreaming || !plan.absorbSnapshot) return;
        const remaining = pendingLocalRepliesRef.current.length;
        if (
          remaining > 0 &&
          (t.runStatus === "idle" || t.runStatus === "error")
        ) {
          dispatchChatOp(task.id, { type: "done_clear" });
        } else {
          const active = pendingLocalRepliesRef.current.filter(
            (p) => !shouldHideLocalPlaceholder(p),
          ).length;
          setQueuedCount(active > 0 ? active : null);
        }
      },
      // task_deleted / watch 410：共享层已清完实时态，这里清 ledger（随后走 sink.deleted）
      onTaskDeleted: (deletedId) => {
        dispatchChatOp(deletedId, { type: "clear_all" });
        clearChatOpLedger(deletedId);
      },
    },
  });
  // run 进行中 latch（见 useConversationLive）。runActiveRef 是它的 ref 镜像：
  // 稳定回调（提交 / 停止）读它，不必把 runActive 放进依赖、免得每次 run 状态变化重建回调
  const { runActive, runActiveRef } = live;

  // 是否渲染本地占位只看 persistence（与 terminal/network 轴正交）；
  // 展示分类 mode（立即发送 / 排队 / 状态不明）见 lib/chat-pending-display：
  // 排队与否取「提交那一刻 run 是否在跑」的快照（登记时记入 queuedAtSubmitRef），
  // 不能渲染时看 runActive——受理（running）早于 user_reply 落盘，会把立即发送误判成排队、气泡来回闪。
  // 没登记过的占位才退回「当前 run 是否在跑」兜底——它们来自重连 bootstrap 按服务端快照重建
  // （切走再切回 / 第二窗口；ledger 是纯内存，**没有**任何刷新后的持久化恢复）。
  // 重建的占位没有正文（快照只有 itemId + phase），画出来是空白的虚线气泡 + 空编辑框（V1-07），
  // 所以没有内容可画的不送进事件流；它仍在 ledger 里、计入排队数，排队条会去服务端拉带正文的清单。
  // 投影（visible / mode / local 的口径）在 lib/stream-pending.projectPendingForStream（纯函数、有单测）：
  // local = 本窗口本次挂载内登记过的才是「用户刚按了回车」（事件流据此提交即到底），
  // bootstrap 重建的占位没登记过 → false，出现时不能把正在翻历史的人拽到底部（R5-03）
  const pendingForStream = useMemo(
    () =>
      projectPendingForStream(pendingLocalReplies, {
        visible: (p) => !shouldHideLocalPlaceholder(p) && hasPendingBubbleContent(p),
        queuedAtSubmit: queuedAtSubmitRef.current,
        runActive,
      }),
    [pendingLocalReplies, runActive],
  );

  // 用户回复：允许 running 时入队（P5）；返回 false = 失败（调用方保留草稿）。
  // 这是「提交」本体；对外的 handleUserReply 在它外面多包了一层「兑现受理前点过的停止」（见 handleStop 附近）
  const submitUserReply = useCallback(
    async (
      text: string,
      images?: ImagePayload[],
      attachments?: string[],
      skillRefs?: Array<{ name: string; absPath: string }>,
    ): Promise<boolean> => {
      // 请求发起时捕获不可变 owner——迟到回调禁止读 taskIdRef.current 定账
      const operationTaskId = task.id;
      // 已 deleted → 丢弃（含卸载后在飞 async）
      if (!canCommitTaskSnapshot(operationTaskId)) return false;

      const args = prepareRunArgs(task);
      // prepareRunArgs 已 toast；返回 false 让调用方保留草稿+附件
      if (!args) return false;

      // fingerprint 判定 retry identity；改 payload → 新 id
      // 纯附件消息不放占位文案（2026-07-20 用户拍板）——缩略图/chip 本身就是内容
      const displayText = text;
      const payloadFingerprint = fingerprintFromChatSendArgs({
        text,
        images,
        attachments,
        skills: skillRefs,
      });
      // 从该 task 的 ledger 读（可能离屏后仍有 uncertain）
      const reuseUncertain = findReusableUncertainOperation(
        getChatOpLedger(operationTaskId).pending,
        payloadFingerprint,
      );
      let clientItemId =
        reuseUncertain?.itemId ?? allocClientChatQueueItemId();

      // 提交这一刻 run 是否已在跑：是 → 这条是排队消息（别在渲染时再判，见 pendingForStream 注释）
      const queuedNow =
        task.runStatus === "running" || runActiveRef.current;
      const registerOp = (itemId: string) => {
        queuedAtSubmitRef.current.set(itemId, queuedNow);
        dispatchChatOp(operationTaskId, {
          type: "register",
          op: {
            id: itemId,
            itemId,
            payloadFingerprint,
            ...initialProductState(),
            text,
            displayText,
            images,
            attachments,
            skillRefs,
          },
        });
      };

      if (!reuseUncertain) {
        registerOp(clientItemId);
      }

      /** 单次 POST；payload_mismatch 时外层转新 id 重试一次 */
      const postOnce = async (itemId: string): Promise<boolean> => {
        const result = await sendChatReply(
          operationTaskId,
          text,
          images,
          attachments,
          {
            apiKey: args.apiKey,
            model: args.model,
          },
          skillRefs,
          itemId,
          payloadFingerprint,
        );
        // operation 所属 task 已删——不复活；草稿可丢
        if (!canCommitTaskSnapshot(operationTaskId)) {
          return true;
        }
        // HTTP → ledger 仲裁清草稿；owner=operationTaskId
        const committed = commitHttpChatReply({
          operationTaskId,
          clientItemId: itemId,
          result,
        });
        if (committed.persistWarning) {
          toast.error(
            `消息已送达但记录保存失败：${committed.persistWarning}`,
          );
        }
        // 只有当前页仍是 A 才推父级 task 快照（防止把 B 切回 A）
        if (
          committed.task &&
          canCommitTaskSnapshot(committed.task.id) &&
          shouldApplyTaskUpdateForOperation(
            taskIdRef.current,
            operationTaskId,
          )
        ) {
          onTaskUpdateRef.current(committed.task);
        }
        if (committed.clearDraft) {
          promoteSidebarChat(operationTaskId);
        }
        return committed.clearDraft;
      };

      // 锁绑定本请求 token
      const submitToken = allocClientChatQueueItemId();
      submitTokenRef.current = submitToken;
      setIsSubmitting(true);
      try {
        try {
          return await postOnce(clientItemId);
        } catch (err) {
          // 同 id payload 不同 → 提示并转新 id 重发一次
          if (
            err instanceof ApiRequestError &&
            err.code === "payload_mismatch"
          ) {
            toast.message("上一条同 id 消息内容不同，已改用新 id 重发");
            dispatchChatOp(operationTaskId, {
              type: "payload_mismatch",
              itemId: clientItemId,
            });
            clientItemId = allocClientChatQueueItemId();
            registerOp(clientItemId);
            try {
              return await postOnce(clientItemId);
            } catch (retryErr) {
              err = retryErr;
            }
          }

          if (!canCommitTaskSnapshot(operationTaskId)) {
            // 已删：不保留草稿打扰
            return true;
          }

          // 4xx 业务拒绝 / 网络不确定都走同一 reducer
          const status =
            err instanceof ApiRequestError ? err.status : undefined;
          const isBizReject =
            typeof status === "number" && status >= 400 && status < 500;
          if (isBizReject) {
            commitHttpChatReject({
              operationTaskId,
              clientItemId,
              kind: "biz",
            });
            toast.error(`回复失败：${(err as Error).message}`);
            return false;
          }
          const net = commitHttpChatReject({
            operationTaskId,
            clientItemId,
            kind: "network",
          });
          // SSE 终态先到 → clearDraft=true，视为已接受
          if (net.clearDraft) {
            return true;
          }
          toast.message("发送状态未知、正在确认…");
          return false;
        }
      } finally {
        // 只有本 token 仍是当前锁才释放——旧 A 不得解开 B
        if (shouldReleaseSubmitLock(submitTokenRef.current, submitToken)) {
          submitTokenRef.current = null;
          setIsSubmitting(false);
        }
      }
    },
    [task, runActiveRef],
  );

  // 停止当前正在跑的 chat agent（「停止中」转圈 / 受理前点停止的延迟兑现都在外面的 useStopControl 里）
  const stopAgentCore = useCallback(async (): Promise<boolean> => {
    try {
      const latest = await stopTask(task.id);
      // 流式正文 / 思考到此为止（shell 直播缓冲随随后的 done 帧收尾）
      streamControlsRef.current?.clearStreaming();
      streamControlsRef.current?.clearThinking();
      // stop 后只清已有明确终态；其余等 queue_failed / message_op
      const result = dispatchChatOp(task.id, { type: "done_clear" });
      if (canCommitTaskSnapshot(latest.id)) {
        onTaskUpdateRef.current(latest);
      }
      if ((result.clearedIds ?? []).length > 0) {
        toast.message(
          `已确认 ${(result.clearedIds ?? []).length} 条消息终态`,
        );
      }
      return true;
    } catch (err) {
      toast.error(`停止失败：${(err as Error).message}`);
      return false;
    }
  }, [task.id]);

  // 停止键（含「受理前点停止」的延迟兑现）：chat / task 同一份，见 hooks/use-stop-control。
  // 读 ref 不读 state：回调保持稳定，且 ref 与提交锁 / run latch 同步更新、不会读到上一帧的值。
  const stopControl = useStopControl({
    taskId: task.id,
    stopCore: stopAgentCore,
    isSubmitting: () => submitTokenRef.current !== null,
    isRunActive: () => runActiveRef.current,
    // 任务已删同理（stop 只会 404 弹一条多余的错）
    isAlive: () => canCommitTaskSnapshot(task.id),
  });

  // 会话通道：把「怎么把话交给服务端 / 怎么停」交给共享的输入条与行内动作（见 lib/conversation-channel）。
  // send = 提交本体 + 提交落地后兑现受理前点过的停止（没发出去不 stop——没有 run 可停，草稿由调用方保留）。
  const settleAfterSend = stopControl.settleAfterSend;
  const stopNow = stopControl.stopNow;
  const chatChannel = useMemo<ConversationChannel>(
    () => ({
      send: makeChatSend({ submit: submitUserReply, settleAfterSend }),
      submitting: isSubmitting,
      stop: stopControl.handleStop,
      stopping: stopControl.stopping,
    }),
    [submitUserReply, settleAfterSend, isSubmitting, stopControl.handleStop, stopControl.stopping],
  );

  // 重命名对话
  const handleRename = useCallback(async () => {
    const next = await prompt({
      title: "重命名对话",
      defaultValue: task.title,
      placeholder: "对话名称",
      validate: (v) => (v.trim() ? "" : "名称不能为空"),
    });
    if (next === null || next === task.title) return;
    try {
      const updated = await updateTaskFields(task.id, { title: next });
      onTaskUpdateRef.current(updated);
    } catch (err) {
      toast.error(`重命名失败：${(err as Error).message}`);
    }
  }, [prompt, task.id, task.title]);

  // P3：回退（「回退到这里」按钮保留；会话改动面板已砍）
  const handleRewind = useCallback(
    async (eventId: string) => {
      // 已有回退在进行（含编辑回退）：连确认框都不弹——再确认一次只会换来服务端的「已有回退在进行中」
      if (rewindLockRef.current !== null) {
        toast.info(REWIND_BUSY_NOTICE);
        return;
      }
      const hasNonGitRepos = (latestTaskRef.current.nonGitRepoPaths?.length ?? 0) > 0;
      const gitRepoNames = (latestTaskRef.current.repoPaths ?? []).filter(
        (p) => !(latestTaskRef.current.nonGitRepoPaths ?? []).includes(p),
      );
      const taskEvents = latestTaskRef.current.events ?? [];
      const targetIdx = taskEvents.findIndex((e) => e.id === eventId);
      const removedEvents = targetIdx >= 0 ? Math.max(0, taskEvents.length - targetIdx - 1) : 0;
      const impactParts: string[] = [];
      if (removedEvents > 0) {
        impactParts.push(`将移除该节点之后的 ${removedEvents} 条事件记录`);
      }
      if (gitRepoNames.length > 0) {
        impactParts.push(`恢复 ${gitRepoNames.length} 个 Git 仓库工作区到该时刻`);
      }
      if (hasNonGitRepos) {
        impactParts.push("已绑定的普通目录不参与文件回退、保持原样");
      }
      const ok = await confirm({
        title: "回退到这里？",
        description:
          `${impactParts.length > 0 ? `${impactParts.join("；")}。` : ""}` +
          "未提交的改动会被覆盖；原暂存区（staged/unstaged）区分无法恢复，回退后的内容可能全部处于已暂存状态。",
        destructive: true,
        confirmLabel: "确认回退",
      });
      if (!ok) return;
      // 确认框开着的这段时间别处（编辑回退）可能已经起了回退：锁没抢到就直接提示，不发第二个 POST
      const outcome = await runExclusiveRewind(
        rewindLockRef,
        eventId,
        setRewindingEventId,
        async () => {
          // 回退要几秒：给个 loading toast，成败都用同一个 id 就地换成结果（V7-05：原来整段零反馈）
          const toastId = toast.loading("正在回退…");
          try {
            const {
              task: latest,
              refreshRequired,
              rewound,
              cleanupSkippedRepos,
            } = await rewindChatToEvent(task.id, eventId);
            // 响应体里的回退标记先于 task 快照应用：标记事件写失败 / SSE 没到时，本地也能截掉被删的后半段
            if (rewound) onRewoundRef.current?.(rewound);
            if (!latest || refreshRequired) {
              // 回退已提交但服务端读 task 失败：勿 onTaskUpdate(null)，提示用户刷新
              if (cleanupSkippedRepos && cleanupSkippedRepos.length > 0) {
                toast.warning(
                  `已回退，但 ${cleanupSkippedRepos.length} 个仓库跳过新建文件清理，请刷新并核对工作区残留文件`,
                  { id: toastId },
                );
              } else {
                toast.success("已回退，请刷新查看最新状态", { id: toastId });
              }
              return;
            }
            onTaskUpdateRef.current(latest);
            if (cleanupSkippedRepos && cleanupSkippedRepos.length > 0) {
              toast.warning(
                `已回退，但 ${cleanupSkippedRepos.length} 个仓库跳过新建文件清理，请核对工作区残留文件`,
                { id: toastId },
              );
            } else {
              toast.success("已回退", { id: toastId });
            }
          } catch (err) {
            // 按服务端 409 的稳定 code 选提示（V7-06），不再匹配中文报错文案
            toast.error(rewindFailureToast(err, "rewind"), { id: toastId });
          }
        },
      );
      if (!outcome.ran) toast.info(REWIND_BUSY_NOTICE);
    },
    [confirm, task.id],
  );

  // 编辑已发送的消息（Codex / Cursor IDE 式）的「回退」那一半——编排在 lib/edit-rewind-flow（确认 → 停 → 回退(mode:edit，
  // 409 短重试) → 应用回退标记与新 task，行为有单测），这里只把真实依赖接上。回退成功返回 ok，
  // useReplyActions.editInPlace 随后把编辑后的内容作为新消息发出——被编辑的消息及之后的对话就这样被替换。
  // 回调身份稳定：一律读 ref 里的最新值、不把 task 放进依赖
  const handleEditRewind = useCallback(
    (ev: TaskEvent): Promise<EditRewindOutcome> =>
      runEditRewind(ev, {
        getTask: () => latestTaskRef.current,
        getTaskId: () => taskIdRef.current,
        isRunActive: () => runActiveRef.current,
        lockHeld: () => rewindLockRef.current !== null,
        runExclusive: (eventId, fn) =>
          runExclusiveRewind(rewindLockRef, eventId, setRewindingEventId, fn),
        confirm,
        stopNow,
        rewind: rewindChatToEvent,
        isConflict: (err) => err instanceof ApiRequestError && err.status === 409,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        onRewound: (rewound) => onRewoundRef.current?.(rewound),
        onTaskUpdate: (next) => onTaskUpdateRef.current(next),
        notify: toast,
      }),
    [confirm, stopNow, runActiveRef],
  );

  // C：待发送气泡直改 / 直删（服务端队列 + 本地 ledger 乐观更新）。
  // 成功 / 已发出都静默（气泡变化本身就是反馈）；真失败才弹 error。
  const handleEditPending = useCallback(
    async (itemId: string, newText: string): Promise<boolean> => {
      try {
        const { updateChatQueueItem } = await import("@/lib/task-store");
        const updated = await updateChatQueueItem(task.id, itemId, newText);
        setPendingLocalReplies((prev) =>
          prev.map((p) =>
            (p.itemId ?? p.id) === itemId
              ? { ...p, displayText: updated.displayText, text: updated.displayText }
              : p,
          ),
        );
        return true;
      } catch (err) {
        const msg = (err as Error).message;
        // 已发出就静默删掉本地占位、对齐现实（正式气泡已在事件流）
        if (msg.includes("找不到") || msg.includes("404")) {
          dispatchChatOp(task.id, { type: "queue_failed", itemIds: [itemId] });
        } else {
          toast.error(`更新失败：${msg}`);
        }
        return false;
      }
    },
    [task.id],
  );

  const handleDeletePending = useCallback(
    (itemId: string) => {
      void (async () => {
        try {
          const { removeChatQueueItems } = await import("@/lib/task-store");
          await removeChatQueueItems(task.id, [itemId]);
        } catch (err) {
          toast.error(`删除失败：${(err as Error).message}`);
          return;
        }
        // SSE queue_failed 会再清一次、幂等无害；先乐观清、气泡立刻消失
        dispatchChatOp(task.id, { type: "queue_failed", itemIds: [itemId] });
      })();
    },
    [task.id],
  );

  // 事件流行内回复类动作（重发 / 重新生成 / 错误卡重试 / 引用 / 放回输入框 / 原地编辑）：
  // 实现在 useReplyActions（chat / task 同一份），发送走本容器的通道、碰输入框走 composerApiRef。
  // enabled = !isSubmitting：发送飞行期间短暂关掉行内动作（编辑器本身不锁，防双发靠 Dock 的同步提交闩 + 发送键 disabled）。
  // editRewind 是 chat 独有（服务端 rewind 路由只接 chat）：给了才有「原地编辑」，见 ReplyActions.editInPlace
  const replyActions = useReplyActions({
    kind: "chat",
    taskId: task.id,
    events: task.events,
    available: true,
    channel: chatChannel,
    apiRef: composerApiRef,
    editRewind: handleEditRewind,
  });

  // 事件流行内动作注入（Context，免得为一个按钮往 EventStream 加一路 prop）
  const streamActions = useMemo<StreamActionsValue>(
    () => ({
      // source = 错误卡判定出的「触发失败那一轮的用户消息」；没传才退回最后一条（单点判定见 resolveErrorRecovery）
      onRetryLastMessage: replyActions.retry,
      onRestoreDraft: replyActions.restoreToInput,
      reply: replyActions,
    }),
    [replyActions],
  );

  // 头部运行态徽标：AI 提问等你回答时 runStatus 仍是 running，徽标写「待回答」而不是「运行中」
  // （与底部状态行「等你回答」同口径，R3-03）。只取布尔、按 events 引用缓存，流式吐字不重扫
  const awaitingAsk = useMemo(
    () => !!findPendingAskEvent(task.events),
    [task.events],
  );
  const headerRunBadge = deriveChatHeaderRunBadge(
    task.runStatus,
    awaitingAsk,
    keepAliveIdle,
  );

  const statusHint = (() => {
    if (task.runStatus === "error") {
      return "上一轮 agent 异常退出、再发一条可重启新一轮 run";
    }
    return null;
  })();

  // D 批次：排队条可点开小面板（列排队消息 + 行内删除 / 立即发送）、组件见 chat-queue-banner。
  // 条子只在 run SES alive 时才显示：“排队” = 在当前回复后面等着（effectiveQueueCount：run 没在跑 = 0）。
  // 空闲时发的消息只是直发在途（输入框 loading + 待发送气泡已经表达了），
  // 也算一条“排队中”纯属误导——之前恢复/直发 loading 闪条子就是这么来的。
  // 常驻挂载、0 条由组件自己返回 null（R6-01）：条件挂载会让它每次都「挂上来就是 N」，自动弹开永远不可达
  const queueBanner = (
    <ChatQueueBanner
      key={task.id}
      task={task}
      queuedCount={effectiveQueueCount({ runActive, queuedCount })}
      autoOpenTick={queueAutoOpenTick}
    />
  );

  return (
    <ComposerSessionProvider value={composerSession}>
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="border-b px-6 py-2.5">
        <div className="flex w-full items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="min-w-0 truncate text-sm font-medium tracking-tight">
                {task.title}
              </h1>
              <Tooltip content="重命名对话">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={handleRename}
                  aria-label="重命名对话"
                >
                  <Pencil />
                </Button>
              </Tooltip>
              <Badge variant="outline" size="xs">
                对话
              </Badge>
              {(task.memoryExcluded || task.memoryTemporary) && !task.feishuGroupChatId?.trim() && (
                <Tooltip content="此对话不使用也不会写入记忆，点击可恢复">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const res = await fetch(
                          `/api/memory/windows/${encodeURIComponent(task.id)}`,
                          {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ memoryExcluded: false }),
                          },
                        );
                        if (!res.ok) throw new Error("恢复记忆失败");
                        onTaskUpdate({
                          ...task,
                          memoryExcluded: undefined,
                          memoryTemporary: undefined,
                        });
                        toast.success("已恢复此对话记忆");
                      } catch (err) {
                        toast.error(
                          err instanceof Error ? err.message : "恢复记忆失败",
                        );
                      }
                    }}
                    className="inline-flex cursor-pointer items-center rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    无记忆
                  </button>
                </Tooltip>
              )}
              {headerRunBadge.kind === "badge" && (
                <Badge variant={headerRunBadge.variant} size="xs">
                  {headerRunBadge.label}
                </Badge>
              )}
            </div>
          </div>
          {/* 右上角：代码改动入口（当前分支相对线上分支的全部改动，含已提交 + 未提交）。
              原来挤在输入框上方的工具行里、和目录 / 分支 / MCP 排成一串，用户找不到——那一行放的是
              「发送前要选的上下文」，页面级入口该在页面头部。xs 尺寸 = 标题栏一行的高度，
              入口异步出现 / 消失时标题栏不跳。换工作目录就整个重挂，免得带着上一个目录的范围 / 基线 */}
          <div className="flex shrink-0 items-center gap-2">
            {/* 对话文件夹（AI 存的浏览器截图 / PDF、上传的附件都在里面）：对话页没有任务页那排「任务文件夹」按钮，
                用户在聊天里只看到路径、要有地方点开它（评审 r54 P2-1） */}
            <TaskFolderIconButton task={task} />
            {/* 内置浏览器入口（仅桌面端渲染） */}
            <BrowserToggleButton taskId={task.id} open={browserPane.open} onToggle={browserPane.toggle} />
            <TaskChangesPanel key={`${task.id}:${task.workCwd ?? ""}`} task={task} size="xs" />
          </div>
        </div>
        {statusHint && (
          <div className="mt-1 w-full text-xs text-muted-foreground">
            {statusHint}
          </div>
        )}
      </div>

      {/* 已归档提示 + 一键恢复（R14 B6-3 / Q3-03）：放在标题栏与内容区之间（ChatView 根是 h-full 的列，
          别放进 page.tsx 的外层 wrapper——并列会把总高度撑出视口）；没归档时它自己返回 null */}
      <ArchivedNotice task={task} onTaskUpdate={onTaskUpdate} />

      <ChatBrowserSplit taskId={task.id} pane={browserPane}>
        {/* 事件流 + 输入区的装配在 ConversationPane（与 task 页右栏同一个组件）：容器只给 chat 独有的那几项——
            事件流：回退 / 排队气泡的直改直删；输入区：提供方选择器 / 工作目录 / 分支 / MCP / 排队条。
            live 整体交给 Pane（运行态在 hook 里已并入 task.runStatus：latch 要等 effect 才置位，
            首个 commit 不能把在跑的工具画成「已中断」，D9-03） */}
        <ConversationPane
          task={task}
          live={live}
          controlsRef={streamControlsRef}
          streamActions={streamActions}
          channel={chatChannel}
          apiRef={composerApiRef}
          stream={{
            onPrependEvents,
            onTaskUpdate,
            onRewind: handleRewind,
            rewindingEventId,
            pendingLocalReplies: pendingForStream,
            onEditPending: handleEditPending,
            onDeletePending: handleDeletePending,
          }}
          dock={{
            leading: (
              <ChatProviderModelPicker
                task={task}
                onTaskUpdate={onTaskUpdate}
                keepAliveIdle={keepAliveIdle}
              />
            ),
            topRow: (
              <>
                <ChatWorkdirPicker
                  ref={workdirPickerRef}
                  task={task}
                  onTaskUpdate={onTaskUpdate}
                  keepAliveIdle={keepAliveIdle}
                />
                <BranchSwitcher task={task} variant="select" />
                <ChatMcpPicker
                  task={task}
                  onTaskUpdate={onTaskUpdate}
                  keepAliveIdle={keepAliveIdle}
                />
              </>
            ),
            queue: queueBanner,
          }}
        />
      </ChatBrowserSplit>
    </div>
    </ComposerSessionProvider>
  );
};
