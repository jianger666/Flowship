/**
 * task 模式「待送达」消息队列（轻量、与 chat-queue 独立）
 *
 * agent 真在跑时，属主输入 / 群消息 / 群回执不再 409，先入队；drain 在 task 空闲且
 * lifecycle 干净时串行重放 `handleTaskQuestionInject`（一条一个 run，不连珠炮）。
 * 纯内存、不落盘；变更经 SSE `talk_queue` 帧下发整份快照（含群模块 group_question 视图）。
 *
 * 容量：每 task FIFO 上限 TALK_QUEUE_MAX；满队调用方走 409「排队已满」。
 * TTL：超过 TALK_QUEUE_TTL_MS 未送达 → 丢弃并写 info 事件（不静默）。
 */

import {
  TALK_QUEUE_EDIT_MAX_CHARS,
  TALK_QUEUE_SEND_NOW_SOURCES,
  bodyHasForceModel,
  canEditTalkQueueItem,
  type TalkQueueItem,
  type TalkQueueSource,
} from "@/lib/talk-queue";
import {
  buildDroppedQueueNotice,
  describeDroppedAttachments,
  type DroppedNoticeItem,
} from "@/lib/dropped-queue-notice";
import { clipByCodePoints } from "@/lib/clip-text";
import { summarizePickBlocks } from "@/lib/pick-blocks";
import { redactSecretsInText } from "@/lib/server/event-secret-redact";
import {
  listGroupQuestionQueueView,
  removeGroupQuestionFromQueue,
  subscribeGroupQuestionQueue,
} from "@/lib/server/feishu-bridge/group-shared";
import { getChatLifecycle } from "@/lib/server/chat-gate";
import { hasMessageWaiter } from "@/lib/server/session-wait";
import { getTaskMeta } from "@/lib/server/task-fs";
import {
  fingerprintTaskQuestionBody,
  TASK_INJECT_BUSY_CODE,
  TASK_INJECT_PHASE_STOPPING,
} from "@/lib/server/task-inject-shared";
import type { TaskQuestionInjectOptions } from "@/lib/server/task-question-inject";
import {
  agentSessions,
  publishTaskStreamEvent,
  runningTasks,
  writeEventAndPublish,
} from "@/lib/server/task-stream";

export const TALK_QUEUE_MAX = 10;
/**
 * 群里非属主（group_other）在 task 待送达队列里最多占几条：独立于总上限 {@link TALK_QUEUE_MAX}，
 * 否则陌生人连发几条就把属主自己的输入条挤成 409「排队已满」。
 */
export const TALK_QUEUE_GROUP_OTHER_MAX = 5;
/** 同一个发言人在 group_other 里最多占几条（与旧群问题队列的每人 2 槽同口径） */
export const TALK_QUEUE_GROUP_OTHER_MAX_PER_SENDER = 2;
/** 排队条目最长躺内存时间（重放仍走完整校验，图 base64 可接受） */
export const TALK_QUEUE_TTL_MS = 30 * 60 * 1000;

/** 本模块持有的来源（group_question 由群模块单独队列，快照里合并） */
export type TalkQueueOwnedSource = Exclude<TalkQueueSource, "group_question">;

export type TalkQueueStoredItem = {
  itemId: string;
  source: TalkQueueOwnedSource;
  /** 可重放的原始 HTTP / 桥接请求体 */
  rawBody: unknown;
  /** 纯数据注入选项（重放时清 queueIfBusy，防死循环） */
  options: TaskQuestionInjectOptions;
  senderName?: string;
  senderIsBot?: boolean;
  /** 发言人稳定 id（group_other 的每人槽位按它算；展示名经常拿不到） */
  senderKey?: string;
  preview: string;
  /** 用户发出这条的时刻：快照排序（buildTalkQueueSnapshot / 放回合并）与「几点发的」都按它，插话没送达排回队首也**不改**它 */
  createdAt: number;
  /**
   * TTL 重新计时的起点（缺省 = createdAt）。只有「插话没送达、又排回队首」的条目会带——它在内存里等插话落定的那段时间
   * 不该算进 30 分钟，排回后重新计；而 `createdAt` 要保住原来的发送时刻，否则按 createdAt 排序的快照 / 放回合并
   * 会把它排到比它晚入队的那些条后面，一转头它又排在队尾、违背「排回队首」。
   */
  ttlStartAt?: number;
  /** 幂等键：app clientItemId / group_other 的飞书 message_id（其余群来源不传） */
  dedupeKey?: string;
  /**
   * 入队时正文的指纹（与空闲直送的去重 key 同口径，见 task-inject-shared）。只在带 dedupeKey 时记。
   * 去重 = dedupeKey 与指纹**都**相同：同 id 不同正文是另一条消息、不能被当重复吞掉（K2-04）；
   * 直送成功后也据此摘掉同一条（K2-05）。
   */
  bodyFingerprint?: string;
  /**
   * 编辑前用过的正文指纹（同一个 dedupeKey 下）。编辑会让 `bodyFingerprint` 变成新正文的指纹，
   * 此时客户端若因响应丢失、用同一个 clientItemId + **原文**重试原 POST，只比新指纹会认不出它、
   * 把原文又排进队里（用户明明改过了）。所以旧指纹留作别名：重试命中同一条（回同一个 itemId、duplicate:true），
   * 直送成功时的「摘掉队列里同一条」（removeTalkQueueItemsByDedupe）也认别名。
   */
  supersededFingerprints?: string[];
};

type TalkQueueGlobalState = {
  queues: Map<string, TalkQueueStoredItem[]>;
  nextSeq: number;
  drainTimers: Map<string, ReturnType<typeof setInterval>>;
  drainInFlight: Set<string>;
  /**
   * 「立即发送」窗口内被救出、暂存中的其余排队（按任务）。**不在 `queues` 里**——stop 的清队碰不到它们（救援语义），
   * 但快照 / 列表仍然带上它们（标 `held`）：窗口常常是好几秒（先注入失败 → stop 整个任务 → 再注入），
   * 这期间若快照里它们凭空消失，排队条会降到 0 整条消失、放回后又 0→N 自动弹开，用户以为消息丢了（task-talk-queue 评审系列的 N1，即暂存区 `held` 那条；与「第十七轮评审 N1」——非属主闸 / 取消后 run 收尾宽限那条——不是同一个系列）。
   * 只由 beginTalkQueueSendNow 写入、endTalkQueueSendNow 清掉。
   */
  held: Map<string, TalkQueueStoredItem[]>;
};

const GLOBAL_KEY = "__flowshipTaskTalkQueueV1__";
const SUBSCRIBE_KEY = "__flowshipTaskTalkQueueSubV1__";

const getState = (): TalkQueueGlobalState => {
  const g = globalThis as unknown as Record<string, TalkQueueGlobalState | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      queues: new Map(),
      nextSeq: 1,
      drainTimers: new Map(),
      drainInFlight: new Set(),
      held: new Map(),
    };
  }
  const s = g[GLOBAL_KEY]!;
  if (!s.drainTimers) s.drainTimers = new Map();
  if (!s.drainInFlight) s.drainInFlight = new Set();
  if (!s.held) s.held = new Map();
  if (typeof s.nextSeq !== "number" || s.nextSeq < 1) s.nextSeq = 1;
  return s;
};

const allocItemId = (): string => {
  const st = getState();
  const id = `tq_${st.nextSeq++}`;
  return id;
};

/** itemId 形如 `tq_<序号>`，序号单调递增——同毫秒入队的两条靠它排稳定次序（放回时合并排序用） */
const seqOfItemId = (itemId: string): number => Number(itemId.replace(/^tq_/, "")) || 0;

const previewFromBody = (rawBody: unknown): string => {
  const text =
    typeof (rawBody as { text?: unknown })?.text === "string"
      ? ((rawBody as { text: string }).text ?? "")
      : "";
  // 页面元素块（内置浏览器点选的结果，十几行给 AI 看的样板）先收成一个 `［页面元素：名称］` 标签，再压成一行截 120 字：
  // 顺序反过来的话块被劈成半截、换行也没了，前端（queue-banner 的 summarizePickBlocks）就认不出来，排队条里会露出样板。
  // 用户对这段样板没有感知，他只是标记了网页上的一个区域。
  // 截 120 按码点（评审 r55 / r56 小项）：UTF-16 的 slice 会把落在边界上的 emoji 劈成孤立代理项
  const flat = summarizePickBlocks(text).replace(/\s+/g, " ").trim();
  const compact = clipByCodePoints(flat, 120);
  if (compact) return compact;
  const imgs = (rawBody as { images?: unknown[] })?.images;
  const atts = (rawBody as { attachments?: unknown[] })?.attachments;
  if (Array.isArray(imgs) && imgs.length > 0) return "(附图片)";
  if (Array.isArray(atts) && atts.length > 0) return "(附文件)";
  return "(空正文)";
};

/** 条目带的图片 / 文件个数（rawBody 里的 images + attachments） */
const attachmentCountOf = (rawBody: unknown): number => {
  const raw = rawBody as { images?: unknown; attachments?: unknown } | null | undefined;
  const n = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  return n(raw?.images) + n(raw?.attachments);
};

const ownedToView = (item: TalkQueueStoredItem): TalkQueueItem => ({
  id: item.itemId,
  source: item.source,
  ...(item.senderName ? { senderName: item.senderName } : {}),
  ...(item.senderIsBot ? { senderIsBot: true } : {}),
  preview: item.preview,
  createdAt: item.createdAt,
  ...(attachmentCountOf(item.rawBody) > 0 ? { hasAttachments: true as const } : {}),
  ...(bodyHasForceModel(item.rawBody) ? { hasForceModel: true as const } : {}),
});

/** 条目的 dedupeKey + 正文指纹（含编辑前的别名）是否命中 (key, fingerprint) */
const matchesDedupe = (
  e: TalkQueueStoredItem,
  key: string,
  fingerprint: string,
): boolean =>
  e.dedupeKey === key &&
  (e.bodyFingerprint === fingerprint ||
    (e.supersededFingerprints?.includes(fingerprint) ?? false));

const publishSnapshot = (taskId: string): void => {
  publishTaskStreamEvent(taskId, {
    kind: "talk_queue",
    items: buildTalkQueueSnapshot(taskId),
  });
};

const stopDrainTimerIfIdle = (taskId: string): void => {
  const st = getState();
  const q = st.queues.get(taskId);
  if (q && q.length > 0) return;
  const t = st.drainTimers.get(taskId);
  if (t) {
    clearInterval(t);
    st.drainTimers.delete(taskId);
  }
};

const ensureDrainTimer = (taskId: string): void => {
  const st = getState();
  if (st.drainTimers.has(taskId)) return;
  const timer = setInterval(() => {
    void tickDrain(taskId);
  }, 1000);
  timer.unref?.();
  st.drainTimers.set(taskId, timer);
};

/**
 * stop 的清队语义里**被清掉**的来源——与 stop-task.ts 的 `clearTalkQueue(id, { onlySources: ["app"] })`
 * 同口径（改一边必须改另一边；真实 stop 的行为由 tests/talk-queue-clear-callsites.test.ts 守住）。
 * 群来源（group_owner / group_reply）保留、空闲后照常送达。
 */
const STOP_CLEARED_SOURCES: readonly TalkQueueOwnedSource[] = ["app"];

/**
 * 重放得到的 409 分三类：
 * - `busy`：还忙 / 会自己恢复 → 放回队首等下一轮；
 * - `stopping`：任务**正在停止**（stop 收尾窗口，也是会自己恢复的一类，第八轮 L3-02）→ 放回还是丢弃
 *   看来源（见 drainOnce）；
 * - `other`：别的原因 → 丢弃并写 info。
 *
 * 认**结构化标记**（`code: "task_busy"`，注入链给会自己恢复的 409 打；停止中另带 `phase: "stopping"`）——
 * 文案是给人看的、会改，判忙不能靠它：此前只认「正在跑 / 等它说完」子串，在途等待超时的「还在处理中」
 * 认不出，被当非忙丢弃（第七轮 K2-03）。**文案子串仍保留作兜底**（老调用方 / 测试替身只回文案、不带 code
 * 时仍认得；只认「正在跑 / 等它说完」，**不**认「正在停止」——停止中靠 phase 标记）。
 */
export type ReplayConflict = "busy" | "stopping" | "other";
export const classifyReplayConflict = async (res: Response): Promise<ReplayConflict> => {
  if (res.status !== 409) return "other";
  try {
    const data = (await res.clone().json()) as {
      error?: unknown;
      code?: unknown;
      phase?: unknown;
    };
    if (data.code === TASK_INJECT_BUSY_CODE) {
      return data.phase === TASK_INJECT_PHASE_STOPPING ? "stopping" : "busy";
    }
    const msg = typeof data.error === "string" ? data.error : "";
    return msg.includes("正在跑") || msg.includes("等它说完") ? "busy" : "other";
  } catch {
    return "other";
  }
};

/**
 * 丢弃时把完整原文放进事件 meta 的来源：**用户自己的话**（app 输入条 / 群属主）。
 * 托办回执（group_reply）是外部机器人的回执，不是用户要重发的话，只留单行摘要、不把全文存进 meta。
 */
const USER_TEXT_SOURCES: readonly TalkQueueOwnedSource[] = [
  "app",
  "group_owner",
  "group_other",
];

const bodyTextOf = (item: TalkQueueStoredItem): string => {
  const raw = (item.rawBody as { text?: unknown } | null | undefined)?.text;
  return typeof raw === "string" ? raw : "";
};

/**
 * 条目里**用户自己的话**的完整文本（已脱敏、未截断）；非用户来源 / 没有文本（纯图片、纯文件）返回 ""。
 * 必须在截断（摘要 80 字 / meta 2000 字）之前脱敏：落盘前全局那道脱敏按完整精确值匹配，
 * 凭据一旦横跨截断点就只剩半截前缀、命不中（同 chat-runner 清队的口径）。
 */
const userTextOf = (item: TalkQueueStoredItem): string =>
  USER_TEXT_SOURCES.includes(item.source) ? redactSecretsInText(bodyTextOf(item)) : "";

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 条目带的图片 / 文件的文字占位（「2 张图片」）；没有附件返回 ""（Q6-04：纯图片 / 文件条被清时卡里要看得到） */
const attachmentsOf = (item: TalkQueueStoredItem): string => {
  const raw = item.rawBody as { images?: unknown; attachments?: unknown } | null | undefined;
  const n = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  return describeDroppedAttachments(n(raw?.images), n(raw?.attachments));
};

const discardWithInfo = async (
  taskId: string,
  reason: string,
  item: TalkQueueStoredItem,
  /** group_other 才用：决定给群里发言人回哪一句（见 notifyGroupOtherDropped） */
  dropReason: GroupOtherDropReason = "failed",
): Promise<void> => {
  notifyGroupOtherDropped(taskId, item, dropReason, reason);
  const header = `排队的消息没送出去：${oneLine(reason)}`;
  const text = userTextOf(item);
  let notice: ReturnType<typeof buildDroppedQueueNotice>;
  if (text.trim()) {
    notice = buildDroppedQueueNotice({
      header,
      count: 1,
      items: [{ itemId: item.itemId, text }],
    });
  } else {
    // 没有可放进卡片的文本（纯图片 / 纯文件 / 外部回执）：单行摘要，与以前一致。
    // 摘要取自**脱敏后的全文**再截 80 字（item.preview 入队时已截到 120 字，凭据横跨那个点就只剩半截前缀）
    const body = oneLine(redactSecretsInText(bodyTextOf(item)));
    const snippet = clipByCodePoints(body || item.preview, 80);
    notice = { text: snippet ? `${header}（${snippet}）` : header };
  }
  await writeEventAndPublish(taskId, {
    kind: "info",
    text: notice.text,
    ...(notice.meta ? { meta: notice.meta } : {}),
  }).catch((err) => {
    console.warn(`[task-talk-queue] 写 info 失败 task=${taskId}:`, err);
  });
};

/** 把重放中的条目放回队首（队列可能在 await 期间被清空 / 删掉，所以每次现取） */
const putBackToHead = (taskId: string, item: TalkQueueStoredItem): void => {
  const st = getState();
  const q = st.queues.get(taskId);
  if (q) q.unshift(item);
  else st.queues.set(taskId, [item]);
  // 队列可能在重放期间被清空而停了定时器：放回后必须重新拉起，否则这条永远没人送
  ensureDrainTimer(taskId);
  publishSnapshot(taskId);
};

/**
 * 重放一条排队消息用的注入选项（drain 与「立即发送」共用同一份，免得两边的 meta 漂移）。
 * 必须清 queueIfBusy：否则重放遇到「刚好又忙」会再入队，形成死循环。
 */
/**
 * 这条排队消息能不能直接交给「答完保持连接」挂着的等待：属主的纯对话消息（app / group_owner）。
 * 其它一律不行，得走常规 drain：
 * - group_other / group_reply：非属主 / 别人的内容，不能绕过中途标记或状态机拦点直送；
 * - foreignContentTurn / correlatedAnswer / scheduledTrigger / restrictToQuestion / forceModel：
 *   与 task-question-inject 的 keepAliveDelivery 排除项同一张表（不能绕过标记 / 不是对话轮 / 要起新 agent）。
 */
const canDeliverTalkItemIntoKeepAlive = (item: TalkQueueStoredItem): boolean =>
  item.source !== "group_other" &&
  item.source !== "group_reply" &&
  item.options.foreignContentTurn !== true &&
  item.options.correlatedAnswer !== true &&
  item.options.scheduledTrigger !== true &&
  item.options.restrictToQuestion !== true &&
  !bodyHasForceModel(item.rawBody);

/**
 * 保活（答完保持连接）刚挂上等待时，把「模型还在回答 / 两次心跳之间」按忙入队的队首消息交给它。
 *
 * 为什么必须要有：保活期间 run 一直是 running，普通投递只有「有人正挂在等待上」才走 keepalive 直送；
 * 消息在模型思考 / 心跳间隙到达时会按忙入队（202），而队列只在本轮收尾后才 drain——
 * 保活下本轮不会自己收尾，这条就永远躺在队里没人送（用户看到「保持会话收不到消息」）。
 *
 * 返回：
 * - `delivered`：已交给等待（重放走完整注入链，它在保活分支里认领等待、把正文交出去）；
 * - `defer_to_flush`：队首进不了保活等待（见 canDeliverTalkItemIntoKeepAlive）——调用方应结束保活，
 *   让本轮收尾后的常规 drain 按序处理；
 * - `empty`：没队列消息 / 没等待 / 重放没成功（条目已放回队首）。
 */
export const pumpTalkQueueForKeepAlive = async (
  taskId: string,
): Promise<"delivered" | "defer_to_flush" | "empty"> => {
  const st = getState();
  if (st.drainInFlight.has(taskId)) return "empty";
  if (getChatLifecycle(taskId) !== null) return "empty";
  if (!hasMessageWaiter(taskId)) return "empty";
  sweepExpired(taskId);
  const q = st.queues.get(taskId);
  if (!q || q.length === 0) return "empty";
  const pickIdx = q.findIndex((e) => e.source !== "group_other");
  const head = q[pickIdx >= 0 ? pickIdx : 0]!;
  if (!canDeliverTalkItemIntoKeepAlive(head)) return "defer_to_flush";
  // 队列、快照、drain 锁都在同步段里动完（不把半路状态留给别的 tick）
  q.splice(pickIdx >= 0 ? pickIdx : 0, 1);
  if (q.length === 0) st.queues.delete(taskId);
  st.drainInFlight.add(taskId);
  publishSnapshot(taskId);
  let delivered = false;
  try {
    const { handleTaskQuestionInject } = await import(
      "@/lib/server/task-question-inject"
    );
    if (!hasMessageWaiter(taskId) || getChatLifecycle(taskId) !== null) {
      return "empty";
    }
    const res = await handleTaskQuestionInject(
      taskId,
      head.rawBody,
      {
        ...buildReplayOptions(head),
        keepAliveHeadReplay: true,
      },
    );
    if (res.ok) {
      delivered = true;
      return "delivered";
    }
    try {
      await res.body?.cancel();
    } catch {
      /* noop */
    }
    return "empty";
  } catch (err) {
    console.warn(
      `[task-talk-queue] 保活队首重放失败、改走常规队列 task=${taskId}:`,
      err,
    );
    return "empty";
  } finally {
    if (!delivered) putBackToHead(taskId, head);
    else stopDrainTimerIfIdle(taskId);
    st.drainInFlight.delete(taskId);
  }
};

export const buildReplayOptions = (
  item: Pick<TalkQueueStoredItem, "options" | "createdAt">,
): TaskQuestionInjectOptions => ({
  ...item.options,
  queueIfBusy: undefined,
  // 含函数、不是纯数据：条目里本来就不该有；要插话由「立即发送」在这份选项之上显式加（见 task-talk-queue-send-now）
  steerIfBusy: undefined,
  userReplyMetaExtra: {
    ...(item.options.userReplyMetaExtra ?? {}),
    fromQueue: true,
    queuedAt: item.createdAt,
  },
});

/**
 * 插话（steer）没送达时，把那条消息排回**队首**重放。至少一次：宁可偶尔重复，也不能让用户收到过 200 的消息悄悄丢掉。
 *
 * 与 {@link putBackToHead} 的区别：这条早已被「立即发送」取走、气泡也已经落过——所以置 `skipPersistUserReply`
 * （重放不再写第二个气泡）；TTL 从排回这一刻重新计（`ttlStartAt`：它在 steer 里挂了多久不该算进排队 TTL，
 * 否则可能一排回来就过期）。`createdAt` **不改**——快照排序 / 放回合并都按它，改成现在就会让这条「队首」排到
 * 比它晚入队的那些条后面（用户看到它掉到队尾，下一次放回合并时真的排到队尾）。
 * `opts.browserNote`：这次插话在注入时取走的浏览器活动摘要（取走即标记已读，插话没送达就没人带了），
 * 并进重放的 agentContext，保证 agent 最终还是看到它——与普通入队（tryQueueWhenBusy）同一种拼法。
 * 同步、不判队列已满（这条消息用户早已收到过 200，丢了就是静默丢消息）；
 * 任务正在停止 / 删除 / 终结（lifecycle 非空）时不放——与入队同一道闸，返回 false，调用方当作废处理。
 */
export const requeueSteeredTalkItem = (
  taskId: string,
  item: TalkQueueStoredItem,
  opts?: { browserNote?: string | null },
): boolean => {
  if (getChatLifecycle(taskId) !== null) return false;
  const agentContext = opts?.browserNote
    ? [item.options.agentContext, opts.browserNote].filter(Boolean).join("\n\n")
    : item.options.agentContext;
  putBackToHead(taskId, {
    ...item,
    options: {
      ...item.options,
      skipPersistUserReply: true,
      ...(agentContext ? { agentContext } : {}),
    },
    ttlStartAt: Date.now(),
  });
  return true;
};

// ----------------- group_other 被丢弃时给群里的人回一句 -----------------
//
// 非属主的消息入队时群里已经回过「收到，排队了」——后来被丢（过期 / 任务被停 / 属主在 app 里删了 /
// 重放失败）就不能静默：必须有人告诉发言人没接住。本模块不依赖飞书（依赖方向：task 侧不 import 群模块），
// 所以只暴露一个钩子，由群出向模块在 bootstrap 时注册；没注册（单测 / 桥接关）就什么都不发。

export type GroupOtherDropReason =
  | "expired"
  | "stopped"
  | "deleted"
  | "failed"
  /** 任务终结 / 归档 / 删除时整队清（clearTalkQueue 的无 onlySources 调用） */
  | "closed";

export type GroupOtherDroppedInfo = {
  taskId: string;
  reason: GroupOtherDropReason;
  /** failed 时的人话原因 */
  detail?: string;
  /** 入队时 userReplyMetaExtra（groupChatId / feishuMessageId / groupSender / groupSenderOpenId / groupSenderIsBot） */
  meta: Record<string, unknown> | undefined;
  senderIsBot: boolean;
};

const DROP_HANDLER_KEY = "__flowshipTalkQueueGroupOtherDropHandlerV1__";

export const setTalkQueueGroupOtherDropHandler = (
  fn: ((info: GroupOtherDroppedInfo) => void) | null,
): void => {
  (globalThis as unknown as Record<string, unknown>)[DROP_HANDLER_KEY] = fn;
};

const notifyGroupOtherDropped = (
  taskId: string,
  item: TalkQueueStoredItem,
  reason: GroupOtherDropReason,
  detail?: string,
): void => {
  if (item.source !== "group_other") return;
  const fn = (globalThis as unknown as Record<string, unknown>)[
    DROP_HANDLER_KEY
  ] as ((info: GroupOtherDroppedInfo) => void) | null | undefined;
  if (!fn) return;
  try {
    fn({
      taskId,
      reason,
      ...(detail ? { detail } : {}),
      meta: item.options.userReplyMetaExtra,
      senderIsBot: item.senderIsBot === true,
    });
  } catch (err) {
    console.warn(`[task-talk-queue] group_other 丢弃回执钩子抛错 task=${taskId}:`, err);
  }
};

/** 清掉所有超过 TTL 的条目（不管任务忙不忙：躺满 30 分钟就该让用户知道没送出去） */
const sweepExpired = (taskId: string): void => {
  const st = getState();
  const q = st.queues.get(taskId);
  if (!q || q.length === 0) return;
  const now = Date.now();
  // 起算点：排回队首的插话条目带 ttlStartAt（排回那一刻重新计），其余就是入队时刻
  const aliveSince = (e: TalkQueueStoredItem): number => e.ttlStartAt ?? e.createdAt;
  const keep = q.filter((e) => now - aliveSince(e) < TALK_QUEUE_TTL_MS);
  if (keep.length === q.length) return;
  const expired = q.filter((e) => now - aliveSince(e) >= TALK_QUEUE_TTL_MS);
  if (keep.length === 0) st.queues.delete(taskId);
  else st.queues.set(taskId, keep);
  for (const e of expired) {
    void discardWithInfo(taskId, "排队超过 30 分钟已过期", e, "expired");
  }
  publishSnapshot(taskId);
};

/** 一次 drain：task 空闲且 lifecycle 干净时，取队首重放一条（调用方已持 drainInFlight 锁） */
const drainOnce = async (taskId: string): Promise<void> => {
  const st = getState();
  // 先做同步的廉价判断再读 meta：agent 在跑的几十分钟里每秒读一次盘没必要
  if (getChatLifecycle(taskId) !== null) return;
  if (runningTasks.has(taskId)) return;

  const task = await getTaskMeta(taskId);
  if (!task || task.mode === "chat") {
    clearTalkQueue(taskId);
    return;
  }
  if (task.runStatus === "running") return;
  // await 期间 lifecycle / run 可能变了（停止、删除、用户又发了一句）——放行前复查
  if (getChatLifecycle(taskId) !== null || runningTasks.has(taskId)) return;

  // 队列在 await 期间可能被清 / 被删 / 被重建：必须现取，不能沿用 await 前拿的数组引用
  // （否则会把已被用户删掉的条目重放出去）
  const q = st.queues.get(taskId);
  if (!q || q.length === 0) {
    stopDrainTimerIfIdle(taskId);
    return;
  }
  // 属主 / app / 托办回执优先，群里非属主（group_other）的垫后：陌生人排了一串也不能挡住属主自己的话；
  // 同类之间仍保持入队先后（FIFO）。没有 group_other 时与原先的 shift() 完全一致。
  const pickIdx = q.findIndex((e) => e.source !== "group_other");
  const item = q.splice(pickIdx >= 0 ? pickIdx : 0, 1)[0]!;
  if (q.length === 0) st.queues.delete(taskId);
  publishSnapshot(taskId);

  try {
    // 托办回执（group_reply）入队时只在「活会话在场」才被当数据喂回会话——群侧的承诺是
    // 会话不在就不自动唤醒、不拉起全权限 agent（见 group-route 文件头）。可它是在 agent
    // 正跑时入的队、到这里已隔了一整轮：典型是用户点了停止（会话被关、action 标 cancelled，
    // 群来源按设计保留），此时注入链会走唤醒分支，外部机器人的回执就把刚停下的 agent 叫醒了。
    // 所以重放前必须再判一次会话；不在就丢弃并写 info（不静默，属主能在事件流看到去向）。
    // 只管 group_reply：属主本人的话（app / group_owner）本来就允许在空闲时唤醒。
    // group_other（群里非属主并入同会话）同理：没有活会话就不并入——绝不唤醒 / 起一次性 agent。
    if (
      (item.source === "group_reply" || item.source === "group_other") &&
      !agentSessions.has(taskId)
    ) {
      await discardWithInfo(
        taskId,
        item.source === "group_other"
          ? "会话已断开，群成员排队的消息不会自动唤醒 agent"
          : "会话已断开，托办回执不会自动唤醒 agent",
        item,
      );
      return;
    }
    const { handleTaskQuestionInject } = await import(
      "@/lib/server/task-question-inject"
    );
    const res = await handleTaskQuestionInject(
      taskId,
      item.rawBody,
      buildReplayOptions(item),
    );
    if (res.ok || res.status === 202) return;
    const conflict = await classifyReplayConflict(res);
    if (
      conflict === "stopping" &&
      (STOP_CLEARED_SOURCES.includes(item.source) ||
        item.source === "group_other")
    ) {
      // 重放恰好落在 stop 收尾窗口：这一条早被 shift 出队，stop 的清队（在 await 之后才跑）清不到它。
      // stop 要清的来源（app）在这里等价地丢掉——放回队首的话，stop 结束后会被重放成一次用户点了停止
      // 之后的意外新 run。群来源（stop 保留的）走下面的放回，stop 结束后照常送达。写 info 不静默。
      await discardWithInfo(
        taskId,
        item.source === "group_other"
          ? "任务被停止，群成员排队的消息已按停止清除"
          : "任务被停止，输入条排的队已按停止清除",
        item,
        "stopped",
      );
      return;
    }
    if (conflict !== "other") {
      // 仍在跑 / 正在停止的群来源（竞态）：放回队首等下一轮，保持 FIFO
      putBackToHead(taskId, item);
      return;
    }
    let reason = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: unknown };
      if (typeof data.error === "string") reason = data.error;
    } catch {
      /* noop */
    }
    await discardWithInfo(taskId, reason, item);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await discardWithInfo(taskId, reason, item);
  } finally {
    stopDrainTimerIfIdle(taskId);
  }
};

const tickDrain = async (taskId: string): Promise<void> => {
  const st = getState();
  sweepExpired(taskId);
  const q = st.queues.get(taskId);
  if (!q || q.length === 0) {
    stopDrainTimerIfIdle(taskId);
    return;
  }
  // 锁必须在第一个 await 之前占上：定时器每秒一跳，meta 读盘慢时两跳会重叠，
  // 两次都通过检查就会同时重放两条（连珠炮）
  if (st.drainInFlight.has(taskId)) return;
  st.drainInFlight.add(taskId);
  try {
    await drainOnce(taskId);
  } finally {
    st.drainInFlight.delete(taskId);
  }
};

// HMR 安全：群队列变化也重发 talk_queue 快照（只订一次）
(() => {
  const g = globalThis as unknown as Record<string, boolean | undefined>;
  if (g[SUBSCRIBE_KEY]) return;
  g[SUBSCRIBE_KEY] = true;
  subscribeGroupQuestionQueue((taskId) => {
    publishSnapshot(taskId);
  });
})();

export type EnqueueTalkMessageInput = {
  source: TalkQueueOwnedSource;
  rawBody: unknown;
  options: TaskQuestionInjectOptions;
  senderName?: string;
  senderIsBot?: boolean;
  /** group_other：发言人稳定 id（每人槽位按它算） */
  senderKey?: string;
  preview?: string;
  clientItemId?: string;
};

export type EnqueueTalkMessageResult =
  | { ok: true; itemId: string; position: number; duplicate?: true }
  | {
      ok: false;
      reason: "full" | "closing" | "group_other_full" | "group_other_sender_full";
    };

/** 入队；满队返回 reason=full，任务正在停止 / 删除 / 终结返回 reason=closing */
export const enqueueTalkMessage = (
  taskId: string,
  input: EnqueueTalkMessageInput,
): EnqueueTalkMessageResult => {
  if (!taskId) return { ok: false, reason: "full" };
  // 调用方（task-question-inject）入口查过一次 lifecycle，可到入队之间还隔着读尾部事件的
  // await：这段时间里 stop / DELETE / finalize 的清队调用可能已经跑完，晚到的在途请求
  // 再入队就会把用户刚取消的输入条复活，或给已删 / 已终结的任务留下带启动凭据的条目。
  // 入队这一刻同步复查是本模块唯一能做的一道闸；opGen 要调用方传进来才判得了。
  if (getChatLifecycle(taskId) !== null) return { ok: false, reason: "closing" };
  const st = getState();
  let q = st.queues.get(taskId);
  if (!q) {
    q = [];
    st.queues.set(taskId, q);
  }

  const dedupeKey = input.clientItemId?.trim() || undefined;
  // 去重 = id 与正文指纹都相同（与空闲直送的去重 key 同口径）：只比 id 的话，同 id 带新正文的
  // 一条会被当「重复」静默吞掉——回 202 成功、队里留的却是旧正文，用户的新内容凭空消失（K2-04）。
  // 客户端正常只在内容一致时复用 id（talk-send-attempt），所以这条只防异常 / 旧客户端 / 恶意。
  const bodyFingerprint = dedupeKey
    ? fingerprintTaskQuestionBody(input.rawBody)
    : undefined;
  if (dedupeKey) {
    const idx = q.findIndex((e) => matchesDedupe(e, dedupeKey, bodyFingerprint!));
    if (idx >= 0) {
      publishSnapshot(taskId);
      return {
        ok: true,
        itemId: q[idx]!.itemId,
        position: idx + 1,
        duplicate: true,
      };
    }
    // 暂存中（立即发送窗口里被救出的）也算「已经排着」：此时来的原 POST 重试若当新条入队，
    // 放回后同一句话就有两条、会被注入两遍
    const held = st.held.get(taskId) ?? [];
    const heldIdx = held.findIndex((e) => matchesDedupe(e, dedupeKey, bodyFingerprint!));
    if (heldIdx >= 0) {
      return {
        ok: true,
        itemId: held[heldIdx]!.itemId,
        position: q.length + heldIdx + 1,
        duplicate: true,
      };
    }
  }

  if (q.length >= TALK_QUEUE_MAX) {
    return { ok: false, reason: "full" };
  }
  // 群里非属主：独立上限 + 每人槽位（暂存区里的也算占着）。总上限之外再卡一道，保证属主输入条始终有余量
  if (input.source === "group_other") {
    const held = st.held.get(taskId) ?? [];
    const mine = [...q, ...held].filter((e) => e.source === "group_other");
    if (mine.length >= TALK_QUEUE_GROUP_OTHER_MAX) {
      return { ok: false, reason: "group_other_full" };
    }
    const key = input.senderKey?.trim();
    if (
      key &&
      mine.filter((e) => e.senderKey === key).length >=
        TALK_QUEUE_GROUP_OTHER_MAX_PER_SENDER
    ) {
      return { ok: false, reason: "group_other_sender_full" };
    }
  }

  const item: TalkQueueStoredItem = {
    itemId: allocItemId(),
    source: input.source,
    rawBody: input.rawBody,
    options: {
      ...input.options,
      queueIfBusy: undefined,
    },
    ...(input.senderName ? { senderName: input.senderName } : {}),
    ...(input.senderIsBot ? { senderIsBot: true } : {}),
    ...(input.senderKey?.trim() ? { senderKey: input.senderKey.trim() } : {}),
    preview: input.preview?.trim() || previewFromBody(input.rawBody),
    createdAt: Date.now(),
    ...(dedupeKey && bodyFingerprint ? { dedupeKey, bodyFingerprint } : {}),
  };
  q.push(item);
  ensureDrainTimer(taskId);
  publishSnapshot(taskId);
  return { ok: true, itemId: item.itemId, position: q.length };
};

export type UpdateTalkQueueItemResult =
  | { ok: true; item: TalkQueueItem }
  | { ok: false; reason: "gone" | "not_editable" | "empty" | "too_long" };

/**
 * 原地改一条排队消息的正文（同步、无 await——和 drain 的 shift 之间没有交错窗口）。
 *
 * - 位置、`createdAt`（排序与「几点发的」；TTL 起点是它，插话排回的条目是 `ttlStartAt`）、图片 / 文件都不变；
 *   `rawBody.text` 与 `preview` 同步更新，重放的就是编辑后的文本；
 * - 插话没送达、排回队首的条目（带 `skipPersistUserReply`）文字真的改了 → 摘掉这个标记：旧文本的气泡早落过了，
 *   重放的是另一句话，要写它自己的气泡，否则对话里只剩旧文本、agent 收到的却是新文本；文字没变就保留；
 * - 只认 app 来源（canEditTalkQueueItem）；群来源 / 回执不是「用户自己的话」；
 * - 已出队（drain 已 shift、正在重放 / 立即发送中）找不到 → `gone`，调用方回 409；
 * - 清空文字只在这条带图片 / 文件时允许（注入端要求 text / images / attachments 至少一项非空）；
 * - 带 dedupeKey 的条目：指纹换成新正文的，旧指纹留作别名（见 TalkQueueStoredItem.supersededFingerprints）。
 */
export const updateTalkQueueItemText = (
  taskId: string,
  itemId: string,
  text: string,
): UpdateTalkQueueItemResult => {
  const q = getState().queues.get(taskId);
  const item = q?.find((e) => e.itemId === itemId);
  if (!item) return { ok: false, reason: "gone" };
  if (!canEditTalkQueueItem(item)) return { ok: false, reason: "not_editable" };
  const next = text.trim();
  if (next.length > TALK_QUEUE_EDIT_MAX_CHARS) return { ok: false, reason: "too_long" };
  if (!next && attachmentCountOf(item.rawBody) === 0) return { ok: false, reason: "empty" };

  const rawBody = {
    ...((item.rawBody && typeof item.rawBody === "object" ? item.rawBody : {}) as Record<
      string,
      unknown
    >),
    text: next,
  };
  if (item.dedupeKey && item.bodyFingerprint) {
    const nextFingerprint = fingerprintTaskQuestionBody(rawBody);
    if (nextFingerprint !== item.bodyFingerprint) {
      item.supersededFingerprints = [
        ...(item.supersededFingerprints ?? []),
        item.bodyFingerprint,
      ];
      item.bodyFingerprint = nextFingerprint;
    }
  }
  if (item.options.skipPersistUserReply && next !== bodyTextOf(item).trim()) {
    item.options = { ...item.options, skipPersistUserReply: undefined };
  }
  item.rawBody = rawBody;
  item.preview = previewFromBody(rawBody);
  publishSnapshot(taskId);
  return { ok: true, item: ownedToView(item) };
};

/**
 * 编辑用的完整正文（只给可编辑的 app 来源；快照里的 preview 只有 ≤120 字、不能拿来编辑）。
 * 按需取、不塞进每个 SSE 帧——正文可能很长，而帧是整份快照、每次队列变动都重发。
 */
export const listTalkQueueEditTexts = (taskId: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const e of getState().queues.get(taskId) ?? []) {
    if (!canEditTalkQueueItem(e)) continue;
    out[e.itemId] = bodyTextOf(e);
  }
  return out;
};

export type BeginTalkSendNowResult =
  | { ok: true; item: TalkQueueStoredItem; rest: TalkQueueStoredItem[] }
  | { ok: false; reason: "gone" | "not_allowed" | "drain_busy" };

/**
 * 「立即发送」第一步（同步）：把目标条取出队列 + 把 stop 会清掉的来源（app）的**其余排队救出来**。
 *
 * 为什么要救：stop 的清队（stop-task 的 `clearTalkQueueCapturing(id, { onlySources: ["app"] })`）会把
 * app 来源的整队清掉、还写一条「未送达」提示——先 stop 再起新 run 的话，用户排的其余几条就凭空没了
 * （chat 实测踩过：点一条立即发送、其余 4 条丢 3 条）。所以必须在 stop 之前取走，之后由 {@link endTalkQueueSendNow} 放回。
 *
 * 救出的条目进**暂存区**（`held`，不在 `queues` 里 = stop 清不到），但快照 / 列表仍然带上它们并标 `held`：
 * 窗口常常是好几秒，快照里它们若凭空消失，排队条会降到 0 整条消失、放回后又 0→N 自动弹开，用户以为消息丢了
 * （task-talk-queue 评审系列的 N1，不是「第十七轮评审 N1」那个系列）。暂存期间它们不可编辑 / 删除 / 立即发送（都在 `queues` 里找不到 → 按「已不在队里」拒）。
 *
 * 同时占住该任务的 drain 锁：整个立即发送期间定时 drain 不得再重放别的条（会和我们并发起 run、打乱顺序）。
 * 锁被别人占着（drain 正在重放另一条）→ `drain_busy`、什么都不动，调用方让用户稍后再点。
 * 成功返回后调用方**必须**在 finally 里调 {@link endTalkQueueSendNow}（放回 + 释放锁）。
 */
export const beginTalkQueueSendNow = (
  taskId: string,
  itemId: string,
): BeginTalkSendNowResult => {
  const st = getState();
  if (st.drainInFlight.has(taskId)) return { ok: false, reason: "drain_busy" };
  const q = st.queues.get(taskId);
  const idx = q ? q.findIndex((e) => e.itemId === itemId) : -1;
  if (!q || idx < 0) return { ok: false, reason: "gone" };
  const target = q[idx]!;
  if (!TALK_QUEUE_SEND_NOW_SOURCES.includes(target.source)) {
    return { ok: false, reason: "not_allowed" };
  }
  q.splice(idx, 1);
  const rest = q.filter((e) => STOP_CLEARED_SOURCES.includes(e.source));
  if (rest.length > 0) {
    const keep = q.filter((e) => !STOP_CLEARED_SOURCES.includes(e.source));
    if (keep.length === 0) st.queues.delete(taskId);
    else st.queues.set(taskId, keep);
  } else if (q.length === 0) {
    st.queues.delete(taskId);
  }
  st.drainInFlight.add(taskId);
  // 暂存区（独立副本）：不在 queues 里 = stop 清不到；但快照仍带它们（见 TalkQueueGlobalState.held）
  if (rest.length > 0) st.held.set(taskId, [...rest]);
  publishSnapshot(taskId);
  return { ok: true, item: target, rest };
};

/**
 * 「立即发送」收尾（同步）：放回没送出去的 + 其余救出来的，释放 drain 锁。
 * - `putBack`：目标条没发出去（stop / 起新 run 失败）才传——放回队首，保持第一位；
 * - `rest`：救出来的其余条目，按原有先后放回（和窗口内新到的、以及没被救的群来源条目按入队时间合并，稳定排序）。
 *   整批放回、**不判队列已满**：这些消息用户早已收到过 202，在这里丢掉就是静默丢消息；
 *   代价是窗口内又排了新消息时，队列会暂时超过 TALK_QUEUE_MAX（只是不再收新的，直到降下来）。
 * 重放用的是原条目对象（rawBody / options / createdAt 原样），TTL 不重新起算。
 * 放回以**暂存区为准**（`rest` 里不在暂存区的——窗口内被去重键摘掉的——不放回），同时清空暂存区。
 */
export const endTalkQueueSendNow = (
  taskId: string,
  args: { putBack?: TalkQueueStoredItem; rest: readonly TalkQueueStoredItem[] },
): void => {
  const st = getState();
  const cur = st.queues.get(taskId) ?? [];
  // 以暂存区为准：窗口内被「按去重键摘掉」的（同一句话已被直送）不能再放回，否则重放成二次注入
  const stillHeld = new Set((st.held.get(taskId) ?? []).map((e) => e.itemId));
  st.held.delete(taskId);
  const rest = args.rest.filter((e) => stillHeld.has(e.itemId));
  const merged = [...rest, ...cur].sort(
    (a, b) => a.createdAt - b.createdAt || seqOfItemId(a.itemId) - seqOfItemId(b.itemId),
  );
  if (args.putBack) merged.unshift(args.putBack);
  if (merged.length === 0) st.queues.delete(taskId);
  else st.queues.set(taskId, merged);
  st.drainInFlight.delete(taskId);
  if (merged.length > 0) ensureDrainTimer(taskId);
  publishSnapshot(taskId);
  stopDrainTimerIfIdle(taskId);
};

/**
 * 新来的这条消息（来源 `source`）前面，待送达队列里还有没有人排着——注入链据此判「能不能直送」（见 task-question-inject 的公平性判定），
 * 有就得排在他们后面、不许越过去。对应 chat 的「`getChatQueueCount > 0 || isChatQueueDraining`」。两种情况算「有」：
 * - 队首此刻正在被送：drain 已把那一条摘出队、还没送达（重放里），或「立即发送」窗口占着锁（暂存的其余条不在 `queues` 里）——
 *   这时 `queues` 可能是空的，但前面仍有消息在路上；
 * - 队里排着不比它靠后的条目：drain 让群里非属主（group_other）垫后（属主 / app / 回执先走，见 drainOnce），
 *   所以属主一方的新消息不必等 group_other 的条目——只有新消息自己也是 group_other 时才把它们算进去。
 * 只看本模块的队列，不含群模块自己的只答疑队列（它不经注入链、不占主会话的次序）。
 */
export const hasTalkQueueAhead = (taskId: string, source: TalkQueueOwnedSource): boolean => {
  const st = getState();
  if (st.drainInFlight.has(taskId)) return true;
  const q = st.queues.get(taskId);
  if (!q || q.length === 0) return false;
  return source === "group_other" || q.some((e) => e.source !== "group_other");
};

/** 本模块队列条目（不含 group_question） */
export const listTalkQueue = (taskId: string): TalkQueueItem[] => {
  const st = getState();
  const queued = st.queues.get(taskId) ?? [];
  const held = st.held.get(taskId) ?? [];
  if (held.length === 0) return queued.map(ownedToView);
  // 立即发送窗口内：暂存的其余条仍出现在列表里（标 held、暂时不可操作），与队里剩下的按入队先后合并——
  // 它们放回后就是这个次序；条数在整个窗口内保持稳定，不会掉到 0 再 0→N
  const rows = [
    ...queued.map((e) => ({ e, held: false })),
    ...held.map((e) => ({ e, held: true })),
  ].sort(
    (a, b) =>
      a.e.createdAt - b.e.createdAt || seqOfItemId(a.e.itemId) - seqOfItemId(b.e.itemId),
  );
  return rows.map(({ e, held: isHeld }) => ({
    ...ownedToView(e),
    ...(isHeld ? { held: true as const } : {}),
  }));
};

/** UI / SSE 用：合并本模块 + 群 group_question */
export const buildTalkQueueSnapshot = (taskId: string): TalkQueueItem[] => {
  const owned = listTalkQueue(taskId);
  const groupQ = listGroupQuestionQueueView(taskId).map(
    (g): TalkQueueItem => ({
      id: g.id,
      source: "group_question",
      senderName: g.senderName,
      senderIsBot: g.senderIsBot,
      preview: g.preview,
      createdAt: g.createdAt,
    }),
  );
  return [...owned, ...groupQ].sort((a, b) => a.createdAt - b.createdAt);
};

export const removeTalkQueueItems = (
  taskId: string,
  itemIds: readonly string[],
): string[] => {
  const removed: string[] = [];
  for (const id of itemIds) {
    if (removeGroupQuestionFromQueue(taskId, id)) {
      removed.push(id);
      continue;
    }
    const st = getState();
    const q = st.queues.get(taskId);
    if (!q) continue;
    const idx = q.findIndex((e) => e.itemId === id);
    if (idx >= 0) {
      const [gone] = q.splice(idx, 1);
      removed.push(id);
      if (q.length === 0) st.queues.delete(taskId);
      // 属主在 app 里把别人排的这条删了：发言人收到过「收到，排队了」，要告诉他没接住
      if (gone) notifyGroupOtherDropped(taskId, gone, "deleted");
    }
  }
  if (removed.length > 0) {
    publishSnapshot(taskId);
    stopDrainTimerIfIdle(taskId);
  }
  return removed;
};

/**
 * 摘掉队列里与 (clientItemId, 正文指纹) 都相同的条目（同步、无 await）。返回摘掉几条。
 *
 * 为什么要有（K2-05）：同一条消息先排了队（202，响应丢了），客户端用同一个 id 重发、恰好 agent 已空闲
 * → 直送成功。直送登记的「已送达」只留 2 分钟，而队列项能躺 30 分钟：直送起的新 run 把 drain 挡住
 * 超过 2 分钟后，队列项重放时已送达表早已过期、查不到，同一句话就第二次注入。所以直送 200 的那一刻
 * 就把队里同一条摘掉——不靠「已送达表还没过期」这个会过期的前提。
 *
 * 指纹也要相同：同 id 不同正文是另一条消息（K2-04），它没送达过，不能被顺手摘掉。
 * 不碰 group_question（群模块自己的队列，不带 clientItemId）。
 */
export const removeTalkQueueItemsByDedupe = (
  taskId: string,
  clientItemId: string,
  bodyFingerprint: string,
): number => {
  const st = getState();
  let removed = 0;
  // 暂存中的（立即发送窗口里被救出的）同样要摘：它们放回后会重放，同一句话已被直送就是二次注入
  const held = st.held.get(taskId);
  if (held && held.length > 0) {
    const heldKeep = held.filter((e) => !matchesDedupe(e, clientItemId, bodyFingerprint));
    removed += held.length - heldKeep.length;
    if (heldKeep.length === 0) st.held.delete(taskId);
    else st.held.set(taskId, heldKeep);
  }
  const q = st.queues.get(taskId);
  if (q && q.length > 0) {
    const keep = q.filter((e) => !matchesDedupe(e, clientItemId, bodyFingerprint));
    const n = q.length - keep.length;
    removed += n;
    if (n > 0) {
      if (keep.length === 0) st.queues.delete(taskId);
      else st.queues.set(taskId, keep);
    }
  }
  if (removed === 0) return 0;
  publishSnapshot(taskId);
  stopDrainTimerIfIdle(taskId);
  return removed;
};

export const clearTalkQueue = (
  taskId: string,
  opts?: { onlySources?: readonly TalkQueueSource[] },
): number => {
  const only = opts?.onlySources;
  let n = 0;
  // group_question 的真身在群模块队列；只有显式要清（或整队清）才动，停止只清 app 不动群来源
  if (!only || only.includes("group_question")) {
    for (const g of listGroupQuestionQueueView(taskId)) {
      if (removeGroupQuestionFromQueue(taskId, g.id)) n++;
    }
  }
  const st = getState();
  const q = st.queues.get(taskId);
  if (q) {
    if (!only) {
      n += q.length;
      st.queues.delete(taskId);
      // 整队清（终结 / 归档 / 删除）：排着的群成员消息不能静默消失，让发言人知道没处理
      for (const e of q) notifyGroupOtherDropped(taskId, e, "closed");
    } else {
      const keep = q.filter((e) => !only.includes(e.source));
      const removed = q.length - keep.length;
      n += removed;
      for (const e of q) {
        if (only.includes(e.source)) notifyGroupOtherDropped(taskId, e, "closed");
      }
      if (keep.length === 0) st.queues.delete(taskId);
      else st.queues.set(taskId, keep);
    }
  }
  if (n > 0) publishSnapshot(taskId);
  stopDrainTimerIfIdle(taskId);
  return n;
};

/**
 * 同 clearTalkQueue，但把被清掉的**用户自己的话**的完整文本一并返回（已脱敏、未截断），
 * 给调用方落「排队消息未送达」事件用（D8-04）。
 *
 * 为什么要单独一个函数：clearTalkQueue 清完就拿不到文本了，快照必须在清之前、**同步**取；
 * 调用方（stop-task）要把「清队」留在原位置（早于一连串 await），事件稍后再落。
 * `count` 与 clearTalkQueue 返回值同义（含群问题等拿不到文本的）；`items` 含有文本**或带图片 / 文件**的用户来源条
 * （附件条只带 `attachments` 文字占位，Q6-04）。
 */
export const clearTalkQueueCapturing = (
  taskId: string,
  opts?: { onlySources?: readonly TalkQueueSource[] },
): { count: number; items: DroppedNoticeItem[] } => {
  const only = opts?.onlySources;
  const removing = (getState().queues.get(taskId) ?? []).filter(
    (e) => !only || only.includes(e.source),
  );
  return {
    items: droppedNoticeItemsOf(removing),
    count: clearTalkQueue(taskId, opts),
  };
};

/**
 * 停止时清掉群里非属主（group_other）排的队，并让发言人知道（回群）+ 属主在事件流里留一行 info。
 *
 * 为什么 stop 要清它们（而 group_owner / group_reply 保留）：停止会关掉会话——非属主的消息本来就**不许**
 * 唤醒 / 新起 agent（见 task-question-inject 的 groupNonOwner），留着只会在停止后重放时 100% 落到「没有会话」被丢；
 * 与其让陌生人干等 30 分钟，不如停止时就明确交代。与 stop 的 `onlySources: ["app"]` 是**两步**（那一步的口径与
 * tests/talk-queue-clear-callsites.test.ts 钉死的「群来源保留」不变）。
 * 返回清掉几条。同步取走 + 异步写 info / 回群，失败只告警。
 */
export const clearGroupOtherQueueOnStop = (taskId: string): number => {
  const st = getState();
  const q = st.queues.get(taskId);
  if (!q || q.length === 0) return 0;
  const removed = q.filter((e) => e.source === "group_other");
  if (removed.length === 0) return 0;
  const keep = q.filter((e) => e.source !== "group_other");
  if (keep.length === 0) st.queues.delete(taskId);
  else st.queues.set(taskId, keep);
  for (const e of removed) notifyGroupOtherDropped(taskId, e, "stopped");
  publishSnapshot(taskId);
  stopDrainTimerIfIdle(taskId);
  void noticeTalkQueueDropped(taskId, {
    header: `已停止，${removed.length} 条群成员排队的消息已清除（已在群里告知对方重新 @）`,
    count: removed.length,
    items: [],
  });
  return removed.length;
};

/** 被丢弃的条目 → 「未送达」卡片行：用户自己的话取脱敏全文，附件只取数量占位，外部回执 / 空条不进卡 */
const droppedNoticeItemsOf = (
  removing: readonly TalkQueueStoredItem[],
): DroppedNoticeItem[] => {
  const items: DroppedNoticeItem[] = [];
  for (const e of removing) {
    const text = userTextOf(e);
    // 图片 / 文件只取数量做文字占位（本体不进事件）；只对用户自己的话来源（托办回执不是用户要重发的东西）
    const attachments = USER_TEXT_SOURCES.includes(e.source) ? attachmentsOf(e) : "";
    if (text.trim() || attachments) {
      items.push({ itemId: e.itemId, text, ...(attachments ? { attachments } : {}) });
    }
  }
  return items;
};

/** 这个来源的排队会被「停止」清掉吗（与 stop-task 的 onlySources 同口径；立即发送编排据此分流） */
export const isStopClearedTalkSource = (source: TalkQueueSource): boolean =>
  (STOP_CLEARED_SOURCES as readonly TalkQueueSource[]).includes(source);

/**
 * 「立即发送」撞上别人发起的 stop 时，被救出来的 app 来源条目按 stop 的清队语义处理：
 * 不放回（放回 = stop 结束后被重放成一次点了停止之后的意外新 run），落与 stop 同款的「未送达」卡片。
 * 失败只告警（noticeTalkQueueDropped 内部兜底）。
 */
export const noticeTalkQueueSendNowDropped = async (
  taskId: string,
  items: readonly TalkQueueStoredItem[],
): Promise<void> => {
  await noticeTalkQueueDropped(taskId, {
    header: `已停止，${items.length} 条排队消息未送达、请重新发送`,
    count: items.length,
    items: droppedNoticeItemsOf(items),
  });
};

/**
 * 排队的话被清掉后，往事件流落一条「未送达」info（带 meta.droppedTexts，前端画 DroppedQueueCard）。
 * 失败只告警、不抛——它是提示，不能反过来拖垮 stop 之类的收尾。count ≤ 0 不写。
 * `header` 是首行（卡片标题），如「已停止，2 条排队消息未送达、请重新发送」。
 */
export const noticeTalkQueueDropped = async (
  taskId: string,
  args: { header: string; count: number; items: readonly DroppedNoticeItem[] },
): Promise<void> => {
  if (args.count <= 0) return;
  const notice = buildDroppedQueueNotice(args);
  await writeEventAndPublish(taskId, {
    kind: "info",
    text: notice.text,
    ...(notice.meta ? { meta: notice.meta } : {}),
  }).catch((err) => {
    console.warn(`[task-talk-queue] 写未送达提示失败 task=${taskId}:`, err);
  });
};

/** 单测：手动跑一轮 drain（不依赖 setInterval） */
export const __tickTalkQueueDrainForTest = tickDrain;

/** 单测 / 热更：清全局队列与 drain 定时器 */
export const __resetTaskTalkQueueForTest = (): void => {
  const st = getState();
  for (const t of st.drainTimers.values()) clearInterval(t);
  st.drainTimers.clear();
  st.drainInFlight.clear();
  st.held.clear();
  st.queues.clear();
  st.nextSeq = 1;
};
