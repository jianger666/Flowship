"use client";

/**
 * 事件流行内动作上下文（避开改 event-stream：由容器——ChatView / task 详情页——注入）
 *
 * 错误卡的「重试」、用户消息的「重发 / 原地编辑」、AI 回复的「重新生成 / 引用」……这些动作的发起方在事件流深处的行里，
 * 而「把话发出去」的能力住在容器（只有那里握着发送通道、提交锁、输入框的命令式入口）。
 * 逐层往下传 prop 要动 event-stream 的 props 与 itemContent——沿用 ComposerSessionProvider 同款做法：Context 注入。
 *
 * chat 和 task 两个容器都经 `hooks/use-reply-actions` 生成同一份 `reply`——行内动作两边一致，
 * 只有「有没有原地编辑」（要回退能力）随会话形态不同，那是 `ReplyActions.editInPlace` 有没有的事，不是事件流里的 `isChat`。
 *
 * 无 Provider 时能力自动关闭、按钮不渲染。
 */

import { createContext, useContext, type ReactNode } from "react";

import type { ImagePayload } from "@/lib/task-store";
import type { TaskEvent } from "@/lib/types";

/**
 * 行内「回复类」动作（输入条之外、从历史消息触发的发送与草稿操作）。
 * 全部由容器经 `useReplyActions` 提供；事件流只负责决定「哪一行挂哪个动作」、不再自己实现。
 */
export interface ReplyActions {
  /**
   * 此刻行内动作能不能用：发送通道没在提交、输入条可用（task 终态隐藏输入条时为 false）。
   * 事件流据此决定「重发 / 重新生成 / 引用 / 原地编辑」画不画。
   */
  enabled: boolean;
  /**
   * 把（编辑后的）一条用户消息作为新消息发到末尾（原消息保留，append-only）。
   * `sourceEv` 带回原 meta.images / attachments；`images` 只有编辑框发送才传（用户增删后的最终这一组）。
   * 返回 false = 没发出去（编辑态保持）。
   */
  resend: (
    text: string,
    sourceEv?: TaskEvent,
    images?: ImagePayload[],
  ) => Promise<boolean>;
  /** 重新生成：把 `source`（最后一条用户消息）原样再发一遍 */
  regenerate: (source: TaskEvent) => Promise<void>;
  /** 引用追问：选中的 AI 回复片段写成 blockquote 前置进输入框 */
  quote: (text: string) => void;
  /**
   * 原地编辑任意一条用户消息（替换这条及之后的对话）：要回退能力（服务端 rewind 路由当前只接 chat），
   * 没有就是 undefined——事件流退回「只能编辑最后一条、编辑后追加」的旧语义（走 resend）。
   */
  editInPlace?: (
    text: string,
    sourceEv?: TaskEvent,
    images?: ImagePayload[],
  ) => Promise<boolean>;
}

export interface StreamActionsValue {
  /**
   * 重试上一轮：把触发失败那一轮的用户消息（含原图 / 原附件）原样再发。
   * 语义与「重新生成」一致——append-only、历史保留、不 fork 截断。
   *
   * `source` = 错误卡按 {@link resolveErrorRecovery} 判定出的那条触发消息（要重发的就是它）；
   * 不传才退回「最后一条用户消息」。没有可重试的消息时调用方自行 no-op。
   */
  onRetryLastMessage?: (source?: TaskEvent) => void | Promise<void>;
  /**
   * 重新推进：推进失败 / action 跑挂的错误卡用（重放用户消息对这类失败没有意义）。
   * 只有 task 详情页注入（chat 没有「推进」）；调用方负责校验当前能不能推进（运行中 / 终态 / 等提问）。
   */
  onReadvance?: () => void;
  /**
   * 把文本放回输入框（前置到现有草稿前、聚焦）：排队消息被丢（V3-05）时用。
   * 只有挂着输入条的容器注入；没有输入条就不注入、卡片不画这个按钮。
   */
  onRestoreDraft?: (text: string) => void;
  /** 行内回复类动作（重发 / 重新生成 / 引用 / 原地编辑）；没有输入条的容器不注入 */
  reply?: ReplyActions;
}

const StreamActionsContext = createContext<StreamActionsValue | null>(null);

export const StreamActionsProvider = ({
  value,
  children,
}: {
  value: StreamActionsValue;
  children: ReactNode;
}) => (
  <StreamActionsContext.Provider value={value}>
    {children}
  </StreamActionsContext.Provider>
);

export const useStreamActions = (): StreamActionsValue | null =>
  useContext(StreamActionsContext);
