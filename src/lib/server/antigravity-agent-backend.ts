/**
 * Google Antigravity CLI（`agy`）的 Agent 后端适配器
 *
 * 契约（被 agent-backend.ts 调用）：`createAntigravityAgent` / `resumeAntigravityAgent` /
 * `promptOnceAntigravity` 返回与 `@cursor/sdk` 同形的 Agent / Run 对象（agentId / send /
 * close；run.cancel / stream / wait / id / requestId），下游事件管线零改动。
 *
 * 通信协议：
 * - 默认走 **ACP**（`agy acp`，JSON-RPC 2.0 over stdio，https://antigravity.google/docs/ide/extensions/acp/）：
 *   - `initialize` → `session/new`（或 `session/resume` / `session/load`）→ `session/set_config_option`（`model` / `thought_level` / `mode`）→ `session/prompt`
 *   - 原生流式接收 `session/update`：`agent_thought_chunk`（实时思考流）、`agent_message_chunk`、`tool_call`、`tool_call_update`
 *   - 支持 `session/cancel` 原生取消与 `session/request_permission` 权限响应
 * - 兼容回退 **stream-json**（`agy --input-format stream-json --output-format stream-json`）：
 *   - 当旧版 `agy` 不支持 `acp` 子命令或测试显式指定 `transport: "stream-json"` 时使用
 * - 单次调用（如标题生成）：`agy -p "<prompt>" --output-format json [--model <slug>] [--effort <level>]`
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type {
  ConversationStep,
  InteractionUpdate,
  SDKMessage,
} from "@cursor/sdk";

import {
  ANTIGRAVITY_PENDING_SESSION_PREFIX,
  ANTIGRAVITY_SESSION_PREFIX,
} from "@/lib/agent-provider";
import { isDefaultThinkingValue } from "@/lib/custom-effort";

import { resolveAgyBinary, splitAgyEffortSlug } from "./antigravity-cli";
import {
  stripHostInjectedEnv,
  stripHostInjectedEnvAndGitToken,
} from "./host-env";
import { CANCEL_WAIT_GRACE_MS } from "./run-wait";

const defaultExecFileAsync = promisify(execFile);

export type AntigravityTransport = "acp" | "stream-json";

export interface AntigravityAgentInput {
  kind: "antigravity";
  binaryPath?: string;
  model?: { id: string; params?: Array<{ id: string; value: string }> };
  local?: { cwd?: string; settingSources?: unknown; customTools?: unknown };
  readOnly?: boolean;
  omitGitToken?: boolean;
  taskId?: string;
  /** 收到 agy 返回的真实 conversation_id / sessionId（非 pending 占位）时回调 */
  onAgentIdResolved?: (agentId: string) => void;
}

export interface AntigravityBackendDeps {
  resolveBinary?: (customPath?: string) => Promise<string | null>;
  spawnProcess?: typeof spawn;
  execFileAsync?: (
    file: string,
    args: string[],
    opts: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeout?: number;
      maxBuffer?: number;
    },
  ) => Promise<{ stdout: string; stderr: string }>;
  cancelGraceMs?: number;
  /** 指定传输模式（默认 `"acp"`，支持原生实时思考流；旧版 CLI 自动回退 `"stream-json"`） */
  transport?: AntigravityTransport;
}

type SendOptions = {
  onDelta?: (args: { update: InteractionUpdate }) => void;
  onStep?: (args: { step: ConversationStep }) => void;
};

type RunWaitResult = {
  status: "finished" | "cancelled" | "error";
  result?: string;
};

/** `agy` stdout NDJSON 事件结构（stream-json 模式） */
export interface AgyStreamEvent {
  event?: string;
  conversation_id?: string;
  init?: {
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
  };
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    thinking_delta?: string;
    thinking?: string;
    tool_info?: {
      call_id?: string;
      name?: string;
      parameters?: Record<string, unknown>;
      output?: unknown;
      error?: { type?: string; message?: string } | string;
    };
    usage?: Record<string, unknown>;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    usage?: Record<string, unknown>;
  };
}

/** ACP `session/update` 通知的 `update` 载荷（宽松定义以兼容协议演进） */
export interface AcpSessionUpdatePayload {
  sessionUpdate?: string;
  content?: unknown;
  text?: string;
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  input?: unknown;
  rawOutput?: unknown;
}

interface AcpConfigOptionValue {
  value: string;
  name?: string;
}

interface AcpConfigOptionGroup {
  group?: string;
  groupId?: string;
  name?: string;
  options?: AcpConfigOptionValue[];
}

interface AcpConfigOption {
  id?: string;
  configId?: string;
  category?: string;
  currentValue?: string | boolean;
  options?: Array<AcpConfigOptionValue | AcpConfigOptionGroup>;
}

interface JsonRpcErrorObj {
  code?: number;
  message?: string;
  data?: unknown;
}

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: JsonRpcErrorObj;
}

const EFFORT_PARAM_IDS = new Set([
  "thinking",
  "effort",
  "reasoning_effort",
  "reasoningEffort",
  "thinking_level",
]);

/** 从 ModelSelection.params 里提取思考强度（如 low / medium / high / xhigh）；Default 返回 undefined */
export const extractAgyEffort = (
  params?: Array<{ id: string; value: string }>,
): string | undefined => {
  if (!Array.isArray(params)) return undefined;
  for (const p of params) {
    if (EFFORT_PARAM_IDS.has(p.id) && p.value?.trim()) {
      const val = p.value.trim();
      if (isDefaultThinkingValue(val)) return undefined;
      return val.toLowerCase();
    }
  }
  return undefined;
};

/**
 * 统一解析模型 ID 与思考档：
 * - 新形态（已折叠）：`{ id: "gemini-4-neon", params: [{ id: "thinking", value: "high" }] }`
 *   → `{ baseModelId: "gemini-4-neon", rawModelId: "gemini-4-neon", effort: "high" }`
 * - 旧形态（历史保存的展开 slug）：`{ id: "gemini-4-neon-high" }`
 *   → `{ baseModelId: "gemini-4-neon", rawModelId: "gemini-4-neon-high", effort: "high" }`
 */
export const resolveAgyModelAndEffort = (
  model?: { id: string; params?: Array<{ id: string; value: string }> },
): { baseModelId?: string; rawModelId?: string; effort?: string } => {
  const rawId = model?.id?.trim();
  const explicitEffort = extractAgyEffort(model?.params);
  if (!rawId || rawId === "default") {
    return { effort: explicitEffort };
  }
  const split = splitAgyEffortSlug(rawId);
  if (split) {
    return {
      baseModelId: split.baseId,
      rawModelId: rawId,
      effort: explicitEffort ?? split.effort,
    };
  }
  return {
    baseModelId: rawId,
    rawModelId: rawId,
    effort: explicitEffort,
  };
};

/** 构造 ACP 模式的 `agy acp` 参数 */
export const buildAgyAcpArgs = (opts: { readOnly?: boolean } = {}): string[] => {
  const args = ["acp"];
  if (opts.readOnly) {
    args.push("--sandbox");
  } else {
    args.push("--dangerously-skip-permissions");
  }
  return args;
};

/** 构造流式多轮会话的 `agy` stream-json 参数 */
export const buildAgyStreamArgs = (opts: {
  conversationId?: string;
  model?: { id: string; params?: Array<{ id: string; value: string }> };
  readOnly?: boolean;
}): string[] => {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  if (opts.conversationId) {
    args.push("--conversation", opts.conversationId);
  }
  const { baseModelId, effort } = resolveAgyModelAndEffort(opts.model);
  if (baseModelId) {
    args.push("--model", baseModelId);
  }
  if (effort) {
    args.push("--effort", effort === "off" ? "none" : effort);
  }
  if (opts.readOnly) {
    // 只读轮次：启用沙箱且不跳过权限确认
    args.push("--sandbox");
  } else {
    args.push("--dangerously-skip-permissions");
  }
  return args;
};

/** 构造单次 `-p` 调用的 `agy` 参数 */
export const buildAgyPromptArgs = (
  prompt: string,
  model?: { id: string; params?: Array<{ id: string; value: string }> },
): string[] => {
  const args = ["-p", prompt, "--output-format", "json"];
  const { baseModelId, effort } = resolveAgyModelAndEffort(model);
  if (baseModelId) {
    args.push("--model", baseModelId);
  }
  if (effort) {
    args.push("--effort", effort === "off" ? "none" : effort);
  }
  return args;
};

const sessionResumeError = (
  code: "E_SESSION_MISSING" | "E_SESSION_EMPTY",
  agentId: string,
): Error & { code: string } => {
  const detail =
    code === "E_SESSION_MISSING"
      ? "Antigravity conversation id missing"
      : "Antigravity conversation empty";
  const err = new Error(`${code}: ${detail}: ${agentId}`) as Error & {
    code: string;
  };
  err.code = code;
  return err;
};

const stripAgyPrefix = (agentId: string): string =>
  agentId.startsWith(ANTIGRAVITY_SESSION_PREFIX)
    ? agentId.slice(ANTIGRAVITY_SESSION_PREFIX.length)
    : agentId;

const formatToolError = (
  err: { type?: string; message?: string } | string | undefined,
): string => {
  if (!err) return "工具执行失败";
  if (typeof err === "string") return err || "工具执行失败";
  return err.message || err.type || "工具执行失败";
};

/** 从 ACP `content`（单块对象、块数组或纯文本）提取可读文本 */
const extractAcpContentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).filter(Boolean).join("\n");
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return extractAcpContentText(obj.content);
    if (typeof obj.newText === "string") return obj.newText;
  }
  return "";
};

const flattenConfigOptionValues = (opt: AcpConfigOption): string[] => {
  const out: string[] = [];
  if (!Array.isArray(opt.options)) return out;
  for (const item of opt.options) {
    if (!item || typeof item !== "object") continue;
    if ("options" in item && Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (sub && typeof sub.value === "string" && sub.value) {
          out.push(sub.value);
        }
      }
    } else if ("value" in item && typeof item.value === "string" && item.value) {
      out.push(item.value);
    }
  }
  return out;
};

const configOptionIdOf = (opt: AcpConfigOption): string | undefined =>
  (typeof opt.configId === "string" && opt.configId) ||
  (typeof opt.id === "string" && opt.id) ||
  undefined;

const THOUGHT_LEVEL_ALIASES: Record<string, readonly string[]> = {
  off: ["none", "off"],
  none: ["none", "off"],
  minimal: ["minimal", "low"],
  low: ["low"],
  medium: ["medium"],
  high: ["high"],
  xhigh: ["xhigh", "extra"],
  extra: ["extra", "xhigh"],
  max: ["max", "xhigh", "extra"],
};

const matchAcpThoughtLevel = (
  effort: string,
  advertised: readonly string[],
): string => {
  const lower = effort.trim().toLowerCase();
  const candidates = THOUGHT_LEVEL_ALIASES[lower] ?? [lower];
  if (advertised.length > 0) {
    for (const c of candidates) {
      const hit = advertised.find((v) => v.toLowerCase() === c);
      if (hit) return hit;
    }
  }
  return lower === "off" ? "none" : lower;
};

const matchAcpModelValue = (
  baseModelId: string,
  rawModelId: string | undefined,
  advertised: readonly string[],
): string => {
  if (advertised.length === 0) return baseModelId;
  const exactBase = advertised.find((v) => v === baseModelId);
  if (exactBase) return exactBase;
  const ciBase = advertised.find(
    (v) => v.toLowerCase() === baseModelId.toLowerCase(),
  );
  if (ciBase) return ciBase;
  if (rawModelId) {
    const exactRaw = advertised.find((v) => v === rawModelId);
    if (exactRaw) return exactRaw;
    const ciRaw = advertised.find(
      (v) => v.toLowerCase() === rawModelId.toLowerCase(),
    );
    if (ciRaw) return ciRaw;
  }
  return baseModelId;
};

const isUnsupportedAcpSubcommandError = (text: string): boolean =>
  /unexpected argument\s+["']?acp["']?|unknown (?:sub)?command\s+["']?acp["']?|unrecognized (?:sub)?command\s+["']?acp["']?/i.test(
    text,
  );

/**
 * 单次 `send()` 对应的 Run 适配器：把 `agy`（ACP 或 stream-json）事件翻译成 Flowship 的
 * `SDKMessage` + `InteractionUpdate`，并管理流式背压唤醒与取消宽限。
 */
export class AgyRunAdapter {
  id: string;
  requestId: string;
  private buffer: SDKMessage[] = [];
  private wakers: Array<() => void> = [];
  private openTools = new Map<string, { name: string; args: unknown }>();
  private ended = false;
  private cancelled = false;
  private sawOutput = false;
  private cancelEscapeTimer: ReturnType<typeof setTimeout> | null = null;
  private endResolve: ((r: RunWaitResult) => void) | null = null;
  private endPromise: Promise<RunWaitResult>;
  private onDelta?: SendOptions["onDelta"];
  private onStep?: SendOptions["onStep"];
  private onCancel: () => void;
  private cancelGraceMs: number;

  constructor(
    opts: SendOptions & {
      onCancel: () => void;
      cancelGraceMs?: number;
    },
  ) {
    this.id = `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.requestId = this.id;
    this.onDelta = opts.onDelta;
    this.onStep = opts.onStep;
    this.onCancel = opts.onCancel;
    this.cancelGraceMs = opts.cancelGraceMs ?? CANCEL_WAIT_GRACE_MS;
    this.endPromise = new Promise<RunWaitResult>((resolve) => {
      this.endResolve = resolve;
    });
  }

  isEnded(): boolean {
    return this.ended;
  }

  isCancelled(): boolean {
    return this.cancelled;
  }

  forwardMessage(msg: SDKMessage): void {
    if (msg.type === "assistant" || msg.type === "tool_call") {
      this.sawOutput = true;
    }
    this.push(msg);
  }

  private push(msg: SDKMessage): void {
    if (this.ended) return;
    this.buffer.push(msg);
    this.wake();
  }

  private wake(): void {
    if (this.wakers.length === 0) return;
    const pending = this.wakers;
    this.wakers = [];
    for (const w of pending) w();
  }

  private fireDelta(update: InteractionUpdate): void {
    try {
      this.onDelta?.({ update });
    } catch {
      /* 埋点/桥接不能拖垮主流程 */
    }
  }

  private fireStep(step: ConversationStep): void {
    try {
      this.onStep?.({ step });
    } catch {
      /* noop */
    }
  }

  private emitThinking(text: string): void {
    if (!text || this.ended) return;
    this.push({
      type: "thinking",
      text,
    } as unknown as SDKMessage);
    this.fireDelta({
      type: "thinking-delta",
      text,
    } as unknown as InteractionUpdate);
  }

  private emitAssistantText(text: string): void {
    if (!text || this.ended) return;
    if (text.trim() !== "") this.sawOutput = true;
    this.push({
      type: "assistant",
      message: { content: [{ type: "text", text }] },
    } as unknown as SDKMessage);
    this.fireDelta({
      type: "text-delta",
      text,
    } as unknown as InteractionUpdate);
  }

  private emitToolStart(callId: string, toolName: string, args: unknown): void {
    if (this.openTools.has(callId)) return;
    this.sawOutput = true;
    this.openTools.set(callId, { name: toolName, args });
    this.push({
      type: "tool_call",
      call_id: callId,
      name: toolName,
      args,
      status: "running",
    } as unknown as SDKMessage);
    this.fireDelta({
      type: "tool-call-started",
      callId,
      toolCall: {
        type: toolName,
        args: { toolName },
      },
    } as unknown as InteractionUpdate);
  }

  private emitToolFinish(
    callId: string,
    toolName: string,
    args: unknown,
    hasError: boolean,
    output: unknown,
  ): void {
    this.sawOutput = true;
    const cached = this.openTools.get(callId) ?? { name: toolName, args };
    if (!this.openTools.has(callId)) {
      this.push({
        type: "tool_call",
        call_id: callId,
        name: cached.name,
        args: cached.args,
        status: "running",
      } as unknown as SDKMessage);
    }
    this.openTools.delete(callId);
    this.push({
      type: "tool_call",
      call_id: callId,
      name: cached.name,
      args: cached.args,
      status: hasError ? "error" : "completed",
      result: output,
    } as unknown as SDKMessage);
    this.fireDelta({
      type: "tool-call-completed",
      callId,
      toolCall: {
        type: cached.name,
        result: {
          status: hasError ? "error" : "success",
          value:
            typeof output === "object" && output !== null ? output : { output },
        },
      },
    } as unknown as InteractionUpdate);
    this.fireStep({
      type: "tool",
      toolName: cached.name,
    } as unknown as ConversationStep);
  }

  private flushDanglingTools(failed: boolean, errorText?: string): void {
    if (this.openTools.size === 0) return;
    for (const [callId, cached] of this.openTools) {
      this.push({
        type: "tool_call",
        call_id: callId,
        name: cached.name,
        args: cached.args,
        status: failed ? "error" : "completed",
        result: failed ? (errorText || "执行中断") : "",
      } as unknown as SDKMessage);
    }
    this.openTools.clear();
  }

  private settle(result: RunWaitResult): void {
    if (this.ended) return;
    this.ended = true;
    if (this.cancelEscapeTimer) {
      clearTimeout(this.cancelEscapeTimer);
      this.cancelEscapeTimer = null;
    }
    this.endResolve?.(result);
    this.wake();
  }

  /** 处理一条 ACP `session/update` 通知 */
  onAcpUpdate(update: AcpSessionUpdatePayload): void {
    if (this.ended) return;
    const kind = update.sessionUpdate;
    if (kind === "agent_thought_chunk") {
      const text = extractAcpContentText(update.content ?? update.text);
      if (text) this.emitThinking(text);
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = extractAcpContentText(update.content ?? update.text);
      if (text) this.emitAssistantText(text);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId =
        update.toolCallId || `agy-acp-tool-${this.openTools.size + 1}`;
      const existing = this.openTools.get(callId);
      const toolName =
        update.title || update.name || existing?.name || update.kind || "tool";
      const args =
        update.rawInput !== undefined
          ? update.rawInput
          : update.input !== undefined
            ? update.input
            : (existing?.args ?? {});
      if (existing) {
        existing.name = toolName;
        existing.args = args;
      }

      const status = (update.status ?? "").toLowerCase();
      if (
        status === "completed" ||
        status === "failed" ||
        status === "error" ||
        status === "cancelled"
      ) {
        const hasError = status === "failed" || status === "error";
        const output =
          update.rawOutput !== undefined
            ? update.rawOutput
            : extractAcpContentText(update.content);
        this.emitToolFinish(callId, toolName, args, hasError, output ?? "");
        return;
      }

      if (kind === "tool_call" || !existing) {
        this.emitToolStart(callId, toolName, args);
      }
    }
  }

  /** ACP `session/prompt` RPC 返回终态时收尾 */
  onAcpPromptComplete(result?: { stopReason?: string; error?: string }): void {
    if (this.ended) return;
    const stopReason = (result?.stopReason ?? "").toLowerCase();
    if (stopReason === "cancelled" || this.cancelled) {
      this.flushDanglingTools(true, "已取消");
      this.settle({ status: "cancelled" });
      return;
    }
    if (stopReason === "refusal") {
      this.flushDanglingTools(true, "模型拒绝继续执行");
      this.settle({
        status: "error",
        result: result?.error || "Antigravity 模型拒绝继续执行",
      });
      return;
    }
    this.flushDanglingTools(false);
    if (!this.sawOutput) {
      this.settle({
        status: "error",
        result: "Antigravity 未返回任何输出，请检查登录状态或更换模型重试",
      });
      return;
    }
    this.settle({ status: "finished" });
  }

  /** 处理一条 `agy` stream-json stdout NDJSON 事件 */
  onAgyEvent(
    ev: AgyStreamEvent,
    onConversationId?: (conversationId: string) => void,
  ): void {
    if (this.ended) return;

    const cid =
      ev.conversation_id ??
      ev.step_update?.conversation_id ??
      ev.result?.conversation_id;
    if (cid && typeof cid === "string" && cid.trim()) {
      onConversationId?.(cid.trim());
    }

    if (ev.event === "step_update" && ev.step_update) {
      const su = ev.step_update;
      // 兼容 stream-json 模式可能吐出的思考增量
      if (typeof su.thinking_delta === "string" && su.thinking_delta.length > 0) {
        this.emitThinking(su.thinking_delta);
      }
      const stepType = (su.step_type ?? "").toLowerCase();
      if (
        stepType === "thinking" ||
        stepType === "thought" ||
        stepType === "reasoning"
      ) {
        const thoughtText = su.text_delta || su.thinking || "";
        if (thoughtText) this.emitThinking(thoughtText);
        return;
      }

      if (su.step_type === "agent_response") {
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          this.emitAssistantText(su.text_delta);
        }
        return;
      }

      if (su.step_type === "tool") {
        const info = su.tool_info;
        const callId =
          info?.call_id ||
          `agy-step-${typeof su.step_index === "number" ? su.step_index : this.openTools.size}`;
        const toolName = info?.name || su.tool_name || "tool";
        const args = info?.parameters ?? {};

        if (su.state === "ACTIVE") {
          this.emitToolStart(callId, toolName, args);
          return;
        }

        if (su.state === "DONE") {
          const hasError = Boolean(info?.error);
          const output = hasError
            ? formatToolError(info?.error)
            : (info?.output ?? "");
          this.emitToolFinish(callId, toolName, args, hasError, output);
        }
        return;
      }
      return;
    }

    if (ev.event === "result" && ev.result) {
      const r = ev.result;
      const status = (r.status ?? "").toUpperCase();
      this.flushDanglingTools(status !== "SUCCESS", r.error);

      if (status === "SUCCESS") {
        // 某些版本可能只在 result.response 里给全文、不发 text_delta
        if (
          !this.sawOutput &&
          typeof r.response === "string" &&
          r.response.trim().length > 0
        ) {
          this.emitAssistantText(r.response);
        }
        if (this.cancelled) {
          this.settle({ status: "cancelled" });
        } else if (!this.sawOutput) {
          this.settle({
            status: "error",
            result: "Antigravity 未返回任何输出，请检查登录状态或更换模型重试",
          });
        } else {
          this.settle({ status: "finished" });
        }
        return;
      }

      if (status === "CANCELED" || status === "INTERRUPTED" || this.cancelled) {
        this.settle({ status: "cancelled" });
        return;
      }

      this.settle({
        status: "error",
        result:
          r.error?.trim() ||
          `Antigravity 执行失败（status=${status || "UNKNOWN"}）`,
      });
    }
  }

  /** 子进程异常退出或启动失败时收尾 */
  onProcessExit(code: number | null, stderrTail: string): void {
    if (this.ended) return;
    if (this.cancelled) {
      this.flushDanglingTools(true, "已取消");
      this.settle({ status: "cancelled" });
      return;
    }
    if (code === 0 && this.sawOutput) {
      this.flushDanglingTools(false);
      this.settle({ status: "finished" });
      return;
    }
    this.flushDanglingTools(true, stderrTail || undefined);
    const detail = stderrTail.trim();
    this.settle({
      status: "error",
      result: detail
        ? `Antigravity CLI 退出（code=${code}）：${detail}`
        : `Antigravity CLI 意外退出（code=${code}）`,
    });
  }

  onError(message: string): void {
    this.flushDanglingTools(true, message);
    this.settle({ status: "error", result: message });
  }

  cancel(): Promise<void> {
    if (this.cancelled || this.ended) return Promise.resolve();
    this.cancelled = true;
    if (!this.cancelEscapeTimer) {
      this.cancelEscapeTimer = setTimeout(() => {
        this.cancelEscapeTimer = null;
        if (this.ended) return;
        this.flushDanglingTools(true, "已取消");
        this.settle({ status: "cancelled" });
      }, this.cancelGraceMs);
      this.cancelEscapeTimer.unref?.();
    }
    try {
      this.onCancel();
    } catch {
      /* noop */
    }
    return Promise.resolve();
  }

  async *stream(): AsyncIterable<SDKMessage> {
    let i = 0;
    for (;;) {
      if (i < this.buffer.length) {
        yield this.buffer[i++];
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wakers.push(resolve);
      });
    }
  }

  wait(): Promise<RunWaitResult> {
    return this.endPromise;
  }
}

export interface AntigravityAgentAdapter {
  agentId: string;
  send(prompt: string, opts: SendOptions): Promise<AgyRunAdapter>;
  close(): void;
}

const killChildWithEscalation = (proc: ChildProcess): void => {
  try {
    proc.kill("SIGTERM");
  } catch {
    /* noop */
  }
  const timer = setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
      }
    } catch {
      /* noop */
    }
  }, 3_000);
  timer.unref?.();
};

/**
 * 基于 `agy acp`（JSON-RPC 2.0 over stdio）的会话适配器：
 * 原生支持 `agent_thought_chunk` 实时思考流、`model` / `thought_level` 分离配置、
 * 工具调用流、会话恢复与 `session/cancel`。
 */
const createAcpSessionAdapter = (opts: {
  bin: string;
  cwd: string;
  input: AntigravityAgentInput;
  initialConversationId?: string;
  deps: AntigravityBackendDeps;
}): AntigravityAgentAdapter => {
  const spawnFn = opts.deps.spawnProcess ?? spawn;
  let conversationId = opts.initialConversationId;
  let child: ChildProcess | null = null;
  let sessionReady = false;
  let suppressingReplay = false;
  let activeRun: AgyRunAdapter | null = null;
  let closed = false;
  let nextRpcId = 1;

  interface PendingRpc {
    resolve: (res: Record<string, unknown>) => void;
    reject: (err: Error & { rpcCode?: number }) => void;
  }
  const pendingRpcs = new Map<number, PendingRpc>();

  const rejectAllPendingRpcs = (message: string): void => {
    for (const [id, p] of pendingRpcs) {
      pendingRpcs.delete(id);
      p.reject(new Error(message));
    }
  };

  const handleConversationId = (cid: string): void => {
    const trimmed = cid.trim();
    if (!trimmed || trimmed.startsWith("pending-")) return;
    const nextAgentId = `${ANTIGRAVITY_SESSION_PREFIX}${trimmed}`;
    const changed = adapter.agentId !== nextAgentId;
    conversationId = trimmed;
    adapter.agentId = nextAgentId;
    if (changed) {
      try {
        opts.input.onAgentIdResolved?.(nextAgentId);
      } catch {
        /* 回调异常不能影响主事件流 */
      }
    }
  };

  const writeJsonRpc = (
    proc: ChildProcess,
    payload: Record<string, unknown>,
    onWriteError?: (err: Error) => void,
  ): void => {
    if (!proc.stdin || proc.stdin.destroyed) {
      throw new Error("Antigravity ACP 输入流已关闭");
    }
    proc.stdin.write(`${JSON.stringify(payload)}\n`, "utf8", (err) => {
      if (err) {
        onWriteError?.(err);
      }
    });
  };

  const sendRequest = (
    proc: ChildProcess,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextRpcId++;
      pendingRpcs.set(id, { resolve, reject });
      try {
        writeJsonRpc(
          proc,
          { jsonrpc: "2.0", id, method, params },
          (err) => {
            const pending = pendingRpcs.get(id);
            if (!pending) return;
            pendingRpcs.delete(id);
            pending.reject(
              new Error(`Antigravity ACP 写入失败：${err.message}`),
            );
          },
        );
      } catch (err) {
        pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  const sendNotification = (
    proc: ChildProcess,
    method: string,
    params: Record<string, unknown>,
  ): void => {
    try {
      writeJsonRpc(proc, { jsonrpc: "2.0", method, params });
    } catch {
      /* 进程已退出时静默 */
    }
  };

  const respondToServerRequest = (
    proc: ChildProcess,
    msg: JsonRpcEnvelope,
  ): void => {
    if (msg.id === undefined || !msg.method) return;

    if (msg.method === "session/request_permission") {
      const rawOptions = Array.isArray(msg.params?.options)
        ? (msg.params.options as Array<{
            optionId?: string;
            kind?: string;
          }>)
        : [];
      let pickedId: string | undefined;
      if (opts.input.readOnly) {
        pickedId =
          rawOptions.find(
            (o) => o.kind === "reject_once" || o.kind === "reject_always",
          )?.optionId;
      } else {
        pickedId =
          rawOptions.find(
            (o) => o.kind === "allow_once" || o.kind === "allow_always",
          )?.optionId ?? rawOptions[0]?.optionId;
      }
      const outcome = pickedId
        ? { outcome: "selected", optionId: pickedId }
        : { outcome: "cancelled" };
      try {
        writeJsonRpc(proc, {
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome },
        });
      } catch {
        /* noop */
      }
      return;
    }

    // 未声明支持的服务端回调方法直接返回 -32601，防止 agy acp 悬挂等待
    try {
      writeJsonRpc(proc, {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      });
    } catch {
      /* noop */
    }
  };

  const handleAcpLine = (proc: ChildProcess, rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: JsonRpcEnvelope;
    try {
      msg = JSON.parse(trimmed) as JsonRpcEnvelope;
    } catch {
      return;
    }

    // 1. 服务端主动发来的请求（同时含 id 与 method，如 session/request_permission）
    if (msg.id !== undefined && typeof msg.method === "string") {
      respondToServerRequest(proc, msg);
      return;
    }

    // 2. 对客户端 RPC 请求的响应
    if (msg.id !== undefined && typeof msg.id === "number") {
      const pending = pendingRpcs.get(msg.id);
      if (!pending) return;
      pendingRpcs.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          msg.error.message || `ACP error (code=${msg.error.code ?? "unknown"})`,
        ) as Error & { rpcCode?: number };
        err.rpcCode = msg.error.code;
        pending.reject(err);
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    // 3. 服务端流式通知（session/update）
    if (msg.method === "session/update" && msg.params) {
      if (suppressingReplay) return;
      const update = msg.params.update as AcpSessionUpdatePayload | undefined;
      if (update && activeRun && !activeRun.isEnded()) {
        activeRun.onAcpUpdate(update);
      }
    }
  };

  const spawnAcpChild = (): { proc: ChildProcess; stderrLines: string[] } => {
    const args = buildAgyAcpArgs({ readOnly: opts.input.readOnly });
    const env = opts.input.omitGitToken
      ? stripHostInjectedEnvAndGitToken()
      : stripHostInjectedEnv();
    const proc = spawnFn(opts.bin, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    proc.stdin?.on("error", () => {});
    child = proc;
    sessionReady = false;
    let stdoutBuf = "";
    const stderrLines: string[] = [];

    proc.stdout?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      stdoutBuf += typeof buf === "string" ? buf : buf.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleAcpLine(proc, line);
      }
    });

    proc.stderr?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      const text = typeof buf === "string" ? buf : buf.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        stderrLines.push(t);
        if (stderrLines.length > 20) stderrLines.shift();
      }
    });

    proc.on("error", (err) => {
      if (child !== proc) return;
      child = null;
      sessionReady = false;
      rejectAllPendingRpcs(`启动 Antigravity ACP 失败：${err.message}`);
      if (activeRun && !activeRun.isEnded()) {
        activeRun.onError(`启动 Antigravity ACP 失败：${err.message}`);
      }
    });

    proc.on("close", (code) => {
      if (child !== proc) return;
      if (stdoutBuf.trim()) {
        handleAcpLine(proc, stdoutBuf);
        stdoutBuf = "";
      }
      const wasReady = sessionReady;
      child = null;
      sessionReady = false;
      const stderrTail = stderrLines.slice(-4).join(" | ");
      rejectAllPendingRpcs(
        stderrTail
          ? `Antigravity ACP 退出（code=${code}）：${stderrTail}`
          : `Antigravity ACP 意外退出（code=${code}）`,
      );
      if (!wasReady && isUnsupportedAcpSubcommandError(stderrTail)) {
        // 交给 send() 的 catch 分支执行 stream-json 自动降级，不提前结束 activeRun
        return;
      }
      if (activeRun && !activeRun.isEnded()) {
        activeRun.onProcessExit(code, stderrTail);
      }
    });

    return { proc, stderrLines };
  };

  const applySessionConfig = async (
    proc: ChildProcess,
    sid: string,
    initialConfigOptions: AcpConfigOption[],
  ): Promise<void> => {
    let configOptions = initialConfigOptions;
    const { baseModelId, rawModelId, effort } = resolveAgyModelAndEffort(
      opts.input.model,
    );

    if (baseModelId) {
      const modelOpt = configOptions.find(
        (o) => configOptionIdOf(o) === "model" || o.category === "model",
      );
      const modelConfigId = (modelOpt && configOptionIdOf(modelOpt)) || "model";
      const advertisedModels = modelOpt ? flattenConfigOptionValues(modelOpt) : [];
      const targetModel = matchAcpModelValue(
        baseModelId,
        rawModelId,
        advertisedModels,
      );
      try {
        const res = await sendRequest(proc, "session/set_config_option", {
          sessionId: sid,
          configId: modelConfigId,
          value: targetModel,
        });
        if (Array.isArray(res.configOptions)) {
          configOptions = res.configOptions as AcpConfigOption[];
        }
      } catch (err) {
        const rpcCode = (err as { rpcCode?: number }).rpcCode;
        // 兼容老实现用 session/set_model
        if (rpcCode === -32601) {
          try {
            await sendRequest(proc, "session/set_model", {
              sessionId: sid,
              modelId: targetModel,
            });
          } catch {
            /* 容忍服务端不支持动态切模型 */
          }
        }
      }
    }

    if (effort) {
      const thoughtOpt = configOptions.find(
        (o) =>
          configOptionIdOf(o) === "thought_level" ||
          o.category === "thought_level",
      );
      const thoughtConfigId =
        (thoughtOpt && configOptionIdOf(thoughtOpt)) || "thought_level";
      const advertisedLevels = thoughtOpt
        ? flattenConfigOptionValues(thoughtOpt)
        : [];
      const targetLevel = matchAcpThoughtLevel(effort, advertisedLevels);
      try {
        await sendRequest(proc, "session/set_config_option", {
          sessionId: sid,
          configId: thoughtConfigId,
          value: targetLevel,
        });
      } catch {
        /* 个别模型不支持该思考档时沿用服务端默认，不中断主流程 */
      }
    }

    if (opts.input.readOnly) {
      const modeOpt = configOptions.find(
        (o) => configOptionIdOf(o) === "mode" || o.category === "mode",
      );
      const modeConfigId = (modeOpt && configOptionIdOf(modeOpt)) || "mode";
      try {
        await sendRequest(proc, "session/set_config_option", {
          sessionId: sid,
          configId: modeConfigId,
          value: "plan",
        });
      } catch {
        /* 容忍无 plan 模式 */
      }
    }
  };

  const ensureSession = async (): Promise<{
    proc: ChildProcess;
    sessionId: string;
  }> => {
    if (
      child &&
      child.exitCode === null &&
      !child.killed &&
      sessionReady &&
      conversationId
    ) {
      return { proc: child, sessionId: conversationId };
    }

    if (child) {
      const staleChild = child;
      child = null;
      sessionReady = false;
      if (staleChild.exitCode === null && staleChild.signalCode === null) {
        killChildWithEscalation(staleChild);
      }
    }

    const { proc } = spawnAcpChild();

    await sendRequest(proc, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "flowship", version: "1.11.1" },
    });

    let sessionResult: Record<string, unknown>;
    if (conversationId) {
      suppressingReplay = true;
      try {
        try {
          sessionResult = await sendRequest(proc, "session/resume", {
            sessionId: conversationId,
            cwd: opts.cwd,
            mcpServers: [],
          });
        } catch (err) {
          const rpcCode = (err as { rpcCode?: number }).rpcCode;
          if (rpcCode === -32601) {
            try {
              sessionResult = await sendRequest(proc, "session/load", {
                sessionId: conversationId,
                cwd: opts.cwd,
                mcpServers: [],
              });
            } catch (loadErr) {
              const loadRpcCode = (loadErr as { rpcCode?: number }).rpcCode;
              if (loadRpcCode === -32002) {
                throw sessionResumeError("E_SESSION_MISSING", adapter.agentId);
              }
              throw loadErr;
            }
          } else if (rpcCode === -32002) {
            throw sessionResumeError("E_SESSION_MISSING", adapter.agentId);
          } else {
            throw err;
          }
        }
      } finally {
        suppressingReplay = false;
      }
      const returnedSid =
        typeof sessionResult.sessionId === "string" && sessionResult.sessionId
          ? sessionResult.sessionId
          : conversationId;
      handleConversationId(returnedSid);
    } else {
      sessionResult = await sendRequest(proc, "session/new", {
        cwd: opts.cwd,
        mcpServers: [],
      });
      const newSid =
        typeof sessionResult.sessionId === "string"
          ? sessionResult.sessionId.trim()
          : "";
      if (!newSid) {
        throw new Error("Antigravity ACP 未返回 sessionId");
      }
      handleConversationId(newSid);
    }

    const configOptions = Array.isArray(sessionResult.configOptions)
      ? (sessionResult.configOptions as AcpConfigOption[])
      : [];
    const activeSid = conversationId!;
    await applySessionConfig(proc, activeSid, configOptions);
    sessionReady = true;
    return { proc, sessionId: activeSid };
  };

  let streamFallbackAdapter: AntigravityAgentAdapter | null = null;

  const adapter: AntigravityAgentAdapter = {
    agentId: conversationId
      ? `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`
      : `${ANTIGRAVITY_PENDING_SESSION_PREFIX}${randomUUID()}`,

    async send(prompt: string, sendOpts: SendOptions): Promise<AgyRunAdapter> {
      if (closed) {
        throw new Error("Antigravity 会话已关闭");
      }
      if (streamFallbackAdapter) {
        const run = await streamFallbackAdapter.send(prompt, sendOpts);
        adapter.agentId = streamFallbackAdapter.agentId;
        return run;
      }
      if (activeRun && !activeRun.isEnded()) {
        throw new Error("Antigravity 当前轮次仍在运行，请等待完成或先取消后再发送");
      }

      let proc: ChildProcess | null = null;
      let currentSid: string | undefined = conversationId;
      let cancelKillTimer: ReturnType<typeof setTimeout> | null = null;
      let activeFallbackRun: AgyRunAdapter | null = null;

      const run = new AgyRunAdapter({
        ...sendOpts,
        cancelGraceMs: opts.deps.cancelGraceMs,
        onCancel: () => {
          if (activeFallbackRun) {
            void activeFallbackRun.cancel();
            return;
          }
          const target = proc ?? child;
          if (!target) return;
          if (!proc) {
            // 仍在初始化握手阶段，尚未进入 session/prompt，直接终止握手子进程
            if (target.exitCode === null && target.signalCode === null) {
              killChildWithEscalation(target);
            }
            return;
          }
          if (currentSid) {
            sendNotification(target, "session/cancel", { sessionId: currentSid });
          }
          // 若服务端未在宽限期内结束 prompt，再强杀子进程兜底
          if (!cancelKillTimer) {
            cancelKillTimer = setTimeout(() => {
              cancelKillTimer = null;
              if (target.exitCode === null && target.signalCode === null) {
                killChildWithEscalation(target);
              }
            }, Math.min(opts.deps.cancelGraceMs ?? CANCEL_WAIT_GRACE_MS, 1_500));
            cancelKillTimer.unref?.();
          }
        },
      });
      activeRun = run;

      void (async () => {
        try {
          const ready = await ensureSession();
          proc = ready.proc;
          currentSid = ready.sessionId;

          if (run.isEnded() || run.isCancelled()) {
            if (cancelKillTimer) {
              clearTimeout(cancelKillTimer);
              cancelKillTimer = null;
            }
            sendNotification(proc, "session/cancel", { sessionId: currentSid });
            if (!run.isEnded()) {
              run.onAcpPromptComplete({ stopReason: "cancelled" });
            }
            return;
          }

          const promptRes = await sendRequest(proc, "session/prompt", {
            sessionId: currentSid,
            prompt: [{ type: "text", text: prompt }],
          });
          if (cancelKillTimer) {
            clearTimeout(cancelKillTimer);
            cancelKillTimer = null;
          }
          run.onAcpPromptComplete({
            stopReason:
              typeof promptRes.stopReason === "string"
                ? promptRes.stopReason
                : undefined,
            error:
              typeof promptRes.error === "string" ? promptRes.error : undefined,
          });
        } catch (err) {
          if (cancelKillTimer) {
            clearTimeout(cancelKillTimer);
            cancelKillTimer = null;
          }
          const msg = err instanceof Error ? err.message : String(err);
          // 旧版 agy 若不支持 `acp` 子命令，自动降级为 stream-json
          if (!sessionReady && isUnsupportedAcpSubcommandError(msg) && !run.isEnded()) {
            if (run.isCancelled()) {
              run.onAcpPromptComplete({ stopReason: "cancelled" });
              return;
            }
            streamFallbackAdapter = createStreamJsonSessionAdapter({
              ...opts,
              initialConversationId: conversationId,
            });
            try {
              const fallbackRun = await streamFallbackAdapter.send(prompt, sendOpts);
              activeFallbackRun = fallbackRun;
              if (run.isCancelled()) {
                void fallbackRun.cancel();
              }
              for await (const fallbackMsg of fallbackRun.stream()) {
                run.forwardMessage(fallbackMsg);
              }
              const fallbackRes = await fallbackRun.wait();
              activeFallbackRun = null;
              adapter.agentId = streamFallbackAdapter.agentId;
              if (fallbackRes.status === "finished") {
                run.onAcpPromptComplete({ stopReason: "end_turn" });
              } else if (fallbackRes.status === "cancelled") {
                run.onAcpPromptComplete({ stopReason: "cancelled" });
              } else {
                run.onError(fallbackRes.result || "Antigravity 执行失败");
              }
              return;
            } catch (fbErr) {
              activeFallbackRun = null;
              run.onError(fbErr instanceof Error ? fbErr.message : String(fbErr));
              return;
            }
          }
          if (!run.isEnded()) {
            if (run.isCancelled()) {
              run.onAcpPromptComplete({ stopReason: "cancelled" });
            } else {
              run.onError(msg);
            }
          }
        }
      })();

      return run;
    },

    close(): void {
      if (closed) return;
      closed = true;
      if (streamFallbackAdapter) {
        streamFallbackAdapter.close();
        return;
      }
      if (activeRun && !activeRun.isEnded()) {
        void activeRun.cancel();
      }
      const proc = child;
      if (!proc) return;
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch {
        /* noop */
      }
      const timer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          killChildWithEscalation(proc);
        }
      }, 2_000);
      timer.unref?.();
    },
  };

  return adapter;
};

/**
 * 基于 `agy --input-format stream-json --output-format stream-json` 的会话适配器
 * （用于旧版 CLI 回退或显式指定 `transport: "stream-json"`）
 */
const createStreamJsonSessionAdapter = (opts: {
  bin: string;
  cwd: string;
  input: AntigravityAgentInput;
  initialConversationId?: string;
  deps: AntigravityBackendDeps;
}): AntigravityAgentAdapter => {
  const spawnFn = opts.deps.spawnProcess ?? spawn;
  let conversationId = opts.initialConversationId;
  let child: ChildProcess | null = null;
  let activeRun: AgyRunAdapter | null = null;
  let closed = false;

  const adapter: AntigravityAgentAdapter = {
    agentId: conversationId
      ? `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`
      : `${ANTIGRAVITY_PENDING_SESSION_PREFIX}${randomUUID()}`,

    async send(prompt: string, sendOpts: SendOptions): Promise<AgyRunAdapter> {
      if (closed) {
        throw new Error("Antigravity 会话已关闭");
      }
      if (activeRun && !activeRun.isEnded()) {
        throw new Error("Antigravity 当前轮次仍在运行，请等待完成或先取消后再发送");
      }
      const proc = ensureChild();
      const run = new AgyRunAdapter({
        ...sendOpts,
        cancelGraceMs: opts.deps.cancelGraceMs,
        onCancel: () => {
          killChildWithEscalation(proc);
        },
      });
      activeRun = run;

      const payload = `${JSON.stringify({
        event: "user",
        message: { content: prompt },
      })}\n`;

      try {
        if (!proc.stdin || proc.stdin.destroyed) {
          run.onError("Antigravity CLI 输入流已关闭");
        } else {
          proc.stdin.write(payload, "utf8", (err) => {
            if (err && !run.isEnded()) {
              run.onError(`向 Antigravity CLI 发送消息失败：${err.message}`);
            }
          });
        }
      } catch (err) {
        run.onError(
          `向 Antigravity CLI 发送消息失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return run;
    },

    close(): void {
      if (closed) return;
      closed = true;
      // 先把在飞 run 标成 cancelled，避免后续子进程退出将其误结算为 error
      if (activeRun && !activeRun.isEnded()) {
        void activeRun.cancel();
      }
      const proc = child;
      if (!proc) return;
      try {
        // 官方推荐关闭 stdin 让 agy 优雅收尾并保存会话
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch {
        /* noop */
      }
      const timer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          killChildWithEscalation(proc);
        }
      }, 2_000);
      timer.unref?.();
    },
  };

  const handleConversationId = (cid: string): void => {
    const trimmed = cid.trim();
    if (!trimmed || trimmed.startsWith("pending-")) return;
    const nextAgentId = `${ANTIGRAVITY_SESSION_PREFIX}${trimmed}`;
    const changed = adapter.agentId !== nextAgentId;
    conversationId = trimmed;
    adapter.agentId = nextAgentId;
    if (changed) {
      try {
        opts.input.onAgentIdResolved?.(nextAgentId);
      } catch {
        /* 回调异常不能影响主事件流 */
      }
    }
  };

  const flushLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: AgyStreamEvent;
    try {
      parsed = JSON.parse(trimmed) as AgyStreamEvent;
    } catch {
      // 忽略非 JSON 的杂散日志行
      return;
    }
    if (parsed.conversation_id && typeof parsed.conversation_id === "string") {
      handleConversationId(parsed.conversation_id.trim());
    }
    if (activeRun && !activeRun.isEnded()) {
      activeRun.onAgyEvent(parsed, handleConversationId);
    }
  };

  const ensureChild = (): ChildProcess => {
    if (child && child.exitCode === null && !child.killed) {
      return child;
    }
    const args = buildAgyStreamArgs({
      conversationId,
      model: opts.input.model,
      readOnly: opts.input.readOnly,
    });
    const env = opts.input.omitGitToken
      ? stripHostInjectedEnvAndGitToken()
      : stripHostInjectedEnv();

    const proc = spawnFn(opts.bin, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    proc.stdin?.on("error", () => {});
    child = proc;
    let stdoutBuf = "";
    const stderrLines: string[] = [];

    proc.stdout?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      stdoutBuf += typeof buf === "string" ? buf : buf.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        flushLine(line);
      }
    });

    proc.stderr?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      const text = typeof buf === "string" ? buf : buf.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        stderrLines.push(t);
        if (stderrLines.length > 20) stderrLines.shift();
      }
    });

    proc.on("error", (err) => {
      if (child !== proc) return;
      child = null;
      if (activeRun && !activeRun.isEnded()) {
        activeRun.onError(`启动 Antigravity CLI 失败：${err.message}`);
      }
    });

    proc.on("close", (code) => {
      if (child !== proc) return;
      if (stdoutBuf.trim()) {
        flushLine(stdoutBuf);
        stdoutBuf = "";
      }
      child = null;
      if (activeRun && !activeRun.isEnded()) {
        activeRun.onProcessExit(code, stderrLines.slice(-4).join(" | "));
      }
    });

    return proc;
  };

  return adapter;
};

const createSessionAdapter = (opts: {
  bin: string;
  cwd: string;
  input: AntigravityAgentInput;
  initialConversationId?: string;
  deps: AntigravityBackendDeps;
}): AntigravityAgentAdapter => {
  const transport = opts.deps.transport ?? "acp";
  if (transport === "stream-json") {
    return createStreamJsonSessionAdapter(opts);
  }
  return createAcpSessionAdapter(opts);
};

const requireAgyBinary = async (
  binaryPath: string | undefined,
  deps: AntigravityBackendDeps,
): Promise<string> => {
  const resolver = deps.resolveBinary ?? resolveAgyBinary;
  const bin = await resolver(binaryPath);
  if (!bin) {
    throw new Error(
      "未检测到 Antigravity CLI（agy），请先在「设置 → 模型 → Antigravity」一键安装并登录",
    );
  }
  return bin;
};

export const createAntigravityAgent = async (
  input: AntigravityAgentInput,
  deps: AntigravityBackendDeps = {},
): Promise<AntigravityAgentAdapter> => {
  const bin = await requireAgyBinary(input.binaryPath, deps);
  const cwd = input.local?.cwd || process.cwd();
  return createSessionAdapter({ bin, cwd, input, deps });
};

export const resumeAntigravityAgent = async (
  agentId: string,
  input: AntigravityAgentInput,
  deps: AntigravityBackendDeps = {},
): Promise<AntigravityAgentAdapter> => {
  if (!agentId.startsWith(ANTIGRAVITY_SESSION_PREFIX)) {
    throw sessionResumeError("E_SESSION_MISSING", agentId);
  }
  const rawId = stripAgyPrefix(agentId).trim();
  if (!rawId || rawId.startsWith("pending-")) {
    throw sessionResumeError("E_SESSION_MISSING", agentId);
  }
  const bin = await requireAgyBinary(input.binaryPath, deps);
  const cwd = input.local?.cwd || process.cwd();
  return createSessionAdapter({
    bin,
    cwd,
    input,
    initialConversationId: rawId,
    deps,
  });
};

/** 一次性 prompt（对应 cursor Agent.prompt，用于标题生成等轻量调用） */
export const promptOnceAntigravity = async (
  prompt: string,
  input: AntigravityAgentInput,
  deps: AntigravityBackendDeps = {},
): Promise<{ result: string }> => {
  const bin = await requireAgyBinary(input.binaryPath, deps);
  const cwd = input.local?.cwd || process.cwd();
  const args = buildAgyPromptArgs(prompt, input.model);
  const execFn = deps.execFileAsync ?? defaultExecFileAsync;
  const { stdout } = await execFn(bin, args, {
    cwd,
    env: stripHostInjectedEnvAndGitToken(),
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const trimmed = stdout.trim();
  if (!trimmed) return { result: "" };
  try {
    const parsed = JSON.parse(trimmed) as {
      response?: string;
      status?: string;
      error?: string;
    };
    if (typeof parsed.response === "string") {
      return { result: parsed.response };
    }
    if (parsed.error) {
      throw new Error(parsed.error);
    }
  } catch (err) {
    // 非 JSON 则把原文当结果；显式 parsed.error 向上抛
    if (err instanceof Error && !(err instanceof SyntaxError)) {
      throw err;
    }
  }
  return { result: trimmed };
};
