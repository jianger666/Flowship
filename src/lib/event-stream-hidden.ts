/**
 * 事件流「不渲染」单一闸（只滤显示、不滤落盘）
 *
 * 协议内部步骤、消音审计、和卡片已经说过的话，都从这里过。
 * 新藏一类：往 {@link isHiddenFromEventStream} 加分支，不要在组件里再写一份 filter。
 */

import {
  isAskExpireMarkerEvent,
  isAskSkipMarkerEvent,
} from "@/lib/ask-pending";
import {
  isAskWaitCommand,
  toolArgsLookLikeAskWait,
} from "@/lib/ask-wait-detect";
import { isBootStageInfo } from "@/lib/chat-stream-display";
import { isShellBackgroundMarkerEvent } from "@/lib/shell-background";
import { isInTurnToolErrorEvent } from "@/lib/tool-display";
import { groupRunTagOf, isGroupQaQuestionEvent } from "@/lib/group-qa";
import type { TaskEvent } from "@/lib/types";

/**
 * chat 历史噪声：旧版「Chat 任务启动 (model:…)」info。
 * 勿误伤重连 info（meta.kind=reconnecting / reconnected）和压缩过程行。
 */
export const isChatStartupNoiseInfo = (ev: TaskEvent): boolean => {
  if (ev.kind !== "info") return false;
  const metaKind = ev.meta?.kind;
  if (
    metaKind === "reconnecting" ||
    metaKind === "reconnected" ||
    metaKind === "compaction" ||
    metaKind === "sdk_summary"
  ) {
    return false;
  }
  return /^Chat 任务启动/.test(ev.text);
};

/** 提问等答案的前台 curl（tool_call / tool_result）——用户只该看见答题卡 */
export const isAskWaitStreamEvent = (ev: TaskEvent): boolean => {
  if (ev.kind !== "tool_call" && ev.kind !== "tool_result") return false;
  if (toolArgsLookLikeAskWait(ev.meta?.args)) return true;
  const blobs: unknown[] = [ev.text, ev.meta?.args, ev.meta?.output];
  for (const blob of blobs) {
    if (typeof blob === "string" && isAskWaitCommand(blob)) return true;
  }
  return false;
};

/**
 * 事件流不渲染的事件（**单一闸，没有任何形态参数**：chat / task、事件流 / 状态行 / 错误恢复 / 输入历史 / 无障碍播报
 * 看到的永远是同一份「可见事件」）。
 *
 * 以前这里有个 `{ isChat }` 参数：启动进度 / 旧启动噪声只在 chat 形态下藏。结果是不传参的调用方
 * （↑ 输入历史、错误恢复、锚点判定…）与事件流口径不一致，task 若哪天也发启动进度还得再补一处。
 * 现在无条件藏：这两类事件本来就只是「状态」，由底部状态行 / 进度行呈现，不是一行内容。
 */
export const isHiddenFromEventStream = (ev: TaskEvent): boolean => {
  // 交卷 / 提问成功后被平台消音的模型输出（thinking / 正文 / 工具）
  if (ev.meta?.muted === true) return true;
  // 跳过 / 过期标记：卡片折叠行已经说了，别同话说两遍
  if (isAskSkipMarkerEvent(ev) || isAskExpireMarkerEvent(ev)) return true;
  // 后台 shell 运行 / 结束标记：只给 shell 块的转圈用（见 buildStreamItems），本身不是一行内容
  if (isShellBackgroundMarkerEvent(ev)) return true;
  // 提问挂着的 ask-wait curl：协议内部，不是用户要看的工作过程
  if (isAskWaitStreamEvent(ev)) return true;
  // 回合内工具失败误写成 kind=error（红卡留给整轮崩溃）
  if (isInTurnToolErrorEvent(ev)) return true;
  // 旁路答疑（无活会话降级通道 / 老版本数据）的问题事件：藏。问与答由下面的「轮次汇总」内联卡
  // 一并呈现（卡里带问题原文）；过程在卡的「查看过程」里。
  // 属主群消息（无 runTag）不在此列。
  // 注意：轮次汇总事件（groupQaSummary）**不隐藏**——2026-11-04「群问答并进事件流」、
  // 2026-11-05 去掉「群问答」页签：做完的旁路轮次直接以卡片形态出现在事件流里（见 group-qa-inline-row），
  // 群里的提问只有事件流这一个去处。进行中的轮次靠开跑时落的那条 info 提示；被打断（没有汇总）的不留卡。
  if (isGroupQaQuestionEvent(ev)) return true;
  // 答疑旁路 run 的过程事件（meta.groupRun = runTag，不论 kind）：归问答卡的「查看过程」，
  // 不混进属主自己的会话。error 也在此列——它是别人提问触发的旁路 run 失败，不是属主自己运行的错误，
  // 属主主流不该被它吹爆（失败本身该轮的问答卡有「失败」标 + 过程里有 error 行）。
  // 「属主自己运行的错误永远可见」的既有原则不受影响：属主主链的事件不会带 groupRun。
  if (groupRunTagOf(ev) !== "") return true;
  // 启动进度（ephemeral）/ 旧版「Chat 任务启动」噪声：由底部状态行单独呈现，不进事件流
  if (isChatStartupNoiseInfo(ev) || isBootStageInfo(ev)) return true;
  return false;
};
