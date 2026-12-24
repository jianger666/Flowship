/**
 * SDKMessage → task 事件流翻译器（V0.9.x 从 task-runner.ts 拆出；
 * Phase 1 起 chat-runner 也复用本模块，消灭私有 handleSdkMessage 重复债）
 *
 * 职责：把 SDK run.stream() 吐的每条消息翻译成 events.jsonl 事件 + SSE publish：
 *   - thinking / tool_call / tool_result / assistant（流式缓冲）/ status
 *   - compaction_start/end（自定义 pi 合成消息 → info 过程行；不 flush 正文）
 *   - auto_retry_start（自定义 pi 合成消息 → flush 半截正文成独立一条 + info 说明行，重新生成的全文是新的一条）
 *   - artifact 写入检测（write/edit 命中 actions/ 路径 → 「在写 artifact」+ 落盘后刷 artifactUpdatedAt）
 *   - submit_work 特判（状态由 awaitingNotifier 管、这里只记 error）
 *
 * 依赖方向（保证无环）：只依赖 task-stream + task-fs + tool-result-persist、不 import task-runner / chat-runner。
 */

import type { SDKMessage } from "@cursor/sdk";

import { autoRetryEventMeta, autoRetryEventText } from "@/lib/auto-retry-display";
import { LOOP_WAIT_TOOL_NAME, WAIT_TOOL_NAME, loopWaitCommandOf } from "@/lib/wait-display";
import {
  compactionEventMeta,
  compactionEventText,
} from "@/lib/compaction-display";
import {
  CURSOR_CUSTOM_TOOLS_SERVER,
  extractSubagentCallArgs,
  isCursorBrowserCall,
  toBrowserDisplayCall,
  toSubagentDisplayCall,
  toWaitDisplayCall,
  type SubagentDisplayLookup,
} from "@/lib/cursor-subagent-display";
import { appendThinkingText } from "@/lib/thinking-live";

import { redactBrowserToolCallMessage } from "./browser/redact-args";
import { appendEvent, getTask, patchActionIfOwner } from "./task-fs";
import { newEventId } from "./task-fs-core";
import { redactSecretsInText } from "./event-secret-redact";
import { failpoint } from "./failpoints";
import {
  publish,
  publishIfCurrent,
  stringifyMeta,
  truncate,
  writeOwnedEventAndPublish,
} from "./task-stream";
import { noteSubagentToolCall } from "./subagent-transcript";
import { trackBackgroundShell } from "./shell-background-tracker";
import { discardLiveShellOutput } from "./shell-output-bridge";
import { getDeliveredMemoryTurnIdForTask } from "./memory/service";
import { buildToolResultMeta, isSearchMemoryToolName } from "./tool-result-persist";

/**
 * 交卷成功后的固定收尾文案（AI 播报形态、内容平台统一固定）。
 * 不出现「交卷 / submit_work」等内部术语——用户只需要知道「产出已更新、等审阅」。
 * 结论须在交卷前说完；交卷后正文照常上屏（Cursor 宿主空完成会塞续跑），
 * 回合自然结束时由平台在答案之后补发这一句横幅。
 */
export const SUBMIT_COMPLETED_TEXT = "已完成，产出已更新，请审阅。";

/** 把攒着的 thinking token 落成一条事件。tool / 正文 / run 结束前都要先冲掉。 */
export const flushThinkingBuffer = async (
  taskId: string,
  ctx: AssistantBufferCtx,
  lease: () => boolean,
  origin?: string,
): Promise<void> => {
  // 这段思考结束：没发出去的实时帧尾巴直接丢（紧跟着落盘的 thinking 事件带完整文本）。
  // 放在最前、不受下面 `!text` 早退影响——run 结束路径也经过这里，保证不留残余定时器。
  // 旁路答疑（origin）run 不丢：节流状态 / 快照是按 taskId 共享的、属于属主主链，
  // 旁路从不发实时帧（见 thinking 分支），它收尾时清一下只会误伤主链正在进行的思考
  if (!origin) discardPendingThinkingDeltas(taskId);
  const text = ctx.thinkingBuffer ?? "";
  const durationMs = ctx.thinkingDurationMs;
  // 预定的事件 id 跟 buffer 一起取走并清零：本段到此为止，下一段重新预定。
  // 放在 `!text` 早退和 lease 检查之前——空段 / 失主都不能把 id 漏给下一段
  const eventId = ctx.thinkingEventId;
  ctx.thinkingBuffer = "";
  ctx.thinkingDurationMs = undefined;
  ctx.thinkingEventId = undefined;
  if (!text) return;
  // 确有 thinking 要落盘才冲已缓冲的正文 delta——保住 SSE 帧时序；
  // （不能无条件冲：case "assistant" 开头也调本函数、逐 chunk 冲会废掉合帧）
  flushPendingAssistantDeltas(taskId);
  if (!lease()) return;
  const meta = {
    ...(durationMs ? { durationMs } : {}),
    ...(ctx.askSeen ? { muted: true } : {}),
  };
  const ev = {
    kind: "thinking" as const,
    text,
    // 复用实时帧里已经告诉前端的 id：前端「进行中的思考行」与这条落盘事件是同一个 React 节点。
    // 没发过实时帧的（旁路答疑 / 已提问消音）没有预定 id，由 appendEvent 现生成
    ...(eventId ? { id: eventId } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
  if (ctx.askSeen) {
    await appendEvent(taskId, ev, lease);
    return;
  }
  await writeOwnedEventAndPublish(taskId, lease, ev, origin);
};

// assistant 文本的流式缓冲：delta 先 publish 给 UI 打字机、攒到下个非 assistant 消息时 flush 落盘
export interface AssistantBufferCtx {
  buffer: string;
  flush: () => Promise<void>;
  /**
   * 本段正文落盘后那条 assistant_message 事件的预定 id：段内第一个 chunk 时定下、之后每个 delta 帧都带、
   * 落盘时原样复用（见 flushAssistantSegment）。与 thinkingEventId 同套路，同样放在每路 run 自己的 ctx 里：
   * 旁路答疑（origin）run 不预定（它的 delta 不进属主的实时气泡 / 快照），由 appendEvent 现生成。
   * 用途：watch-task 新订阅者 bootstrap 时据此判断「快照里这段正文是否已经在 tail 里落盘」。
   */
  assistantEventId?: string;
  /** 思考 delta 攒在这儿，一段思考只落一条 thinking 事件（pi 的 thinking_delta 是 token 级） */
  thinkingBuffer?: string;
  /** 本段思考累加的 durationMs（最后一条 SDK thinking 常带） */
  thinkingDurationMs?: number;
  /**
   * 本段思考落盘后那条 thinking 事件的 id，第一个实时帧发出时预先定好、落盘时复用
   * （见 flushThinkingBuffer）。放在 ctx 而不是按 taskId 的节流状态里：ctx 是每路 run 自己的，
   * 旁路答疑的 flush 取不到主链的 id，不会出现两条事件同 id。
   */
  thinkingEventId?: string;
  /**
   * 父会话当前模型（Cursor 路径、挂了 `subagent` 才有）。子代理卡片的 model / effort 徽标用它把
   * 模型随手写的 `inherit` 换成实际生效的模型 / 思考档——tool_call 的 args 只在 running 时落盘一次，
   * 只能在这里（写事件之前）改，事后补不了。
   */
  subagentParentModel?: {
    id: string;
    params?: Array<{ id: string; value: string }>;
  };
  /**
   * 同源的同步查表函数（该模型的默认 effort、resume 子代理当初用的模型）：显式指定了别的模型但没写 effort、
   * 或 resume 接着之前的子代理时，徽标靠它补上实际生效的值。没有 = 这两种卡片保持原始入参、不补。
   */
  subagentDisplayLookup?: SubagentDisplayLookup;
  sdkErrorMessage?: string;
  /** 本回合已交卷成功：之后模型输出（答案）照常广播、固定收尾延到 run 结束 */
  submitSeen?: boolean;
  /** 固定收尾是否已补发（防重复） */
  fixedSent?: boolean;
  /** 本回合已提问成功（ask_user 返回 [ASK_SUBMITTED]）：等 curl 吐出答案前，调查类输出和那条 wait curl 都消音 */
  askSeen?: boolean;
  /** 本轮是否写/改过 artifact（actions/*.md）——交卷时判定「产出是否真的更新」（事实信号、无语义判断） */
  artifactWritten?: boolean;

  /**
   * 本 run 收到的 usage（= SDK 的 turn-ended）条数。一次 agent.send 只该有一条；>1 说明 SDK 在同一条流上
   * 又跑了一轮（连接重试 / 续接，内容是重新生成的，不是原文重复）。
   * **只计数，不改变任何消息的处理**——观测用（turn-wrapup.jsonl）。
   *
   * ⚠️ 不要在 usage 之后丢 thinking / 回复：被丢的文字既不上屏也不落盘，事后无法核对有没有误杀
   * （v1.9.29 做过、2026-10-12 按用户决定整套撤掉，见 docs/HANDOFF.md）。
   * ⚠️ 也不要因此 run.cancel()：turn-ended 到达时本轮**还没写进 checkpoint**
   * （要等 SDK 把 checkpoint 存完发 FINISHED，正常 ~0.3s），此时 cancel 会让这一轮从 AI 记忆里消失
   * （2026-10 探针实测：cancel 后同实例 / resume 后追问都「没看到你让我记住的内容」）。
   */
  turnEndedCount?: number;
  /** 首条 usage 到达时刻（ms epoch），用来量「回合结束 → SDK 真正收尾」的延迟 */
  turnEndedAt?: number;
}

/** curl stdout 里出现答案 → 同一轮继续，不再消音、不 cancel */
export const maybeClearAskSeenAfterWaitReply = (
  ctx: AssistantBufferCtx,
  msg: { status?: string; result?: unknown },
): void => {
  if (!ctx.askSeen || msg.status !== "completed") return;
  const resStr =
    typeof msg.result === "string"
      ? msg.result
      : stringifyMeta(msg.result ?? {});
  if (!resStr.includes("[ASK_USER_REPLY]")) return;
  ctx.askSeen = false;
};

/**
 * 补发固定收尾（交卷成功才补、一次）。
 * 只在 run 自然结束时调用（task-runner / chat-runner 的兜底）——交卷后的答案
 * 已照常广播完、横幅跟在答案之后、once 守卫保证只发一次。
 * 两条都走 info（轻量提示、不占 AI 气泡）：「已完成，产出已更新，请审阅。」（写了产出）
 * 或「已回复」（纯答疑、没动产出）。
 */
export const maybeEmitSubmitFixedText = async (
  ctx: AssistantBufferCtx,
  write: (ev: { kind: "assistant_message" | "info"; text: string }) => Promise<unknown>,
): Promise<boolean> => {
  if (!ctx.submitSeen || ctx.fixedSent) return false;
  ctx.fixedSent = true;
  if (ctx.artifactWritten) {
    await write({ kind: "info", text: SUBMIT_COMPLETED_TEXT });
  } else {
    await write({ kind: "info", text: "已回复" });
  }
  return true;
};

// ----------------- tool_call running 去重（同 callId 只落一条） -----------------
// SDK 对长 args 工具（task / edit）会流式补全 args、对同一 call_id 发多次 status=running；
// 若不挡、events.jsonl 双写 → UI 渲染成对工具块（线上「子代理成对出现」根因）。
const TOOL_CALL_RUNNING_SEEN_KEY = "__flowshipToolCallRunningSeenV1__";
/** 长跑进程防无界；超限 FIFO 淘汰最旧 callId */
const TOOL_CALL_RUNNING_SEEN_MAX = 2000;

type ToolCallRunningSeen = {
  set: Set<string>;
  /** FIFO 插入序，与 set 同步 */
  order: string[];
};

const getToolCallRunningSeen = (): ToolCallRunningSeen => {
  const g = globalThis as unknown as Record<
    string,
    ToolCallRunningSeen | undefined
  >;
  if (!g[TOOL_CALL_RUNNING_SEEN_KEY]) {
    g[TOOL_CALL_RUNNING_SEEN_KEY] = { set: new Set(), order: [] };
  }
  return g[TOOL_CALL_RUNNING_SEEN_KEY]!;
};

/**
 * 去重 key 带 taskId：callId 由模型 / 提供方生成，自定义 provider（OpenAI 兼容网关、本地模型）常见
 * `call_0` / `tool_1` 这类短序号 id，不同任务之间天然会撞；全局只按 callId 去重会把别的任务
 * 的 running 事件吞掉（那张工具卡永远没有「开始」帧）。\0 作分隔符，callId 里不会出现。
 */
const toolCallRunningSeenKey = (taskId: string, callId: string): string =>
  `${taskId}\0${callId}`;

/**
 * 标记 callId 已写过 running；返回 false = 本条应跳过写盘。
 * completed / error 不走此门。
 * ⚠️ 先标记后写盘：写盘没成功（落盘抛错 / 返回 null / 写前失主）必须调
 * {@link unmarkToolCallRunningSeen} 回滚，否则同 callId 之后的重发（重连续流、SDK 补 args 的第二次
 * running）会被误当成「已写过」吞掉——这张工具卡就永远没有开始帧（用 {@link commitToolCallRunning} 一并处理）。
 */
const tryMarkToolCallRunningSeen = (taskId: string, callId: string): boolean => {
  if (!callId) return true;
  const key = toolCallRunningSeenKey(taskId, callId);
  const state = getToolCallRunningSeen();
  if (state.set.has(key)) return false;
  state.set.add(key);
  state.order.push(key);
  while (state.order.length > TOOL_CALL_RUNNING_SEEN_MAX) {
    const oldest = state.order.shift();
    if (oldest) state.set.delete(oldest);
  }
  return true;
};

/** 回滚 {@link tryMarkToolCallRunningSeen} 的标记（写盘没成功时调；幂等） */
const unmarkToolCallRunningSeen = (taskId: string, callId: string): void => {
  if (!callId) return;
  const key = toolCallRunningSeenKey(taskId, callId);
  const state = getToolCallRunningSeen();
  if (!state.set.delete(key)) return;
  const idx = state.order.lastIndexOf(key);
  if (idx >= 0) state.order.splice(idx, 1);
};

/**
 * 写 running 事件并对「没写成」回滚去重标记：写前已失主（不写）/ write 返回 null（落盘失败被吞、失主拒写、
 * 任务目录已没了——appendEvent / writeOwnedEventAndPublish 的「没写成」都是 null）/ write 抛错，
 * 都视为「这个 callId 的 running 还没落过」。抛错照常往上抛（不吞）。
 */
const commitToolCallRunning = async (
  taskId: string,
  callId: string,
  stillCurrent: () => boolean,
  write: () => Promise<unknown>,
): Promise<void> => {
  let committed = false;
  try {
    if (stillCurrent()) committed = (await write()) !== null;
  } finally {
    if (!committed) unmarkToolCallRunningSeen(taskId, callId);
  }
};

/** 单测清空去重表（避免用例互相污染） */
export const __resetToolCallRunningSeenForTest = (): void => {
  const g = globalThis as unknown as Record<
    string,
    ToolCallRunningSeen | undefined
  >;
  g[TOOL_CALL_RUNNING_SEEN_KEY] = { set: new Set(), order: [] };
};

/** task 工具 args 默认上限放宽——短字段前置后仍要给 prompt 留展示空间 */
const TASK_TOOL_ARGS_TRUNCATE_MAX = 2000;

/**
 * updateTodos 主体是 todos 数组，没法短字段前置；默认 500 会截断条目 →
 * 前端 parseTodoToolArgs 解析不全。放宽到 4000 够常见清单。
 */
const TODO_TOOL_ARGS_TRUNCATE_MAX = 4000;

/**
 * shell / write / edit 的 args 上限（V4-01）。默认 500 对这三个工具太小：
 * 真实数据里 30% 的 shell 调用（heredoc 脚本、长 git commit -m、curl -d）超过 500，
 * 截断后整段 JSON parse 不了，界面与 events.jsonl 都找不到命令本体。
 * 与前端 tool-display 的 `SHELL_DETAIL_CLIP_MAX` 同值。
 * 代价：events.jsonl 估算增 ~3%（见汇报；单条上限 4000 字符、不影响 text 的 120 截断）。
 */
const BIG_ARGS_TOOL_TRUNCATE_MAX = 4000;

/**
 * `wait` 的入参截断上限。
 *
 * 为什么单独抬：`reason` 是模型自由写的（单行 120 字上限，但历史 / 异常调用可能更长），
 * 一旦它占满 500 字窗口，尾部的 `until_message` 就会被截掉 → 落盘的 args 成了非法 JSON
 * → `parseWaitToolArgs` 返回 null → `isKeepAliveWaitPending` 判 false
 * → task 页的「推进」按钮在保活挂着时又整块消失（评审 P3）。
 * 前置关键字段 + 抬上限两道保险（读取端另有截断容错）。
 */
const WAIT_TOOL_ARGS_TRUNCATE_MAX = 4000;

const ARGS_PATH_KEYS = ["path", "file_path", "target_file", "filePath"] as const;

/**
 * 这三个工具要「关键字段前置」：命令 / 路径是摘要行与展开区的主角，
 * 但 SDK 原始键序里它常排在长字段后面（真实数据 write 有 77% 是 content 在前、path 在后），
 * 长字段一占满截断窗口，关键字段就被永久截掉。
 */
const BIG_ARGS_KEY_FIELDS: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["shell", ["command", "cmd"]],
  ["write", ARGS_PATH_KEYS],
  ["edit", ARGS_PATH_KEYS],
]);

/** 把 keys 里存在的字段挪到最前（其余键相对顺序不变）；非对象 / 没有命中的键原样返回 */
const frontLoadArgKeys = (args: unknown, keys: readonly string[]): unknown => {
  if (args == null || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const raw = args as Record<string, unknown>;
  const head: Record<string, unknown> = {};
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(raw, k)) head[k] = raw[k];
  }
  if (Object.keys(head).length === 0) return args;
  // 展开后 head 里的键保持在前（同名键只改值、不改位置），其余键沿用原顺序
  return { ...head, ...raw };
};

/** updateTodos / update_todos（大小写不敏感） */
const isUpdateTodosToolName = (name: string): boolean => {
  const n = name.toLowerCase();
  return n === "updatetodos" || n === "update_todos";
};

/**
 * task 工具：短字段（description / model / effort / subagentType）前置再 stringify。
 * 原始键序常是 description→prompt→subagentType→model→effort，prompt 动辄 500+，
 * 默认 truncate(500) 会把尾部 model / effort 永久截掉 → 前端徽标永远拿不到。
 *
 * updateTodos：放大截断上限（见 TODO_TOOL_ARGS_TRUNCATE_MAX）。
 * shell / write / edit：关键字段（命令 / 路径）前置 + 上限 4000（见 BIG_ARGS_TOOL_TRUNCATE_MAX）。
 */
const stringifyToolCallArgs = (
  name: string,
  args: unknown,
): { argsStr: string; truncateMax: number } => {
  if (
    name === "task" &&
    args != null &&
    typeof args === "object" &&
    !Array.isArray(args)
  ) {
    const raw = args as Record<string, unknown>;
    const { description, model, effort, subagentType, prompt, ...rest } = raw;
    // JSON.stringify 按插入序；undefined 值的键自动跳过
    const reordered = {
      description,
      model,
      effort,
      subagentType,
      prompt,
      ...rest,
    };
    return {
      argsStr: stringifyMeta(reordered),
      truncateMax: TASK_TOOL_ARGS_TRUNCATE_MAX,
    };
  }
  // 待办清单：数组是主体，只能放大截断上限
  if (isUpdateTodosToolName(name)) {
    return {
      argsStr: stringifyMeta(args),
      truncateMax: TODO_TOOL_ARGS_TRUNCATE_MAX,
    };
  }
  // shell / write / edit：命令 / 路径前置 + 放大上限
  const keyFields = BIG_ARGS_KEY_FIELDS.get(name.toLowerCase());
  if (keyFields) {
    return {
      argsStr: stringifyMeta(frontLoadArgKeys(args, keyFields)),
      truncateMax: BIG_ARGS_TOOL_TRUNCATE_MAX,
    };
  }
  // wait：关键字段（until_message / seconds）前置 + 放大上限。
  // 这两个字段是「这条工具调用到底是什么」的唯一依据（保活判定 / 摘要时长），
  // 被长 reason 挤到截断窗口外面就等于没写。
  if (name.toLowerCase() === WAIT_TOOL_NAME) {
    return {
      argsStr: stringifyMeta(
        frontLoadArgKeys(args, ["until_message", "seconds", "reason"]),
      ),
      truncateMax: WAIT_TOOL_ARGS_TRUNCATE_MAX,
    };
  }
  return { argsStr: stringifyMeta(args), truncateMax: 500 };
};

/** 仅供测试：直接调入参 stringify（生产只在 handleSdkMessage 里用） */
export const __stringifyToolCallArgsForTest = stringifyToolCallArgs;

/**
 * 把「答完保持连接」的保活 curl 改写成扁平的伪工具 `loop_wait`。
 *
 * 载体是 **shell 前台 curl** 我们自己的 `/api/tasks/<id>/loop-wait` 长连接（Cursor 会掉断长挂的 customTool，
 * 见 lib/server/loop-wait.ts）。不改写的话事件流里就只是一条 shell：折叠行甩出一条带 token 的 curl 命令，
 * 用户既看不懂、也看不出「会话还挂着、可以直接说话」。改名 + 换成 `wait` 的保活入参之后，
 * 状态行说「会话保持中」、工具块画成保持连接行，`isKeepAliveWaitPending`（推进 / 切换放行）也靠它认。
 *
 * 只改展示 / 落盘用的副本：模型手里的工具真实入参不动（它还要靠那条命令地址重跑）。
 */
export const toLoopWaitDisplayCall = <
  M extends { type: string; name: string; args?: unknown },
>(
  msg: M,
): M => {
  if (msg.type !== "tool_call") return msg;
  if (!loopWaitCommandOf(msg.args)) return msg;
  return { ...msg, name: LOOP_WAIT_TOOL_NAME, args: { until_message: true } };
};

// 「写文件」类工具名白名单——只有这些工具命中 actions/ 路径才算「在写 artifact」。
// SDK 的 read（读）和 edit（写）都用 path 参数、无法靠 args 区分读写、只能靠工具名。
// 宁可漏标（某写工具不在表里 → 降级成「调用 X」、无害）、不可错标（read 标成「在写」= 误导）。
const WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "create",
  "create_file",
  "search_replace",
  "str_replace",
  "multi_edit",
  "MultiEdit",
  "apply_patch",
]);

// 交卷工具（展示名「Submit Work」是 MCP title 映射，模型应调 submit_work）
const SUBMIT_TOOL_NAMES = new Set(["submit_work", "Submit Work"]);

/** 落一条 tool_result（completed / error 共用）；失败只打日志、不挡主流程 */
const emitToolResult = async (
  taskId: string,
  msg: Extract<SDKMessage, { type: "tool_call" }>,
  /** await 后写前复查 */
  stillCurrent: () => boolean,
  /** 旁路 run 身份（属主主链 undefined）——见 handleSdkMessage 的 origin 参数 */
  origin?: string,
  /** 消音审计：事件照常落盘但带 muted 标记、UI 不渲染 */
  muted?: boolean,
  /** 展示改写前的 MCP 外壳身份（仅浏览器工具；见 handleSdkMessage 里的 browserStatusFrom）——判 status 用 */
  statusFrom?: { rawName: string; args?: unknown },
): Promise<void> => {
  try {
    const meta = await buildToolResultMeta({
      taskId,
      callId: msg.call_id,
      rawName: msg.name,
      args: msg.args,
      result: msg.result,
      msgStatus: msg.status,
      statusFrom,
    });
    // 代表性插桩——tool_result 构建 await 之后、写事件复查之前
    await failpoint("sdkmsg.beforeEventWrite");
    if (!stillCurrent()) return;
    const summary =
      meta.status === "error"
        ? `工具失败 ${meta.name}`
        : `工具完成 ${meta.name}`;
    const event = {
      kind: "tool_result" as const,
      text: summary,
      meta: muted ? { ...meta, muted: true } : meta,
    };
    if (muted) {
      // 消音审计：只落盘、不 SSE 广播——广播会让前端每来一条 muted chunk 重渲染整条
      // 事件流、贴底跟随反复触发（和用户上滚打架 = 高频抖动，实测回归）
      await appendEvent(taskId, event, stillCurrent);
    } else {
      await writeOwnedEventAndPublish(taskId, stillCurrent, event, origin);
      maybeTrackBackgroundShell(taskId, msg, meta, stillCurrent, origin);
    }
  } catch (err) {
    console.warn(
      `[sdk-message-handler] emitToolResult 失败 task=${taskId} call=${msg.call_id}`,
      err,
    );
  } finally {
    // 工具结果落地后（含落地失败 / 已失主）：这个 callId 的 shell 直播尾部立刻丢——最终输出已在 tool_result 事件里，
    // 新订阅者再拿到它只会让已完成的工具块「复活」直播缓冲。SDK 出错时可能只有这条 tool_call 终态消息、没有
    // tool-call-completed 更新（shell-output-bridge 靠后者清），所以这里补一道；幂等、同步、不抛
    discardLiveShellOutput(taskId, msg.call_id);
  }
};

/**
 * shell 成功返回后异步查一次：它是不是「超时 / 被要求后台跑、tool_call 已结束但进程还在跑」。
 * SDK 在这种情况下照样回 success + exit 0（公开结果里没有后台信号），事件流只能靠这里补一个标记，
 * 让 shell 块继续转圈而不是亮「已完成」。fire-and-forget、永不抛错；muted（提问等答案的 curl）不追踪。
 */
const maybeTrackBackgroundShell = (
  taskId: string,
  msg: Extract<SDKMessage, { type: "tool_call" }>,
  meta: { status: string; exitCode?: number; executionTime?: number },
  stillCurrent: () => boolean,
  origin?: string,
): void => {
  if (msg.name !== "shell" || meta.status !== "success") return;
  if (meta.exitCode !== undefined && meta.exitCode !== 0) return;
  const args = (msg.args ?? {}) as Record<string, unknown>;
  const command = typeof args.command === "string" ? args.command : "";
  if (!command) return;
  void trackBackgroundShell({
    taskId,
    callId: msg.call_id,
    command,
    startedAtMs: Date.now() - (meta.executionTime ?? 0),
    lease: stillCurrent,
    origin,
  });
};

// ----------------- assistant_delta 合帧（perf：SSE 帧率收敛） -----------------
// SDK 的 text chunk 粒度极细（每秒几十条），逐条 publish 会把 SSE 帧 / 前端
// setState / Streamdown 重解析全部拉满、长对话时体感「吐字卡」。这里按
// 「70ms 或 240B」合帧后再广播——打字机观感不变、帧数降一个量级。
// 顺序安全：handleSdkMessage 对所有非 assistant 消息入口先冲缓冲（单线程、无竞态），
// 保证 tool / thinking / assistant_message 等其余事件永远晚于已缓冲 delta 到达 UI；
// 各 ctx.flush()（assistant_message 落盘前）也先冲，防「尾巴 delta 晚到成幽灵字」。
const DELTA_FLUSH_INTERVAL_MS = 70;
const DELTA_FLUSH_BYTES = 240;

interface PendingDeltaEntry {
  text: string;
  timer: NodeJS.Timeout | null;
  /** 入队时的 lease 闭包——flush 时重估，失主丢弃（闭包本身按当前实例动态判定） */
  lease: () => boolean;
  origin?: string;
  /** 本段正文的预定落盘事件 id（仅属主主链有；随每帧带给前端 / 路由，并记入实时快照） */
  eventId?: string;
}

const DELTA_BUFFER_MAP_KEY = "__flowshipAssistantDeltaBuffers__";
const getDeltaBufferMap = (): Map<string, PendingDeltaEntry> => {
  const g = globalThis as unknown as Record<
    typeof DELTA_BUFFER_MAP_KEY,
    Map<string, PendingDeltaEntry> | undefined
  >;
  if (!g[DELTA_BUFFER_MAP_KEY]) g[DELTA_BUFFER_MAP_KEY] = new Map();
  return g[DELTA_BUFFER_MAP_KEY];
};

/** 冲指定 key：有内容且 lease 仍 current 才广播（失主静默丢弃） */
const flushDeltaKey = (map: Map<string, PendingDeltaEntry>, key: string): void => {
  const buf = map.get(key);
  if (!buf) return;
  if (buf.timer) {
    clearTimeout(buf.timer);
    buf.timer = null;
  }
  const text = buf.text;
  buf.text = "";
  map.delete(key);
  if (text.length === 0) return;
  if (!buf.lease()) return;
  const taskId = key.split("::")[0]!;
  const published = publishIfCurrent(taskId, buf.lease, {
    kind: "assistant_delta",
    text,
    ...(buf.origin ? { origin: buf.origin } : {}),
    ...(buf.eventId ? { eventId: buf.eventId } : {}),
  });
  // 没发出去（发帧这一刻 lease 才失主）的字不进快照——快照 = 订阅者「本该已经收到」的全部。
  // 旁路答疑（origin）的字不进：快照属于属主主链、旁路的回答走自己的落盘事件
  if (published && !buf.origin && buf.eventId) {
    recordLiveAssistant(taskId, buf.lease, buf.eventId, text);
  }
};

/** 冲掉某任务全部待发 delta（同步、幂等）；空 entry 顺手清掉 */
export const flushPendingAssistantDeltas = (taskId: string): void => {
  const map = getDeltaBufferMap();
  const prefix = `${taskId}::`;
  for (const key of [...map.keys()]) {
    if (key.startsWith(prefix)) flushDeltaKey(map, key);
  }
};

/** assistant_delta 入队合帧：攒够字节/时间再广播；lease 失主在 flush 时自然丢弃 */
const enqueueAssistantDelta = (
  taskId: string,
  stillCurrent: () => boolean,
  origin: string | undefined,
  text: string,
  eventId?: string,
): void => {
  const map = getDeltaBufferMap();
  const key = `${taskId}::${origin ?? ""}`;
  let buf = map.get(key);
  if (!buf) {
    buf = { text: "", timer: null, lease: stillCurrent, origin };
    map.set(key, buf);
  }
  buf.eventId = eventId;
  const needFlush = buf.text.length === 0 && buf.timer === null;
  buf.text += text;
  if (buf.text.length >= DELTA_FLUSH_BYTES) {
    flushDeltaKey(map, key);
    return;
  }
  // 首 chunk 起一个定时兜底：慢速滴流也能按时上屏
  if (needFlush) {
    buf.timer = setTimeout(() => flushDeltaKey(map, key), DELTA_FLUSH_INTERVAL_MS);
  }
};

// ----------------- 进行中正文的实时快照（assistant_snapshot） -----------------
// 为什么要有它（2026-10-22 用户反馈「对话在生成中、我切到别的窗口再切回来，看到的是它返回的中间部分，
// 要等它生成完才能看到全部」）：assistant_delta 是纯内存帧、从不回放；一段不带工具调用的长回复，
// 要等下一次 tool_call / thinking / 流结束才会 ctx.flush 成 assistant_message 事件，整段在磁盘上根本没有。
// 切走时 ChatView 卸载、前端的流式文本（React ref）随之消失，切回开的新 SSE 只能从「订阅之后的第一帧」
// 开始拼——于是只看到后半截。与 thinking_snapshot 同套路：服务端记住「已发出的进行中那一段」，
// 新订阅者 bootstrap 时补一帧 assistant_snapshot，前端据此把整段铺上、再接着往下长。
//
// 只记属主主链（origin 为空）。段结束（flushAssistantSegment）同步清；lease 失主在读取时顺手清。

interface LiveAssistant {
  /** 本段正文的预定落盘事件 id */
  eventId: string;
  /** 本段已**发出**（publish 成功）的原文：快照里还在 70ms 合帧窗口里的 pending 不算，发出时才进来（否则 bootstrap 之后的那一帧会把它重复一遍） */
  sent: string;
  /** 最近一次记账时的 lease 闭包——读取时重估，失主 = 这段已经死了 */
  lease: () => boolean;
}

/** 进行中那一段正文的快照（watch-task 新订阅者 bootstrap 补发，帧名 assistant_snapshot） */
export interface LiveAssistantSnapshot {
  /** 落盘后那条 assistant_message 的预定 id */
  eventId: string;
  /** 已发出的原文（整段，已脱敏） */
  text: string;
  /** 已发出的字符数（脱敏前口径，仅供校验） */
  total: number;
}

const LIVE_ASSISTANT_MAP_KEY = "__flowshipLiveAssistantSegments__";
const getLiveAssistantMap = (): Map<string, LiveAssistant> => {
  const g = globalThis as unknown as Record<
    typeof LIVE_ASSISTANT_MAP_KEY,
    Map<string, LiveAssistant> | undefined
  >;
  if (!g[LIVE_ASSISTANT_MAP_KEY]) g[LIVE_ASSISTANT_MAP_KEY] = new Map();
  return g[LIVE_ASSISTANT_MAP_KEY];
};

/** 一个 delta 帧发出去之后记账（换了 eventId = 新的一段、整个重建） */
const recordLiveAssistant = (
  taskId: string,
  lease: () => boolean,
  eventId: string,
  text: string,
): void => {
  const map = getLiveAssistantMap();
  let st = map.get(taskId);
  if (!st || st.eventId !== eventId) {
    st = { eventId, sent: "", lease };
    map.set(taskId, st);
  }
  st.lease = lease;
  st.sent += text;
};

/** 这段正文结束了（落盘 / 作废）：清快照。同步、幂等 */
export const discardLiveAssistant = (taskId: string): void => {
  getLiveAssistantMap().delete(taskId);
};

/**
 * 此刻进行中那一段正文的快照；没有（没在吐字 / 还没发出过任何一帧 / run 已失主）→ null。
 *
 * 同步、零副作用（失主时顺手清状态除外）——路由要「订阅」与「读快照」之间没有任何 await：
 * 快照 = 订阅那一刻之前已发出的全部，之后的帧都进 buffer，不重不漏（理由同 getLiveThinkingSnapshot）。
 * 读取时重估 lease：run 被取消 / 换了新实例 / 已结束而状态没被清（异常路径）时，
 * 不能把一个已经死掉的正文当作进行中告诉新订阅者（幽灵流式气泡）。
 */
export const getLiveAssistantSnapshot = (
  taskId: string,
): LiveAssistantSnapshot | null => {
  const st = getLiveAssistantMap().get(taskId);
  if (!st || st.sent.length === 0) return null;
  if (!st.lease()) {
    discardLiveAssistant(taskId);
    return null;
  }
  return {
    eventId: st.eventId,
    // 快照由 watch-task 直接 send、不经 publish——对累积文本再脱敏（也补上凭据被切在相邻两帧的情形）
    text: redactSecretsInText(st.sent),
    total: st.sent.length,
  };
};

/**
 * 一段正文的统一结算（chat-runner / task-runner / restricted-question 三处 `ctx.flush` 共用）。
 *
 * 顺序固定、不能换：
 *   1. 先把待发 delta 冲出去（防「尾巴 delta 晚到成幽灵字」）；
 *   2. 同步取走 buffer 和预定 id、同步清实时快照——**必须在 await 落盘之前**：
 *      新订阅者可能插在落盘的 await 期间订阅，那时快照必须已是 null，否则它拿到「整段 + 之后又收到落盘事件」；
 *      放到落盘之后清的话，写盘失败 / 抛错时 live 态永远清不掉；
 *   3. 最后才 await 落盘（走 owned sink：lease 失主不落盘）。落盘事件复用预定 id。
 * 旁路答疑（origin）不碰快照：快照是按 taskId 共享的、属于属主主链，旁路收尾清它会误伤主链正在吐的字。
 */
export const flushAssistantSegment = async (
  taskId: string,
  ctx: AssistantBufferCtx,
  lease: () => boolean,
  origin?: string,
): Promise<void> => {
  flushPendingAssistantDeltas(taskId);
  const trimmed = ctx.buffer.trim();
  const eventId = ctx.assistantEventId;
  ctx.buffer = "";
  ctx.assistantEventId = undefined;
  if (!origin) discardLiveAssistant(taskId);
  if (trimmed.length === 0) return;
  const memoryTurnId = !origin ? getDeliveredMemoryTurnIdForTask(taskId) : undefined;
  await writeOwnedEventAndPublish(
    taskId,
    lease,
    {
      kind: "assistant_message",
      text: trimmed,
      ...(eventId ? { id: eventId } : {}),
      ...(memoryTurnId ? { meta: { memoryTurnId } } : {}),
    },
    origin,
  );
};

// ----------------- thinking_delta 节流（让「思考中」实时可见） -----------------
// 落盘仍是「一段思考一条 thinking 事件」（见 flushThinkingBuffer）；这里只管把「正在思考」
// 实时推给 UI。为什么要有它（2026-10-10 实测）：一段 65s 的思考，服务端第 6s 就收到了首个
// 增量，但整段攒到结束才落事件——用户对着「等待模型响应… 已等待 62s」干等了 70s，
// 而服务端口径的 firstDeltaMs 只有 6s、指标一切正常。
//
// leading + trailing 节流：
//   - 一段思考的首个 chunk 立刻发（零延迟——痛点就是「开始响应」看不见）；
//   - 之后每 250ms 最多一帧，带这期间攒下的增量（前端 use-smooth-thinking 会把一批摊成
//     逐帧匀速吐出、观感不依赖服务端帧率，所以用不着高帧率；
//     实测一段 65s 思考有 1111 条 token 级 chunk，逐条发会把 SSE / setState 拉满）；
//   - 段结束（任何非 thinking 消息到达 / 落盘 / run 结束）→ 直接丢掉没发的尾巴：
//     紧跟着落盘的 thinking 事件带完整文本，前端收到它就清实时态，再补一帧只是白发，
//     还可能晚于落盘事件到达、造成幽灵「思考中」。
export const THINKING_DELTA_INTERVAL_MS = 250;

interface ThinkingThrottle {
  /** 还没发出去的增量 */
  pending: string;
  /** trailing 定时器（有值 = 已经排好到点要发的那一帧） */
  timer: NodeJS.Timeout | null;
  /** 上一帧发出的时刻（ms epoch；0 = 本段还没发过） */
  lastSentAt: number;
  /** 最近一次入队时的 lease 闭包——发之前重估，失主丢弃 */
  lease: () => boolean;
  /** 本段思考预定的落盘事件 id（随每一帧带给前端） */
  eventId: string;
  /**
   * 本段已**发出**（publish 成功）的原文窗口——尾部至多 THINKING_TEXT_MAX 字，与前端同一个截尾口径。
   * 新订阅者 bootstrap 的快照来源（见 getLiveThinkingSnapshot）。只含已发出的：还在 pending 里的尾巴
   * 发出时才进来，否则 bootstrap 之后的那一帧会把它重复一遍。
   */
  sent: string;
  /** 本段累计已发出的字符数（含 sent 前面被截掉的部分） */
  sentTotal: number;
  /** 本段首帧发出的时刻（ms epoch；0 = 还没发过） */
  since: number;
}

/**
 * 进行中那一段思考的快照（watch-task 新订阅者 bootstrap 时补发，帧名 thinking_snapshot）。
 * 字段口径：eventId = 落盘后那条 thinking 事件的预定 id；text = 已发出原文的尾部窗口；
 * total = 累计已发出字符数（含被截掉的前缀）；since = 首帧发出的时刻。
 */
export interface LiveThinkingSnapshot {
  eventId: string;
  text: string;
  total: number;
  since: number;
}

const THINKING_THROTTLE_MAP_KEY = "__flowshipThinkingDeltaThrottle__";
const getThinkingThrottleMap = (): Map<string, ThinkingThrottle> => {
  const g = globalThis as unknown as Record<
    typeof THINKING_THROTTLE_MAP_KEY,
    Map<string, ThinkingThrottle> | undefined
  >;
  if (!g[THINKING_THROTTLE_MAP_KEY]) g[THINKING_THROTTLE_MAP_KEY] = new Map();
  return g[THINKING_THROTTLE_MAP_KEY];
};

/** 把攒着的增量发成一帧；lease 失主则整条丢弃并清掉本任务的节流状态 */
const sendThinkingDelta = (taskId: string, st: ThinkingThrottle): void => {
  st.timer = null;
  const text = st.pending;
  st.pending = "";
  if (!text) return;
  if (!st.lease()) {
    getThinkingThrottleMap().delete(taskId);
    return;
  }
  st.lastSentAt = Date.now();
  const published = publishIfCurrent(taskId, st.lease, {
    kind: "thinking_delta",
    text,
    eventId: st.eventId,
  });
  // 没发出去（发帧这一刻 lease 才失主）的字不进快照——快照 = 订阅者「本该已经收到」的全部
  if (!published) return;
  if (st.sentTotal === 0) st.since = st.lastSentAt;
  st.sent = appendThinkingText(st.sent, text);
  st.sentTotal += text.length;
};

/**
 * 一段思考结束：清定时器、丢掉没发的尾巴、重置节流（下一段首个 chunk 重新「立即发」）。同步、幂等。
 * 快照与节流状态同生共死（同一个对象）：段结束 = 没有进行中的思考 = 没有快照。
 */
export const discardPendingThinkingDeltas = (taskId: string): void => {
  const map = getThinkingThrottleMap();
  const st = map.get(taskId);
  if (!st) return;
  if (st.timer) clearTimeout(st.timer);
  map.delete(taskId);
};

/**
 * 此刻进行中那一段思考的快照；没有（没在思考 / 还没发出过任何一帧 / run 已失主）→ null。
 *
 * 为什么有它（2026-10-13 用户反馈「首轮思考很长，我切窗口再切回来，思考好像又是从第一个字开始吐」）：
 * thinking_delta 是纯内存帧、从不回放，前端的实时态又只活在 ChatView 的本地 state 里——
 * 切到别的对话再切回（组件重挂）、SSE 断流重连，新订阅者都只能从「订阅之后的第一帧」开始，
 * 之前累积的几千字全没了、文本区从头重新长。watch-task 路由在 bootstrap 里据此补一帧快照。
 *
 * 同步、零副作用（失主时顺手清状态除外）——路由要「订阅」与「读快照」之间没有任何 await，
 * 这样快照 = 订阅那一刻之前已发出的全部，之后的帧都进 buffer，不重不漏。
 * 读取时重估 lease：run 被取消 / 换了新实例 / 已结束而节流状态没被清（异常路径）时，
 * 不能把一个已经死掉的思考当作进行中告诉新订阅者（幽灵「思考中」）。
 */
export const getLiveThinkingSnapshot = (
  taskId: string,
): LiveThinkingSnapshot | null => {
  const st = getThinkingThrottleMap().get(taskId);
  if (!st || st.sentTotal === 0) return null;
  if (!st.lease()) {
    discardPendingThinkingDeltas(taskId);
    return null;
  }
  return {
    eventId: st.eventId,
    // 快照由 watch-task 直接 send、不经 publish——对累积文本再脱敏（也补上凭据被切在相邻两帧的情形）
    text: redactSecretsInText(st.sent),
    total: st.sentTotal,
    since: st.since,
  };
};

const enqueueThinkingDelta = (
  taskId: string,
  lease: () => boolean,
  text: string,
  eventId: string,
): void => {
  const map = getThinkingThrottleMap();
  const st: ThinkingThrottle = map.get(taskId) ?? {
    pending: "",
    timer: null,
    lastSentAt: 0,
    lease,
    eventId,
    sent: "",
    sentTotal: 0,
    since: 0,
  };
  map.set(taskId, st);
  st.lease = lease;
  st.eventId = eventId;
  st.pending += text;
  // 已经排好一帧：到点把攒的一起发
  if (st.timer) return;
  const wait = st.lastSentAt + THINKING_DELTA_INTERVAL_MS - Date.now();
  if (wait <= 0) {
    sendThinkingDelta(taskId, st);
    return;
  }
  st.timer = setTimeout(() => sendThinkingDelta(taskId, st), wait);
};

/**
 * lease 改必传——task consume 传 opHandle 闭包（`() => isTaskOpCurrent(h)`）、
 * chat consume 传 instanceId 闭包（本 run 仍是 runningChats 当前实例才写）。
 * 旧签名「chat 缺省 opHandle = 永远 current」的 fail-open 语义删除。
 */
export const handleSdkMessage = async (
  taskId: string,
  rawMsg: SDKMessage,
  assistantCtx: AssistantBufferCtx,
  /**
   * 失主则整条消息丢弃（含 thinking /
   * assistant / tool / error / tool_result + publish）。
   */
  lease: () => boolean,
  /**
   * 这一路 run 的身份 token（属主主链不传）。本翻译器被属主 run 与旁路只读答疑 run
   * 共用——publish 出去的 envelope 带上它，群回流才分得清「这段回答是谁的」
   * （见 task-stream 的 TaskStreamEvent.origin）。只影响 envelope、不落盘。
   */
  origin?: string,
): Promise<void> => {
  // 子代理过程记录配对：主流里这条 `subagent` 调用的 callId ↔ 工具回调里记下的那份过程记录。
  // 必须在下面改写 / 截断之前做（要拿模型传的完整任务书）；任何状态都调、幂等；不抛、不阻塞。
  if (rawMsg.type === "tool_call") {
    const subCall = extractSubagentCallArgs(rawMsg);
    if (subCall) {
      noteSubagentToolCall(taskId, { callId: rawMsg.call_id, prompt: subCall.prompt });
    }
  }
  // Cursor 的 `subagent` 自定义工具（MCP 外壳）改写成与 pi / 原生同形的 `task`，
  // 子代理卡片、状态行、model / effort 徽标才认得出；`wait` 同理改写成扁平的 `wait`
  // （状态行「等待中」+ 跳过按钮、工具块摘要按名字认它）。其它消息原样（同一引用）
  // 浏览器工具（browser_type / browser_fill_form / browser_press_key …）的明文入参在这里一次性脱敏成
  // `[已隐藏 N 字符]`（R1-02）：这是 SDK（Cursor）与 pi 两条路径的共同咽喉，下面 tool_call 事件的三处写入
  //（askSeen 消音审计的 appendEvent、artifact 写入的 writeEv、普通 running 的 writeEv）以及 SSE 广播、
  // 飞书回流、事件流摘要读到的都是脱敏后的 args。只改展示 / 落盘用的副本，工具真实入参（模型与 SDK 手里的）不动。
  const msg: SDKMessage =
    rawMsg.type === "tool_call"
      ? redactBrowserToolCallMessage(
          // browser_* 先拆 MCP 外壳成扁平 `browser_xxx`（折叠行摘要按名字认它）再脱敏：redact 两种形态都认，顺序不影响安全
          toBrowserDisplayCall(
            toWaitDisplayCall(
              toLoopWaitDisplayCall(
                toSubagentDisplayCall(rawMsg, {
                  parentModel: assistantCtx.subagentParentModel,
                  ...assistantCtx.subagentDisplayLookup,
                }),
              ),
            ),
          ),
        )
      : rawMsg;
  // 入口一次不够——每个 await 之后、写事件之前复用同一闭包复查
  const stillCurrent = lease;
  if (!stillCurrent()) return;
  // 浏览器工具的 tool_result：展示名保持上面改写出的扁平 `browser_xxx`（工具块的名字取 tool_result.meta.name 优先，
  // 折叠行摘要按 `browser_` 前缀认它），但 status 要按**改写前**的 MCP 外壳身份判——Cursor 信封里工具级失败是
  // status:"success" + value.isError:true，只有认得出 MCP 名才会落成 error（R2-01）。只传 server / tool 两个名字，不带入参。
  const browserStatusFrom =
    rawMsg.type === "tool_call" && isCursorBrowserCall(rawMsg)
      ? {
          rawName: "mcp",
          args: {
            providerIdentifier: CURSOR_CUSTOM_TOOLS_SERVER,
            toolName: (rawMsg.args as Record<string, unknown>).toolName,
          },
        }
      : undefined;
  const emitResult = (
    m: Extract<SDKMessage, { type: "tool_call" }>,
    muted?: boolean,
  ): Promise<void> =>
    emitToolResult(taskId, m, stillCurrent, origin, muted, browserStatusFrom);
  // 非 assistant 消息可能触发任何事件写入——先冲已缓冲的 delta 保住时序
  //（assistant 分支不冲：连续文本 chunk 要合并进同一帧）
  if (msg.type !== "assistant") flushPendingAssistantDeltas(taskId);
  // 思考实时帧同理：任何非 thinking 消息到来 = 这段思考结束了，没发的尾巴不再发
  //（thinking 自己的分支不能丢——连续 chunk 要在节流窗口里合帧）。
  // 旁路答疑（origin）run 的消息不算：节流状态 / 快照是按 taskId 共享的、属于属主主链，
  // 旁路自己从不发实时帧，它一说话就清会把主链正在进行的思考（和快照）误伤掉
  if (msg.type !== "thinking" && !origin) discardPendingThinkingDeltas(taskId);

  /** 本轮统一 sink：lease + origin 一次绑好，下面各分支只管事件内容 */
  const writeEv = (
    ev: Parameters<typeof writeOwnedEventAndPublish>[2],
  ): Promise<unknown> =>
    writeOwnedEventAndPublish(taskId, stillCurrent, ev, origin);

  // 自定义 pi 压缩：合成 type，不在 SDKMessage 联合里。只冲 delta 帧（入口已做），
  // 不 flush assistant_message——压缩代表这轮还没结束，光标继续挂着。
  const rawType = (msg as { type?: string }).type;
  if (rawType === "compaction_start" || rawType === "compaction_end") {
    const start = rawType === "compaction_start";
    const compactionMsg = msg as unknown as {
      aborted?: boolean;
      reason?: unknown;
      willRetry?: boolean;
    };
    const aborted = Boolean(compactionMsg.aborted);
    const willRetry = Boolean(compactionMsg.willRetry);
    // 摘要还在重试：保持「正在压缩」那一行，不要连落两条「已压缩」
    if (!start && willRetry && !aborted) return;
    const reason =
      typeof compactionMsg.reason === "string" ? compactionMsg.reason : undefined;
    if (!stillCurrent()) return;
    await writeEv({
      kind: "info",
      text: compactionEventText({ start, aborted }),
      meta: compactionEventMeta({ start, aborted, reason }),
    });
    return;
  }

  // 自定义 pi 内层自动重试开始（R14 Q11-02）：pi 要把这条回复整个重新生成一遍，而出错的那半截已经推给 UI 了。
  // 与 compaction 相反，这里**要** flush：把半截思考 / 正文落成独立的一条、再写一行说明，
  // 重新生成的全文才是新的一条——不分开，半截和全文会被焊成同一条 assistant_message。
  // 不删已经流出的字：用户看到过的内容不能凭空消失，说明行告诉他为什么会有两段。
  if (rawType === "auto_retry_start") {
    const retry = msg as unknown as {
      attempt?: unknown;
      maxAttempts?: unknown;
    };
    await flushThinkingBuffer(taskId, assistantCtx, stillCurrent, origin);
    await assistantCtx.flush();
    if (!stillCurrent()) return;
    await writeEv({
      kind: "info",
      text: autoRetryEventText({ attempt: retry.attempt, max: retry.maxAttempts }),
      meta: autoRetryEventMeta({ attempt: retry.attempt, max: retry.maxAttempts }),
    });
    return;
  }

  switch (msg.type) {
    case "usage": {
      // turn-ended（SDK 每个回合末发一条）：只计数，不改变任何消息的处理。
      // 同一条流上出现第 2 条及以后的 usage = SDK 又跑了一轮，由 turn-wrapup.jsonl 记下来观测
      assistantCtx.turnEndedCount = (assistantCtx.turnEndedCount ?? 0) + 1;
      if (assistantCtx.turnEndedCount === 1) assistantCtx.turnEndedAt = Date.now();
      break;
    }

    case "thinking": {
      await assistantCtx.flush();
      if (!stillCurrent()) return;
      const chunk = typeof msg.text === "string" ? msg.text : "";
      if (!chunk) break;
      assistantCtx.thinkingBuffer = (assistantCtx.thinkingBuffer ?? "") + chunk;
      if (msg.thinking_duration_ms) {
        assistantCtx.thinkingDurationMs =
          (assistantCtx.thinkingDurationMs ?? 0) + msg.thinking_duration_ms;
      }
      // 实时帧：思考进行中就让 UI 知道「在思考」（落盘仍要等整段结束）。
      // 旁路答疑（origin）不发——前端不区分帧属于哪一路 run，会串到主链的状态行；
      // 已提问消音（askSeen）也不发，与落盘的 muted thinking 同口径
      if (!origin && !assistantCtx.askSeen) {
        // 本段思考落盘后的事件 id：段内第一个 chunk 时定下，之后每帧都带同一个，落盘时复用
        // （flushThinkingBuffer）。前端靠它把「进行中的思考行」和落盘行对成同一个节点
        assistantCtx.thinkingEventId ??= newEventId();
        enqueueThinkingDelta(
          taskId,
          stillCurrent,
          chunk,
          assistantCtx.thinkingEventId,
        );
      }
      break;
    }

    case "tool_call": {
      await flushThinkingBuffer(taskId, assistantCtx, stillCurrent, origin);
      await assistantCtx.flush();
      if (!stillCurrent()) return;
      const argsAny = (msg.args ?? {}) as Record<string, unknown>;
      const innerToolName =
        typeof argsAny.toolName === "string" ? argsAny.toolName : "";
      // 已提问、还在等 curl 吐答案：调查类工具和那条 ask-wait curl 都只消音不广播，
      // 不 run.cancel()。curl 对用户是协议内部步骤，事件流只留答题卡。
      // 答案进 stdout 之后清 askSeen，同一轮可以再问 / 交卷。
      if (assistantCtx.askSeen) {
        if (msg.status === "running") {
          if (!tryMarkToolCallRunningSeen(taskId, msg.call_id)) break;
          const { argsStr, truncateMax } = stringifyToolCallArgs(
            msg.name,
            msg.args,
          );
          if (!stillCurrent()) {
            unmarkToolCallRunningSeen(taskId, msg.call_id);
            return;
          }
          await commitToolCallRunning(taskId, msg.call_id, stillCurrent, () =>
            appendEvent(taskId, {
              kind: "tool_call",
              text: `调用 ${msg.name}${
                argsStr ? `:${truncate(argsStr, 120)}` : ""
              }`,
              meta: {
                callId: msg.call_id,
                name: msg.name,
                innerToolName: innerToolName || undefined,
                args: argsStr ? truncate(argsStr, truncateMax) : undefined,
                muted: true,
              },
            }, stillCurrent),
          );
        } else if (msg.status === "error") {
          await emitResult(msg, true);
        } else if (msg.status === "completed") {
          await emitResult(msg, true);
          maybeClearAskSeenAfterWaitReply(assistantCtx, msg);
        }
        break;
      }
      // 必须连 MCP wrapper 一起认——漏认会把 submit_work 写成普通 tool_call、
      // 被兜底 A 误当「答后又干活」拦下（2026-06-16 线上事故根因）
      const isSubmitWork =
        SUBMIT_TOOL_NAMES.has(msg.name) || SUBMIT_TOOL_NAMES.has(innerToolName);

      // V0.6：write / edit 写 actions/N-<type>.md 时推一份「在写 artifact」事件给 UI
      // ⚠️ 必须先用 WRITE_TOOL_NAMES 卡是不是「写」工具——read 跟 edit 都用 path 参数
      const possibleTarget = WRITE_TOOL_NAMES.has(msg.name)
        ? ((argsAny.target_file as string | undefined) ??
          (argsAny.file_path as string | undefined) ??
          (argsAny.path as string | undefined))
        : undefined;
      // Windows agent 写路径常用反斜杠；匹配前先归一成 `/`
      const normalizedTarget = possibleTarget
        ? possibleTarget.replace(/\\/g, "/")
        : undefined;
      if (
        normalizedTarget &&
        (normalizedTarget.includes("/actions/") ||
          normalizedTarget.startsWith("actions/"))
      ) {
        // 事实信号：本轮写/改过 artifact——交卷时据此判「产出是否真的更新」（横幅/收尾语义）
        assistantCtx.artifactWritten = true;
        if (msg.status === "running") {
          // 同 callId 的二次 running（SDK 流式补 args）跳过，避免双工具块
          if (!tryMarkToolCallRunningSeen(taskId, msg.call_id)) break;
          const argsStr = stringifyMeta(msg.args);
          if (!stillCurrent()) {
            unmarkToolCallRunningSeen(taskId, msg.call_id);
            return;
          }
          await commitToolCallRunning(taskId, msg.call_id, stillCurrent, () =>
            writeEv({
              kind: "tool_call",
              text: `agent 在写 artifact: ${possibleTarget}`,
              meta: {
                callId: msg.call_id,
                name: msg.name,
                args: argsStr ? truncate(argsStr) : undefined,
              },
            }),
          );
          break;
        }
        if (msg.status === "error") {
          await emitResult(msg);
          break;
        }
        // 写成功：先落 tool_result（给前端看 diff/摘要），再刷 artifact 面板
        await emitResult(msg);
        {
          const m = normalizedTarget.match(/actions\/(\d+)-[a-z]+\.md$/);
          if (m) {
            const n = Number(m[1]);
            const fresh = await getTask(taskId);
            if (!stillCurrent()) return;
            const target = fresh?.actions.find((a) => a.n === n);
            if (target) {
              // 旧 stream 的 artifact 元数据写必须绑 operation；失主拒写
              const patched = await patchActionIfOwner(
                taskId,
                target.id,
                { artifactUpdatedAt: Date.now() },
                () => stillCurrent(),
              );
              const a = patched?.actions.find((x) => x.id === target.id);
              if (a) publish(taskId, { kind: "action", action: a });
            }
          }
        }
        break;
      }

      if (isSubmitWork) {
        // status 维护：notifier 自己处理 awaiting；这里只记 error
        if (msg.status === "error") {
          const resStr = stringifyMeta(msg.result);
          if (!stillCurrent()) return;
          await writeEv({
            kind: "error",
            text: `submit_work 工具调用失败：${truncate(resStr, 200)}`,
          });
        } else if (msg.status === "completed") {
          // 交卷成功才进「已交卷」状态：之后模型输出（答案）照常广播、不消音——
          // 固定收尾「已完成」横幅延到 run 自然结束再补发（见 task-runner / chat-runner 兜底）、
          // 保证答案在横幅之前。
          // 失败文案（未受理 / stale / busy / 无桥 / mismatch）不消音——模型还要解释怎么处理。
          const resStr =
            typeof msg.result === "string"
              ? msg.result
              : stringifyMeta(msg.result ?? {});
          const rejected =
            resStr.length > 0 &&
            /交卷未受理|已被后续操作取代|没有活跃会话桥|CALLER_MISMATCH/.test(resStr);
          if (!rejected) {
            assistantCtx.submitSeen = true;
          }
        }
        break;
      }

      if (msg.status === "running") {
        // 同 callId 的二次 running（SDK 流式补 args）跳过，避免双工具块
        if (!tryMarkToolCallRunningSeen(taskId, msg.call_id)) break;
        const isSearchMemory =
          isSearchMemoryToolName(msg.name) ||
          (innerToolName ? isSearchMemoryToolName(innerToolName) : false);
        const { argsStr, truncateMax } = isSearchMemory
          ? { argsStr: "", truncateMax: 0 }
          : stringifyToolCallArgs(msg.name, msg.args);
        if (!stillCurrent()) {
          unmarkToolCallRunningSeen(taskId, msg.call_id);
          return;
        }
        await commitToolCallRunning(taskId, msg.call_id, stillCurrent, () =>
          writeEv({
            kind: "tool_call",
            text: isSearchMemory
              ? "查找历史记忆"
              : `调用 ${msg.name}${argsStr ? `:${truncate(argsStr, 120)}` : ""}`,
            // callId 供前端与 tool_result / tool_output_delta 配对；
            // innerToolName 给兜底 A 精确识别 MCP 工具（勿解析 truncate 后的 text）
            meta: {
              callId: msg.call_id,
              name: msg.name,
              innerToolName: innerToolName || undefined,
              args: isSearchMemory
                ? undefined
                : argsStr
                  ? truncate(argsStr, truncateMax)
                  : undefined,
            },
          }),
        );
      } else if (msg.status === "error") {
        await emitResult(msg);
      } else if (msg.status === "completed") {
        // Phase 1：completed 结果落盘（此前完全忽略 → shell/read 输出用户看不见）
        await emitResult(msg);
        maybeClearAskSeenAfterWaitReply(assistantCtx, msg);
      }

      // ask_user 成功（[ASK_SUBMITTED]）：进入「已提问」状态——之后全部消音（答题卡即收尾）。
      // 放在 tool_result 落盘之后（同一条消息先走正常落盘、再置消音状态）；
      // 失败文案（未受理 / stale / busy / 无桥 / mismatch）不消音——模型还要解释怎么处理。
      const isAskUser =
        innerToolName === "ask_user" ||
        msg.name === "ask_user" ||
        msg.name === "Ask User";
      if (isAskUser && msg.status === "completed" && !assistantCtx.askSeen) {
        const resStr =
          typeof msg.result === "string"
            ? msg.result
            : stringifyMeta(msg.result ?? {});
        const rejected =
          resStr.length > 0 &&
          /未受理|已被后续操作取代|没有活跃会话桥|CALLER_MISMATCH/.test(resStr);
        if (!rejected && resStr.includes("[ASK_SUBMITTED]")) {
          assistantCtx.askSeen = true;
        }
      }
      break;
    }

    case "assistant": {
      await flushThinkingBuffer(taskId, assistantCtx, stillCurrent, origin);
      if (!stillCurrent()) return;
      // 畸形 SDK 消息可能缺 message / content 非数组 → 直接跳过，避免 TypeError 打崩整轮 run
      const blocks = msg.message?.content;
      if (!Array.isArray(blocks)) break;
      let text = "";
      for (const block of blocks) {
        if (block.type === "text" && block.text) {
          text += block.text;
        }
      }
      if (text.length > 0) {
        if (!stillCurrent()) return;
        // 提问成功后的模型输出（askSeen）：答案以新消息 [ASK_USER_REPLY] 来 → 之后正文静音；
        // 交卷（submitSeen）后的正文照常广播——答案给用户看、不再静音。
        if (assistantCtx.askSeen) {
          // 消音审计：只落盘、不广播（见 emitToolResult muted 注释）
          // 落盘前先冲缓冲——muted 消息虽不走 SSE，也不让旧 delta 晚到串味
          flushPendingAssistantDeltas(taskId);
          await appendEvent(taskId, {
            kind: "assistant_message",
            text,
            meta: { muted: true },
          }, stillCurrent);
          break;
        }
        // 本段正文落盘后的事件 id：段内第一个 chunk 时定下，之后每个 delta 帧都带、落盘时复用
        // （flushAssistantSegment）。旁路答疑（origin）不预定：它的字不进属主的实时气泡 / 快照
        if (!origin) assistantCtx.assistantEventId ??= newEventId();
        assistantCtx.buffer += text;
        // streaming delta 走合帧缓冲——攒够 70ms/240B 再广播（失主在 flush 时丢弃）
        enqueueAssistantDelta(
          taskId,
          stillCurrent,
          origin,
          text,
          assistantCtx.assistantEventId,
        );
      }
      break;
    }

    case "status": {
      console.log(
        `[sdk-message-handler] SDK status message: status=${msg.status} message=${msg.message ?? "(none)"}`,
      );
      if (
        (msg.status === "ERROR" || msg.status === "EXPIRED") &&
        msg.message
      ) {
        if (!stillCurrent()) return;
        assistantCtx.sdkErrorMessage = msg.message;
        await writeEv({
          kind: "error",
          text: `SDK ${msg.status}：${msg.message}`,
          meta: {
            sdkStatus: msg.status,
            sdkMessage: msg.message,
          },
        });
      }
      break;
    }

    case "system":
    case "user":
    case "request":
    case "task":
    default:
      break;
  }
};
