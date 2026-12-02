/**
 * 事件流的版式（以呈现为主，**不是纯视觉**——行为面见 docs/conversation-core.md §3「版式也管的几件事」）与按会话形态区分的几句文案。
 *
 * 为什么单拎出来（2026-12-01「task 和 chat 的事件流保持一致」）：事件流以前有个 `variant: "log" | "chat"`，
 * 名字像「会话形态」、实际管的是外观——于是 `variant === "chat"` 被顺手拿去判「这个功能 chat 才有」
 * （回退 / 分享 / action 归属标 / 启动进度…），chat 每加一个功能就多一句 `isChat &&`，task 那边永远漏。
 *
 * 现在拆成两件互不相干的事：
 *  - 「有没有这个功能」→ 会话形态（`task.mode`）与能力登记表（lib/conversation-capabilities），
 *    或者更好的：数据 / 容器回调驱动（事件里有就画、容器传了回调就有按钮）；
 *  - 「长什么样」→ 本文件的 {@link StreamLayout}：栏宽 / 首尾留白 / 搜索栏位置 / 空态居中这类呈现判断，
 *    外加回复折叠头、`ask_user_reply` 画法这几处少量的行为面（每一处都在 conversation-core.md §3 点了名，版式不准用来决定「有没有某个功能」）。
 *
 * 版式名字刻意不叫 chat / log：它描述的是容器给事件流留的位置，不是里面装的是什么会话——
 * 子代理抽屉就是「task 会话里用居中版式画一份子过程」。
 */

import type { ConversationKind } from "@/lib/conversation-capabilities";

/**
 * - centered：居中窄列（内容落在 max-w-3xl 里、搜索框浮在右上角、轮次分隔胶囊）——chat 主区
 * - panel：撑满所在面板（标题栏 + 通宽内容、AI 回复带元信息头）——task 右栏
 */
export type StreamLayout = "centered" | "panel";

/** 容器没特别指定时，按会话形态给的默认版式（映射只此一处） */
export const defaultStreamLayout = (kind: ConversationKind): StreamLayout =>
  kind === "chat" ? "centered" : "panel";

/** 事件流还没有任何事件时的空态提示：两种会话各说各的话（chat 发一句就自动起 agent、task 要先推进） */
export const STREAM_EMPTY_HINT: Readonly<Record<ConversationKind, string>> = {
  chat: "说点什么、agent 会自动启动",
  task: "任务还没开始、暂无事件",
};
