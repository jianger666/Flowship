"use client";

/**
 * useConversationLive：对话实时层的 React 薄壳（chat 与 task 共用）。
 *
 * 它只做四件事，帧 → 状态的翻译本体在 lib/conversation-live（纯函数、有单测）：
 *  1. 持有实时层的三个 state：run 进行中 latch（runActive）、存储降级（storageDegraded）、后台子代理（backgroundSubagents）；
 *  2. 切任务重置 + run latch（runStatus 一旦进入 running 就锁上、直到 done 帧 / 重连快照校准才松）；
 *  3. 把 latch 与 runStatus 合成渲染期的 isRunning / mainRunActive（owner-run-signal.deriveRunFlags，唯一出口）；
 *  4. 把工厂产出的回调交给 useTaskWatch。
 *
 * 返回值里 isRunning / mainRunActive / storageDegraded / backgroundSubagents 四项**整体**交给 `<SmoothEventStream live={…}>`
 * （必填 prop）：事件流靠它们画「运行中 / 红条 / 后台子代理条」——容器不再逐个传，也就没法在一边漏传（以前 chat / task 各传一遍，
 * 漏传 isRunning 曾让 task 的运行中工具全被画成「已中断」）。
 *
 * 逐帧变化的实时态（正文流式 / 思考 / shell 直播）**不在这里**——住在 SmoothEventStream 里、经 `controlsRef` 命令式驱动，
 * 容器因此不随吐字逐帧重渲（V11-07）。
 *
 * 为什么两个容器（chat-view / task 页）各调一次、而不是上提到一个公共父组件：hook 必须在组件顶层调用，
 * 而 page.tsx 在 chat 模式下 early-return 渲染 ChatView——两个调用点是 React 的约束，不是重复；
 * 重复的是回调本体，那已经收进了 buildLiveWatchCallbacks。
 */

import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";

import { useTaskWatch } from "@/hooks/use-task-watch";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import {
  buildLiveWatchCallbacks,
  NO_BACKGROUND_SUBAGENTS,
  type ConversationLiveExtras,
  type ConversationSink,
  type LiveStreamControls,
} from "@/lib/conversation-live";
import type { BackgroundSubagentJobView } from "@/lib/background-subagents";
import { deriveRunFlags } from "@/lib/owner-run-signal";
import type { StorageDegradedState } from "@/lib/storage-degraded";
import type { RunStatus } from "@/lib/types";

export interface UseConversationLiveOptions {
  kind: ConversationKind;
  /** 订阅哪个任务；task 页的 task 还没加载时是 undefined */
  taskId: string | undefined;
  /** 当前快照的 runStatus（latch 的初值 / 置位 / 切任务重置都吃它）；没有快照 = undefined */
  runStatus: RunStatus | undefined;
  /** 订阅开关：chat 恒 true；task 页在 chat 模式 / 未加载时关掉（chat 模式由 ChatView 自己订阅） */
  enabled: boolean;
  /** 需要主动让 SSE 重连时 ++（见 useTaskWatch.reconnectKey） */
  reconnectKey?: number;
  /** 事件流的命令式入口（SmoothEventStream 通过它暴露）：容器 useRef 一个、同时传给本 hook 与 <SmoothEventStream controlsRef> */
  controlsRef: RefObject<LiveStreamControls | null>;
  sink: ConversationSink;
  extra?: ConversationLiveExtras;
}

export interface ConversationLive {
  /**
   * 主 run 进行中 latch（不是 runStatus 本身）：runStatus 交卷后会从 running → awaiting_ack、但 run 还在流式吐消息；
   * 用 latch 把「输入条 loading / 事件流运行态」保持到 run 真正结束（done 帧）再放开。
   * 这是**裸 latch**：渲染期要画「在跑」请用下面的 isRunning / mainRunActive（已并入 runStatus，首个 commit 就对）。
   */
  runActive: boolean;
  /** latch 的 ref 镜像：稳定回调（提交 / 停止）读它，不必把 runActive 放进依赖、免得每次 run 状态变化重建回调 */
  runActiveRef: RefObject<boolean>;
  /**
   * 渲染期「主 run 在跑」= latch ∪ runStatus==="running"（D9-03）。latch 要等 effect（paint 之后）才置位，
   * 只吃 latch 的话打开 / 切回一个正在跑的会话，首帧会把运行中的工具画成「已中断」。
   * 旁路群答疑（非属主提问）的 run 不并入——它们的过程事件整条被藏起来，不该让主事件流转圈（Q5-01）。
   */
  isRunning: boolean;
  /**
   * 属主主 run 在跑（与 isRunning 同值，保留两个字段是事件流 / 输入条各自语义的入口）：
   * 错误卡「当轮失败」资格 / 状态行 / 状态槽 / 组尾占位、以及输入条的 loading / 停止键都只看它（Q5-05：不吃裸 latch，
   * 否则打开正在跑的会话首帧输入条会画成「发送」键）。
   */
  mainRunActive: boolean;
  /** 存储降级（null = 没降级）：事件写盘失败期间事件流顶部常驻红条 */
  storageDegraded: StorageDegradedState | null;
  /** 此刻还在后台跑的子代理（与 runActive 无关：主 AI 说完一轮后它们可能还在干活） */
  backgroundSubagents: BackgroundSubagentJobView[];
}

export const useConversationLive = ({
  kind,
  taskId,
  runStatus,
  enabled,
  reconnectKey,
  controlsRef,
  sink,
  extra,
}: UseConversationLiveOptions): ConversationLive => {
  // 初值吃当前态：打开 / 切回一个正在运行的会话，首个 commit 就是「在跑」（D9-03）
  const [runActive, setRunActive] = useState(() => runStatus === "running");
  const [storageDegraded, setStorageDegraded] =
    useState<StorageDegradedState | null>(null);
  const [backgroundSubagents, setBackgroundSubagents] = useState<
    BackgroundSubagentJobView[]
  >(NO_BACKGROUND_SUBAGENTS);

  const runActiveRef = useRef(runActive);
  runActiveRef.current = runActive;
  // 切任务的重置要读「新任务此刻的 runStatus」，但又不想让 runStatus 进依赖（它变化不该触发重置）
  const runStatusRef = useRef(runStatus);
  runStatusRef.current = runStatus;

  // 切任务：上个任务的实时态 / 红条 / 后台子代理都不能串到新任务（新任务连上 SSE 后 bootstrap 会补发它自己的）。
  // latch 回到「新任务此刻是不是 running」而不是无脑 false：A、B 都在跑时 runStatus 没变化、下面的 latch effect 不会重跑，
  // 无脑 false 会让 B 之后进入收尾流式尾巴时没有 latch 兜底
  useEffect(() => {
    controlsRef.current?.clearAll();
    setRunActive(runStatusRef.current === "running");
    setStorageDegraded(null);
    setBackgroundSubagents(NO_BACKGROUND_SUBAGENTS);
  }, [taskId, controlsRef]);

  // run 进行中 latch：runStatus 一旦进入 running 就锁上、直到 done 帧才松——
  // 交卷后（awaiting_ack）run 还在流式吐消息时、输入条 loading 不会提前关掉
  useEffect(() => {
    if (runStatus === "running") setRunActive(true);
  }, [runStatus]);

  useTaskWatch(
    taskId,
    buildLiveWatchCallbacks({
      kind,
      taskId,
      sink,
      extra,
      controls: () => controlsRef.current,
      state: { setRunActive, setStorageDegraded, setBackgroundSubagents },
      toast,
    }),
    enabled,
    reconnectKey,
  );

  const { isRunning, mainRunActive } = deriveRunFlags({ runActive, runStatus });

  return {
    runActive,
    runActiveRef,
    isRunning,
    mainRunActive,
    storageDegraded,
    backgroundSubagents,
  };
};
