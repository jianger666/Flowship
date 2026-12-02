"use client";

/**
 * ConversationPane：对话主体（事件流 + 输入区）的**唯一装配点**。chat 主区和 task 右栏都用它。
 *
 * 为什么存在（2026-12-01「task 和 chat 保持一致」）：事件流 / 输入区各自已经是共享组件
 * （SmoothEventStream / ConversationDock），但「把它们装起来」以前在 chat-view 和 task 页各写一遍——
 * 同一个骨架（事件流占满、输入区按内容定高）、同一组从实时层派生出来的 prop
 * （`isRunning = live.mainRunActive`、`backgroundSubagentCount = live.backgroundSubagents.length`、
 * `submitting = channel.submitting`、行内动作 Provider）。两处各写，加第三个派生 prop 时就是「chat 加了、task 漏了」。
 * 现在装配只在这里：共享层新增的 prop 加在这一处，两种会话同时得到。
 *
 * 容器只需要给两类**确实独有**的东西：
 *  - `stream`：事件流的独有 prop（chat：回退 / 排队气泡的直改直删；task：目前只有分页与 task 并入）；
 *  - `dock`：输入区的独有插槽（chat：提供方选择器 / 工作目录 / 分支 / MCP；task：模型选择 / 只读终态隐藏输入条）。
 * 其余（task / live / 通道 / 行内动作 / 草稿所有权）一律从这里统一接。
 *
 * 不在这里的：ComposerSessionProvider（行内编辑器和输入条共用 @ 引用与 ↑ 历史，容器把整页或整栏包在它里面）、
 * 页面级布局（chat 的单列标题栏 / task 的分栏与产物面板）——那是容器自己的事。
 */

import type { ComponentProps, MutableRefObject, Ref } from "react";

import {
  ConversationDock,
  type ConversationDockLayout,
  type ConversationDockProps,
} from "@/components/conversation-dock";
import {
  StreamActionsProvider,
  type StreamActionsValue,
} from "@/components/tasks/event-stream/stream-actions";
import { SmoothEventStream } from "@/components/tasks/smooth-event-stream";
import type { ConversationLive } from "@/hooks/use-conversation-live";
import type { ComposerApi } from "@/lib/composer-api";
import {
  conversationKindOf,
  type ConversationKind,
} from "@/lib/conversation-capabilities";
import type { ConversationChannel } from "@/lib/conversation-channel";
import type { LiveStreamControls } from "@/lib/conversation-live";
import type { Task } from "@/lib/types";

/**
 * 输入区的摆法（纯外观，不是功能差异）：chat 单列页是居中悬浮岛（主交互、自动聚焦）、
 * task 右栏是通栏条（次要入口、不抢焦点）。映射只此一处。
 */
const DOCK_LAYOUT: Readonly<Record<ConversationKind, ConversationDockLayout>> = {
  chat: "island",
  task: "footer",
};

type SmoothStreamProps = ComponentProps<typeof SmoothEventStream>;

/**
 * 容器独有的事件流 prop。task / live / controlsRef / submitting 由 Pane 统一接，不允许容器再单独传——
 * 这几项一边漏传就是漂（isRunning 漏传曾让 task 的运行中工具全画成「已中断」）。
 */
export type PaneStreamExtras = Omit<
  SmoothStreamProps,
  "task" | "live" | "controlsRef" | "submitting"
>;

/** 容器独有的输入区插槽（会话形态各自的东西只经插槽进来，见 ConversationDock） */
export type PaneDockExtras = Pick<
  ConversationDockProps,
  "leading" | "topRow" | "queue" | "hideComposer"
>;

export interface ConversationPaneProps {
  /**
   * 会话形态**不是 prop**：从 `task.mode` 换算（`conversationKindOf`），与 EventStream / 能力登记表同一个来源。
   * 以前这里有个 `kind` prop、EventStream 里又从 task 换算一遍——两个来源可以对不上（容器传 "chat" 而 task.mode 是 "task"
   * 时，输入区按 chat 摆、事件流按 task 画），而且没有任何东西会发现。
   */
  task: Task;
  /** useConversationLive 的返回值（整体传：事件流吃运行态 / 降级红条 / 后台子代理，输入区吃运行态 / 后台子代理个数） */
  live: ConversationLive;
  /** 事件流逐帧实时态的命令式入口（SSE 回调经它喂 SmoothEventStream，见 lib/conversation-live） */
  controlsRef: Ref<LiveStreamControls>;
  /** 事件流行内动作（重发 / 重新生成 / 引用 / 放回输入框 / 错误卡重试…），实现见 useReplyActions */
  streamActions: StreamActionsValue;
  /** 「怎么把话交给服务端、怎么停」：chat / task 各自的适配器（lib/conversation-channel） */
  channel: ConversationChannel;
  /** 容器接住 ComposerApi 的槽（事件流行内动作触达输入框用） */
  apiRef: MutableRefObject<ComposerApi | null>;
  stream: PaneStreamExtras;
  dock?: PaneDockExtras;
}

export const ConversationPane = ({
  task,
  live,
  controlsRef,
  streamActions,
  channel,
  apiRef,
  stream,
  dock,
}: ConversationPaneProps) => {
  const kind = conversationKindOf(task);
  return (
    // 事件流 + 输入区上下排：事件流拿「刨掉输入区后」的确定高度（min-h-0 + flex-1，EventStream 根节点是 h-full），
    // 输入区按内容定高——不给它一个确定高度的容器，总高会超 100%、事件流滚不到底（V0.11.9 加输入条时踩过）
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <StreamActionsProvider value={streamActions}>
          {/* SmoothEventStream：三类逐帧实时态（正文流式 / 思考 / shell 直播输出）圈在这一层、容器不跟着重渲（V11-07）；
              key=task.id：换会话整块重挂（滚动 / 搜索 / 展开态都按会话隔离） */}
          <SmoothEventStream
            key={task.id}
            controlsRef={controlsRef}
            task={task}
            live={live}
            submitting={channel.submitting}
            {...stream}
          />
        </StreamActionsProvider>
      </div>
      {/* key=task.id：换会话整块重挂（草稿 / 附件 / 排队条的展开态都按会话隔离） */}
      <ConversationDock
        key={task.id}
        kind={kind}
        layout={DOCK_LAYOUT[kind]}
        task={task}
        channel={channel}
        isRunning={live.mainRunActive}
        backgroundSubagentCount={live.backgroundSubagents.length}
        apiRef={apiRef}
        {...dock}
      />
    </div>
  );
};
