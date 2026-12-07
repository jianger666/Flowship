/**
 * chat 消息流展示的纯逻辑（2026-07-20 消息流 Codex 化批次）
 *
 * 抽离动机：折叠判定 / 轮次分割 / 启动进度（boot stage）归并都是纯函数、
 * 放组件里没法单测。event-stream / rows 只做渲染、判定逻辑单一来源在这。
 */

import { cleanGroupQuestionText } from "@/lib/group-qa";
import {
  copyableUserText,
  splitPickBlocks,
  summarizePickBlocks,
  type SplitPickBlocks,
} from "@/lib/pick-blocks";
import type { TaskEvent } from "@/lib/types";

// ---------- user_reply 的展示文本 / 来源 ----------

/** 只关心 meta 的最小形状（TaskEvent / 粘顶候选都满足） */
type UserReplyLike = { text?: string; meta?: Record<string, unknown> | null };

/**
 * 这条 user_reply 是不是**定时到点由系统发的**（AI 之前用 schedule 工具给自己设的）。
 * 它不是用户说的话：不给重发 / 编辑 / 重新生成（原样再发一遍 = 把整段系统样板、或 AI 自己写的备忘当成用户的话发出去，
 * 等于绕过「定时消息不构成用户授权」的约定）。
 */
export const isScheduleUserReply = (ev: { meta?: Record<string, unknown> | null }): boolean =>
  ev.meta?.source === "schedule";

/**
 * user_reply 给人看的文本（事件流气泡 / 粘顶轮次头共用一份，别各写一遍）：
 * - 定时触发：`text` 是给 AI 看的整段样板（`[SCHEDULE_FIRED …]` + 处理要点），人只看 AI 当时留给自己的话（meta.scheduleMessage）；
 * - 飞书群里属主自己的消息：剥掉喂给 agent 的内部前缀（`[群消息·来自 X]` 等）；
 * - 其余原文。
 * 只改展示：重发 / 编辑仍用原 `text`（前缀是给 agent 的上下文，原样重发语义才对）。
 *
 * 页面元素块（内置浏览器点选的结果，见 lib/pick-blocks）还在这一层里；各处按需要的形态取：
 * 气泡要把块画成卡片 → {@link userReplyBody}；一两行的地方（粘顶轮次头 / 大纲）→ {@link userReplyDisplayText}。
 */
const userReplyShownText = (ev: UserReplyLike): string => {
  const text = typeof ev.text === "string" ? ev.text : "";
  if (isScheduleUserReply(ev)) {
    const body = typeof ev.meta?.scheduleMessage === "string" ? ev.meta.scheduleMessage.trim() : "";
    return body || text;
  }
  if (ev.meta?.source === "feishu_group") return cleanGroupQuestionText(text) || text;
  return text;
};

/**
 * user_reply 的**单行 / 短文本**展示（粘顶轮次头 / 大纲轨道 / 搜索摘要）：
 * 页面元素块换成一个 `［页面元素：xxx］` 标签，不把十几行「摘自网页」样板带进只有一两行空间的地方。
 */
export const userReplyDisplayText = (ev: UserReplyLike): string =>
  summarizePickBlocks(userReplyShownText(ev));

/**
 * user_reply 的**气泡**展示：正文（去掉页面元素块之后、折叠判定也只算它）+ 块列表（气泡里画成一张张只读卡片、点开看原文）。
 * 与 {@link userReplyDisplayText} 同源（同一份定时 / 飞书群去噪判定），只是不把块摊成文字。
 */
export const userReplyBody = (ev: UserReplyLike): SplitPickBlocks =>
  splitPickBlocks(userReplyShownText(ev));

/**
 * 这条 user_reply 的正文要不要按 markdown 渲染：只有**飞书群里机器人发来的**才要。
 * 机器人写的回复本来就是 markdown（行内代码 / 加粗 / 列表），按纯文本摆出来满屏 `**` 和反引号；
 * 真人的群消息、用户自己在 App 里输入的、定时触发的备忘仍是纯文本——它们里的 `*` `_` `#` 不是排版标记，
 * 按 markdown 解析会吃字 / 变格式。
 * 判定只认服务端明写的 `groupSenderIsBot`（没写 = 不是机器人，不猜），与「机器人」徽标同一个口径。
 * 只改展示：重发 / 编辑用的仍是原 `text`。
 */
export const isMarkdownUserReply = (ev: { meta?: Record<string, unknown> | null }): boolean =>
  ev.meta?.source === "feishu_group" && ev.meta?.groupSenderIsBot === true;

// ---------- 排队消息被丢（run 出错 / 会话关闭清队）的提示 ----------
//
// 服务端 chat-runner.noticeQueuedItemsDropped 清队后写一条 info：正文是「N 条排队消息未送达」+ 摘要列表，
// 完整文本放在 `meta.droppedTexts`（已脱敏、单条 ≤ 2000 字、不含附件 / 图片）。以前前端没有读者，
// 气泡一消失用户就得自己回想发过什么；现在带这个字段的 info 画成「未送达」卡：完整展示 + 复制 + 放回输入框。

/**
 * 这段文本是不是定时到点的系统样板（`[SCHEDULE_FIRED id=…] 定时任务到点了…`，给 AI 看的、不是用户说的话）。
 * 「未送达」卡不得展示它、更不能提供「放回输入框」（放回 = 冒充用户重发一条定时；第三轮 review R2-02）。
 * 服务端清队时已按这个口径剔除；这里是前端读侧的防御（老事件 / 别的写入点）。
 */
export const isScheduleBoilerplateText = (text: string): boolean =>
  /^\s*\[SCHEDULE_FIRED\b/.test(text);

/**
 * 取出 `meta.droppedTexts` 里的完整文本（落盘数据不可全信：非字符串 / 纯空白的脏项丢掉；
 * 定时样板也丢——它不是用户的话，见 {@link isScheduleBoilerplateText}）
 */
export const extractDroppedTexts = (
  meta: Record<string, unknown> | null | undefined,
): string[] => {
  const raw = meta?.droppedTexts;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (t): t is string =>
      typeof t === "string" && t.trim().length > 0 && !isScheduleBoilerplateText(t),
  );
};

/** 放回输入框的文本：多条用空行隔开、顺序不变 */
export const joinDroppedTexts = (texts: readonly string[]): string =>
  texts.join("\n\n");

/**
 * 「未送达」卡「复制」按钮复制的文本：只给用户自己的话，页面元素块（给 AI 看的样板）不带——
 * 复制出去粘到哪都是一大堆。放回输入框走 {@link joinDroppedTexts} 的原文（composer 的 restore 会把块认回卡片）。
 */
export const joinDroppedTextsForCopy = (texts: readonly string[]): string =>
  joinDroppedTexts(texts.map(copyableUserText));

/** 把放回的内容前置到现有草稿前（同「引用追问」「编辑回退失败放回」的口径）：不覆盖用户正在写的东西 */
export const prependRestoredToDraft = (prev: string, restored: string): string =>
  prev.trim() ? `${restored}\n\n${prev}` : restored;

/**
 * 「引用追问」：把选中的 AI 回复片段写成 markdown blockquote 前置进草稿（零服务端改动，
 * blockquote 语义模型天然理解）。原样保留每一行（含空行），不 trim——引用的是选区原文。
 */
export const quoteIntoDraft = (prev: string, quoted: string): string =>
  `${quoted
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}\n\n${prev}`;

/** 「未送达」卡的标题：服务端文案首行（去掉尾部冒号）；摘要列表不重复进标题，完整文本在卡里单独展示 */
export const droppedNoticeTitle = (text: string): string => {
  const first = (text.split("\n")[0] ?? "").trim().replace(/[：:]$/, "").trim();
  return first || "排队消息未送达、请重新发送";
};

// ---------- 超长用户消息折叠（Codex 同款「显示更多」） ----------

/** 折叠阈值：超过这个换行行数默认截断 */
export const USER_MSG_COLLAPSE_LINES = 8;
/** 单行长文（无换行的大段粘贴）也要折叠——按字符数兜底（渲染时会自动换行撑高） */
export const USER_MSG_COLLAPSE_CHARS = 600;

/**
 * 用户消息是否值得折叠。
 * 行数按 `\n` 计（渲染 whitespace-pre-wrap、换行即视觉行）；
 * 无换行长文按字符数兜底（wrap 后同样占多行）。
 */
export const shouldCollapseUserMessage = (
  text: string,
  maxLines = USER_MSG_COLLAPSE_LINES,
  maxChars = USER_MSG_COLLAPSE_CHARS,
): boolean => {
  if (!text) return false;
  if (text.length > maxChars) return true;
  // split 计数：N 行文本有 N-1 个 \n
  return text.split("\n").length > maxLines;
};

// ---------- 每轮会话分割线（Codex 风、低调） ----------

/**
 * 渲染项 idx 上方是否画轮次分割线。
 *
 * 语义：user_reply = 新一轮开始；「第一轮」（此前没有任何对话轮）不画——
 * 判定「此前有轮」= 前面出现过 user_reply / assistant_message / __work_group__
 * （正文被吸进工作组时整轮可能只剩组；boot info、过程行不算轮）。
 *
 * @param kinds 渲染项 kind 序列（与 items 对齐；虚拟项 kind 以 __ 开头、天然不命中，
 *   例外：`__work_group__` 是 chat 分组产物、算「此前有轮」）
 */
export const shouldShowTurnDivider = (
  kinds: readonly string[],
  idx: number,
): boolean => {
  if (kinds[idx] !== "user_reply") return false;
  for (let i = 0; i < idx; i++) {
    if (
      kinds[i] === "user_reply" ||
      kinds[i] === "assistant_message" ||
      kinds[i] === "__work_group__"
    ) {
      return true;
    }
  }
  return false;
};

// ---------- sticky 轮次头（视口顶上方最近一条 user_reply） ----------

/** sticky 判定只关心 kind / id / text，避免绑死 RenderItem 联合类型 */
export type StickyTurnCandidate = {
  id: string;
  kind: string;
  text?: string;
  meta?: Record<string, unknown> | null;
};

/**
 * 根据 Virtuoso range.startIndex（换算成 items 下标）算是否该粘顶。
 *
 * 规则：从视口顶项往上找最近一条 user_reply；
 * - 它严格在顶项上方（已滚出）→ 粘它
 * - 它就是顶项本身（还看得见）→ 不粘
 * - 上方没有 user_reply → 不粘
 *
 * 抽纯函数：event-stream 滚动热路径只调它、再用命令式 DOM 更新粘顶条——
 * 禁止在 rangeChanged 里 setState（会触发 Virtuoso 重渲 → startIndex 在
 * user_reply 边界来回翻 → 快速持续抖动）。
 */
export const resolveStickyTurn = (
  items: readonly StickyTurnCandidate[],
  localIdx: number,
): { id: string; text: string } | null => {
  if (items.length === 0 || localIdx < 0) return null;
  for (let i = Math.min(localIdx, items.length - 1); i >= 0; i--) {
    const it = items[i];
    if (it && it.kind === "user_reply") {
      if (i < localIdx) {
        // 粘顶头也走展示文本：定时触发的那条显示 AI 留的话、而不是整段 [SCHEDULE_FIRED …] 样板
        return { id: it.id, text: userReplyDisplayText(it) };
      }
      return null;
    }
  }
  return null;
};

// ---------- 启动进度渐进单行（boot stage） ----------

/**
 * 是否是启动链进度 info（「正在检查 MCP…」「正在创建会话…」「正在发送首包…」）。
 * 主判定：server 端 publishBootProgress 打的 meta.bootStage；
 * 兜底：旧事件只有 meta.stage + ephemeral_boot_ id 前缀（内存里可能还挂着旧 shape）。
 */
export const isBootStageInfo = (
  ev: Pick<TaskEvent, "id" | "kind" | "meta">,
): boolean => {
  if (ev.kind !== "info") return false;
  if (ev.meta?.bootStage === true) return true;
  return (
    typeof ev.meta?.stage === "string" && ev.id.startsWith("ephemeral_boot_")
  );
};

/**
 * 出现即视为「对话真正开始」的事件——boot 进度行整组消失。
 * user_reply 不在其中：boot 期间排队进来的用户消息不该把进度行顶没。
 */
const BOOT_SETTLING_KINDS: ReadonlySet<string> = new Set([
  "assistant_message",
  "thinking",
  "tool_call",
  "tool_result",
  "ask_user_request",
  "error",
]);

/**
 * 是否是「用户点了停止」落的那条 info（server stop-task 写入、带 meta.stopped=true）。
 * 它标志着这一轮已经被掐掉：此前的 boot 进度行（ephemeral、不落盘、没人会清）不再有意义。
 * 认 meta 不认文案：chat / action 两种停止文案各不相同。
 */
export const isStopMarkerInfo = (
  ev: Pick<TaskEvent, "kind" | "meta">,
): boolean => ev.kind === "info" && ev.meta?.stopped === true;

/**
 * 从事件序列取「当前活跃的启动进度行」（同一时刻只显示最新一条）。
 *
 * 从尾部回扫：
 * - 先遇到 boot 行 → 它就是最新进度、返回之
 * - 先遇到任何 agent 活动（assistant/thinking/tool/error…）→ 本轮已开始、无活跃进度
 * - 先遇到停止标记 → 这一轮被用户停掉了、无活跃进度。
 *   （2026-10-16 用户实测：在「正在发送首包…」时点停止、首包还没回、没有任何 agent 活动事件，
 *   boot 行没人清、一直挂在「用户停止了对话」下面；之后热会话续聊不报阶段，旧行还会借尸还魂。
 *   后续新一轮的 boot 行在停止标记之后，回扫先命中它、不受影响。）
 * - 扫完没有 boot 行 → null（历史回看：boot 行不落盘、reload 后天然为空）
 */
export const extractActiveBootStage = (
  events: readonly TaskEvent[],
): TaskEvent | null => {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (isBootStageInfo(ev)) return ev;
    if (BOOT_SETTLING_KINDS.has(ev.kind)) return null;
    if (isStopMarkerInfo(ev)) return null;
  }
  return null;
};
