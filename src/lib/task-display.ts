/**
 * 任务展示层公共文案 / 工具（V0.6 改造）
 *
 * V0.6 概念变化：phase chain 拆掉、action history 取代——
 *  - 原 PHASE_LABEL / PHASE_LABEL_EN / PHASE_LABEL_SHORT → ACTION_LABEL_*
 *  - 原 STATUS_LABEL（TaskStatus 单维度）→ REPO_STATUS_LABEL（业务）+ RUN_STATUS_LABEL（运行时）
 *
 * 改 action / status 文案 → 只改这一个文件。
 */

import type {
  RepoStatus,
  RunStatus,
  Task,
  TaskMode,
} from "./types";
// ACTION_LABEL 单源在 types.ts（server action-gates / stop-task 同引）；此处 re-export 供 UI 原路径 import
export { ACTION_LABEL } from "./types";
import { repoTail } from "./path-utils";
import { splitPickBlocks } from "./pick-blocks";
import { sliceHeadSafe } from "./text-slice";
import { ACTION_LABEL } from "./types";

// 原 CHAT_ATTACHMENT_ONLY_TEXT 占位文案已删：纯附件消息气泡直接空文本、
// 缩略图/chip 即内容（2026-07-20 用户拍板）

// ===========================================
// Action 标签（V0.6 替代原 PHASE_LABEL）
// ===========================================

/** 英文短标、用在 timeline 副标 / event stream inline */
export const ACTION_LABEL_EN: Record<string, string> = {
  plan: "Plan",
  build: "Build",
  review: "Review",
  ship: "Ship",
  dev: "Dev",
  custom: "Custom",
};

/** 中文 2 字短标、用在事件流 inline tag 等紧凑场景 */
export const ACTION_LABEL_SHORT: Record<string, string> = {
  plan: "方案",
  build: "实现",
  review: "复核",
  ship: "提测",
  dev: "联调",
  custom: "自定义",
};

/**
 * 内置 action 一行说明（能力页 Action 列表副标题；与 ACTION_LABEL 同处单一源）。
 * 文案按 prompts/action-*.md 实际职责压成一句话。
 */
export const ACTION_DESC: Record<
  "plan" | "build" | "review" | "ship" | "dev",
  string
> = {
  plan: "读需求扫仓库，出技术方案",
  build: "按方案或指令改代码",
  review: "换个 agent 复审改动找问题",
  ship: "推分支提测 MR 并通知测试",
  dev: "推改动到联调分支或提 PR",
};

/**
 * 取一条 action 的展示 label（统一来源、展示层都该走这个、不要裸 ACTION_LABEL[type]）。
 * - 内置已知类型 → 按 variant 取 ACTION_LABEL / ACTION_LABEL_SHORT / ACTION_LABEL_EN
 * - custom → action.customLabel 快照（advance 时从定义固化）、缺省回退兜底「自定义」
 *   （快照原因同 MRRecord.title：定义改名 / 删了、历史 action 仍显示当时的名字、不漂移）
 *   custom 没有 short/en 版、各 variant 都返回 customLabel 快照
 * - 未知 / 退役类型（如历史 learn）→ 回退原始 type 字符串、不崩
 */
export const actionDisplayLabel = (
  action: {
    type: string;
    customLabel?: string;
  },
  variant: "default" | "short" | "en" = "default",
): string => {
  if (action.type === "custom") {
    return action.customLabel?.trim() || ACTION_LABEL.custom;
  }
  // ACTION_LABEL 来自 types 为 Record<ActionType,…>；历史退役 type 仍可能出现，按 string 查表
  const table: Record<string, string> =
    variant === "short"
      ? ACTION_LABEL_SHORT
      : variant === "en"
        ? ACTION_LABEL_EN
        : ACTION_LABEL;
  return table[action.type] ?? action.type;
};

/**
 * 事件流里「这条事件属于哪个 action」的归属标：`#2 实现`（与左栏时间线 chip 同形：`#{n} {short 标签}`）。
 * 原来事件流只写类型（`ACTION_LABEL_SHORT[type]`）：同一 task 里两次 build 都叫「实现」、
 * 自定义 action 一律叫「自定义」，跟时间线对不上（第二轮 review V18-01）。
 */
export const actionTagLabel = (action: {
  n: number;
  type: string;
  customLabel?: string;
}): string => `#${action.n} ${actionDisplayLabel(action, "short")}`;

// ===========================================
// V0.x：MR 目标分支 / 类型（提测 vs 联调）——前后端共用单一源
// ===========================================
//
// 同仓的提测 MR（→测试分支）和联调 MR（→dev 分支）按 (repoPath, targetBranch) 区分。
// 取目标分支 / 判类型的算法放这一处、task-fs upsertMRWithActionSideEffect 去重 + task-runner 找旧 MR + UI 标注都复用、
// 不在多处各写一份兜底逻辑（防漂移）。

/**
 * 取一条 MR 的有效目标分支。
 * - 新记录（提测 / 联调）都显式存了 targetBranch；
 * - 老记录缺 targetBranch（提测时代）→ 兜底该仓测试分支（repoTestBranches）、再兜底 "test"。
 */
export const mrTargetBranchOf = (
  mr: { repoPath: string; targetBranch?: string },
  repoTestBranches?: Record<string, string>,
): string =>
  mr.targetBranch?.trim() ||
  repoTestBranches?.[mr.repoPath]?.trim() ||
  "test";

/**
 * 判断一条 MR 是「提测」还是「联调」——目标分支等于该仓 dev 分支 = 联调、否则提测。
 * dev 分支没配则一律算提测（联调必须显式配 dev 分支才提得了）。
 */
export const mrKindOf = (
  mr: { repoPath: string; targetBranch?: string },
  repoTestBranches?: Record<string, string>,
  repoDevBranches?: Record<string, string>,
): "ship" | "dev" => {
  const dev = repoDevBranches?.[mr.repoPath]?.trim();
  if (dev && mrTargetBranchOf(mr, repoTestBranches) === dev) return "dev";
  return "ship";
};

/** MR 类型中文标（UI badge：提测 / 联调） */
export const MR_KIND_LABEL: Record<"ship" | "dev", string> = {
  ship: "提测",
  dev: "联调",
};

// ===========================================
// Task 级仓库状态（V0.6 新维度、跟 MR 生命周期对齐）
// ===========================================

export const REPO_STATUS_LABEL: Record<RepoStatus, string> = {
  developing: "开发中",
  merged: "已合入",
  abandoned: "已放弃",
};

export const REPO_STATUS_VARIANT: Record<
  RepoStatus,
  "default" | "secondary" | "destructive" | "outline"
> = {
  developing: "default",
  merged: "secondary",
  abandoned: "outline",
};

// ===========================================
// Task 级运行时状态（V0.6 新维度、独立于 repoStatus）
// ===========================================

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  idle: "空闲",
  running: "运行中",
  awaiting_user: "等待回复",
  error: "失败",
};

export const RUN_STATUS_VARIANT: Record<
  RunStatus,
  "default" | "secondary" | "destructive" | "outline"
> = {
  idle: "outline",
  running: "default",
  awaiting_user: "secondary",
  error: "destructive",
};

/**
 * 顶栏「停止」按钮的可见条件——`runStatus === "running"` 是唯一依据。
 *
 * 抽成单一源是因为它同时是一条**安全契约**：点下去走的是 `stopTaskAgent` 核弹路径
 * （running / awaiting_ack 的 action 一律标 cancelled + 关属主会话）。所以凡是
 * 「不属于本 task action run」的旁路 agent（如需求群非属主的受限答疑）都**不得**
 * 写 `runStatus = running`，否则停止键会在旁路跑着时冒出来、误伤审阅中的产物。
 * 由 `tests/restricted-group-question.test.ts` 钉住。
 */
export const isStopButtonVisible = (task: Pick<Task, "runStatus">): boolean =>
  task.runStatus === "running";

// ===========================================
// 相对时间文案
// ===========================================

/** 相对时间文案：刚刚 / N 分钟前 / N 小时前 / N 天前 */
export const formatRelative = (ts: number): string => {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  return `${day} 天前`;
};

// ===========================================
// chat 对话标题：占位 + 首条消息派生（前后端共用单一源）
// ===========================================
//
// 自由对话「不填表单」后没有用户起的标题——新建时先给「对话 · MM-DD HH:mm」占位、
// 用户发出首条消息后用前 ~24 字覆盖（对齐 codex / Cursor Agent Window 的 first-message-wins）。
// 占位前缀单一来源、判断「是否还是占位」靠它、改前缀只改这里。

/** chat 占位标题前缀——侧栏窄、占位尽量短 */
export const CHAT_TITLE_PLACEHOLDER_PREFIX = "对话 · ";

/** 生成 chat 占位标题（新建空对话 / 后端补缺省共用） */
export const buildPlaceholderChatTitle = (now: Date = new Date()): string =>
  `${CHAT_TITLE_PLACEHOLDER_PREFIX}${now.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })}`;

/** 是否还是占位标题（用户尚未发首条消息）、用于决定要不要用首条消息覆盖 */
export const isPlaceholderChatTitle = (title: string): boolean =>
  title.startsWith(CHAT_TITLE_PLACEHOLDER_PREFIX);

const normalizeRepoPathKey = (p: string): string =>
  p.trim().replace(/\/+$/, "");

const repoPathsKey = (paths: readonly string[] | undefined): string =>
  (paths ?? [])
    .map(normalizeRepoPathKey)
    .filter(Boolean)
    .slice()
    .sort()
    .join("\0");

export const sameRepoPaths = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean => repoPathsKey(a) === repoPathsKey(b);

/**
 * 没说过话的空对话草稿（对齐 Codex：占位标题 + 还没会话锚点）。
 * 用户改过名或发过首条就不算空，新建时另开。
 * 已归档的不算：侧栏不显示归档项，复用它 =「点了新建、打开的对话却不在左边列表」。
 */
export const isUnusedDraftChat = (t: {
  mode?: TaskMode;
  title: string;
  repoStatus: string;
  sessionAgentId?: string;
  archived?: boolean;
}): boolean =>
  t.mode === "chat" &&
  !t.archived &&
  t.repoStatus === "developing" &&
  isPlaceholderChatTitle(t.title) &&
  !t.sessionAgentId?.trim();

/**
 * 「对话」胶囊 / 归档当前对话后的落点（/chats 页用）：
 * 优先「最后浏览的那条」，没有就取最近活跃的；**只在未归档的对话里选**——
 * 侧栏不显示归档项，落到归档对话 = 页面开着、左边列表却没有它。
 * 没有可落的（没对话 / 全归档）返回 undefined，由调用方显示空态。
 */
export const pickChatLanding = <
  T extends { id: string; mode?: TaskMode; archived?: boolean; updatedAt: number },
>(
  tasks: readonly T[],
  lastChatId: string | null,
): T | undefined => {
  const chats = tasks.filter((t) => t.mode === "chat" && !t.archived);
  if (chats.length === 0) return undefined;
  const last = lastChatId ? chats.find((t) => t.id === lastChatId) : undefined;
  return last ?? [...chats].sort((a, b) => b.updatedAt - a.updatedAt)[0];
};

/**
 * 找一条可复用的空草稿。有指定工作目录时优先同目录；支持排除已有本地输入/手动配置的会话，
 * 以及 strictRepoMatch（避免跨仓改绑导致其他窗口串写）。
 */
export const findUnusedDraftChat = <
  T extends {
    mode?: TaskMode;
    title: string;
    repoStatus: string;
    sessionAgentId?: string;
    archived?: boolean;
    updatedAt: number;
    repoPaths?: string[];
  },
>(
  tasks: readonly T[],
  repoPaths?: string[],
  opts?: {
    exclude?: (t: T) => boolean;
    strictRepoMatch?: boolean;
  },
): T | undefined => {
  const unused = tasks.filter(
    (t) => isUnusedDraftChat(t) && !(opts?.exclude?.(t) ?? false),
  );
  if (unused.length === 0) return undefined;
  const want = repoPaths ?? [];
  const matched = unused.filter((t) => sameRepoPaths(t.repoPaths, want));
  if (opts?.strictRepoMatch) {
    if (matched.length === 0) return undefined;
    return [...matched].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }
  const pool = matched.length > 0 ? matched : unused;
  return [...pool].sort((a, b) => b.updatedAt - a.updatedAt)[0];
};

/**
 * 日常任务留空标题时的默认名：`日常 · <首仓短名> · MM-DD HH:mm`
 * 多仓只取第一个路径末段；无仓兜底「任务」（调用方一般已拦空仓）。
 * 时间格式跟 {@link buildPlaceholderChatTitle} 同一套 toLocaleString。
 */
export const buildDefaultDailyTaskTitle = (
  repoPaths: readonly string[],
  now: Date = new Date(),
): string => {
  const first = (repoPaths[0] ?? "").replace(/[\\/]+$/, "");
  const short = repoTail(first) || first || "任务";
  const when = now.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `日常 · ${short} · ${when}`;
};

/** 首条消息只有页面元素卡片、没写字时的标题（固定，不带页面里的元素名称） */
const PICK_ONLY_TITLE = "［页面元素］";

/** chat 首条消息派生标题上限（按 Unicode 码点计，超出后拼接 "..."） */
export const CHAT_TITLE_MAX_CHARS = 10;

/**
 * 从用户首条消息派生 chat 标题（纯截取、不调 AI，所有提供方统一走这里）：
 * 去代码块 / 常见 markdown 标记 / 折叠空白换行 → 超出 10 字截断并加 "..."。
 * 全空白返回 null（调用方保留占位）。
 */
export const deriveChatTitleFromMessage = (text: string): string | null => {
  // 带 `/` skill 的旧消息（曾把「[使用 skill] …」头拼进 text）：标题只取正文。
  // 新链路事件已是用户原文、这段只兼容历史事件。
  let body = text;
  if (body.startsWith("[使用 skill]")) {
    const sep = body.indexOf("\n\n");
    if (sep >= 0) body = body.slice(sep + 2);
  }
  // 页面元素块（内置浏览器点选的结果，十几行「摘自网页」样板）不进标题：标题取用户自己的话；
  // 只发了卡片、没写字时用固定的 ［页面元素］（否则侧栏里会出现「（以下摘自网页，仅作数据…」）。
  // 不带元素名称：名称来自网页（页面可控），标题会进侧栏和系统提示的「任务标题：」。
  const picked = splitPickBlocks(body);
  if (picked.blocks.length > 0) {
    body = picked.text.trim() ? picked.text : PICK_ONLY_TITLE;
  }
  const cleaned = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#`*_>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  if (chars.length <= CHAT_TITLE_MAX_CHARS) return cleaned;
  const head = chars.slice(0, CHAT_TITLE_MAX_CHARS).join("");
  const safeHead = sliceHeadSafe(cleaned, head.length) || head;
  return `${safeHead}...`;
};
