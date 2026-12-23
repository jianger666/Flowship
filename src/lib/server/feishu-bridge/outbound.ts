/**
 * 飞书桥接出向：app chat 流式事件 → 飞书流式卡片（方案 4.2）
 *
 * 挂点：task-stream 全局 tap（subscribeAllTaskStreams），对 chat-runner 零侵入。
 * 每轮 turn（user_reply → … → done/error）一张新卡；异常一律吞掉（坑 #10）。
 *
 * 正文本地图片取舍（决策 #12）：
 * - 方案原文「流式期间占位 [图片上传中…]、finalize 替换」——但 CardKit 打字机要求
 *   已推文本是新文本前缀，回改前缀会全量闪屏、破坏打字机。
 * - 故简化为：流式期间本地路径 markdown 原样保留；finalize 前一次性 uploadImage
 *   换成 image_key（失败 →「[图片：仅 app 内可见]」），再经 finalize 全量 PUT 上屏。
 */

import { promises as fs } from "node:fs";
import path from "node:path";

import { summarizePickBlocks } from "@/lib/pick-blocks";
import { getPendingAsk } from "@/lib/server/chat-pending";
import { dataRoot } from "@/lib/server/data-root";
import { redactSecretsInText } from "@/lib/server/event-secret-redact";
import { onSettingsWritten } from "@/lib/server/settings-fs";
import { getTask } from "@/lib/server/task-fs";
import { taskDir } from "@/lib/server/task-fs-core";
import {
  subscribeAllTaskStreams,
  writeEventAndPublish,
  type TaskStreamEvent,
} from "@/lib/server/task-stream";
import { sliceHeadSafe } from "@/lib/text-slice";
import type { Task, TaskEvent } from "@/lib/types";
import { fileUrlToLocalPath, isUncLikePath, nonLocalPathReason } from "@/lib/unc-path";

import {
  isFeishuBridgeStreamingEnabled,
  isFeishuChatBridgeEnabled,
} from "./bridge-config";
import {
  createCardStream as defaultCreateCardStream,
  formatDuration,
} from "./card-stream";
import {
  getBotAppInfo as defaultGetBotAppInfo,
  sendTextMessage as defaultSendTextMessage,
  uploadImage as defaultUploadImage,
} from "./lark-api";
import { renderMermaidForFeishu } from "./mermaid-outbound";
import { classifyLarkFailure, describeLarkError, LarkApiError } from "./types";
import type {
  CardStreamAppendAskOpts,
  CardStreamHandle,
  CardStreamOptions,
  LarkFailureKind,
} from "./types";

// ----------------- 可注入依赖（单测 mock） -----------------

type CreateCardStreamFn = (
  taskId: string,
  opts: CardStreamOptions,
) => CardStreamHandle;
type UploadImageFn = (filePath: string) => Promise<string>;
type SendTextMessageFn = typeof defaultSendTextMessage;
type GetBotAppInfoFn = typeof defaultGetBotAppInfo;

let createCardStreamImpl: CreateCardStreamFn = defaultCreateCardStream;
let uploadImageImpl: UploadImageFn = defaultUploadImage;
let sendTextMessageImpl: SendTextMessageFn = defaultSendTextMessage;
let getBotAppInfoImpl: GetBotAppInfoFn = defaultGetBotAppInfo;

/** 单测替换 createCardStream 工厂 */
export const __setCreateCardStreamForTest = (
  fn: CreateCardStreamFn | null,
): void => {
  createCardStreamImpl = fn ?? defaultCreateCardStream;
};

/** 单测替换 uploadImage */
export const __setUploadImageForTest = (fn: UploadImageFn | null): void => {
  uploadImageImpl = fn ?? defaultUploadImage;
};

/** 单测替换 sendTextMessage（完成追发） */
export const __setSendTextMessageForTest = (
  fn: SendTextMessageFn | null,
): void => {
  sendTextMessageImpl = fn ?? defaultSendTextMessage;
};

/** 单测替换 getBotAppInfo（完成追发取 ownerOpenId） */
export const __setGetBotAppInfoForTest = (
  fn: GetBotAppInfoFn | null,
): void => {
  getBotAppInfoImpl = fn ?? defaultGetBotAppInfo;
};

// ----------------- 开关缓存（避免每事件读盘） -----------------

const ENABLED_CACHE_TTL_MS = 8_000;

type EnabledCache = { value: boolean; at: number };
/** null = 走真实读取；boolean = 单测强制 */
let enabledOverride: boolean | null = null;

/**
 * 开关缓存 + 世代号 + 订阅句柄，**一起挂在 globalThis 的同一个 cell 上**（R20-14）。
 *
 * 为什么不是模块级变量：全局 tap（`getOutboundGlobal().registered`）是「先求值者胜」——dev 热重载后存活的 tap 仍是**第一版**模块的闭包，
 * 它读的是第一版模块里的缓存变量；而旧写法的失效订阅是「后求值者胜」（模块每次重新求值先注销旧订阅、再订一个清**本版**变量的新订阅）。
 * 两个方向相反：热重载之后，存活 tap 读的那份缓存没人作废，退回 8 秒 TTL = 修复前的行为。
 * 现在缓存和世代号都在 cell 里、订阅用 `??=` 只订一次、回调闭包的是 cell 本身——不管存活的 tap 来自哪一版模块，它读到的缓存都会被作废。
 * 没验证：真 Next dev 的热重载没有手点过；tests/feishu-bridge-enabled-cache-invalidate.test.ts 用 `vi.resetModules()` 重新求值模块来模拟「新旧两版并存」。
 */
type EnabledCell = {
  cache: EnabledCache | null;
  /**
   * 缓存世代号：每次设置写盘 +1。读盘期间发生了写盘（世代号变了）→ 这次读到的值可能是写盘前的旧值，
   * 照常返回给本次调用，但**不落进缓存**（否则作废之后又被在途的旧读重新填回 8 秒）。
   */
  gen: number;
  unsub: (() => void) | null;
};
const ENABLED_CELL_KEY = "__flowshipFeishuOutboundEnabledCellV1__";

// 设置一落盘就作废这份缓存：8 秒 TTL 是「关桥接后在途一轮仍会往飞书发回执 / 刚打开时缓存的 false 丢掉进行中的一轮」的最长残留。
// 回调只清缓存（同步、不 await、不拿设置写锁——settings-fs 在写锁内同步调它）。
// 任何设置写盘都作废（不区分是不是桥接开关）：重读一次 config.json 很便宜，比判「哪个键变了」更不容易漏。
// 可逆：删掉订阅（`cell.unsub ??=` 那段）即回到「最多 8 秒后才发现开关变了」。
const getEnabledCell = (): EnabledCell => {
  const g = globalThis as unknown as Record<string, EnabledCell | undefined>;
  const cell = (g[ENABLED_CELL_KEY] ??= { cache: null, gen: 0, unsub: null });
  cell.unsub ??= onSettingsWritten(() => {
    cell.gen += 1;
    cell.cache = null;
  });
  return cell;
};
// 模块求值时就订上（和以前「模块求值即订阅」同一时机）；之后每次读缓存也会兜一次（`??=` 幂等）
getEnabledCell();

/** 单测强制开关；传 null 恢复 */
export const __setBridgeEnabledForTest = (v: boolean | null): void => {
  enabledOverride = v;
  getEnabledCell().cache = null;
};

/** 读盘函数：默认读设置里的桥接总开关；单测可换成可控的（卡住 / 放行）来复现「读盘期间发生写盘」的竞态 */
let readBridgeEnabledImpl: () => Promise<boolean> = isFeishuChatBridgeEnabled;
/** 单测替换「读桥接总开关」；传 null 恢复 */
export const __setBridgeEnabledReaderForTest = (fn: (() => Promise<boolean>) | null): void => {
  readBridgeEnabledImpl = fn ?? isFeishuChatBridgeEnabled;
  getEnabledCell().cache = null;
};

const isBridgeEnabledCached = async (): Promise<boolean> => {
  if (enabledOverride !== null) return enabledOverride;
  const cell = getEnabledCell();
  const now = Date.now();
  if (cell.cache && now - cell.cache.at < ENABLED_CACHE_TTL_MS) {
    return cell.cache.value;
  }
  const gen = cell.gen;
  const value = await readBridgeEnabledImpl();
  if (gen === cell.gen) cell.cache = { value, at: now };
  return value;
};

/** 仅测试用：直接走缓存读取路径（isBridgeEnabledCached 本身不导出；正式调用点在 outbound 内部的事件处理里） */
export const __isBridgeEnabledCachedForTest = (): Promise<boolean> =>
  isBridgeEnabledCached();

// ----------------- chat mode / 标题缓存 -----------------

const MODE_CACHE_TTL_MS = 30_000;

type ModeCacheEntry = {
  isChat: boolean;
  memoryPrivate?: boolean;
  title: string;
  modelId?: string;
  at: number;
};

/** taskId → 模式/标题缓存（减少 getTask 读盘）；超上限按插入序淘汰最旧 */
const MODE_CACHE_MAX = 500;
const modeCache = new Map<string, ModeCacheEntry>();

const setModeCache = (taskId: string, entry: ModeCacheEntry): void => {
  modeCache.delete(taskId);
  modeCache.set(taskId, entry);
  while (modeCache.size > MODE_CACHE_MAX) {
    const oldest = modeCache.keys().next().value;
    if (oldest === undefined) break;
    modeCache.delete(oldest);
  }
};

/** 窗口 memoryPrivate 等隐私边界变更时立即失效飞书出站缓存，防止 30 秒 TTL 穿透 */
export const invalidateFeishuOutboundTaskCache = (taskId: string): void => {
  modeCache.delete(taskId);
};

const resolveTaskInfo = async (
  taskId: string,
): Promise<ModeCacheEntry | null> => {
  const now = Date.now();
  const hit = modeCache.get(taskId);
  // mode 不可变：非 chat 直接永久命中（task 模式事件量大、不为它反复 getTask）；
  // chat 的 entry 才走 TTL（title / model 可能变，且 task/done 事件会顺带刷新）
  if (hit && (!hit.isChat || now - hit.at < MODE_CACHE_TTL_MS)) return hit;
  try {
    const task = await getTask(taskId);
    if (!task) return null;
    const entry = taskInfoFromTask(task, now);
    setModeCache(taskId, entry);
    return entry;
  } catch (err) {
    console.warn(
      `[feishu-bridge/outbound] getTask 失败 task=${taskId}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
};

const taskInfoFromTask = (task: Task, at = Date.now()): ModeCacheEntry => ({
  isChat: task.mode === "chat",
  memoryPrivate: task.memoryPrivate === true,
  title: task.title?.trim() || "Flowship 对话",
  modelId: task.model?.id,
  at,
});

// ----------------- turn 状态机 -----------------

/** 过程区一行：思考段落或工具 timeline（群答疑流式卡 group-outbound 复用同一套渲染） */
export type ProcessPart =
  | { kind: "thinking"; text: string }
  | {
      kind: "tool";
      callId: string;
      name: string;
      argsSummary: string;
      /** running 无标记；完成后 ✓/✗ */
      status: "running" | "ok" | "err";
    };

type TurnState = {
  /** 本轮 app 侧回显文本（feishu 来源不累积） */
  echoText: string;
  /** 待上传的本地图 absPath */
  echoImageAbsPaths: string[];
  /** 过程区混排片段 */
  processParts: ProcessPart[];
  /** 正文累积（assistant_delta 是增量 chunk） */
  answerText: string;
  /** 本轮最后一条用户消息（重试用） */
  lastUserMessage: string;
  /** 最近一条落盘 error 事件文本（done ok=false 时作 finalize 错误文案） */
  lastError: string;
  /** turn 起点（header 耗时） */
  turnStartedAt: number;
  /** 已见工具调用次数（含 running） */
  toolCount: number;
  /** 当前工具名（header 用） */
  currentToolName: string;
  /** 当前工具参数摘要（Hermes 式 subtitle「正在Xxx：target」用） */
  currentToolArgs: string;
  /** 卡片句柄；首个 assistant 活动后才有 */
  card: CardStreamHandle | null;
  /** start() 进行中的 Promise——后续 push 排队等它 */
  startPromise: Promise<void> | null;
  /** start 已成功 */
  started: boolean;
  /** 已 finalize / 放弃 */
  finalized: boolean;
  /** start 完成前缓冲的操作（按序执行） */
  pendingOps: Array<() => void | Promise<void>>;
  /** 卡片标题 */
  title: string;
  /** finalize 带模型名 */
  modelId?: string;
  /**
   * 本轮是否流式回复（ensureCardStarted 时读一次 settings 定稿）。
   * undefined = 尚未读；中途改设置不影响本轮。
   */
  streaming?: boolean;
};

/** callId → processParts 下标（tool_result 回填 ✓/✗） */
type ToolIndexMap = Map<string, number>;

type OutboundGlobal = {
  registered: boolean;
  unsub: (() => void) | null;
  /** taskId → 当前 turn */
  turns: Map<string, TurnState>;
  /** taskId → callId→partIdx（跟 turns 同生命周期） */
  toolIndexes: Map<string, ToolIndexMap>;
  /**
   * taskId → 事件处理串行链。listener 收事件同步入链——handle 内部有 await
   * （开关/getTask/beginNewTurn），不串行会 microtask 交错（echo 乱序 / done 越过 delta）。
   */
  chains: Map<string, Promise<void>>;
};

const OUTBOUND_GLOBAL_KEY = "__flowshipFeishuOutboundV1__";

const getOutboundGlobal = (): OutboundGlobal => {
  const g = globalThis as unknown as Record<
    string,
    OutboundGlobal | undefined
  >;
  if (!g[OUTBOUND_GLOBAL_KEY]) {
    g[OUTBOUND_GLOBAL_KEY] = {
      registered: false,
      unsub: null,
      turns: new Map(),
      toolIndexes: new Map(),
      chains: new Map(),
    };
  }
  return g[OUTBOUND_GLOBAL_KEY]!;
};

/** 单测重置注册态 + turn 缓存 */
export const __resetFeishuOutboundForTest = (): void => {
  const g = getOutboundGlobal();
  g.unsub?.();
  g.unsub = null;
  g.registered = false;
  g.turns.clear();
  g.toolIndexes.clear();
  g.chains.clear();
  modeCache.clear();
  getEnabledCell().cache = null;
  enabledOverride = null;
  readBridgeEnabledImpl = isFeishuChatBridgeEnabled;
  createCardStreamImpl = defaultCreateCardStream;
  uploadImageImpl = defaultUploadImage;
  sendTextMessageImpl = defaultSendTextMessage;
  getBotAppInfoImpl = defaultGetBotAppInfo;
};

// ----------------- 小工具 -----------------

const truncateOneLine = (s: string, max = 80): string => {
  const one = s.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  return `${one.slice(0, max)}…`;
};

/** Hermes runtime header 上限 */
const RUNTIME_HEADER_MAX_CHARS = 120;

/**
 * 从工具 args JSON / 摘要里抽出展示用 target（command / path / query…）。
 * 解析失败则退回原摘要单行。
 */
const extractToolPreviewTarget = (argsSummary: string): string => {
  const text = argsSummary.replace(/\s+/g, " ").trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const o = parsed as Record<string, unknown>;
      for (const key of [
        "command",
        "cmd",
        "path",
        "file_path",
        "file",
        "target_file",
        "query",
        "url",
        "pattern",
        "glob_pattern",
        // SDK 类型 / pi 别名用 camelCase（第二轮 review V4-05 同类遗漏）
        "globPattern",
      ]) {
        const v = o[key];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
    }
  } catch {
    // 非 JSON——下文按纯文本 target 处理
  }
  // 去掉「参数:」前缀（Hermes 会丢弃这类噪声）
  if (/^(参数[:：]|args?:|arguments:)/i.test(text)) return "";
  return text;
};

/**
 * Hermes `_runtime_tool_summary` 同款：把工具名 + 摘要收成单行 subtitle。
 * 例：正在执行终端：pnpm lint / 正在读取：foo.ts / 正在使用 shell
 */
const finalizeRuntimePreviewLine = (rawLine: string): string => {
  const redacted = redactSecretsInText(redactToolDetail(rawLine));
  if (redacted.length <= RUNTIME_HEADER_MAX_CHARS) return redacted;
  return `${redacted.slice(0, RUNTIME_HEADER_MAX_CHARS - 1).trimEnd()}…`;
};

export const formatToolRuntimePreview = (
  name: string,
  argsSummary: string,
): string => {
  const raw = argsSummary.replace(/\s+/g, " ").trim();
  if (raw.startsWith("正在")) {
    return finalizeRuntimePreviewLine(raw);
  }

  const toolName = (name || "").trim().toLowerCase();
  // 先按 JSON/键值规则脱敏再抽目标，防止 JSON 内敏感字段名或凭据透出到卡片副标题与推送摘要
  const preview = extractToolPreviewTarget(redactToolDetail(raw));
  const isUrl = /^https?:\/\//i.test(preview);
  const looksSearch =
    /\bsite:\S+/i.test(preview) ||
    toolName.includes("search") ||
    toolName.includes("query");

  let action: string;
  if (looksSearch) {
    action = "正在搜索";
  } else if (
    isUrl ||
    ["browser", "fetch", "web", "http"].some((m) => toolName.includes(m))
  ) {
    action = "正在浏览";
  } else if (
    ["terminal", "shell", "exec", "command", "bash", "zsh"].some((m) =>
      toolName.includes(m),
    )
  ) {
    action = "正在执行终端";
  } else if (
    ["write", "edit", "patch", "replace", "strreplace"].some((m) =>
      toolName.includes(m),
    )
  ) {
    action = "正在编辑";
  } else if (
    ["read", "open", "list", "glob", "grep"].some((m) => toolName.includes(m))
  ) {
    action = "正在读取";
  } else {
    const readable = toolName.replace(/_/g, " ").trim() || "工具";
    return finalizeRuntimePreviewLine(`正在使用 ${readable}`);
  }

  let target = preview;
  if (isUrl) {
    try {
      const u = new URL(preview);
      const host = u.hostname.replace(/^www\./, "");
      const p = u.pathname.replace(/\/$/, "");
      target = host ? `${host}${p}` : "";
    } catch {
      target = preview;
    }
  } else if (
    (action === "正在读取" || action === "正在编辑") &&
    (target.startsWith("/") || target.startsWith("~/"))
  ) {
    const pathOnly = target.split(/\s/, 1)[0] ?? target;
    target = pathOnly.replace(/\/$/, "").split("/").pop() ?? pathOnly;
  }

  const line = target ? `${action}：${target}` : action;
  return finalizeRuntimePreviewLine(line);
};

// ---- Hermes timeline 渲染参数（对齐 render_card 默认值） ----
/** Hermes max_timeline_items：最多渲染 12 条、更早的折叠成计数行 */
const MAX_TIMELINE_ITEMS = 12;
/** Hermes max_reasoning_chars：单条思考截断上限 */
const MAX_REASONING_CHARS = 1200;
/** Hermes max_tool_result_chars：单条工具 detail 截断上限 */
const MAX_TOOL_DETAIL_CHARS = 600;

/** Hermes `_limit_text`：超限截断 + `\n> label` 提示尾 */
const limitText = (
  text: string,
  limit: number,
  overflowLabel: string,
): string => {
  if (limit <= 0 || text.length <= limit) return text;
  const suffix = `\n> ${overflowLabel}`;
  return text.slice(0, Math.max(0, limit - suffix.length)).trimEnd() + suffix;
};

/** Hermes `_REDACTABLE_TOOL_DETAIL_KEYS` 敏感字段（工具 detail / runtime header） */
const REDACTABLE_TOOL_DETAIL_KEYS = [
  "tenant_access_token",
  "app_secret",
  "chat_id",
  "open_id",
  "message_id",
  "password",
  "token",
  "secret",
] as const;

const TOOL_DETAIL_KEY_PATTERN = `[A-Za-z0-9_]*(?:${REDACTABLE_TOOL_DETAIL_KEYS.join("|")})[A-Za-z0-9_]*`;
const TOOL_DETAIL_REDACTION_RE = new RegExp(
  `(["']?${TOOL_DETAIL_KEY_PATTERN}["']?\\s*[:=]\\s*)([^\\s,;&}\\]]+)`,
  "gi",
);
const TOOL_DETAIL_QUOTED_REDACTION_RE = new RegExp(
  `(["']?${TOOL_DETAIL_KEY_PATTERN}["']?\\s*[:=]\\s*)(["'])(.*?)(\\2)`,
  "gis",
);
const TOOL_DETAIL_AUTH_HEADER_RE =
  /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s'"`,;&}\]]+)/gi;

const isSensitiveToolDetailKey = (key: string): boolean => {
  const lowered = key.toLowerCase();
  return REDACTABLE_TOOL_DETAIL_KEYS.some((part) => lowered.includes(part));
};

const redactToolDetailValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redactToolDetailValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveToolDetailKey(k)
        ? "[REDACTED]"
        : redactToolDetailValue(v);
    }
    return out;
  }
  return value;
};

/**
 * Hermes `_redact_tool_detail`：JSON 结构化脱敏优先，失败再走 key=value / Authorization 头正则。
 * 避免工具 args 里的 token/secret/Bearer 凭据进飞书卡片。
 */
export const redactToolDetail = (text: string): string => {
  if (!text) return text;
  try {
    const parsed = JSON.parse(text) as unknown;
    // 结构化脱敏优先（Hermes `_redact_tool_detail`）
    return JSON.stringify(redactToolDetailValue(parsed));
  } catch {
    // 非 JSON → 正则
  }
  const authRedacted = text.replace(TOOL_DETAIL_AUTH_HEADER_RE, "$1[REDACTED]");
  const quoted = authRedacted.replace(
    TOOL_DETAIL_QUOTED_REDACTION_RE,
    "$1$2[REDACTED]$4",
  );
  return quoted.replace(TOOL_DETAIL_REDACTION_RE, "$1[REDACTED]");
};

/**
 * Hermes `_select_timeline_entries`：只渲染尾部 N 条；
 * 若窗口内没有思考条目、用最近一条思考顶换窗口首位（保证思考不整体消失）。
 * 对齐 Python `sorted(dict.fromkeys(...))`：去重保序后再按 index 排序。
 */
const selectTimelineParts = (
  parts: ProcessPart[],
): { selected: Array<{ part: ProcessPart; index: number }>; folded: number } => {
  const withIndex = parts.map((part, index) => ({ part, index }));
  if (parts.length <= MAX_TIMELINE_ITEMS) {
    return { selected: withIndex, folded: 0 };
  }
  if (MAX_TIMELINE_ITEMS <= 1) {
    const indexes = withIndex
      .slice(parts.length - MAX_TIMELINE_ITEMS)
      .map((e) => e.index);
    return {
      selected: indexes.map((i) => ({ part: parts[i]!, index: i })),
      folded: parts.length - indexes.length,
    };
  }
  let indexes = withIndex
    .slice(parts.length - MAX_TIMELINE_ITEMS)
    .map((e) => e.index);
  if (!indexes.some((i) => parts[i]!.kind === "thinking")) {
    let latestThinking = -1;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i]!.kind === "thinking") {
        latestThinking = i;
        break;
      }
    }
    if (latestThinking >= 0) {
      // dict.fromkeys([latest, ...window[1:]]) 保序去重，再 sort
      const ordered = [latestThinking, ...indexes.slice(1)];
      const seen = new Set<number>();
      indexes = [];
      for (const i of ordered) {
        if (seen.has(i)) continue;
        seen.add(i);
        indexes.push(i);
      }
      indexes.sort((a, b) => a - b);
    }
  }
  return {
    selected: indexes.map((i) => ({ part: parts[i]!, index: i })),
    folded: parts.length - indexes.length,
  };
};

/**
 * Hermes timeline 呈现（对齐 `_render_timeline_elements`）：
 * - 思考：`**思考 N** · running|completed` + 正文（超 1200 字截断）
 * - 工具：引用块 `` `name` · status `` + detail 行（超 600 字截断）
 * - 超 12 条折叠：顶部计数行「> 已折叠 N 条早期思考/工具记录」
 * - 正文一旦开始、开放思考立即置 completed（Hermes record_answer_started）
 * （折叠面板 chrome 在 card-stream；这里只拼 md_process 内容）
 */
export const renderProcess = (
  parts: ProcessPart[],
  answerStarted: boolean,
): string => {
  // 思考编号按全量 parts 计（折叠不重排「思考 N」序号，与 Hermes 记录期编号一致）
  const thinkingNo = new Map<number, number>();
  let thinkingIdx = 0;
  parts.forEach((p, i) => {
    if (p.kind === "thinking") {
      thinkingIdx += 1;
      thinkingNo.set(i, thinkingIdx);
    }
  });
  const openThinkingIdx =
    !answerStarted &&
    parts.length > 0 &&
    parts[parts.length - 1]!.kind === "thinking"
      ? parts.length - 1
      : -1;

  const { selected, folded } = selectTimelineParts(parts);
  const blocks: string[] = [];
  if (folded > 0) {
    blocks.push(`> 已折叠 ${folded} 条早期思考/工具记录`);
  }
  for (const { part: p, index: i } of selected) {
    if (p.kind === "thinking") {
      const status = i === openThinkingIdx ? "running" : "completed";
      const content = limitText(p.text, MAX_REASONING_CHARS, "思考内容过长，已截断");
      blocks.push(`**思考 ${thinkingNo.get(i)}** · ${status}\n${content}`);
      continue;
    }
    const status =
      p.status === "ok"
        ? "completed"
        : p.status === "err"
          ? "failed"
          : "running";
    const lines = [`\`${p.name}\` · ${status}`];
    const detail = limitText(
      redactToolDetail(p.argsSummary.trim()),
      MAX_TOOL_DETAIL_CHARS,
      "工具详情过长，已截断",
    );
    if (detail) lines.push(...detail.split("\n"));
    // Hermes `_quote_markdown`：整块工具条目包进引用
    blocks.push(lines.map((line) => (line ? `> ${line}` : ">")).join("\n"));
  }
  return blocks.join("\n\n");
};

/**
 * 出站上传的统一 UNC 守卫（Q4-03）：任何要交给 `uploadImage` 的本地路径先过一遍白名单。
 * lark-cli 以 `path.dirname(path.resolve(p))` 为 cwd 启动子进程，Windows 上 UNC 当 cwd / 读文件会连 SMB 并带 NTLM 凭据；
 * 飞书消息里的图片路径是 AI 写的（可被提示注入）。命中就抛错——调用方本来就把「上传失败」降级成「仅 app 内可见」。
 */
const uploadLocalImageGuarded = async (
  upload: UploadImageFn,
  filePath: string,
): Promise<string> => {
  const reason = nonLocalPathReason(filePath);
  if (reason) throw new Error(reason);
  return upload(filePath);
};

const isLocalImageSrc = (src: string): boolean => {
  const t = src.trim();
  if (!t) return false;
  if (/^https?:\/\//i.test(t)) return false;
  // 已是飞书 image_key（img_v2_… / img_xxx）——不再当本地路径上传
  if (/^img[_-]/i.test(t)) return false;
  return true;
};

/**
 * 相对路径图片（`uploads/x.png` / `tasks/<id>/uploads/x.png`）解析成绝对路径。
 * agent 写正文时基准通常是 task 目录或 dataRoot；两处都探不到就返回原样
 * （交给 upload 失败降级、不在这里吞）。
 */
const resolveLocalImagePath = async (
  src: string,
  taskId?: string,
): Promise<string> => {
  if (path.isAbsolute(src)) return src;
  const candidates = taskId
    ? [path.join(taskDir(taskId), src), path.join(dataRoot(), src)]
    : [path.join(dataRoot(), src)];
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {
      // 试下一个候选
    }
  }
  return src;
};

/**
 * finalize 前把正文里的本地图片路径换成 image_key（失败降级文案）。
 * 流式期间原样保留——回改已推前缀会破坏打字机（决策 #12 简化取舍，见模块顶注释）。
 */
/** 单轮 finalize 本地图片最多上传张数，防止多图黑洞拖垮总预算与单飞队列 */
export const MAX_LOCAL_IMAGES_PER_TURN = 10;

export const replaceLocalImagesInMarkdown = async (
  markdown: string,
  upload: UploadImageFn = uploadImageImpl,
  taskId?: string,
  opts?: { deadline?: number; maxUploads?: number },
): Promise<string> => {
  const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
  const matches = [...markdown.matchAll(re)];
  if (matches.length === 0) return markdown;
  const maxUploads = opts?.maxUploads ?? MAX_LOCAL_IMAGES_PER_TURN;
  const deadline = opts?.deadline;
  let uploadedOrAttempted = 0;
  const replacements: Array<{ start: number; length: number; text: string }> = [];

  // 按文档出现顺序决定上传前 maxUploads 张（且受 deadline 总预算约束），超出或预算不足直接降级
  for (const m of matches) {
    const full = m[0]!;
    const alt = m[1] ?? "";
    const src = (m[2] ?? "").trim();
    const start = m.index ?? -1;
    if (start < 0 || !isLocalImageSrc(src)) continue;
    if (
      uploadedOrAttempted >= maxUploads ||
      (deadline !== undefined && deadline - monoNow() < finalizeMinSendMs)
    ) {
      replacements.push({
        start,
        length: full.length,
        text: "[图片：仅 app 内可见]",
      });
      continue;
    }
    uploadedOrAttempted += 1;
    let filePath = src;
    if (/^file:\/\//i.test(src)) {
      // `file:///C:/x` → `C:/x`（不是 `/C:/x`，Q4-03 同族）；`file:////h/s`、`file://h/s` 留给下面的 UNC 守卫
      const stripped = fileUrlToLocalPath(src);
      try {
        filePath = decodeURIComponent(stripped);
      } catch {
        filePath = stripped;
      }
    }
    filePath = await resolveLocalImagePath(filePath, taskId);
    let replacement: string;
    try {
      // 原始 src（含 `file://h/s` 这种剥完像相对路径的 UNC）与解析后的路径都要过守卫，upload 不会被调用
      if (isUncLikePath(src)) throw new Error("UNC");
      const uploadTask = uploadLocalImageGuarded(upload, filePath);
      const key =
        deadline !== undefined
          ? await raceDeadline(uploadTask, deadline, "本地图片上传")
          : await uploadTask;
      replacement = `![${alt}](${key})`;
    } catch {
      replacement = "[图片：仅 app 内可见]";
    }
    replacements.push({ start, length: full.length, text: replacement });
  }

  let out = markdown;
  // 从后往前替换，避免 offset 漂移
  for (let i = replacements.length - 1; i >= 0; i--) {
    const r = replacements[i]!;
    out = out.slice(0, r.start) + r.text + out.slice(r.start + r.length);
  }
  return out;
};

const parseEchoImages = (meta: TaskEvent["meta"]): string[] => {
  if (!meta || !Array.isArray(meta.images)) return [];
  const out: string[] = [];
  for (const item of meta.images as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const abs = (item as Record<string, unknown>).absPath;
    if (typeof abs === "string" && abs.trim()) out.push(abs);
  }
  return out;
};

/** meta.attachments（本机路径 chips）→ 引用块文本行（矩阵 4.5：仅本机可读、不假装可点） */
const parseEchoAttachments = (meta: TaskEvent["meta"]): string[] => {
  if (!meta || !Array.isArray(meta.attachments)) return [];
  const out: string[] = [];
  for (const item of meta.attachments as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const abs = (item as Record<string, unknown>).absPath;
    if (typeof abs === "string" && abs.trim()) {
      out.push(`📎 ${abs}（仅本机可读）`);
    }
  }
  return out;
};

export const toolNameFromMeta = (
  meta: TaskEvent["meta"],
  fallback = "tool",
): string => {
  if (!meta) return fallback;
  const inner =
    typeof meta.innerToolName === "string" && meta.innerToolName
      ? meta.innerToolName
      : "";
  const name = typeof meta.name === "string" && meta.name ? meta.name : "";
  // MCP wrapper 优先展示内层工具名
  return inner || name || fallback;
};

export const argsSummaryFromMeta = (
  meta: TaskEvent["meta"],
  text: string,
): string => {
  if (meta && typeof meta.args === "string" && meta.args) {
    // 优先抽 command/path 等关键字段，timeline / subtitle 更干净
    const extracted = extractToolPreviewTarget(meta.args);
    return truncateOneLine(extracted || meta.args, 80);
  }
  // tool_call 的 text 形如「调用 Shell:…」——去掉前缀当摘要
  const stripped = text.replace(/^调用\s+\S+:?\s*/i, "").trim();
  return truncateOneLine(stripped || text || "…", 80);
};

const askOptsFromEvent = (ev: TaskEvent): CardStreamAppendAskOpts | null => {
  const meta = ev.meta;
  if (!meta) return null;
  const askId = typeof meta.askId === "string" ? meta.askId : "";
  if (!askId || !Array.isArray(meta.questions)) return null;
  const questions: CardStreamAppendAskOpts["questions"] = [];
  for (const q of meta.questions as unknown[]) {
    if (!q || typeof q !== "object") continue;
    const rec = q as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.question !== "string") continue;
    const options: Array<{ id: string; label: string }> = [];
    if (Array.isArray(rec.options)) {
      for (const opt of rec.options as unknown[]) {
        if (!opt || typeof opt !== "object") continue;
        const o = opt as Record<string, unknown>;
        if (typeof o.id === "string" && typeof o.label === "string") {
          options.push({ id: o.id, label: o.label });
        }
      }
    }
    questions.push({
      id: rec.id,
      question: rec.question,
      options: options.length > 0 ? options : undefined,
      allowText: rec.allowText === true,
    });
  }
  if (questions.length === 0) return null;
  return { askId, questions };
};

// ----------------- turn 生命周期 -----------------

const getOrCreateTurn = (
  taskId: string,
  info: ModeCacheEntry,
): TurnState => {
  const g = getOutboundGlobal();
  let turn = g.turns.get(taskId);
  if (!turn) {
    turn = {
      echoText: "",
      echoImageAbsPaths: [],
      processParts: [],
      answerText: "",
      lastUserMessage: "",
      lastError: "",
      turnStartedAt: Date.now(),
      toolCount: 0,
      currentToolName: "",
      currentToolArgs: "",
      card: null,
      startPromise: null,
      started: false,
      finalized: false,
      pendingOps: [],
      title: info.title,
      modelId: info.modelId,
    };
    g.turns.set(taskId, turn);
    g.toolIndexes.set(taskId, new Map());
  }
  return turn;
};

/** 新一轮：丢弃上一轮未完态（尽量 finalize 关 streaming） */
const beginNewTurn = async (
  taskId: string,
  info: ModeCacheEntry,
): Promise<TurnState> => {
  const g = getOutboundGlobal();
  const prev = g.turns.get(taskId);
  if (prev && !prev.finalized) {
    try {
      if (prev.startPromise) await prev.startPromise;
      if (prev.started && prev.card) {
        await prev.card.finalize({
          ok: true,
          durationMs: Date.now() - prev.turnStartedAt,
          model: prev.modelId,
        });
      }
    } catch (err) {
      console.warn(
        `[feishu-bridge/outbound] 上一轮收尾失败 task=${taskId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  g.turns.delete(taskId);
  g.toolIndexes.delete(taskId);
  return getOrCreateTurn(taskId, info);
};

const clearTurn = (taskId: string): void => {
  const g = getOutboundGlobal();
  g.turns.delete(taskId);
  g.toolIndexes.delete(taskId);
};

/**
 * 确保卡片已 start；完成前把 op 推进 pendingOps。
 * start 失败（card 未建）时后续 op 仍会跑但句柄空操作——与 card-stream 行为一致。
 */
const withCard = (
  taskId: string,
  turn: TurnState,
  op: (card: CardStreamHandle) => void | Promise<void>,
): void => {
  if (turn.finalized) return;
  if (turn.started && turn.card) {
    void Promise.resolve(op(turn.card)).catch((err) => {
      console.warn(
        `[feishu-bridge/outbound] card op 失败 task=${taskId}:`,
        err instanceof Error ? err.message : err,
      );
    });
    return;
  }
  turn.pendingOps.push(async () => {
    // ⚠️ 不能因 turn.finalized 跳过：finalizeTurn 会先标 finalized 再 await startPromise，
    // 若此处跳过，start 完成前缓冲的 pushProcess/pushAnswer 永不执行 → 纯思考轮思考区空白
    // （正文仍可能被 finalizeTurn 里的 pushAnswer 补上，恰好匹配「有正文无思考」真机现象）
    if (!turn.card) return;
    await op(turn.card);
  });
  void ensureCardStarted(taskId, turn);
};

/**
 * 卡片同步失败的原因拍成一行（给事件流 info 用）：LarkApiError 走结构化描述（带错误码 / api / log_id），
 * 其它错误退回 message；折叠空白、限长，防止把整段 stderr 刷进事件流。
 */
const describeCardFailure = (err: unknown): string => {
  const raw =
    err instanceof LarkApiError
      ? describeLarkError(err)
      : err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "";
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return "原因未知";
  // 终点落在 emoji / ZWJ 序列 / 国旗中间时往前退到上一个字符边界（评审 r58）：UTF-16 的 slice 会留下孤立代理项，发到事件流 / 转给别的服务时渲染成「�」
  return oneLine.length > 160 ? `${sliceHeadSafe(oneLine, 159)}…` : oneLine;
};

/** 权限引导链接最长带多少字：超过就不带（见 cardFailureHint） */
const AUTH_HINT_URL_MAX = 200;

/**
 * 按失败类别补一句「为什么 / 该怎么办」（R14 B4-3 · Q12a-07）：卡片的几类失败再试也没用，
 * 光给一个飞书错误码用户看不懂。其它类别（限流 / 瞬时 / 序号冲突 / 流式被关 / 未知）返回空串，沿用原措辞。
 */
const cardFailureHint = (kind: LarkFailureKind, err: unknown): string => {
  switch (kind) {
    case "gone":
      return "卡片已不存在（被删除，或超过飞书卡片实体 14 天的有效期）";
    case "auth": {
      const url = err instanceof LarkApiError ? err.consoleUrl : undefined;
      // 链接过长就不带：截断的链接点不开，比没有更糟；也防 info 被一条超长 URL 撑爆
      const link = url && url.length <= AUTH_HINT_URL_MAX ? `：${url}` : "";
      return `机器人没有权限操作这张卡片，请到飞书开放平台检查应用权限${link}`;
    }
    case "too_long":
      return "内容超过飞书卡片的大小上限";
    default:
      return "";
  }
};

/** 致命故障（再试也不会好）发生时当场落的 info 文案：按类别说清后果 */
const describeFatal = (info: {
  error: unknown;
  fatalKind: LarkFailureKind;
}): string => {
  const reason = describeCardFailure(info.error);
  switch (info.fatalKind) {
    case "gone":
    case "auth":
      return `飞书卡片无法继续更新（${reason}；${cardFailureHint(info.fatalKind, info.error)}），本轮不再同步到飞书，请在 Flowship 查看回复`;
    case "too_long":
      return `飞书卡片内容超出大小上限（${reason}），已暂停实时推送；回复结束时会发送截断版，完整回复请在 Flowship 查看`;
    case "stream_closed":
      return `飞书把卡片的流式更新关掉了（${reason}），多次重新打开仍失败，已暂停实时推送；回复结束时会再整卡同步一次`;
    default:
      return `飞书卡片无法继续实时更新（${reason}），回复结束时会再整卡同步一次`;
  }
};

const ensureCardStarted = async (
  taskId: string,
  turn: TurnState,
): Promise<void> => {
  if (turn.finalized || turn.started) return;
  if (turn.startPromise) {
    await turn.startPromise;
    return;
  }
  turn.startPromise = (async () => {
    // 开关只在本轮首次建卡时读一次——turn 内不变（中途切设置不影响跑完）
    if (turn.streaming === undefined) {
      turn.streaming = await isFeishuBridgeStreamingEnabled();
    }
    const card = createCardStreamImpl(taskId, {
      title: turn.title,
      streaming: turn.streaming,
      // 致命故障（卡没了 / 没权限 / 内容超限 / 流式重开用完）就当场落一条 info——不用等 finalize：用户此刻就该知道飞书卡片在掉线
      // （每张卡最多一条；普通失败只拉长重试间隔、card-stream 不会回调）
      onFatal: (info) => {
        void writeEventAndPublish(taskId, {
          kind: "info",
          text: describeFatal(info),
        }).catch((logErr) => {
          console.warn(
            `[feishu-bridge/outbound] 写致命故障提示 info 失败 task=${taskId}:`,
            logErr instanceof Error ? logErr.message : logErr,
          );
        });
      },
    });
    turn.card = card;

    // echo 图：按位序收集（R1-7）；单张失败不拖垮整批，失败位只计入降级文案
    let echoImageKeys: string[] = [];
    let echoText = turn.echoText;
    if (turn.echoImageAbsPaths.length > 0) {
      const settled = await Promise.allSettled(
        turn.echoImageAbsPaths.map((abs) => uploadLocalImageGuarded(uploadImageImpl, abs)),
      );
      const keys: string[] = [];
      let failCount = 0;
      for (const r of settled) {
        if (r.status === "fulfilled") keys.push(r.value);
        else failCount += 1;
      }
      echoImageKeys = keys;
      if (failCount > 0) {
        const hint = `📎 ${failCount} 张图`;
        echoText = echoText ? `${echoText}\n${hint}` : hint;
      }
    }

    try {
      await card.start({
        echoText: echoText || undefined,
        echoImageKeys: echoImageKeys.length > 0 ? echoImageKeys : undefined,
      });
    } catch (err) {
      // card.start 内部已吞 lark 错误、这里只兜非预期异常——不抛、继续排空 pending
      //（start 失败时句柄内部 started=false、后续 push 都是空操作、行为一致）
      console.warn(
        `[feishu-bridge/outbound] start 失败 task=${taskId}:`,
        err instanceof Error ? err.message : err,
      );
    }
    // outbound 层无论 start 成败都标 started：pending 排空、后续 op 直通句柄
    turn.started = true;

    const ops = turn.pendingOps.splice(0, turn.pendingOps.length);
    for (const fn of ops) {
      try {
        await fn();
      } catch (err) {
        console.warn(
          `[feishu-bridge/outbound] pending op 失败 task=${taskId}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  })().catch((err) => {
    // 双保险：上面已逐段捕获、理论到不了这里
    console.warn(
      `[feishu-bridge/outbound] start 链异常 task=${taskId}:`,
      err instanceof Error ? err.message : err,
    );
    turn.started = true; // 避免永久卡在 pending
  });
  await turn.startPromise;
};

const pushProcessUpdate = (taskId: string, turn: TurnState): void => {
  const full = renderProcess(
    turn.processParts,
    turn.answerText.trim().length > 0,
  );
  withCard(taskId, turn, (card) => {
    card.pushProcess(full);
  });
};

const updateToolHeader = (taskId: string, turn: TurnState): void => {
  // Hermes：subtitle 只承载当前动作预览（正在Xxx：target），耗时进 footer
  const preview = formatToolRuntimePreview(
    turn.currentToolName,
    turn.currentToolArgs,
  );
  if (!preview) return;
  // 不传 template——header 配色由 card-stream 按 Hermes 全态自动推（thinking indigo / 正文 blue）
  withCard(taskId, turn, (card) => {
    card.setHeaderStatus(preview);
  });
};

// ----------------- 事件处理 -----------------

const handleUserReply = async (
  taskId: string,
  event: TaskEvent,
  info: ModeCacheEntry,
): Promise<void> => {
  const g = getOutboundGlobal();
  const existing = g.turns.get(taskId);
  const text = event.text ?? "";

  // 卡片已开还没 done——正常链路 user_reply 先于 assistant 活动落盘，这里只剩
  // 「persist 晚于首个 delta 几 ms」的竞态：不拆轮（拆会把半截卡提前 finalize）、
  // echo 放弃、只更新重试文案。done 清轮后新 user_reply 自然走新一轮。
  if (
    existing &&
    !existing.finalized &&
    (existing.started ||
      existing.startPromise ||
      existing.processParts.length > 0 ||
      existing.answerText)
  ) {
    existing.lastUserMessage = text || existing.lastUserMessage;
    return;
  }

  // 队列 flush 场景：assistant 还没动、连续多条 user_reply → 合并进同一轮回显
  // （方案 4.5「排队消息合并显示」）；无 turn / 上一轮已 finalize → 新一轮
  const canMerge = existing && !existing.finalized;
  const turn = canMerge ? existing : await beginNewTurn(taskId, info);
  const fromFeishu = event.meta?.source === "feishu";
  // 决策 #1：飞书侧消息不嵌回显（飞书本来就有这条、回显只会让消息翻倍）
  if (!fromFeishu) {
    const lines: string[] = [];
    // 回显给人看的：页面元素块（内置浏览器点选的结果，十几行给 AI 看的样板）收成 `［页面元素：名称］` 标签，
    // 与 app 里的粘顶轮次头同口径——用户对那段样板没有感知。lastUserMessage（重试重放用）仍是原文
    if (text.trim()) lines.push(summarizePickBlocks(text).trim());
    // 本机路径附件：列文本 +「仅本机可读」（矩阵 4.5、飞书侧不假装可点）
    lines.push(...parseEchoAttachments(event.meta));
    if (lines.length > 0) {
      const chunk = lines.join("\n");
      turn.echoText = turn.echoText ? `${turn.echoText}\n${chunk}` : chunk;
    }
    turn.echoImageAbsPaths.push(...parseEchoImages(event.meta));
  }
  turn.lastUserMessage = text;
  turn.turnStartedAt = Date.now();
};

const handleThinking = (taskId: string, event: TaskEvent, turn: TurnState): void => {
  const text = (event.text ?? "").trim();
  if (!text) return;
  // SDK 会把一次连贯思考拆成多条 thinking 事件——中间没有工具调用就合并进同一
  // 「思考 N」段（空行分隔），只有被工具隔开才新开段（用户 2026-07-19 实测反馈）
  const last = turn.processParts.at(-1);
  if (last?.kind === "thinking") {
    last.text = `${last.text}\n\n${text}`;
  } else {
    turn.processParts.push({ kind: "thinking", text });
  }
  pushProcessUpdate(taskId, turn);
  // Hermes：思考阶段不动 header——subtitle 保留最近一次工具预览（latest_tool_preview 语义）、
  // 配色由 card-stream 按「正文是否开始」自动推 indigo/blue
};

const handleToolCall = (
  taskId: string,
  event: TaskEvent,
  turn: TurnState,
): void => {
  const meta = event.meta;
  const callId =
    (meta && typeof meta.callId === "string" && meta.callId) ||
    `anon_${turn.toolCount + 1}`;
  const name = toolNameFromMeta(meta);
  const argsSummary = argsSummaryFromMeta(meta, event.text ?? "");
  const indexes = getOutboundGlobal().toolIndexes.get(taskId) ?? new Map();
  getOutboundGlobal().toolIndexes.set(taskId, indexes);

  const existingIdx = indexes.get(callId);
  if (existingIdx != null) {
    const part = turn.processParts[existingIdx];
    if (part && part.kind === "tool") {
      part.name = name;
      part.argsSummary = argsSummary;
      part.status = "running";
    }
  } else {
    turn.toolCount += 1;
    const idx = turn.processParts.length;
    turn.processParts.push({
      kind: "tool",
      callId,
      name,
      argsSummary,
      status: "running",
    });
    indexes.set(callId, idx);
  }
  turn.currentToolName = name;
  turn.currentToolArgs = argsSummary;
  pushProcessUpdate(taskId, turn);
  updateToolHeader(taskId, turn);
};

const handleToolResult = (
  taskId: string,
  event: TaskEvent,
  turn: TurnState,
): void => {
  const meta = event.meta;
  const callId =
    (meta && typeof meta.callId === "string" && meta.callId) || "";
  const statusRaw = meta && typeof meta.status === "string" ? meta.status : "";
  const ok = statusRaw !== "error";
  const name = toolNameFromMeta(meta, turn.currentToolName || "tool");
  const argsSummary = argsSummaryFromMeta(meta, event.text ?? "");
  const indexes = getOutboundGlobal().toolIndexes.get(taskId) ?? new Map();

  const idx = callId ? indexes.get(callId) : undefined;
  if (idx != null) {
    const part = turn.processParts[idx];
    if (part && part.kind === "tool") {
      part.status = ok ? "ok" : "err";
      if (!part.name) part.name = name;
      // result 常不带 args——保留 call 时摘要作 header 预览
      if (argsSummary && argsSummary !== "…") {
        part.argsSummary = argsSummary;
      }
    }
  } else {
    // 没见过 running（偶发只落 result）→ 直接追加完成行
    turn.toolCount += 1;
    turn.processParts.push({
      kind: "tool",
      callId: callId || `result_${turn.toolCount}`,
      name,
      argsSummary,
      status: ok ? "ok" : "err",
    });
  }
  turn.currentToolName = name;
  if (argsSummary && argsSummary !== "…") {
    turn.currentToolArgs = argsSummary;
  } else {
    // 沿用 processParts 里该工具的摘要
    const partIdx = callId ? indexes.get(callId) : undefined;
    const part = partIdx != null ? turn.processParts[partIdx] : undefined;
    if (part && part.kind === "tool" && part.argsSummary) {
      turn.currentToolArgs = part.argsSummary;
    }
  }
  pushProcessUpdate(taskId, turn);
  updateToolHeader(taskId, turn);
};

const handleAssistantDelta = (
  taskId: string,
  text: string,
  turn: TurnState,
): void => {
  if (!text) return;
  const wasEmpty = turn.answerText.trim().length === 0;
  // sdk-message-handler：assistant_delta.text 是增量 chunk，不是全量快照
  // 对累积正文再脱敏：delta 在 publish 已按帧滤过，这里补上凭据被切在相邻两帧的跨帧情形
  turn.answerText = redactSecretsInText(turn.answerText + text);
  const snapshot = turn.answerText;
  withCard(taskId, turn, (card) => {
    card.pushAnswer(snapshot);
  });
  // Hermes record_answer_started：正文一开始、开放思考段收敛成 completed
  if (wasEmpty && turn.processParts.at(-1)?.kind === "thinking") {
    pushProcessUpdate(taskId, turn);
  }
};

const handleAskUser = (
  taskId: string,
  event: TaskEvent,
  turn: TurnState,
): void => {
  const opts = askOptsFromEvent(event);
  if (!opts) return;
  withCard(taskId, turn, async (card) => {
    await card.appendAskUser(opts);
  });
};

/**
 * 终稿卡片同步失败时，正文改用普通文本消息补发的单块上限（字符）。
 * 留足余量：lark-cli 的 `--text` 走命令行，Windows 上限 32767 字符且引号转义会放大 2~3 倍
 *（lark-api 的 win32 预检 30_000）；飞书文本消息本身的上限也远大于此。3500 字放大后仍 < 10k，稳。
 */
const FALLBACK_TEXT_CHUNK_CHARS = 3_500;
/** 补发块数上限：超长正文（≈28k 字以上）不再刷屏，末尾提示去 Flowship 看全文——也避免撞飞书的发消息频控 */
const FALLBACK_TEXT_MAX_CHUNKS = 8;

/**
 * 把正文切成不超过 `size` 的若干块（保序）。尽量在换行处断开（窗口后半段内找最后一个 `\n`），
 * 找不到才硬切；硬切点落在代理对中间时回退一位，不拆 emoji / 生僻字。
 */
export const splitTextForFallback = (text: string, size = FALLBACK_TEXT_CHUNK_CHARS): string[] => {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) {
      cut = size;
      const code = rest.charCodeAt(cut - 1);
      // 高代理项（0xD800–0xDBFF）落在块尾 = 把一个字符拆成两半，回退一位
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
};

// ----------------- finalizeTurn 总预算 -----------------

/**
 * finalizeTurn 的总时间预算（评审：黑洞场景下各阶段各自满额、合计约 2 分钟占着全局单飞队列）。
 *
 * 阶段：卡片终稿（card-stream 自己有 ~40s 预算）→ 正文文字补发（最多 8 块、每块可能 30s 超时）→ 完成追发。
 * 所有飞书调用共用同一条进程级单飞队列——黑洞时 finalize 每多占一秒，别的任务的发消息 / 入站回执就多陪等一秒。
 * 预算从 finalizeTurn 入口算起（单调时钟）：超出就**放弃后续补发 / 追发并 warn**（app 内已有「飞书卡片没能同步」的 info，
 * 用户仍能在 Flowship 看到完整回复），而不是把每一段都等满。
 */
const FINALIZE_TOTAL_BUDGET_MS = 60_000;
let finalizeBudgetMs = FINALIZE_TOTAL_BUDGET_MS;

/** 预算里至少还剩多少才值得再发一次（再短的超时只会白占队列一次、几乎不可能成功） */
const FINALIZE_MIN_SEND_MS = 3_000;
let finalizeMinSendMs = FINALIZE_MIN_SEND_MS;

/** 单测调整 finalizeTurn 总预算（及「值得再发一次」的最小剩余）；传 null 复原 */
export const __setFinalizeBudgetForTest = (ms: number | null, minSendMs?: number): void => {
  finalizeBudgetMs = ms ?? FINALIZE_TOTAL_BUDGET_MS;
  finalizeMinSendMs = ms === null ? FINALIZE_MIN_SEND_MS : (minSendMs ?? FINALIZE_MIN_SEND_MS);
};

/**
 * 预算用单调时钟：休眠唤醒 / NTP 校时会让墙钟（Date.now）整段跳变——向前跳一小时，
 * 预算就「瞬间耗尽」、补发和追发被直接跳过；向后跳则预算永不耗尽。performance.now() 不受影响。
 */
const monoNow = (): number => performance.now();
/** lark-cli 单次调用的默认超时（lark-api LARK_TIMEOUT_MS）：剩余预算 ≥ 它时不额外传超时，保持原行为 */
const LARK_DEFAULT_TIMEOUT_MS = 30_000;

/** 总预算耗尽（用于补发中断；classifyLarkFailure 归 unknown，不会被当作可重试） */
class FinalizeBudgetExhaustedError extends Error {
  constructor(what: string) {
    super(`finalize 总预算（${Math.round(finalizeBudgetMs / 1000)}s）已用尽，放弃${what}`);
    this.name = "FinalizeBudgetExhaustedError";
  }
}

/**
 * 最多再等 `deadline`（单调时钟）：到点不再等、抛 FinalizeBudgetExhaustedError。
 * ⚠️ 「不再等」不等于取消：lark-api 的全局单飞队列没有取消，已入队 / 已在跑的调用照常执行到自己的超时。
 * 所以这给的是 **finalizeTurn 自身耗时**的上界（把队列排队、runLark 内部重试、getBotAppInfo 的等待都算进来），
 * 不是对全局队列占用的严格上界——已放弃等待的那条仍可能在队列里晚一点发出（本模块从不重发，不会因此重复）。
 */
const raceDeadline = async <T>(p: Promise<T>, deadline: number, what: string): Promise<T> => {
  if (!Number.isFinite(deadline)) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new FinalizeBudgetExhaustedError(what)),
          Math.max(0, deadline - monoNow()),
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * 在总预算内发一条文本：剩余不足一次有意义的发送 → 抛 FinalizeBudgetExhaustedError（不发）；
 * 剩余不足默认超时 → 把单次超时压到剩余值，别让最后一发把预算拖爆（≥ 默认超时时不传第三参，行为同旧）；
 * 整个调用（含队列排队、runLark 内部重试）再用 raceDeadline 兜一层，到点不再等。
 */
const sendTextBudgeted = async (
  openId: string,
  text: string,
  deadline: number,
  what = "后续补发",
): Promise<void> => {
  const remaining = deadline - monoNow();
  if (remaining < finalizeMinSendMs) throw new FinalizeBudgetExhaustedError(what);
  const call =
    remaining < LARK_DEFAULT_TIMEOUT_MS
      ? sendTextMessageImpl(openId, text, { timeoutMs: Math.max(1, Math.floor(remaining)) })
      : sendTextMessageImpl(openId, text);
  await raceDeadline(call, deadline, what);
};

/** 文字补发单块遇到限流时，重发前等多久（只重一次） */
const FALLBACK_RETRY_DELAY_MS = 1_000;
let fallbackRetryDelayMs = FALLBACK_RETRY_DELAY_MS;

/** 单测调整补发重试的等待（0 = 不等）；传 null 复原 */
export const __setFallbackRetryDelayForTest = (ms: number | null): void => {
  fallbackRetryDelayMs = ms ?? FALLBACK_RETRY_DELAY_MS;
};

/**
 * 补发单块：**只对限流（rate_limit）失败**等一会儿再发一次，其余原样抛。
 *
 * 为什么不是 transient：文本消息是「新增一条」、不幂等（卡片 PUT 才是整包覆盖、重放无害）。
 * 限流是飞书明确拒收——这条消息一定没发出去，重发安全；而 transient（5xx / 断网 / 连接重置）
 * 常见于「请求其实已被飞书受理、只是回包丢了」，重发会让用户收到重复的整段正文。
 * 这与「写操作不盲目重试」的原则一致：宁可补发中断、app 内留痕让用户去 Flowship 看，也不刷出重复文字。
 * 同理不重试 lark-cli 超时（分不清「没发出」和「回包丢了」，且会把黑洞拖得更长），
 * 也不重试业务拒绝（auth / gone / 内容超限——重发多少次都一样）。
 *
 * 重发前等待与重发本身都受总预算约束（见 sendTextBudgeted / finalizeTurn）。
 */
const sendFallbackChunk = async (
  openId: string,
  text: string,
  deadline: number,
): Promise<void> => {
  try {
    await sendTextBudgeted(openId, text, deadline);
  } catch (err) {
    if (classifyLarkFailure(err) !== "rate_limit") throw err;
    console.warn(
      `[feishu-bridge/outbound] 终稿文字补发被限流（明确未发出），${fallbackRetryDelayMs}ms 后重发一次：`,
      err instanceof Error ? err.message : err,
    );
    if (deadline - monoNow() - fallbackRetryDelayMs < finalizeMinSendMs) {
      throw new FinalizeBudgetExhaustedError("后续补发");
    }
    if (fallbackRetryDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, fallbackRetryDelayMs));
    }
    await sendTextBudgeted(openId, text, deadline);
  }
};

/**
 * 文字补发的结果：full = 全文都发出去了；truncated = 发了封顶的前 N 块、尾部按设计没发；
 * partial = 中途失败只发出一部分；none = 想发但一块都没发出去；empty = 本轮没有可补发的正文（不算失败）
 */
type FallbackOutcome = {
  status: "full" | "truncated" | "partial" | "none" | "empty";
  sent: number;
  total: number;
  error?: unknown;
};

/**
 * 终稿没落到飞书卡片（finalizeOk=false：重试用完仍失败 / 卡没了 / 没权限 / 内容超限收紧也塞不下）时，
 * 把本轮正文分块作为普通文本消息补发——否则用户在飞书里只剩一张停在中间态的卡片 + 一句「请回 Flowship 查看」，
 * 正文完全丢在 app 里。
 *
 * - 保序、逐块串行发；单块遇限流 / 瞬时失败重发一次（见 sendFallbackChunk），仍失败就停——
 *   后面的块发出去也是缺了中间的，反而误导；
 * - **绝不抛**：补发是兜底，不能影响 finalize 主流程（坑 #10）；失败原因随结果返回，由调用方写 app info；
 * - 块数封顶（FALLBACK_TEXT_MAX_CHUNKS），超出部分以一句话收尾，指向 Flowship；
 * - 正文里 finalize 前换上的 `![alt](img_key)` 图片在纯文本里没法渲染，折成「[图片]」。
 */
const sendUnsyncedAnswerAsText = async (
  taskId: string,
  answerText: string,
  /** finalizeTurn 总预算的截止时刻（ms）；每块发送前核对，用尽就停（见 FINALIZE_TOTAL_BUDGET_MS） */
  deadline: number,
): Promise<FallbackOutcome> => {
  const body = answerText
    .replace(/!\[([^\]]*)\]\((img[_-][^)]*)\)/gi, (_m, alt: string) =>
      alt.trim() ? `[图片：${alt.trim()}]` : "[图片]",
    )
    .trim();
  if (!body) return { status: "empty", sent: 0, total: 0 };
  let sent = 0;
  let total = 0;
  try {
    const info = await raceDeadline(getBotAppInfoImpl(), deadline, "后续补发");
    const all = splitTextForFallback(body);
    const chunks = all.slice(0, FALLBACK_TEXT_MAX_CHUNKS);
    const omitted = all.length > chunks.length;
    total = chunks.length;
    for (let i = 0; i < total; i += 1) {
      const head =
        i === 0
          ? `⚠️ 飞书卡片没能同步，以下是完整回复（文字版${total > 1 ? `，共 ${total} 段` : ""}）：\n\n`
          : `（${i + 1}/${total}）\n`;
      const tail =
        omitted && i === total - 1
          ? "\n\n…（后续内容过长，未在飞书发送，完整回复请回 Flowship 查看）"
          : "";
      await sendFallbackChunk(info.ownerOpenId, `${head}${chunks[i]}${tail}`, deadline);
      sent += 1;
    }
    return { status: omitted ? "truncated" : "full", sent, total };
  } catch (err) {
    console.warn(
      `[feishu-bridge/outbound] 终稿文字补发失败 task=${taskId}:`,
      err instanceof Error ? err.message : err,
    );
    return { status: sent > 0 ? "partial" : "none", sent, total, error: err };
  }
};

/**
 * 流式卡 finalize 后追发短文本，让用户切走飞书后仍能收到完成推送。
 * 非流式不追（finalize 本就是第一次发卡、通知已在完成时）——除非卡片没发出去（unsynced）：
 * 那时用户在飞书里什么都收不到，必须追发；stopped 不追（用户自己停的）。
 * 发送失败只 warn，绝不打断 finalize 链（坑 #10）。
 *
 * unsynced = 终稿没落到飞书卡片 / 卡片同步还在持续失败：追发文案必须明说，不能再报「✅ 已完成」
 * ——用户看到的卡片可能是半截内容，却收到一条「已完成」，会当真。
 */
const maybeSendCompletionPing = async (
  taskId: string,
  turn: TurnState,
  opts: { ok: boolean; outcome?: "stopped" },
  unsynced = false,
  /** 文字补发已把完整回复发出去了（FallbackOutcome.status === "full"）：收尾文案要如实说，别还让用户「回 Flowship 查看」 */
  fallbackDelivered = false,
  /** finalizeTurn 总预算截止时刻；不传 = 不设限（仅测试直调时） */
  deadline = Number.POSITIVE_INFINITY,
): Promise<void> => {
  // turn.streaming 在 ensureCardStarted 时定稿；undefined = 未建卡（本路径不会进来）
  if (turn.streaming !== true && !unsynced) return;
  if (opts.outcome === "stopped") return;
  // 每轮都追发（2026-07-21 用户拍板去掉原 30s 耗时门槛——卡片更新不推通知、追发是唯一推送）
  const elapsedMs = Date.now() - turn.turnStartedAt;

  let text: string;
  if (!opts.ok) {
    text = unsynced
      ? "❌ 处理失败，飞书卡片没能同步（重试按钮可能不可用），请回 Flowship 查看"
      : "❌ 处理失败，可在卡片重试";
  } else if (getPendingAsk(taskId)) {
    text = unsynced
      ? "🙋 有问题等你回答，但飞书卡片没能同步（选项按钮可能不可用），请回 Flowship 查看"
      : "🙋 有问题等你回答";
  } else if (unsynced && fallbackDelivered) {
    text = `⚠️ 飞书卡片没能同步，完整回复已用文字版发在上面（${formatDuration(elapsedMs)}）`;
  } else if (unsynced) {
    text = `⚠️ 回复没能同步到飞书卡片，请回 Flowship 查看（${formatDuration(elapsedMs)}）`;
  } else {
    // 耗时格式与 card-stream footer 同款（分秒、始终带秒）
    text = `✅ 已完成（${formatDuration(elapsedMs)}）`;
  }

  try {
    const info = await raceDeadline(getBotAppInfoImpl(), deadline, "完成追发");
    await sendTextBudgeted(info.ownerOpenId, text, deadline, "完成追发");
  } catch (err) {
    console.warn(
      `[feishu-bridge/outbound] 完成追发失败 task=${taskId}:`,
      err instanceof Error ? err.message : err,
    );
  }
};

const finalizeTurn = async (
  taskId: string,
  turn: TurnState,
  opts: { ok: boolean; error?: string; outcome?: "stopped" },
): Promise<void> => {
  if (turn.finalized) return;
  turn.finalized = true;
  // 总预算截止时刻（含等 start / 换图 / 卡片终稿）：后面的文字补发与完成追发都按它收口
  const budgetDeadline = monoNow() + finalizeBudgetMs;

  // 若从未有 assistant 活动（没建卡）→ 直接清状态
  if (!turn.startPromise && !turn.started) {
    clearTurn(taskId);
    return;
  }

  try {
    if (turn.startPromise) await turn.startPromise;
    const card = turn.card;
    if (!card || !turn.started) {
      clearTurn(taskId);
      return;
    }

    // Hermes timeline.complete()：终态强制开放思考 → completed（answerStarted=true）
    // 并在 finalize 前再推一次——兜底 pendingOps 竞态 / 漏推，保证思考区不空
    if (turn.processParts.length > 0) {
      card.pushProcess(renderProcess(turn.processParts, true));
    }

    // 决策 #12 简化：流式期间本地图路径原样；finalize 前一次性换 image_key 再全量 PUT
    if (turn.answerText) {
      // Mermaid 围栏先渲成图（主进程隐藏窗口出 PNG → 上传 → 「图 + 原围栏」）；出不了图的块原样保留成代码块、永不抛。
      // 必须在本地图片替换之前：产出的 `![Mermaid 图](image_key)` 走下面同一条路径时会被当成已上传的 key 放过
      const withDiagrams = await renderMermaidForFeishu(turn.answerText, {
        taskId,
        upload: uploadImageImpl,
        remainingBudgetMs: budgetDeadline - monoNow(),
      });
      const replaced = await replaceLocalImagesInMarkdown(
        withDiagrams,
        uploadImageImpl,
        taskId,
        { deadline: budgetDeadline },
      );
      turn.answerText = replaced;
      card.pushAnswer(replaced);
    }

    // 失败重试按钮必须在 finalize 前追加（card-stream：finalized 后 append 会 no-op）
    if (!opts.ok) {
      await card.appendRetryButton(turn.lastUserMessage || "");
    }

    await card.finalize({
      ok: opts.ok,
      durationMs: Date.now() - turn.turnStartedAt,
      model: turn.modelId,
      error: opts.error,
      outcome: opts.outcome,
    });

    // 终稿到没到飞书卡片，以 getHealth 为准：只有 finalizeOk === true 才算同步完整。
    // false = 终稿没落成（含 start 就失败、这一轮飞书里根本没有卡）；undefined = 句柄没给出任何成功信号；
    // fatalActive = 此刻仍处于未恢复的致命故障。凡「没有明确成功信号」一律按没同步报，不报喜。
    // 旧判据 getFailCount() >= 3 是整轮累计值——长轮里零星抖动 3 次就误报、而终稿其实早已到位；
    // 反过来 finalize 自己失败时累计数可能只有 0~2，又一声不吭
    const health = card.getHealth();
    const unsynced = health.finalizeOk !== true || health.fatalActive;

    // review P1#4 / 坑 #10：卡片没同步完整内容要在 app 内可见（每轮最多一条终态 info）。
    // 先写 info、再追发：追发走同一条 lark 单飞队列，黑洞时可能排队等满 30s 超时——app 内提示不能被它拖慢
    if (unsynced) {
      try {
        // 失败类别明确的（卡片没了 / 没权限 / 内容超限）补一句原因与后果，不只丢一个飞书错误码
        const hint = cardFailureHint(classifyLarkFailure(health.lastError), health.lastError);
        // 系统 info：写+publish 同链（对齐 chat-reply 清队通知写法）
        await writeEventAndPublish(taskId, {
          kind: "info",
          text: `飞书卡片没能同步完整回复（${describeCardFailure(health.lastError)}${hint ? `；${hint}` : ""}），请在 Flowship 查看本轮回复`,
        });
      } catch (logErr) {
        console.warn(
          `[feishu-bridge/outbound] 写失败可见 info 失败 task=${taskId}:`,
          logErr instanceof Error ? logErr.message : logErr,
        );
      }
    } else if (health.truncated) {
      // 终稿落到了卡片、但是为了塞进飞书的大小上限被截断过：飞书里是截断版，要明说完整回复在哪
      try {
        await writeEventAndPublish(taskId, {
          kind: "info",
          text: "飞书卡片放不下完整回复（超过飞书卡片的大小上限），卡片里是截断版；完整回复请在 Flowship 查看",
        });
      } catch (logErr) {
        console.warn(
          `[feishu-bridge/outbound] 写截断提示 info 失败 task=${taskId}:`,
          logErr instanceof Error ? logErr.message : logErr,
        );
      }
    }

    // 终稿明确没落到卡片（finalizeOk === false，card-stream 已对限流 / 超时退避重试过仍失败）：
    // 卡片停在最后一次打字机推送，正文只存在 app 里。把正文分块以普通文本补发（保序、不抛），
    // 再发下面那句收尾提示——提示放最后，用户收到的最后一条推送仍是「没同步」的说明。
    // 只补成功收尾的轮次：失败轮的 answerText 是半截、stop 是用户自己停的；
    // finalizeOk 为 undefined / 仅致命态未恢复的「结果未知」不补，免得卡片其实已到位时重复刷屏
    let fallbackDelivered = false;
    if (health.finalizeOk === false && opts.ok && opts.outcome !== "stopped") {
      const fb = await sendUnsyncedAnswerAsText(taskId, turn.answerText, budgetDeadline);
      fallbackDelivered = fb.status === "full";
      // 补发没发全（一块都没发出去 / 中途失败）：飞书里用户什么都没收到或只收到半截，app 内要留痕说明原因
      //（和上面「卡片没同步」的 info 是两件事：那条说卡片，这条说文字版兜底也没成）
      if (fb.status === "none" || fb.status === "partial") {
        try {
          const reason = describeCardFailure(fb.error);
          await writeEventAndPublish(taskId, {
            kind: "info",
            text:
              fb.status === "partial"
                ? `飞书文字版补发中途失败（${reason}），只发出了前 ${fb.sent}/${fb.total} 段，完整回复请在 Flowship 查看`
                : `飞书文字版补发也失败了（${reason}），本轮回复没能送到飞书，请在 Flowship 查看`,
          });
        } catch (logErr) {
          console.warn(
            `[feishu-bridge/outbound] 写补发失败 info 失败 task=${taskId}:`,
            logErr instanceof Error ? logErr.message : logErr,
          );
        }
      }
    }

    // 流式长轮完成后追发短文本推送（unsynced 时文案明说没同步，不报「已完成」；
    // 文字补发已发全时如实说「完整回复已用文字版发出」）
    await maybeSendCompletionPing(taskId, turn, opts, unsynced, fallbackDelivered, budgetDeadline);
  } catch (err) {
    console.warn(
      `[feishu-bridge/outbound] finalize 失败 task=${taskId}:`,
      err instanceof Error ? err.message : err,
    );
  } finally {
    clearTurn(taskId);
  }
};

const isAssistantActivityEvent = (ev: TaskStreamEvent): boolean => {
  if (ev.kind === "assistant_delta") return true;
  if (ev.kind !== "event") return false;
  const k = ev.event.kind;
  return (
    k === "thinking" ||
    k === "tool_call" ||
    k === "tool_result" ||
    k === "ask_user_request" ||
    k === "assistant_message"
  );
};

/**
 * 处理单条流事件（对外可测）。
 * 整段 try/catch——任何异常不得影响 chat-runner 主流程。
 */
export const handleFeishuOutboundEvent = async (
  taskId: string,
  ev: TaskStreamEvent,
): Promise<void> => {
  try {
    const enabled = await isBridgeEnabledCached();
    if (!enabled) return;

    // 仅提示类的 error 帧（存储降级 toast 等，advisory:true）不代表本轮 run 失败：别当失败去收尾卡片——
    // finalizeTurn(ok:false) 会终结进行中的回复卡片、挂「重试」按钮，而 run 其实还在继续
    if (ev.kind === "error" && ev.advisory) return;

    // task / done 事件自带 Task——零成本刷新 mode/title 缓存（标题派生后卡片跟着新）
    if ((ev.kind === "task" || ev.kind === "done") && ev.task) {
      setModeCache(taskId, taskInfoFromTask(ev.task));
    }

    const info = await resolveTaskInfo(taskId);
    if (!info?.isChat || info.memoryPrivate) return;

    // —— user_reply：开新轮 / 累积 echo ——
    if (ev.kind === "event" && ev.event.kind === "user_reply") {
      await handleUserReply(taskId, ev.event, info);
      return;
    }

    const g = getOutboundGlobal();
    let turn = g.turns.get(taskId);

    // 无 turn（漏了 user_reply、或开关中途打开）→ 首个 assistant 活动时补建空 echo 轮
    if (!turn && isAssistantActivityEvent(ev)) {
      turn = getOrCreateTurn(taskId, info);
      turn.turnStartedAt = Date.now();
    }
    if (!turn || turn.finalized) return;

    // 刷新标题/模型（缓存可能过期）
    turn.title = info.title;
    if (info.modelId) turn.modelId = info.modelId;

    if (ev.kind === "assistant_delta") {
      handleAssistantDelta(taskId, ev.text, turn);
      return;
    }

    if (ev.kind === "done") {
      // R1-4：cancelled 出口 runStatus=idle，自然 finished=awaiting_user（chat-runner 已核实）。
      // ok=true 且非 awaiting_user → 用户 stop / 异常收尾，飞书示「已停止」而非绿「已完成」。
      const stopped =
        ev.ok &&
        !!ev.task?.runStatus &&
        ev.task.runStatus !== "awaiting_user";
      await finalizeTurn(taskId, turn, {
        ok: ev.ok,
        // 失败时用本轮最近落盘的 error 事件文案（handleChatRunFailure 先写事件再发 done）
        error: ev.ok ? undefined : turn.lastError || "出错",
        outcome: stopped ? "stopped" : undefined,
      });
      return;
    }

    if (ev.kind === "error") {
      // SSE 顶层 error 总在 done(ok=false) 之后发（handleChatRunFailure 顺序）——
      // done 已 finalize 清 turn、这里通常摸不到；兜底路径：还有 turn 就按失败收尾
      await finalizeTurn(taskId, turn, {
        ok: false,
        error: ev.message || turn.lastError || "出错",
      });
      return;
    }

    if (ev.kind !== "event") return;
    const event = ev.event;

    switch (event.kind) {
      case "thinking":
        handleThinking(taskId, event, turn);
        break;
      case "tool_call":
        handleToolCall(taskId, event, turn);
        break;
      case "tool_result":
        handleToolResult(taskId, event, turn);
        break;
      case "ask_user_request":
        handleAskUser(taskId, event, turn);
        break;
      case "error":
        // 落盘 error 事件不立即 finalize（tool 失败也发 error 但 run 未终止）；
        // 记文案、等 done(ok=false) 时作 finalize 错误行
        turn.lastError = event.text || turn.lastError;
        break;
      case "assistant_message":
        // 完整落盘消息：若 delta 已累积则忽略；否则用全文补一次（flush 无 delta 的边界）
        if (!turn.answerText && event.text) {
          turn.answerText = event.text;
          withCard(taskId, turn, (card) => {
            card.pushAnswer(event.text);
          });
          // Hermes record_answer_started：正文出现 → 开放思考收敛 completed
          if (turn.processParts.at(-1)?.kind === "thinking") {
            pushProcessUpdate(taskId, turn);
          }
        }
        break;
      default:
        break;
    }
  } catch (err) {
    console.warn(
      `[feishu-bridge/outbound] 处理事件失败 task=${taskId}:`,
      err instanceof Error ? err.message : err,
    );
  }
};

/**
 * per-task 串行入链：publish 是同步 fanout、但 handle 内部有 await——
 * 不入链的话同 task 的事件会 microtask 交错（done 越过还没排上的 delta）。
 * chains entry 不主动清（value 是已 settle 的 Promise、量级 = 任务数，可接受）。
 */
const enqueueOutboundEvent = (taskId: string, ev: TaskStreamEvent): void => {
  const g = getOutboundGlobal();
  const prev = g.chains.get(taskId) ?? Promise.resolve();
  const next = prev
    .then(() => handleFeishuOutboundEvent(taskId, ev))
    .finally(() => {
      if (g.chains.get(taskId) === next) g.chains.delete(taskId);
    });
  g.chains.set(taskId, next);
};

/**
 * 幂等注册全局 tap（instrumentation / 模块加载调用）。
 * 挂 globalThis——dev 热重载不重复订阅。
 */
export const ensureFeishuOutboundRegistered = (): void => {
  const g = getOutboundGlobal();
  if (g.registered) return;
  g.registered = true;
  g.unsub = subscribeAllTaskStreams((taskId, ev) => {
    enqueueOutboundEvent(taskId, ev);
  });
  console.log("[feishu-bridge/outbound] 已注册全局 tap");
};
