"use client";

/**
 * SmoothEventStream：把**所有逐帧变化的实时态**圈在事件流这一层（第二轮 review V11-07；2026-12-01 扩到思考 / shell 输出，
 * chat 与 task 两种会话形态共用）。
 *
 * 为什么存在：平滑吐字（useSmoothStreaming）靠 rAF 逐帧 setState。它原先写在 task 详情页组件里——
 * AI 一边吐字，**整个页面**（头部 / 时间线 / 产物栏 / 事件流）按帧重渲，产物栏里整篇 markdown
 * 也跟着被拖进 reconcile。把 hook 下沉到这里，逐帧重渲只发生在本组件 + EventStream（本来就要随吐字刷新）。
 *
 * 现在这一层持有三类「到达得比帧率还快、必须平滑 / 合帧」的实时态，容器（chat-view / task 页）一个都不碰：
 *  - 正文流式（streamingText，useSmoothStreaming）；
 *  - 思考实时（liveThinking，advanceLiveThinking 累积 + useSmoothThinking 摊成逐帧匀速）；
 *  - 运行中 shell 的直播输出（liveToolOutputs，useLiveToolOutputs；每个 delta 都是新对象）。
 * 此前这三样 chat 各自住在 ChatView（逐帧重渲整个聊天视图）、task 页只有正文在这一层、
 * 思考根本没接——同一批功能两边各写一遍、还写得不一样。
 *
 * 容器仍是 SSE 的接收方，所以通过 `controlsRef` 把命令式入口（`LiveStreamControls`，定义在 lib/conversation-live）
 * 暴露出去——函数身份稳定、不引起容器重渲。帧 → 实时态的翻译统一在 `buildLiveWatchCallbacks`，不在容器里。
 * 逐帧 state 绝不能回到容器：本组件的 Props 里明确 Omit 掉它们，防止有人又把它们提回去。
 *
 * 另一半是 `live`（必填）：useConversationLive 的返回值里「事件流要画的」四项——运行态（isRunning / mainRunActive）、
 * 存储降级红条、后台子代理条。它们变化频率低（不是逐帧），留在容器里算、整体传进来；整体必填 + Omit 掉对应的单项 prop，
 * 两个容器就只有一种传法，不可能一边漏传（isRunning 漏传曾让 task 的运行中工具全画成「已中断」）。
 */

import {
  useCallback,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentProps,
  type Ref,
} from "react";

import { EventStream } from "@/components/tasks/event-stream";
import { useSmoothStreaming } from "@/components/tasks/use-smooth-streaming";
import { useSmoothThinking } from "@/components/tasks/use-smooth-thinking";
import type { ConversationLive } from "@/hooks/use-conversation-live";
import { useLiveToolOutputs } from "@/hooks/use-live-tool-outputs";
import type { LiveStreamControls } from "@/lib/conversation-live";
import {
  advanceLiveThinking,
  applyThinkingSnapshot,
  type LiveThinking,
  type ThinkingSnapshot,
} from "@/lib/thinking-live";

type EventStreamProps = ComponentProps<typeof EventStream>;

/**
 * 事件流从 `useConversationLive` 的返回值里吃的四项（整体传、必填）：
 * 运行态 + 存储降级红条 + 后台子代理条。两个容器各调一次 hook、把返回值原样交给 `live`——
 * 任何新增的「实时层 → 事件流」的 prop 加在这里，chat 与 task 同时得到，不存在只接了一边。
 */
export type ConversationStreamLive = Pick<
  ConversationLive,
  "isRunning" | "mainRunActive" | "storageDegraded" | "backgroundSubagents"
>;

// 三类逐帧 state 由本组件自己产出、实时层四项由 `live` 整体给：都不接受容器单独传入
// （防止有人又把它们提回容器、或在一边漏传——以前就是这样漂的）
type Props = Omit<
  EventStreamProps,
  | "streamingText"
  | "liveThinking"
  | "liveToolOutputs"
  | keyof ConversationStreamLive
> & {
  controlsRef: Ref<LiveStreamControls>;
  live: ConversationStreamLive;
};

export const SmoothEventStream = ({
  controlsRef,
  live,
  ...streamProps
}: Props) => {
  const {
    streamingText,
    pushDelta,
    applySnapshot: applyAssistantSnapshot,
    clearStreaming,
  } = useSmoothStreaming();

  // 思考实时态：thinking_delta 累积本段思考原文，交给事件流合成一条「进行中的 thinking 事件」放进工作过程流程，
  // 由已有的思考行渲染。落盘后那条 thinking 事件与它同 id（服务端预定），是同一个 React 节点——用户点开着读的内容不会被收起。
  // 服务端已 250ms 节流，这里不必再合帧——但 250ms 一批直接上屏就是「一顿一顿」，
  // 所以交给 useSmoothThinking 摊成逐帧匀速吐出（thinkingLive 是「到达了多少」，smoothThinking 是「显示了多少」；事件流只看后者）。
  // ref 与 state 同步更新：ref 让 clear 能先判空挡掉（落盘事件 / assistant_delta 每条都会走到 clear，绝大多数时候没在思考）。
  const [thinkingLive, setThinkingLive] = useState<LiveThinking | null>(null);
  const thinkingRef = useRef<LiveThinking | null>(null);
  const clearThinking = useCallback(() => {
    if (thinkingRef.current === null) return;
    thinkingRef.current = null;
    setThinkingLive(null);
  }, []);
  const pushThinkingDelta = useCallback((text: string, id: string) => {
    // 累积规则（同段拼接 / 换段重置 / 累计字数 / 起点时刻）在 advanceLiveThinking，这里只管 state 与 ref。
    // 起点 = 收到本段首帧的时刻（合成事件的 ts、状态行「思考中 · 12s」的起点）
    const next = advanceLiveThinking(thinkingRef.current, id, text, Date.now());
    thinkingRef.current = next;
    setThinkingLive(next);
  }, []);
  // 每次（重）连接 bootstrap 末尾的「进行中思考」快照：
  //   - 对象 = 此刻正在思考、带服务端已发出的文本——切到别的对话再切回（本组件重挂）、SSE 断流重连后，
  //     据此重建 / 对齐实时态、**接着往下长**，而不是只剩重连后新到的字、从头重新吐；
  //   - null = 没在思考，清掉本地可能残留的（断线期间这段思考已经结束了）。
  // 合并规则（同段不回退 / 换段重建 / 已有的字不重演）在 applyThinkingSnapshot；没变化就不 setState（同一引用）
  const applyThinkingSnap = useCallback((snap: ThinkingSnapshot | null) => {
    const next = applyThinkingSnapshot(thinkingRef.current, snap, Date.now());
    if (next === thinkingRef.current) return;
    thinkingRef.current = next;
    setThinkingLive(next);
  }, []);
  const smoothThinking = useSmoothThinking(thinkingLive);

  const {
    liveToolOutputs,
    absorbLiveToolOutputEvent,
    clearLiveToolOutputs,
    applyToolOutputSnapshot,
  } = useLiveToolOutputs();

  const clearAll = useCallback(() => {
    clearStreaming();
    clearThinking();
    clearLiveToolOutputs();
  }, [clearStreaming, clearThinking, clearLiveToolOutputs]);

  useImperativeHandle(
    controlsRef,
    (): LiveStreamControls => ({
      pushDelta,
      applyAssistantSnapshot,
      clearStreaming,
      pushThinkingDelta,
      applyThinkingSnapshot: applyThinkingSnap,
      clearThinking,
      absorbToolOutputEvent: absorbLiveToolOutputEvent,
      applyToolOutputSnapshot,
      clearToolOutputs: clearLiveToolOutputs,
      clearAll,
    }),
    [
      pushDelta,
      applyAssistantSnapshot,
      clearStreaming,
      pushThinkingDelta,
      applyThinkingSnap,
      clearThinking,
      absorbLiveToolOutputEvent,
      applyToolOutputSnapshot,
      clearLiveToolOutputs,
      clearAll,
    ],
  );

  // isRunning 是 EventStream 的必填 prop（漏传 = 运行中的工具全渲染成「已中断」）：这里显式透传 live.isRunning，
  // 容器那边由必填的 `live` 保证；tests/event-stream-run-active 逐个调用点检查
  return (
    <EventStream
      {...streamProps}
      isRunning={live.isRunning}
      mainRunActive={live.mainRunActive}
      storageDegraded={live.storageDegraded}
      backgroundSubagents={live.backgroundSubagents}
      streamingText={streamingText}
      liveThinking={smoothThinking}
      liveToolOutputs={liveToolOutputs}
    />
  );
};
