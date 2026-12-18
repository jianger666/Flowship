/**
 * 飞书卡片按钮回调闭环（S3b / 方案 4.4① + 决策 #24）
 *
 * 处理 card.action.trigger：
 * - kind=ask → 选项答题（对齐 ask-inject / ask-reply chat 分支）
 * - kind=retry → 重发上一条用户消息（handleChatReplyInject）
 * - kind=end_chat / end_all → 清理卡「结束」（飞书侧出局、app 数据不动）
 * - kind=cmd → 控制面板快捷按钮（等价 /new 无参 / 直发 /stop / /status）
 *
 * 坑 #11：lark-cli 长连接由 SDK 自动 ack（见报告）；本模块只做业务 + 卡片终态 PATCH。
 * 坑 #12：operator 必须是应用 owner（本人），他人点转发卡片一律丢弃。
 */

import type { ModelSelection } from "@cursor/sdk";

import { supersedePendingAsks } from "@/lib/server/ask-supersede";
import { fulfillAskWait } from "@/lib/server/ask-wait";
import { handleChatReplyInject } from "@/lib/server/chat-inject";
import {
  getPendingAsk,
  restorePendingAskIf,
  takePendingAskIf,
} from "@/lib/server/chat-pending";
import { getChatLifecycle } from "@/lib/server/chat-gate";
import {
  deliverChatAskReply,
  hasChatSession,
} from "@/lib/server/chat-runner";
import { stopTaskAgent } from "@/lib/server/stop-task";
import { getTask } from "@/lib/server/task-fs";
import {
  PERSIST_WARNING_DELIVERED,
  writeUserEventAndPublishStrict,
} from "@/lib/server/task-stream";

import {
  addEndedChatTaskId,
  getCurrentChatTaskId,
  setCurrentChatTaskId,
} from "./bridge-state";
import {
  ASK_CARD_ANSWERED_HINT,
  settleAskCards,
} from "./ask-card-settle";
import { isAskCardPatched } from "./ask-settle-state";
import {
  resolveStaleAskReason,
  staleAskButtonText,
  staleAskReplyText,
  type StaleAskReason,
} from "./ask-stale";
import { findTaskByMessageId } from "./card-map";
import { noteGroupSendFailure } from "./group-failure-notice";
import {
  GROUP_MEMBER_FALLBACK_NAME,
  mentionTag,
  rememberGroupReply,
  restoreGroupReply,
} from "./group-shared";
import { nextCardSequence } from "./card-seq";
import { askOptionElementId } from "./card-stream";
import {
  execCleanupCard,
  execNewChatNoArgs,
  execStatusText,
} from "./commands";
import {
  buildCleanupCardEndedAllJson,
  endChatButtonElementId,
  endChatRowElementId,
} from "./control-cards";
import {
  batchUpdateCard,
  getBotAppInfo,
  sendMarkdownCardToChat,
  sendTextMessage,
  updateCardEntity,
} from "./lark-api";
import {
  listActiveChatTasks,
  loadBridgeBootContext,
  registerCardActionHandler,
} from "./router";
import type { CardButtonValue } from "./types";

const LOG = "[feishu-bridge/card-action]";

/** globalThis 幂等注册键（dev HMR 不双挂） */
const CARD_ACTION_REG_KEY = "__flowshipFeishuCardActionRegisteredV1__";

// ----------------- 事件宽容解析（对齐 inbound.normalizeInboundEvent 风格） -----------------

export type NormalizedCardAction = {
  operatorOpenId: string;
  messageId: string;
  /** 延迟更新 token（坑 #11 视觉应答备用；CardKit 路径可不依赖） */
  token?: string;
  /** 原始 action value（对象或已 parse 的 JSON） */
  valueRaw: unknown;
  chatId?: string;
};

/** 取第一个非空字符串（各家 schema 字段名不一、取值链一律用它拼） */
const firstString = (...cands: unknown[]): string | undefined => {
  for (const c of cands) {
    if (typeof c === "string" && c) return c;
  }
  return undefined;
};

/**
 * 从 lark-cli 扁平输出 / 官方嵌套 event 两种形态抽出关键字段。
 * 扁平（consume 实测 schema）：operator_id / action_value / message_id / chat_id / token
 * 嵌套（开放平台原文）：operator.open_id / event.action.value /
 * event.context.open_message_id / event.context.open_chat_id
 */
export const normalizeCardActionEvent = (
  raw: unknown,
): NormalizedCardAction | null => {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const nested =
    o.event && typeof o.event === "object"
      ? (o.event as Record<string, unknown>)
      : null;
  // 官方原文把会话 / 消息标识塞在 event.context 里（扁平 schema 没有这一层）
  const nestedCtx =
    nested?.context && typeof nested.context === "object"
      ? (nested.context as Record<string, unknown>)
      : null;

  // operator（与下方 messageId/chatId 同口径走 firstString，防空串 operator_id 短路跳过嵌套 operator.open_id）
  const op =
    (o.operator && typeof o.operator === "object"
      ? (o.operator as Record<string, unknown>)
      : null) ||
    (nested?.operator && typeof nested.operator === "object"
      ? (nested.operator as Record<string, unknown>)
      : null);
  const operatorOpenId =
    firstString(
      o.operator_id,
      o.operatorOpenId,
      op?.open_id,
      op?.operator_id,
      op?.user_id,
    ) ?? "";

  // message_id
  const messageId =
    firstString(
      o.message_id,
      o.open_message_id,
      nestedCtx?.open_message_id,
      nested?.message_id,
    ) ?? "";

  // action value：扁平 action_value（常为 JSON 字符串）/ 嵌套 action.value（对象或字符串）
  let valueRaw: unknown;
  if ("action_value" in o) valueRaw = o.action_value;
  else if ("actionValue" in o) valueRaw = o.actionValue;
  else {
    const action =
      (o.action && typeof o.action === "object"
        ? (o.action as Record<string, unknown>)
        : null) ||
      (nested?.action && typeof nested.action === "object"
        ? (nested.action as Record<string, unknown>)
        : null);
    if (action && "value" in action) valueRaw = action.value;
  }

  if (!operatorOpenId) return null;
  // value 缺失无法分发；messageId 可缺（仍可用 value.taskId）
  if (valueRaw === undefined || valueRaw === null || valueRaw === "") {
    return null;
  }

  const token = firstString(o.token, nested?.token);
  // 来源 chat 取值链：漏一层就会让群卡片校验拿不到来源、把跨角色答题 / 群推进
  // 降级成 owner-only（`isGroupCardClickFromItsChat` 的 fail-closed 兜底）——
  // 群里除属主外全员哑火。扁平 chat_id / open_chat_id、嵌套 event.*、
  // 官方原文 event.context.open_chat_id 都要认。
  const chatId = firstString(
    o.chat_id,
    o.open_chat_id,
    nested?.chat_id,
    nested?.open_chat_id,
    nestedCtx?.open_chat_id,
  );

  return { operatorOpenId, messageId, token, valueRaw, chatId };
};

/** 解析 CardButtonValue：兼容对象与 JSON 字符串（坑：action_value 类型开发者自定义） */
export const parseCardButtonValue = (raw: unknown): CardButtonValue | null => {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return null;
    try {
      obj = JSON.parse(t);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const v = obj as Record<string, unknown>;
  if (v.kind === "ask") {
    if (
      typeof v.taskId !== "string" ||
      typeof v.askId !== "string" ||
      typeof v.questionId !== "string" ||
      typeof v.optionId !== "string"
    ) {
      return null;
    }
    return {
      kind: "ask",
      taskId: v.taskId,
      askId: v.askId,
      questionId: v.questionId,
      optionId: v.optionId,
    };
  }
  if (v.kind === "retry") {
    if (typeof v.taskId !== "string") return null;
    return {
      kind: "retry",
      taskId: v.taskId,
      ...(typeof v.lastUserMessage === "string"
        ? { lastUserMessage: v.lastUserMessage }
        : {}),
    };
  }
  if (v.kind === "group_ask") {
    if (
      typeof v.taskId !== "string" ||
      typeof v.askId !== "string" ||
      typeof v.questionId !== "string" ||
      typeof v.optionId !== "string" ||
      typeof v.chatId !== "string"
    ) {
      return null;
    }
    return {
      kind: "group_ask",
      taskId: v.taskId,
      askId: v.askId,
      questionId: v.questionId,
      optionId: v.optionId,
      chatId: v.chatId,
    };
  }
  if (v.kind === "group_advance") {
    if (
      typeof v.taskId !== "string" ||
      typeof v.chatId !== "string" ||
      typeof v.pickId !== "string" ||
      typeof v.actionKey !== "string"
    ) {
      return null;
    }
    return {
      kind: "group_advance",
      taskId: v.taskId,
      chatId: v.chatId,
      pickId: v.pickId,
      actionKey: v.actionKey,
      ...(typeof v.label === "string" ? { label: v.label } : {}),
    };
  }
  if (v.kind === "end_chat") {
    if (typeof v.taskId !== "string") return null;
    return { kind: "end_chat", taskId: v.taskId };
  }
  if (v.kind === "end_all") {
    return { kind: "end_all" };
  }
  if (v.kind === "cmd") {
    if (
      v.command !== "new" &&
      v.command !== "clean" &&
      v.command !== "status" &&
      v.command !== "chats" &&
      v.command !== "model"
    ) {
      return null;
    }
    return { kind: "cmd", command: v.command };
  }
  if (v.kind === "chats") {
    if (typeof v.op !== "string") return null;
    // op 白名单：未知 op 直接丢弃（handler 那层 default 只是兜底，正常到不了）
    switch (v.op) {
      case "panel":
      case "switch":
      case "list":
      case "repos":
      case "repo":
      case "new":
      case "new_model":
      case "create":
      case "model":
      case "model_set":
      case "models_all":
      case "search_hint":
        break;
      default:
        return null;
    }
    const strOrUndef = (x: unknown): string | undefined =>
      typeof x === "string" ? x : undefined;
    const boolOrUndef = (x: unknown): boolean | undefined =>
      typeof x === "boolean" ? x : undefined;
    const numOrUndef = (x: unknown): number | undefined =>
      typeof x === "number" && Number.isFinite(x) ? x : undefined;
    const purpose = strOrUndef(v.purpose);
    return {
      kind: "chats",
      op: v.op,
      ...(strOrUndef(v.taskId) ? { taskId: strOrUndef(v.taskId) } : {}),
      ...(numOrUndef(v.page) !== undefined ? { page: numOrUndef(v.page) } : {}),
      ...(strOrUndef(v.repo) !== undefined ? { repo: strOrUndef(v.repo) } : {}),
      ...(boolOrUndef(v.archived) !== undefined ? { archived: boolOrUndef(v.archived) } : {}),
      ...(strOrUndef(v.modelId) ? { modelId: strOrUndef(v.modelId) } : {}),
      ...(purpose === "switch" || purpose === "new" ? { purpose } : {}),
      ...(boolOrUndef(v.forNew) !== undefined ? { forNew: boolOrUndef(v.forNew) } : {}),
    };
  }
  return null;
};

// ----------------- 卡片 PATCH（CardKit batch_update） -----------------

/**
 * sequence 走按卡共享分配器（card-seq）——与 card-stream 流式更新共用同一
 * 严格递增序列，答完题后同卡继续流式不会撞 300317。
 */
const nextOutOfBandSeq = (cardId: string): number => nextCardSequence(cardId);

const warnLark = (op: string, err: unknown): void => {
  console.warn(
    `${LOG} ${op} 失败（静默）:`,
    err instanceof Error ? err.message : err,
  );
};

/** 解析 messageId → cardId（card-map）；失败返回 null */
const resolveCardId = async (
  messageId: string,
  fallbackTaskId?: string,
): Promise<string | null> => {
  if (!messageId) return null;
  try {
    const entry = await findTaskByMessageId(messageId);
    if (entry?.cardId) {
      // 可选：taskId 不一致时仍用 cardId（按钮点在这张卡上）
      if (fallbackTaskId && entry.taskId !== fallbackTaskId) {
        console.warn(
          `${LOG} card-map taskId 与 value.taskId 不一致 map=${entry.taskId} value=${fallbackTaskId}，仍用本卡`,
        );
      }
      return entry.cardId;
    }
  } catch (err) {
    warnLark("findTaskByMessageId", err);
  }
  return null;
};

/**
 * 无 pending 时只知道被点的那颗按钮——把它换成失效提示（文案按真实原因分流，见 ask-stale）。
 *
 * **这张卡**的终态 patch 已被 {@link settleAskCards} 成功发出时**不做**：问题区连同按钮
 * 早被换掉了，再 patch 一个不存在的 element_id 只会白报一次飞书错误。
 *
 * 判据必须按「这张卡」而不是「这组 ask 是否已占坑」（F3-01）：同一组 ask 常挂在私聊流式卡 +
 * 群答题卡两张卡上，settle 一成一败时占坑保持（部分成功不退坑），按整组判就会把失败那张卡
 * 上还挂着的按钮也一并放过——点了既不置态、也没有任何卡面反馈。失败那张卡上这条单按钮 patch
 * 就是它剩下的自愈入口。
 */
const patchSingleButtonStale = async (
  cardId: string,
  taskId: string,
  askId: string,
  questionId: string,
  optionId: string,
  reason: StaleAskReason,
): Promise<void> => {
  if (isAskCardPatched(taskId, askId, cardId)) return;
  const bid = askOptionElementId(askId, questionId, optionId);
  await batchUpdateCard(
    cardId,
    [
      {
        action: "update_element",
        params: {
          element_id: bid,
          element: {
            tag: "markdown",
            element_id: bid,
            content: staleAskButtonText(reason),
          },
        },
      },
    ],
    nextOutOfBandSeq(cardId),
  );
};

/** 重试按钮 → 「🔄 已重试」纯文案（去掉 behaviors，防连点） */
const patchRetryDone = async (cardId: string): Promise<void> => {
  await batchUpdateCard(
    cardId,
    [
      {
        action: "update_element",
        params: {
          element_id: "btn_retry",
          element: {
            tag: "markdown",
            element_id: "btn_retry",
            content: "🔄 已重试",
          },
        },
      },
    ],
    nextOutOfBandSeq(cardId),
  );
};

// ----------------- ask / retry 业务 -----------------

type AskValue = Extract<CardButtonValue, { kind: "ask" }>;
type GroupAskValue = Extract<CardButtonValue, { kind: "group_ask" }>;
type RetryValue = Extract<CardButtonValue, { kind: "retry" }>;
type EndChatValue = Extract<CardButtonValue, { kind: "end_chat" }>;
type CmdValue = Extract<CardButtonValue, { kind: "cmd" }>;

/**
 * 多题语义（对齐 ask-reply）：answers 必须覆盖全部 questionId，一次投递清 pending。
 * 被点选项 → 该题 answer=选项 label；其余题 →「（未回答）」。
 * （飞书每点一题一按钮，无法在一张卡上凑齐多题选项后再交——与 app 弹窗「一次答完」不同，
 * 取「先到先得整组提交」+ 未点题占位，避免卡死 pending。）
 */
const buildAskAnswersAndReplyText = (
  pending: NonNullable<ReturnType<typeof getPendingAsk>>,
  value: AskValue,
): {
  label: string;
  answers: Array<{ questionId: string; answer: string; optionId?: string }>;
  replyText: string;
} | null => {
  const q = pending.questions.find((x) => x.id === value.questionId);
  if (!q) return null;
  const opt = q.options?.find((o) => o.id === value.optionId);
  if (!opt) return null;
  const label = opt.label;

  const answers = pending.questions.map((question) => {
    if (question.id === value.questionId) {
      return {
        questionId: question.id,
        answer: label,
        optionId: value.optionId,
      };
    }
    return { questionId: question.id, answer: "（未回答）" };
  });

  const sections: string[] = ["[ASK_USER_REPLY]"];
  pending.questions.forEach((question, idx) => {
    const a = answers.find((x) => x.questionId === question.id);
    const ansText = a?.answer?.trim() ? a.answer : "（未回答）";
    sections.push("", `Q${idx + 1}: ${question.question}`, `答：${ansText}`);
  });

  return { label, answers, replyText: sections.join("\n") };
};

const handleAskAction = async (
  value: AskValue,
  messageId: string,
): Promise<void> => {
  const cardId = await resolveCardId(messageId, value.taskId);
  const pending = getPendingAsk(value.taskId);

  // 失效反馈：卡片按钮置提示 + bot 私聊（先到先得）。
  // 两处共用：①入口就没有匹配的 pending；②入口读到了、但真正摘除时已被别处（app / 另一次点击）抢先了结
  const replyStale = async (): Promise<void> => {
    // 文案按事件流真相分流：只有真有人答了才说「已回答」，跳过 / 过期 / 取消 / 顶替各说各的；
    // 拿不准（登记丢了、标记还没落盘）沿用中性的「已失效或已回答」
    const reason = await resolveStaleAskReason(
      getTask,
      value.taskId,
      value.askId,
      getPendingAsk(value.taskId)?.askId,
    );
    if (cardId) {
      try {
        await patchSingleButtonStale(
          cardId,
          value.taskId,
          value.askId,
          value.questionId,
          value.optionId,
          reason,
        );
      } catch (err) {
        warnLark("patchAskStale", err);
      }
    }
    try {
      const bot = await getBotAppInfo();
      await sendTextMessage(bot.ownerOpenId, staleAskReplyText(reason, "owner"));
    } catch (err) {
      warnLark("sendTextMessage(stale ask)", err);
    }
  };

  // 失效：无 pending / askId 不匹配
  // askId 不匹配时 pending 属于另一组提问，不能拿它的 options 去删按钮
  if (!pending || pending.askId !== value.askId) {
    await replyStale();
    return;
  }

  const built = buildAskAnswersAndReplyText(pending, value);
  if (!built) {
    console.warn(
      `${LOG} 选项不在 pending 内 task=${value.taskId} q=${value.questionId} opt=${value.optionId}`,
    );
    return;
  }

  const task = await getTask(value.taskId);
  if (!task || task.mode !== "chat") {
    console.warn(`${LOG} ask 目标非 chat 或不存在 task=${value.taskId}`);
    return;
  }

  const life = getChatLifecycle(value.taskId);
  if (life !== null) {
    console.warn(`${LOG} ask 投递被 lifecycle 拦住 life=${life}`);
    try {
      const bot = await getBotAppInfo();
      await sendTextMessage(
        bot.ownerOpenId,
        life === "deleting"
          ? "任务正在删除，答案未送达。"
          : life === "finalizing"
            ? "正在终结，请稍后再试。"
            : "正在停止，请稍后再试。",
      );
    } catch (err) {
      warnLark("sendTextMessage(lifecycle)", err);
    }
    return;
  }

  let bootArgs: { apiKey?: string; model?: ModelSelection } | undefined;
  try {
    // 带上窗口：模型 / 提供方跟任务走，不用设置页默认（review F2-01）
    const boot = await loadBridgeBootContext(task);
    if (boot) bootArgs = { apiKey: boot.apiKey, model: boot.model };
  } catch (err) {
    warnLark("loadBridgeBootContext", err);
  }

  // 先摘再投（对齐 ask-inject / ask-reply / ask-skip）：上面几处 await 期间 app 或另一次点击
  // 可能已经了结这组 ask——按 askId + token 原子摘除，摘不到就彻底放手（不投递、不落事件），
  // 否则网页和飞书几乎同时答同一个 ask 会把答案投递两份。摘除之后到投递之间零 await 间隙。
  const taken = takePendingAskIf(value.taskId, pending.askId, pending.token);
  if (!taken) {
    await replyStale();
    return;
  }

  // 对齐 ask-inject / ask-reply / ask-skip：run 还停在 ask-wait 的前台 curl 上时，
  // 答案必须写进那条 curl（同一轮继续），不能走 send——否则会被判「上一轮尚未结束」busy
  const viaWait = await fulfillAskWait(
    value.taskId,
    pending.askId,
    built.replyText,
  );
  const ok = viaWait
    ? true
    : await deliverChatAskReply(task, built.replyText, undefined, bootArgs);
  if (!ok) {
    // 会话还活着 = 只是这次忙 → 放回去让人重试（槽位已被新提问占住则不放，绝不盖新的）；
    // 会话已死 → 不放回（与 ask-inject / ask-reply 一致：这组问题就此作废）
    if (hasChatSession(value.taskId)) {
      restorePendingAskIf(value.taskId, taken);
    } else {
      // 不放回只是内存里不再等这组答案；事件流里这组 ask 仍「待回答」、卡片按钮还挂着。
      // 与 ask-reply 路由 / ask-inject 同口径写作废标记（tap 认出后把卡置「已失效」）——F3-02。
      // lease：写标记要读盘 + 写盘，期间用户可能已唤醒新会话，那时这组 ask 不再是孤儿、放手不碰
      try {
        await supersedePendingAsks(
          value.taskId,
          "会话已失效",
          () => !hasChatSession(value.taskId),
        );
      } catch (err) {
        warnLark("supersedePendingAsks(deliver fail)", err);
      }
    }
    try {
      const bot = await getBotAppInfo();
      await sendTextMessage(
        bot.ownerOpenId,
        "答案未能送达 AI（会话忙或已失效），请稍后重试或在 app 内回答。",
      );
    } catch (err) {
      warnLark("sendTextMessage(deliver fail)", err);
    }
    return;
  }

  // 送达成功——pending 在上面已原子摘走，这里不需要再清
  // 卡片答题成功 → 当前对话指针切到该卡 task（直发后续消息进同一对话）
  // best-effort：指针刷新失败（bridge-state 读盘瞬时失败 / 写盘失败都会抛）不能变成未处理的 rejection
  void Promise.resolve(setCurrentChatTaskId(value.taskId)).catch((err) =>
    warnLark("setCurrentChatTaskId(ask 答完)", err),
  );

  // 落 ask_user_reply（meta 对齐 ask-inject：askId / answers / source:"feishu"）
  const reqEvent = [...task.events]
    .reverse()
    .find(
      (ev) =>
        ev.kind === "ask_user_request" &&
        typeof ev.meta?.askId === "string" &&
        ev.meta.askId === pending.askId,
    );
  // 对齐 ask-reply：已送达后 strict 落盘（写+publish 同链）
  try {
    const replyEvent = await writeUserEventAndPublishStrict(value.taskId, {
      kind: "ask_user_reply",
      actionId: reqEvent?.actionId,
      text: built.replyText,
      meta: {
        askId: pending.askId,
        answers: built.answers,
        source: "feishu",
      },
    });
    if (!replyEvent) {
      warnLark(
        "writeUserEventAndPublishStrict(ask_user_reply)",
        new Error(PERSIST_WARNING_DELIVERED),
      );
    }
  } catch (err) {
    warnLark("writeUserEventAndPublishStrict(ask_user_reply)", err);
  }

  // 卡片置已答：被点题「已选择：」（Hermes interaction_result 同款）、其余题「（未回答）」+ 删按钮。
  // 走统一收口点——同一组 ask 可能同时挂在 p2p 流式卡和需求群答题卡上，两张都要置态
  //（header 恢复不了：出卡句柄不可达、updateCardEntity 要全量 card JSON，本路径只改元素区）
  await settleAskCards({
    taskId: value.taskId,
    askId: value.askId,
    questions: pending.questions,
    noteByQuestion: { [value.questionId]: `已选择：${built.label}` },
    fallbackNote: "（未回答）",
    hintNote: ASK_CARD_ANSWERED_HINT,
  });
};

/**
 * 重试按钮的「已认领」登记：key = 卡片 messageId（没有就退回 taskId + 原文），value = 认领时刻。
 *
 * 为什么要：「🔄 已重试」的 patch 是 best-effort、而且在 inject 之前才发出去——用户双击时第二个
 * card.action 事件到达时按钮多半还没被换掉；飞书对回调超时 / 失败还会重投同一次点击。
 * 每个事件各自 inject 一次，同一句话就被当成两条用户消息重发（chat-inject 还会把第二条排进队、再跑一轮）。
 * 认领放在 handleRetryAction 入口、同步完成（JS 单线程：检查 + 登记之间没有 await），不依赖 patch 成不成功。
 * 进程内内存态足够：这是秒级的连点 / 重投竞态，跨重启的老卡再点一次本就该能重试。
 */
const CARD_ACTION_RETRY_CLAIMS_KEY = "__flowshipFeishuCardActionRetryClaimsV1__";
const getRetryClaims = (): Map<string, number> => {
  const g = globalThis as unknown as Record<string, Map<string, number> | undefined>;
  if (!g[CARD_ACTION_RETRY_CLAIMS_KEY]) {
    g[CARD_ACTION_RETRY_CLAIMS_KEY] = new Map<string, number>();
  }
  return g[CARD_ACTION_RETRY_CLAIMS_KEY]!;
};
/** 认领时效：窗内同一张卡的重复点击一律吞掉；过期放行（按钮 patch 失败仍留着时用户能再点，不会永久锁死） */
const RETRY_CLAIM_TTL_MS = 5 * 60_000;
const RETRY_CLAIMS_MAX = 500;

/** 认领；已被认领（且未过期）返回 false */
const claimRetry = (key: string): boolean => {
  const retryClaims = getRetryClaims();
  const now = Date.now();
  const at = retryClaims.get(key);
  if (at !== undefined && now - at <= RETRY_CLAIM_TTL_MS) return false;
  retryClaims.set(key, now);
  // 防膨胀：先清过期的，仍超上限就从最老的（Map 按插入序）淘汰
  if (retryClaims.size > RETRY_CLAIMS_MAX) {
    for (const [k, t] of retryClaims) {
      if (now - t > RETRY_CLAIM_TTL_MS) retryClaims.delete(k);
    }
    while (retryClaims.size > RETRY_CLAIMS_MAX) {
      const oldest = retryClaims.keys().next().value;
      if (oldest === undefined) break;
      retryClaims.delete(oldest);
    }
  }
  return true;
};

const handleRetryAction = async (
  value: RetryValue,
  messageId: string,
): Promise<void> => {
  const text = value.lastUserMessage?.trim() ?? "";
  if (!text) {
    console.warn(`${LOG} retry 缺少 lastUserMessage task=${value.taskId}`);
    return;
  }

  // 连点 / 事件重投：同一张卡只认第一次点击（见 retryClaims）。inject 没成功会在下面释放认领。
  const claimKey = `retry:${messageId || `${value.taskId}:${text}`}`;
  if (!claimRetry(claimKey)) {
    console.log(`${LOG} retry 重复点击、已忽略 task=${value.taskId} message=${messageId}`);
    return;
  }

  const cardId = await resolveCardId(messageId, value.taskId);
  // 先置「已重试」防连点（即使后续 inject 失败也避免狂点）
  if (cardId) {
    try {
      await patchRetryDone(cardId);
    } catch (err) {
      warnLark("patchRetryDone", err);
    }
  }

  let bootArgs: { apiKey?: string; model?: ModelSelection } | undefined;
  try {
    // 重试要跟窗口的模型 / 提供方走（review F2-01）：取不到任务就退回设置页默认（旧行为）
    const retryTask = await getTask(value.taskId).catch(() => null);
    const boot = await loadBridgeBootContext(retryTask ?? undefined);
    if (boot) bootArgs = { apiKey: boot.apiKey, model: boot.model };
  } catch (err) {
    warnLark("loadBridgeBootContext", err);
  }

  try {
    const resp = await handleChatReplyInject(
      value.taskId,
      { text, bootArgs },
      { userReplyMetaExtra: { source: "feishu", via: "card_retry" } },
    );
    if (!resp.ok) {
      let errText = `HTTP ${resp.status}`;
      try {
        const body = (await resp.json()) as { error?: string };
        if (typeof body.error === "string") errText = body.error;
      } catch {
        /* ignore */
      }
      console.warn(`${LOG} retry inject 失败 task=${value.taskId}: ${errText}`);
      // 没发出去：释放认领，用户再点一次还能重试（别让一次失败的尝试把这张卡永久锁死）
      getRetryClaims().delete(claimKey);
      try {
        const bot = await getBotAppInfo();
        await sendTextMessage(
          bot.ownerOpenId,
          `重试失败：${errText}`,
        );
      } catch (err) {
        warnLark("sendTextMessage(retry fail)", err);
      }
    }
  } catch (err) {
    getRetryClaims().delete(claimKey);
    warnLark("handleChatReplyInject(retry)", err);
  }
};

// ----------------- 清理卡「结束」/「全部结束」 -----------------

/**
 * 结束单个对话（飞书侧口径、app 数据不动）：
 * 运行中先停 → 记 endedChatTaskIds（listActiveChatTasks 出局）→ 指针指向它则清。
 * 返回标题（patch 行文案用）；task 已删也照常出局（幂等）。
 */
const endOneChat = async (taskId: string): Promise<string> => {
  let title = taskId;
  try {
    const task = await getTask(taskId);
    if (task) {
      title = task.title || taskId;
      if (task.runStatus === "running") {
        await stopTaskAgent(task);
      }
    }
  } catch (err) {
    // 停失败不阻断出局——用户意图是「别再进这个对话」
    warnLark("endOneChat stop", err);
  }
  try {
    await addEndedChatTaskId(taskId);
  } catch (err) {
    warnLark("addEndedChatTaskId", err);
  }
  try {
    if ((await getCurrentChatTaskId()) === taskId) {
      await setCurrentChatTaskId("");
    }
  } catch (err) {
    warnLark("clearPointer(endOneChat)", err);
  }
  return title;
};

/** 「结束」按钮：出局 + 该行 patch 成「已结束：xxx」（删按钮、行文案替换） */
const handleEndChatAction = async (
  value: EndChatValue,
  messageId: string,
): Promise<void> => {
  if (!claimRetry(`end_chat:${messageId}:${value.taskId}`)) return;
  const title = await endOneChat(value.taskId);
  // 清理卡出卡时以 taskId 空串记了 card-map——按 messageId 反查 cardId
  const cardId = await resolveCardId(messageId);
  if (!cardId) return;
  const rowId = endChatRowElementId(value.taskId);
  try {
    await batchUpdateCard(
      cardId,
      [
        {
          action: "delete_elements",
          params: { element_ids: [endChatButtonElementId(value.taskId)] },
        },
        {
          action: "update_element",
          params: {
            element_id: rowId,
            element: {
              tag: "markdown",
              element_id: rowId,
              content: `已结束：${title}`,
            },
          },
        },
      ],
      nextOutOfBandSeq(cardId),
    );
  } catch (err) {
    warnLark("patchEndChat", err);
  }
};

/** 「全部结束」：点击时重算活跃集合逐个出局，整卡换成「已全部结束（N 个）」 */
const handleEndAllAction = async (messageId: string): Promise<void> => {
  if (messageId && !claimRetry(`end_all:${messageId}`)) return;
  // 不吃卡片快照：出卡后可能又有新对话活跃，以点击时口径为准
  const active = await listActiveChatTasks();
  for (const t of active) {
    await endOneChat(t.id);
  }
  const cardId = await resolveCardId(messageId);
  if (!cardId) return;
  try {
    await updateCardEntity(
      cardId,
      buildCleanupCardEndedAllJson(active.length),
      nextOutOfBandSeq(cardId),
    );
  } catch (err) {
    warnLark("patchEndAll", err);
  }
};

// ----------------- 需求群答题（跨角色、非 owner 也放行） -----------------

/**
 * 群答题卡按钮回调。
 *
 * 与 p2p handleAskAction 的三点差异：
 * 1. 不过 owner 闸——群里任何人都能替本机任务答题（跨角色协作的核心）；
 * 2. 走 injectPendingAskText（chat / task 两种模式通吃）而不是只认 chat 的 deliverChatAskReply；
 * 3. 答案带答题人姓名（事件流看得出谁答的）；先到先得，后到的在群里回「已被 XX 回答」。
 *
 * 答完同样登记回群（第五轮双审 P2-1）：在群里**打字**作答会把 agent 这轮的答复 @ 回群，
 * **点按钮**却全程不登记——同一件事两种入口两种结果，点完按钮的人就此没了下文。
 */
const handleGroupAskAction = async (
  value: GroupAskValue,
  operatorOpenId: string,
  messageId: string,
): Promise<void> => {
  // 动态 import：ask-inject 静态引 task-runner，本模块挂在 bootstrap 启动链上——
  // 静态连边会把这条重依赖拖进 p2p 卡片回调的模块图（并炸「只 mock 局部导出」的
  // 既有单测）。群答题是低频路径，按需加载即可。
  const { injectPendingAskText } = await import("./ask-inject");
  // 卡片回调事件只给 open_id、没有姓名（换姓名要通讯录权限、公司不给审批）——
  // 群里点按钮答题一律记泛称；打字作答那条链有 sender_name、记的是真名。
  const answeredBy = GROUP_MEMBER_FALLBACK_NAME;
  const cardId = await resolveCardId(messageId);

  // boot 上下文必须**先于**下面的 pending 比对加载（N7-a）：
  // `injectPendingAskText` 入口是无条件 `takePendingAsk(taskId)`——摘的是「此刻槽位里那组」，
  // 它不认 value.askId。若比对 askId 之后还夹着一个 await（旧实现就是在这里 await 加载 boot），
  // 窗口里 agent 登记了新一组提问，点旧卡的人会把旧选项 label 答到新提问上
  //（实测：Q1 选哪个（ask-2）？答：方案 A）。所以从 askId 比对到 inject 的第一个同步语句之间
  // **一个 await 都不许有**——比对 + 摘除落在同一个同步段里，等价于私聊卡的 takePendingAskIf。
  let bootArgs: { apiKey?: string; model?: ModelSelection } | undefined;
  try {
    // 与窗口同模型 / 提供方（review F2-01）；这一步仍在 pending 比对之前，不破坏下面的零 await 窗口
    const askTask = await getTask(value.taskId).catch(() => null);
    const boot = await loadBridgeBootContext(askTask ?? undefined);
    if (boot) bootArgs = { apiKey: boot.apiKey, model: boot.model };
  } catch (err) {
    warnLark("loadBridgeBootContext(group ask)", err);
  }

  // 点按钮的人是不是任务所有者（应用 owner）：不是 = 答案是别人定的，要按「别人的内容在驱动」处理
  // （注入后登记「群成员触发」标记、恒拒 desktop_* 等，见 ask-inject 的 foreignContent）。
  // 按钮的文案虽是 agent 自己写的选项，但「选哪个」是外人替所有者做的决定——agent 问「要不要继续操作微信」，外人点「继续」
  // 不能当作所有者授权。同样得放在 pending 比对之前（零 await 窗口）。查不到 owner = 按外人算（fail-closed）
  let operatorIsOwner = false;
  try {
    const ownerOpenId = (await getBotAppInfo()).ownerOpenId;
    operatorIsOwner = !!ownerOpenId && operatorOpenId === ownerOpenId;
  } catch (err) {
    warnLark("getBotAppInfo(group ask owner)", err);
  }

  // ⚠️ 自此往下到 injectPendingAskText 调用之间不得出现 await（失效分支直接 return 的除外）
  const pending = getPendingAsk(value.taskId);

  // 先到先得 / 已失效：这次点击作废。注意「作废」不等于「有人答了」——取消 / 顶替 / 重启 /
  // 跳过 / 过期之后点旧卡同样走这里，文案按事件流真相分流（只有真有人答了才说「已经有人回答了」）。
  // 失效分支直接 return，里面 await 无妨（零 await 窗口只约束比对 → 摘除之间，见上）
  if (!pending || pending.askId !== value.askId) {
    const reason = await resolveStaleAskReason(
      getTask,
      value.taskId,
      value.askId,
      pending?.askId,
    );
    if (cardId) {
      try {
        await patchSingleButtonStale(
          cardId,
          value.taskId,
          value.askId,
          value.questionId,
          value.optionId,
          reason,
        );
      } catch (err) {
        warnLark("patchGroupAskStale", err);
      }
    }
    try {
      await sendMarkdownCardToChat(
        value.chatId,
        `${mentionTag(operatorOpenId, answeredBy)} ${staleAskReplyText(reason, "group")}`,
      );
    } catch (err) {
      warnLark("sendMarkdownCardToChat(stale group ask)", err);
      // 回执发不出去也让属主看得见（群里点了旧卡却没有任何反应，属主无从知道是权限问题）
      await noteGroupSendFailure(value.taskId, value.chatId, err, "卡片回执");
    }
    return;
  }

  const q = pending.questions.find((x) => x.id === value.questionId);
  const opt = q?.options?.find((o) => o.id === value.optionId);
  if (!q || !opt) {
    console.warn(
      `${LOG} 群答题选项不在 pending 内 task=${value.taskId} q=${value.questionId} opt=${value.optionId}`,
    );
    return;
  }

  // 登记必须抢在注入之前：deliverAskReply 一返回 agent 就在跑、先到的 delta / done
  // 会错过窗口。答案送进的是属主活会话 → owner 通道；那格被在飞的推进登记占着时
  // rememberGroupReply 自己让位返 null（这轮结果由推进的产物卡承载）
  const replyHandle = rememberGroupReply(value.taskId, {
    chatId: value.chatId,
    requesterOpenId: operatorOpenId,
    requesterName: answeredBy,
    kind: "question",
    channel: "owner",
  });
  let result: Awaited<ReturnType<typeof injectPendingAskText>>;
  try {
    result = await injectPendingAskText(
      value.taskId,
      opt.label,
      bootArgs,
      undefined,
      { answeredBy, ...(operatorIsOwner ? {} : { foreignContent: true as const }) },
    );
  } catch (err) {
    restoreGroupReply(value.taskId, replyHandle);
    throw err;
  }
  if (!result.ok) {
    // 没送进去就别挂着登记——否则下一轮无关的 done 会把结果误发进群
    restoreGroupReply(value.taskId, replyHandle);
    try {
      await sendMarkdownCardToChat(
        value.chatId,
        `${mentionTag(operatorOpenId, answeredBy)} 答案没送达：${result.error}`,
      );
    } catch (err) {
      warnLark("sendMarkdownCardToChat(group ask fail)", err);
      await noteGroupSendFailure(value.taskId, value.chatId, err, "卡片回执");
    }
    return;
  }

  // 卡片置已答不在这里做：`injectPendingAskText` 送达成功后统一置态（群卡 + p2p 卡一起），
  // 群里**打字**作答走的也是它——同一件事只留一个收口点，两个入口结果一致
};

// ----------------- 控制面板快捷按钮 -----------------

/** 面板按钮 → 等价命令流程（commands 导出的共用执行体） */
const handleCmdAction = async (value: CmdValue): Promise<void> => {
  if (value.command === "new") {
    await execNewChatNoArgs();
    return;
  }
  if (value.command === "clean") {
    await execCleanupCard();
    return;
  }
  if (value.command === "chats" || value.command === "model") {
    const { showChatsPanel, showModelCard } = await import("./chats-panel");
    if (value.command === "chats") await showChatsPanel();
    else await showModelCard();
    return;
  }
  await execStatusText();
};

// ----------------- 入口 -----------------

/**
 * 这次群卡片点击是不是发生在卡片自己那个群里（群答题卡 / 群推进选择卡共用）。
 *
 * 群答题卡不过 owner 闸（跨角色作答是它的意义），于是「谁能点」全靠这条：
 * 飞书卡片可以被转发到任意会话，转发后的按钮 value 原样带着 taskId / askId ——
 * 不校来源的话，任何拿到转发卡的人都能替属主把这组问题答掉。
 * 群推进卡虽然还有一道 owner 闸，但它的回执 / 拒绝提示都发往 `value.chatId`
 *（出卡时写死的那个需求群），转发出去点一下就是往无关群里丢消息。
 *
 * 事件没带来源 chat（lark-cli 扁平 schema 偶尔缺字段）时退回 owner 闸：
 * 宁可只让本机应用 owner 点，也不放行一次身份不明的作答。
 */
const isGroupCardClickFromItsChat = async (
  norm: NormalizedCardAction,
  cardChatId: string,
): Promise<boolean> => {
  const from = norm.chatId?.trim() ?? "";
  if (from) {
    if (from === cardChatId) return true;
    console.warn(
      `${LOG} 群卡片点击来源与卡片绑定的群不一致、丢弃 from=${from} card=${cardChatId}`,
    );
    return false;
  }
  let ownerOpenId = "";
  try {
    ownerOpenId = (await getBotAppInfo()).ownerOpenId;
  } catch (err) {
    warnLark("getBotAppInfo(群卡片来源校验)", err);
    return false;
  }
  if (ownerOpenId && norm.operatorOpenId === ownerOpenId) return true;
  console.warn(
    `${LOG} 群卡片点击缺来源 chat、非 owner 一律丢弃 op=${norm.operatorOpenId}`,
  );
  return false;
};

/**
 * inbound 经 router.dispatchCardActionEvent 丢进来的原始 NDJSON。
 * 全程 try/catch，不向外抛（坑 #10）。
 */
export const handleCardActionEvent = async (raw: unknown): Promise<void> => {
  try {
    const norm = normalizeCardActionEvent(raw);
    if (!norm) {
      console.warn(`${LOG} 事件字段不完整、丢弃`);
      return;
    }

    const value = parseCardButtonValue(norm.valueRaw);
    if (!value) {
      console.warn(`${LOG} CardButtonValue 不合法、丢弃`);
      return;
    }

    // 需求群答题卡：跨角色协作的核心——群里任何人都能答，**不过** owner 闸。
    // 但「群里任何人」的边界得校出来：卡片能被转发，转发后点按钮的人跟需求群毫无关系
    // （坑 #12 那道 owner 闸对本分支是关的）。所以要求事件来源 chat 与卡片自己记的
    // chatId 一致；来源拿不到时退回 owner 闸。
    if (value.kind === "group_ask") {
      if (!(await isGroupCardClickFromItsChat(norm, value.chatId))) return;
      await handleGroupAskAction(value, norm.operatorOpenId, norm.messageId);
      return;
    }

    // 需求群推进选择卡：属主闸在 group-route 内做（非属主要回群提示、不是静默丢弃）。
    // 但来源校验得先做——卡片能被转发，转发到别的群里点「推进」会往**卡片自己那个
    // 需求群**回「已开始跑」（value.chatId 是出卡时写死的），同 group_ask 一条口径。
    // 动态 import：group-route 静态挂着 task-runner 一串重依赖——按需加载、
    // 别拖进 p2p 卡片回调的模块图（同 group_ask 走 ask-inject 的处理）。
    if (value.kind === "group_advance") {
      if (!(await isGroupCardClickFromItsChat(norm, value.chatId))) return;
      const { handleGroupAdvancePick } = await import("./group-route");
      await handleGroupAdvancePick(value, norm.operatorOpenId, async (task) => {
        const boot = await loadBridgeBootContext(task);
        return boot ? { apiKey: boot.apiKey, model: boot.model } : null;
      });
      return;
    }

    // 坑 #12：其余卡片非本人忽略（卡片可被转发）
    let ownerOpenId = "";
    try {
      ownerOpenId = (await getBotAppInfo()).ownerOpenId;
    } catch (err) {
      warnLark("getBotAppInfo", err);
      return;
    }
    if (norm.operatorOpenId !== ownerOpenId) {
      console.warn(
        `${LOG} operator≠owner、丢弃 op=${norm.operatorOpenId} owner=${ownerOpenId}`,
      );
      return;
    }

    if (value.kind === "ask") {
      await handleAskAction(value, norm.messageId);
      return;
    }
    if (value.kind === "retry") {
      await handleRetryAction(value, norm.messageId);
      return;
    }
    if (value.kind === "end_chat") {
      await handleEndChatAction(value, norm.messageId);
      return;
    }
    if (value.kind === "end_all") {
      await handleEndAllAction(norm.messageId);
      return;
    }
    if (value.kind === "chats") {
      // 对话遥控器：p2p 本人卡（已过上面的 owner 闸），点击时按最新数据重算、不做终态 patch
      const { handleChatsCardAction } = await import("./chats-panel");
      await handleChatsCardAction(value);
      return;
    }
    if (value.kind === "cmd") {
      await handleCmdAction(value);
    }
  } catch (err) {
    console.warn(
      `${LOG} handleCardActionEvent 未捕获异常（已吞）:`,
      err instanceof Error ? err.message : err,
    );
  }
};

/**
 * 幂等注册到 router.registerCardActionHandler。
 * 接线到 instrumentation 由主线做——本函数只 export 供主线调用。
 */
export const ensureCardActionHandlerRegistered = (): void => {
  const g = globalThis as unknown as Record<string, boolean | undefined>;
  if (g[CARD_ACTION_REG_KEY]) return;
  g[CARD_ACTION_REG_KEY] = true;
  registerCardActionHandler(handleCardActionEvent);
  console.log(`${LOG} 已注册 card.action.trigger handler`);
};

/** 单测清理注册标记（并注销 handler） */
export const __resetCardActionRegistrationForTest = (): void => {
  const g = globalThis as unknown as Record<string, boolean | undefined>;
  g[CARD_ACTION_REG_KEY] = false;
  registerCardActionHandler(null);
  getRetryClaims().clear();
};
