"use client";

/**
 * Composer 会话上下文（由容器——ChatView / task 页——包住事件流与 ConversationDock 注入）
 *
 * 承载 `@` 引用 / ↑ 输入历史 / 未绑仓警示所需的 task 侧数据。
 * Composer 内部可选消费；无 Provider 时三项能力全部关闭。
 * 两种会话形态的值都经 {@link buildComposerSessionValue} 生成：↑ 历史口径只此一份。
 */

import { createContext, useContext, type ReactNode } from "react";

import { buildTaskInputHistory } from "@/lib/composer-history";
import type { ActionRecord, TaskEvent } from "@/lib/types";

export interface ComposerSessionValue {
  taskId: string;
  repoPaths: string[];
  /**
   * 本会话历史输入（user_reply 的 text），**新→旧**（↑ 先翻最近一条）。
   * 切会话时 Provider 重挂 / value 换 taskId，composer 内游标自行重置。
   */
  inputHistory: string[];
  /** chat + 未绑仓时显示警示条 */
  showUnboundBanner?: boolean;
  /** 警示条「绑定」——通常打开 ChatWorkdirPicker */
  onBindWorkdir?: () => void;
}

/**
 * 生成会话上下文值。↑ 历史 = 本会话 user_reply + 历次 action 的用户指令（chat 没有 action、自然只剩前者）：
 * 事件窗口只是最近一段（eventsTruncated），重开页面后窗口里可能一条 user_reply 都没有，action 指令补上历史才稳定。
 */
export const buildComposerSessionValue = (
  input: {
    taskId: string;
    repoPaths: string[];
    events: readonly TaskEvent[];
    actions: readonly ActionRecord[] | undefined;
  },
  extra?: Pick<ComposerSessionValue, "showUnboundBanner" | "onBindWorkdir">,
): ComposerSessionValue => ({
  taskId: input.taskId,
  repoPaths: input.repoPaths,
  inputHistory: buildTaskInputHistory(input.events, input.actions ?? []),
  ...extra,
});

const ComposerSessionContext = createContext<ComposerSessionValue | null>(
  null,
);

export const ComposerSessionProvider = ({
  value,
  children,
}: {
  value: ComposerSessionValue;
  children: ReactNode;
}) => (
  <ComposerSessionContext.Provider value={value}>
    {children}
  </ComposerSessionContext.Provider>
);

export const useComposerSession = (): ComposerSessionValue | null =>
  useContext(ComposerSessionContext);
