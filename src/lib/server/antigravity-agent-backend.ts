/**
 * Google Antigravity CLI（`agy`）的 Agent 后端适配器
 *
 * 契约（被 agent-backend.ts 调用）：`createAntigravityAgent` / `resumeAntigravityAgent` /
 * `promptOnceAntigravity` 返回与 `@cursor/sdk` 同形的 Agent / Run 对象（agentId / send /
 * close；run.cancel / stream / wait / id / requestId），下游事件管线零改动。
 *
 * 通信协议（https://antigravity.google/docs/cli/headless/）：
 * - 多轮会话：`agy --input-format stream-json --output-format stream-json [--conversation <id>] [--model <slug>] [--effort <level>] [--dangerously-skip-permissions | --sandbox]`
 *   - stdin NDJSON：`{"event":"user","message":{"content":"..."}}`
 *   - stdout NDJSON：`init` / `step_update` / `result`
 *   - 优雅退出：关闭 stdin
 * - 单次调用：`agy -p "<prompt>" --output-format json [--model <slug>] [--effort <level>]`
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

import { resolveAgyBinary } from "./antigravity-cli";
import {
  stripHostInjectedEnv,
  stripHostInjectedEnvAndGitToken,
} from "./host-env";
import { CANCEL_WAIT_GRACE_MS } from "./run-wait";

const defaultExecFileAsync = promisify(execFile);

export interface AntigravityAgentInput {
  kind: "antigravity";
  binaryPath?: string;
  model?: { id: string; params?: Array<{ id: string; value: string }> };
  local?: { cwd?: string; settingSources?: unknown; customTools?: unknown };
  readOnly?: boolean;
  omitGitToken?: boolean;
  taskId?: string;
  /** 收到 agy 返回的真实 conversation_id（非 pending 占位）时回调，供调用方同步内存与落盘 */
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
}

type SendOptions = {
  onDelta?: (args: { update: InteractionUpdate }) => void;
  onStep?: (args: { step: ConversationStep }) => void;
};

type RunWaitResult = {
  status: "finished" | "cancelled" | "error";
  result?: string;
};

/** `agy` stdout NDJSON 事件结构（宽松定义以兼容 CLI 版本演进） */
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

const EFFORT_PARAM_IDS = new Set([
  "effort",
  "reasoning_effort",
  "reasoningEffort",
  "thinking_level",
]);

/** 从 ModelSelection.params 里提取思考强度（如 low / medium / high） */
export const extractAgyEffort = (
  params?: Array<{ id: string; value: string }>,
): string | undefined => {
  if (!Array.isArray(params)) return undefined;
  for (const p of params) {
    if (EFFORT_PARAM_IDS.has(p.id) && p.value?.trim()) {
      return p.value.trim();
    }
  }
  return undefined;
};

/** 构造流式多轮会话的 `agy` 参数 */
export const buildAgyStreamArgs = (opts: {
  conversationId?: string;
  model?: { id: string; params?: Array<{ id: string; value: string }> };
  readOnly?: boolean;
}): string[] => {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  if (opts.conversationId) {
    args.push("--conversation", opts.conversationId);
  }
  const modelId = opts.model?.id?.trim();
  if (modelId && modelId !== "default") {
    args.push("--model", modelId);
  }
  const effort = extractAgyEffort(opts.model?.params);
  if (effort) {
    args.push("--effort", effort);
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
  const modelId = model?.id?.trim();
  if (modelId && modelId !== "default") {
    args.push("--model", modelId);
  }
  const effort = extractAgyEffort(model?.params);
  if (effort) {
    args.push("--effort", effort);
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

/**
 * 单次 `send()` 对应的 Run 适配器：把 `agy` NDJSON 事件翻译成 Flowship 的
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

  /** 处理一条 `agy` stdout NDJSON 事件 */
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
      if (su.step_type === "agent_response") {
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          if (su.text_delta.trim() !== "") this.sawOutput = true;
          this.push({
            type: "assistant",
            message: { content: [{ type: "text", text: su.text_delta }] },
          } as unknown as SDKMessage);
          this.fireDelta({
            type: "text-delta",
            text: su.text_delta,
          } as unknown as InteractionUpdate);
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
          if (!this.openTools.has(callId)) {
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
          return;
        }

        if (su.state === "DONE") {
          this.sawOutput = true;
          const cached = this.openTools.get(callId) ?? { name: toolName, args };
          if (!this.openTools.has(callId)) {
            // 如果 CLI 直接跳到 DONE（未发 ACTIVE），先补发一条 running 保证卡片闭环
            this.push({
              type: "tool_call",
              call_id: callId,
              name: cached.name,
              args: cached.args,
              status: "running",
            } as unknown as SDKMessage);
          }
          this.openTools.delete(callId);
          const hasError = Boolean(info?.error);
          const output = hasError
            ? formatToolError(info?.error)
            : (info?.output ?? "");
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
                  typeof output === "object" && output !== null
                    ? output
                    : { output },
              },
            },
          } as unknown as InteractionUpdate);
          this.fireStep({
            type: "tool",
            toolName: cached.name,
          } as unknown as ConversationStep);
        }
        return;
      }
      return;
    }

    if (ev.event === "result" && ev.result) {
      const r = ev.result;
      const status = (r.status ?? "").toUpperCase();
      // 收拢任何遗留的 running 工具卡片
      if (this.openTools.size > 0) {
        const failed = status !== "SUCCESS";
        for (const [callId, cached] of this.openTools) {
          this.push({
            type: "tool_call",
            call_id: callId,
            name: cached.name,
            args: cached.args,
            status: failed ? "error" : "completed",
            result: failed ? (r.error || "执行中断") : "",
          } as unknown as SDKMessage);
        }
        this.openTools.clear();
      }

      if (status === "SUCCESS") {
        // 某些版本可能只在 result.response 里给全文、不发 text_delta
        if (
          !this.sawOutput &&
          typeof r.response === "string" &&
          r.response.trim().length > 0
        ) {
          this.sawOutput = true;
          this.push({
            type: "assistant",
            message: { content: [{ type: "text", text: r.response }] },
          } as unknown as SDKMessage);
          this.fireDelta({
            type: "text-delta",
            text: r.response,
          } as unknown as InteractionUpdate);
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
        result: r.error?.trim() || `Antigravity 执行失败（status=${status || "UNKNOWN"}）`,
      });
    }
  }

  /** 子进程异常退出或启动失败时收尾 */
  onProcessExit(code: number | null, stderrTail: string): void {
    if (this.ended) return;
    if (this.cancelled) {
      this.settle({ status: "cancelled" });
      return;
    }
    if (code === 0 && this.sawOutput) {
      this.settle({ status: "finished" });
      return;
    }
    const detail = stderrTail.trim();
    this.settle({
      status: "error",
      result: detail
        ? `Antigravity CLI 退出（code=${code}）：${detail}`
        : `Antigravity CLI 意外退出（code=${code}）`,
    });
  }

  onError(message: string): void {
    this.settle({ status: "error", result: message });
  }

  cancel(): Promise<void> {
    this.cancelled = true;
    if (!this.ended && !this.cancelEscapeTimer) {
      this.cancelEscapeTimer = setTimeout(() => {
        this.cancelEscapeTimer = null;
        if (this.ended) return;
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

const createSessionAdapter = (opts: {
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
          killChild(proc);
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
          killChild(proc);
        }
      }, 2_000);
      timer.unref?.();
    },
  };

  const killChild = (proc: ChildProcess): void => {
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
