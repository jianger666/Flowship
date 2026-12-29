"use client";

/**
 * ConversationDock：对话底部的输入区（chat / task 共用的一个组件）。
 *
 * 以前是两份：chat 的输入岛住在 EventStream 里（每个字都重渲整条事件流）、task 的「跟 AI 说」条是页面级的
 * TaskTalkComposer。两份各自接状态、各自画占位 / 停止键 / 排队提示，于是 chat 加了什么 task 就缺什么。
 * 现在它们都是这个 Dock：
 *   - 草稿 / 附件 / 提交 / 失败恢复 / 补焦 / Cmd+J / 停止键外观 …… 全在 useConversationComposer，两边同一份；
 *   - 「怎么把话交给服务端」「怎么停」由容器经 `channel` 注入（chat 与 task 链路不同，见 lib/conversation-channel）；
 *   - 会话形态各自独有的东西只经插槽进来：`leading`（footer 左侧：模型 / 提供方选择器）、
 *     `topRow`（岛顶：工作目录 / 分支）、`queue`（待送达队列条：数据来源与动作各自接，摆在哪由 `layout` 定）。
 *
 * Dock 持有草稿 state，所以敲字只重渲这一小块；事件流里的行内动作（引用 / 放回输入框）经 `apiRef` 触达输入框。
 * 事件流自己不再有输入框——它只管「流」。
 *
 * 两种摆法（`layout`，纯外观，不是功能差异）：
 *  - island：chat 的居中悬浮岛（单列页的主交互，所以进入「可输入」时自动聚焦）；
 *  - footer：task 栏底的通栏条（次要入口：用户可能正在读产物 / 答题卡，不抢焦点）。
 */

import { useMemo, useRef, type MutableRefObject, type ReactNode } from "react";

import { ConversationComposer } from "@/components/conversation-composer";
import { ComputerBar } from "@/components/tasks/computer-bar";
import { ScheduleChip } from "@/components/tasks/schedule-chip";
import {
  useConversationComposer,
} from "@/hooks/use-conversation-composer";
import type { ComposerApi } from "@/lib/composer-api";
import type { ConversationChannel } from "@/lib/conversation-channel";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import type { ComposerView } from "@/lib/conversation-composer";
import type { Task } from "@/lib/types";
import { isKeepAliveWaitPending } from "@/lib/wait-display";

export type ConversationDockLayout = "island" | "footer";

/** 渲染插槽时递给它的输入条此刻的状态（插槽据此决定禁用 / 文案，不必自己再推一遍） */
export type DockSlotContext = ComposerView & { awaitingAsk: boolean };

type SlotContent = ReactNode | ((ctx: DockSlotContext) => ReactNode);

export interface ConversationDockProps {
  kind: ConversationKind;
  layout: ConversationDockLayout;
  task: Task;
  channel: ConversationChannel;
  /** 属主主 run 在跑（live.mainRunActive） */
  isRunning: boolean;
  /** 此刻还在后台跑的子代理个数（决定「只多一个停止键」和停止键 tooltip） */
  backgroundSubagentCount: number;
  /** 容器接住 ComposerApi 的槽（事件流行内动作触达输入框用） */
  apiRef?: MutableRefObject<ComposerApi | null>;
  /** footer 左侧：模型 / 提供方选择器 */
  leading?: SlotContent;
  /** 岛顶配置行：工作目录 / 分支 */
  topRow?: ReactNode;
  /**
   * 待送达队列条（chat / task 各接各的数据来源，面板本体是同一个 QueueBanner）。
   * 摆法跟 layout 走、容器不操心：island 在输入岛内（textarea 上方）、footer 在输入条之外的上方（定时条之前）。
   * 已合入 / 已放弃（hideComposer）时队列条照常显示。
   */
  queue?: ReactNode;
  /**
   * 不画输入条本体（task 已合入 / 已放弃：只读终态）。上方的队列条 / 定时条照常显示；
   * 输入态的 hook 仍挂着（草稿不因终态而丢），但没有可交互的输入框——
   * 所以它不接外部投递（「引用到对话」要回「找不到输入框」，不能假成功）、也不拦 Cmd/Ctrl+J（`visible: false`）
   */
  hideComposer?: boolean;
}

export const ConversationDock = ({
  kind,
  layout,
  task,
  channel,
  isRunning,
  backgroundSubagentCount,
  apiRef,
  leading,
  topRow,
  queue,
  hideComposer = false,
}: ConversationDockProps) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 「答完保持连接」正挂着等用户说话：runStatus 仍是 running，但本轮只卡在等待上、没活要干，
  // 用户这条消息会被直接交给那个等待（同一轮、同一会话）。输入条据此说「直接发就接着聊」，
  // 而不是「排队发送」——chat 与 task 共用本组件，所以在这里算一次。
  const keepAliveIdle = useMemo(
    () => isKeepAliveWaitPending(task.events),
    [task.events],
  );
  const { composerProps, view, awaitingAsk } = useConversationComposer({
    kind,
    task,
    channel,
    isRunning,
    backgroundSubagentCount,
    keepAliveIdle,
    // 单列页里它是主交互（agent 答完立刻能接着打字）；task 里是次要入口，不抢焦点
    autoFocus: layout === "island",
    rootRef,
    apiRef,
    visible: !hideComposer,
  });

  const slotCtx: DockSlotContext = { ...view, awaitingAsk };
  const pendingAskBanner =
    awaitingAsk && !hideComposer ? (
      <div
        role="note"
        className="mb-1.5 flex items-center justify-between gap-2 rounded-md border border-brand/30 bg-brand/5 px-2.5 py-1 text-xs text-foreground"
      >
        <span className="min-w-0 truncate text-muted-foreground">
          还有 1 组待答提问，直接发送将跳过整组
        </span>
        <button
          type="button"
          className="shrink-0 font-medium text-brand hover:underline"
          onClick={() =>
            window.dispatchEvent(
              new CustomEvent("flowship:jump-pending-ask", {
                detail: { taskId: task.id },
              }),
            )
          }
        >
          回到问题
        </button>
      </div>
    ) : null;
  const composer = (
    <ConversationComposer
      {...composerProps}
      topRow={topRow}
      leading={typeof leading === "function" ? leading(slotCtx) : leading}
      queueBanner={layout === "island" ? queue : undefined}
      className={layout === "island" ? "mx-auto w-full max-w-3xl" : undefined}
    />
  );

  if (layout === "island") {
    return (
      // pt 由事件流底部的状态槽（px-6 pt-1）承担：状态槽收起时输入岛与事件流之间仍是 4px，与改动前一致
      <div ref={rootRef} className="shrink-0 px-6 pb-5">
        <div className="mx-auto w-full max-w-3xl">
          {/* 没有输入岛可挂时（只读终态）队列条退到岛外，照常显示 */}
          {hideComposer ? queue : null}
          <ComputerBar taskId={task.id} />
          {/* 会话里已设的定时（AI 用 schedule 工具给自己设的「到点叫我」）：没有时整条收起；chat / task 同一条 */}
          <ScheduleChip taskId={task.id} events={task.events} />
          {pendingAskBanner}
        </div>
        {hideComposer ? null : composer}
      </div>
    );
  }
  return (
    <>
      {queue}
      <ComputerBar taskId={task.id} inset />
      <ScheduleChip taskId={task.id} events={task.events} inset />
      {hideComposer ? null : (
        <div ref={rootRef} className="border-t px-3 py-2">
          {pendingAskBanner}
          {composer}
        </div>
      )}
    </>
  );
};
