/**
 * 对话实时层：SSE 帧 → 前端状态的翻译（chat 与 task 共用的**唯一**一份）。
 *
 * 背景：chat-view.tsx 与 task 详情页各写了一份 ~150 行的 `useTaskWatch` 回调——同一批帧
 * （assistant_delta / thinking_delta / 工具直播输出 / done / 重连快照 / 存储降级 / 后台子代理…）
 * 两边各处理一遍，处理得还不一样：chat 有思考实时态、task 没接；task 的 done 有「旁路 run / 过期快照」保护、
 * chat 没有；两边 toast 文案各一套……每加一个帧类型就要改两处，漏一处就漂
 * （2026-12-01 用户反馈「task 和 chat 的事件流有太多不一致」的一大来源）。
 *
 * 现在：**共享帧只能在这里处理**——类型层强制：容器传进来的 `extra` 里没有这些回调（见 `OwnedWatchCallbacks`），
 * 想覆盖会过不了 tsc。容器只通过 `extra` 挂「自己独有的帧」
 * （chat：queue_failed / message_op / queue_state 的 ledger；task：action_update / talk_queue），
 * 并在三个时机插入自己的逻辑：onEvent 追加之前、onDone 吸收快照之前、onTaskDeleted 清完实时态之后。
 *
 * 纯函数、无 React：这个仓库没有 jsdom，组件的 effect 跑不起来——把「帧 → 状态」做成工厂，
 * 帧语义（replay 不清实时态、旁路 done 不松 latch、过期 done 不吸收……）才能在 node 里被测到
 * （precedent：`useStreamFollow` 的 controller + hook 拆法）。React 薄壳见 hooks/use-conversation-live。
 *
 * ── 合并两边时对齐的语义（决策记录，改之前先读）──
 *  - done：统一走 `planDoneFrame`（task 原有）：旁路群答疑 run 的 done 不动属主的实时态 / latch；
 *    过期快照（唤醒后迟到的失败 done）不吸收、不放 latch；runStatus 仍是 running 不放 latch、不清 shell 直播缓冲。
 *    chat 原先是「无条件全清 + 放 latch」，没有这层保护；
 *  - 清流式：统一走 `shouldClearStreamingOnEvent`（含「旁路 run 的 assistant_message 不清属主流式气泡」）；
 *  - 清思考：属主主链的、**刚发生**的落盘事件（非 replay、非旁路群答疑）都算「这段思考有正式内容了」，task 也一样
 *    （统一走 `shouldClearThinkingOnEvent`；旁路 run 的事件不清，与清流式 / done 同口径）；
 *  - toast：SSE `error` 帧的 message 是 runner 拼好的可读文案（chat / task 的 runner 同样用 eventText），
 *    直接展示、不再套「watch 出错」前缀（那会误导成 SSE 断了）；watch 自己抛的异常统一「watch 异常：」。
 */
import type { Dispatch, SetStateAction } from "react";

import type { UseTaskWatchCallbacks } from "@/hooks/use-task-watch";
import type { AssistantSnapshot } from "@/lib/assistant-live";
import {
  backgroundSubagentJobsEqual,
  type BackgroundSubagentJobView,
} from "@/lib/background-subagents";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import type { LiveToolOutputSnapshotEntry } from "@/lib/live-tool-outputs";
import {
  planDoneFrame,
  shouldClearStreamingOnEvent,
  shouldClearThinkingOnEvent,
  type DonePlan,
} from "@/lib/owner-run-signal";
import {
  sameStorageDegraded,
  type StorageDegradedState,
} from "@/lib/storage-degraded";
import type { TaskEventMeta } from "@/lib/task-store";
import type { ThinkingSnapshot } from "@/lib/thinking-live";
import { isEphemeralToolOutputDelta } from "@/lib/tool-display";
import type { Task, TaskEvent } from "@/lib/types";
import { reconcileRunActive, watchDormantToastId } from "@/lib/watch-reconnect";

/** 「没有后台子代理」的稳定空数组：切任务重置时不产生新引用（EventStream 是 memo，新引用 = 白白重渲染） */
export const NO_BACKGROUND_SUBAGENTS: BackgroundSubagentJobView[] = [];

/**
 * 事件流里「逐帧变化的实时态」的命令式入口（由 SmoothEventStream 通过 ref 暴露）。
 * 实时态的 state 住在事件流这一层、不在容器——AI 每吐一帧，只有事件流重渲，页面 / 产物栏不跟着重渲（V11-07）。
 */
export interface LiveStreamControls {
  // ── 正文 ──
  /** SSE assistant_delta 入口 */
  pushDelta: (text: string) => void;
  /** SSE assistant_snapshot（每次连接 bootstrap 一帧）：整段铺上 / 补尾巴 / 清残留，见 useSmoothStreaming.applySnapshot */
  applyAssistantSnapshot: (snap: AssistantSnapshot | null) => void;
  /** 清流式态的唯一入口（正式 assistant_message 到达 / 切 task / 被中断时） */
  clearStreaming: () => void;
  // ── 思考 ──
  /** SSE thinking_delta：累积本段思考原文（同段拼接 / 换段重置，规则见 lib/thinking-live.advanceLiveThinking） */
  pushThinkingDelta: (text: string, eventId: string) => void;
  /** SSE thinking_snapshot（每次连接 bootstrap 一帧）：重建 / 对齐 / 清残留，见 lib/thinking-live.applyThinkingSnapshot */
  applyThinkingSnapshot: (snap: ThinkingSnapshot | null) => void;
  /** 清思考实时态（落盘事件到达 / 正文开始流 / 被中断时）；没在思考时几乎零成本 */
  clearThinking: () => void;
  // ── shell 直播输出 ──
  /**
   * SSE onEvent 里最先调：true = ephemeral 直播帧、调用方别再当持久事件处理；
   * tool_result 到达时会顺手清掉该 callId 的缓冲、但返回 false（事件本身继续往下走）。
   */
  absorbToolOutputEvent: (ev: TaskEvent) => boolean;
  /** SSE tool_output_snapshot（每次连接 bootstrap 一帧）：**替换**整份直播缓冲（不是追加） */
  applyToolOutputSnapshot: (
    snapshot: readonly LiveToolOutputSnapshotEntry[],
  ) => void;
  clearToolOutputs: () => void;
  // ── 合并 ──
  /** 一次清掉全部实时态（切任务 / 任务被删 / run 收尾时用） */
  clearAll: () => void;
}

/** 容器提供的「落到自己 task 状态里」的四个出口 */
export interface ConversationSink {
  /** SSE 的 task 快照 → 本地 task（容器负责终态 sticky / 路由 id 校验 / 事件窗口合并 / 回退重拉） */
  absorbTask: (task: Task) => void;
  /** SSE 落盘事件 → 本地 events（容器负责 id 去重 / 回退对齐 / 回放里比本地窗口还早的事件丢弃） */
  appendEvent: (ev: TaskEvent, meta?: TaskEventMeta) => void;
  /** 任务被删（SSE task_deleted / watch 410）→ 容器清状态 + sticky terminal + 列表失效 */
  deleted: (taskId: string) => void;
  /** 本地快照的 updatedAt（判 done 帧是否过期）；还没有快照 = undefined */
  currentUpdatedAt: () => number | undefined;
}

/** toast 的最小子集（sonner 的 toast 满足它；测试里注入桩） */
export interface ConversationToast {
  error: (
    message: string,
    options?: {
      id?: string;
      action?: { label: string; onClick: () => void };
      duration?: number;
    },
  ) => unknown;
  dismiss: (id: string) => unknown;
}

/** 实时层持有的三个 state 的 setter（hook 里是 useState 的 setter；测试里是桩） */
export interface LiveStateSetters {
  setRunActive: Dispatch<SetStateAction<boolean>>;
  setStorageDegraded: Dispatch<SetStateAction<StorageDegradedState | null>>;
  setBackgroundSubagents: Dispatch<SetStateAction<BackgroundSubagentJobView[]>>;
}

/**
 * 共享层独占处理的帧。容器**不能**经 extra 覆盖它们——覆盖 = 两边又各写各的，漂移就是这么来的。
 * 要在这些帧上挂容器自己的逻辑，用 `ConversationLiveExtras` 里显式开放的三个插入点。
 */
type OwnedWatchCallbacks =
  | "onEvent"
  | "onTaskUpdate"
  | "onDone"
  | "onAssistantDelta"
  | "onAssistantSnapshot"
  | "onThinkingDelta"
  | "onThinkingSnapshot"
  | "onToolOutputSnapshot"
  | "onBackgroundSubagents"
  | "onStorageDegraded"
  | "onErrorMessage"
  | "onWatchException"
  | "onWatchDormantEnd"
  | "onBootstrapSnapshot"
  | "onTaskDeleted";

/**
 * 容器的扩展点：
 *  - 其余回调（action_update / talk_queue / queue_failed / message_op / queue_state / restricted_run）原样透传给 useTaskWatch；
 *  - 三个**插入点**：共享层先做完自己的实时态清理，再调它们，最后才落到 sink。
 */
export type ConversationLiveExtras = Omit<
  UseTaskWatchCallbacks,
  OwnedWatchCallbacks
> & {
  /** 落盘事件：在清完实时态之后、`sink.appendEvent` 之前（chat 在这里把 user_reply 标进 ledger） */
  onEvent?: (ev: TaskEvent, meta?: TaskEventMeta) => void;
  /**
   * done 帧：在清完流式 / 思考之后、吸收快照之前，带上共享层算好的 plan
   * （`plan.clearStreaming === false` = 旁路 run 的 done，与属主无关，容器别动属主的东西）
   */
  onDone?: (task: Task, ok: boolean, plan: DonePlan) => void;
  /** 任务被删：在清完全部实时态之后、`sink.deleted` 之前（chat 在这里清 ledger） */
  onTaskDeleted?: (taskId: string) => void;
};

export interface LiveCallbackDeps {
  kind: ConversationKind;
  /** 当前订阅的任务 id（休眠 toast 的稳定 id 用）；task 还没加载时 undefined */
  taskId: string | undefined;
  sink: ConversationSink;
  /** 事件流的命令式入口；事件流还没挂载 / 已卸载时为 null（惰性读取，不能在构造时捕获） */
  controls: () => LiveStreamControls | null;
  state: LiveStateSetters;
  toast: ConversationToast;
  extra?: ConversationLiveExtras;
}

export const buildLiveWatchCallbacks = (
  deps: LiveCallbackDeps,
): UseTaskWatchCallbacks => {
  const { kind, taskId, sink, controls, state, toast } = deps;
  const extra: ConversationLiveExtras = deps.extra ?? {};
  const {
    onEvent: extraOnEvent,
    onDone: extraOnDone,
    onTaskDeleted: extraOnTaskDeleted,
    ...passThrough
  } = extra;

  return {
    // 容器独有的帧原样转交（引用不变，useTaskWatch 内部走 ref，不会因此重连）
    ...passThrough,

    onEvent: (ev, meta) => {
      const c = controls();
      // ephemeral shell delta：不进持久 events，按 callId 累积到运行中工具块；
      // tool_result 到达时会顺手清掉该 callId 的直播缓冲（最终 output 在 meta），事件本身继续往下走。
      // 事件流没挂载（controls 为 null）也要挡掉直播帧——不能让它漏进持久 rows
      const absorbed = c
        ? c.absorbToolOutputEvent(ev)
        : isEphemeralToolOutputDelta(ev);
      if (absorbed) return;
      // 属主主链的、**刚发生**的落盘事件 = 这段思考已经有正式内容（thinking 事件本身 / 紧随的工具 / 正文）
      // 或新一轮开始（user_reply）——实时「思考中」到此为止。服务端保证实时帧不会晚于
      // 它之后的落盘事件到达（段结束先丢尾巴再落盘），所以这里清了不会被幽灵帧复活。
      // 例外（判定与理由见 owner-run-signal.shouldClearThinkingOnEvent）：bootstrap 回放的历史事件不算「刚发生」
      // （2026-10-13 用户反馈：重连会把本地正在长的思考清零）；旁路群答疑 run 的事件与属主这段思考无关（不让思考行闪一下）
      if (shouldClearThinkingOnEvent(ev, meta)) c?.clearThinking();
      // 只有属主主链的、刚发生的 assistant_message 落盘才清流式气泡
      // （旁路群答疑 / 回放都不清，判定与理由见 owner-run-signal.shouldClearStreamingOnEvent）
      if (shouldClearStreamingOnEvent(ev, meta)) c?.clearStreaming();
      extraOnEvent?.(ev, meta);
      sink.appendEvent(ev, meta);
    },

    onTaskUpdate: (t) => sink.absorbTask(t),

    onDone: (t, ok, origin) => {
      const c = controls();
      // 判定在 owner-run-signal.planDoneFrame（有单测）：
      //  - 旁路群答疑 run 的 done（origin）不动属主的流式气泡 / run latch（D9-01）；
      //  - 过期失败 done 不得解锁：唤醒后 running 已到、迟到的 error 快照会把输入条打开
      const plan = planDoneFrame({
        origin,
        doneUpdatedAt: t.updatedAt,
        currentUpdatedAt: sink.currentUpdatedAt(),
        runStatus: t.runStatus,
      });
      if (plan.clearStreaming) {
        c?.clearStreaming();
        c?.clearThinking();
      }
      extraOnDone?.(t, ok, plan);
      if (!plan.absorbSnapshot) return;
      sink.absorbTask(t);
      if (plan.releaseRunLatch) {
        state.setRunActive(false);
        // run 收尾：没等到 tool_result 的直播缓冲（中断 / 掉线）不能一直挂着
        c?.clearToolOutputs();
      }
    },

    // 正文开始流 = 思考结束了：先清「思考中」再拼字（ref 判空、几乎零成本）
    onAssistantDelta: (text) => {
      const c = controls();
      c?.clearThinking();
      c?.pushDelta(text);
    },
    onThinkingDelta: (text, eventId) =>
      controls()?.pushThinkingDelta(text, eventId),

    // 每次（重）连接 bootstrap 的三份「进行中」快照：切到别的对话再切回（事件流重挂）/ SSE 重连后，
    // 据此重建 / 对齐 / 清残留，而不是只剩重连后新到的增量
    onAssistantSnapshot: (snap) => controls()?.applyAssistantSnapshot(snap),
    onThinkingSnapshot: (snap) => controls()?.applyThinkingSnapshot(snap),
    onToolOutputSnapshot: (outputs) =>
      controls()?.applyToolOutputSnapshot(outputs),

    // 与现值相同（bootstrap 补发 vs 实时帧常常同一份）就不 setState，省一次整页 / 整个聊天视图的重渲染
    onBackgroundSubagents: (jobs) =>
      state.setBackgroundSubagents((prev) =>
        backgroundSubagentJobsEqual(prev, jobs) ? prev : jobs,
      ),
    onStorageDegraded: (next) =>
      state.setStorageDegraded((prev) =>
        sameStorageDegraded(prev, next) ? prev : next,
      ),

    // msg 已是 runner 拼好的可读文案（「Chat agent 异常：…」「Agent 异常：…」），别再套一层
    // 「watch 出错」——那会误导成 SSE 断了，实际是 agent 挂了
    onErrorMessage: (msg) => toast.error(msg),
    // resume 有值 = 重试预算耗尽、已休眠：挂「重连」按钮并常驻，别让用户面对静默停更的页面
    // 稳定 id：同一任务重复休眠只原位更新、不叠加；连接恢复 / 卸载 / 切任务时由 onWatchDormantEnd 撤掉
    onWatchException: (err, resume) =>
      toast.error(
        `watch 异常：${err.message}`,
        resume
          ? {
              id: watchDormantToastId(kind, taskId ?? ""),
              action: { label: "重连", onClick: resume },
              duration: Infinity,
            }
          : undefined,
      ),
    onWatchDormantEnd: (id) => toast.dismiss(watchDormantToastId(kind, id)),

    // 重连 / 休眠唤醒后的服务端快照校准 run latch：断线期间漏了 done 也不会一直卡「运行中」
    onBootstrapSnapshot: (t) =>
      state.setRunActive((prev) => reconcileRunActive(prev, t.runStatus)),

    // task_deleted / watch 410：先清全部实时态，再让容器清自己的（chat ledger），最后走统一 sink
    onTaskDeleted: (deletedId) => {
      controls()?.clearAll();
      extraOnTaskDeleted?.(deletedId);
      sink.deleted(deletedId);
    },
  };
};
