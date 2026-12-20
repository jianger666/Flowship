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
import { StringDecoder } from "node:string_decoder";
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
  buildAcpMcpServers,
  startFlowshipMcpBridge,
  stripFlowshipMcpToolPrefix,
  type FlowshipMcpBridgeHandle,
  type FlowshipMcpBridgeOptions,
} from "./antigravity-mcp-bridge";
import {
  stripHostInjectedEnv,
  stripHostInjectedEnvAndGitToken,
} from "./host-env";
import { CANCEL_WAIT_GRACE_MS } from "./run-wait";
import { interruptWaits } from "./session-wait";

const defaultExecFileAsync = promisify(execFile);

export type AntigravityTransport = "acp" | "stream-json";

export interface AntigravityAgentInput {
  kind: "antigravity";
  binaryPath?: string;
  model?: { id: string; params?: Array<{ id: string; value: string }> };
  local?: { cwd?: string; settingSources?: unknown; customTools?: unknown };
  /** Flowship 解析后的用户 MCP 服务器配置（Record<string, McpServerConfig>） */
  mcpServers?: unknown;
  /** 会话身份；有值且非只读时，启动本地 Loopback MCP 桥暴露 Flowship 全部自有工具 */
  callerToken?: string;
  /** 只挂这些名字的 Flowship 系统工具（不传 = 全挂） */
  systemToolNames?: readonly string[];
  readOnly?: boolean;
  omitGitToken?: boolean;
  taskId?: string;
  /** 收到 agy 返回的真实 conversation_id / sessionId（非 pending 占位）时回调 */
  onAgentIdResolved?: (agentId: string) => void;
  /** 向用户展示的降级/配置提示（如 ACP 降级 stream-json、思考档回退默认） */
  onNotice?: (message: string) => void;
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
  /** ACP 握手阶段单个 RPC（initialize / session/new / session/resume / set_config_option）超时上限（默认 30s） */
  handshakeTimeoutMs?: number;
  /** 指定传输模式（默认 `"acp"`，支持原生实时思考流；旧版 CLI 自动回退 `"stream-json"`） */
  transport?: AntigravityTransport;
  /** 测试注入自定义 Flowship MCP 桥接启动器 */
  startMcpBridge?: (opts: FlowshipMcpBridgeOptions) => Promise<FlowshipMcpBridgeHandle>;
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
  locations?: Array<{ path?: string; line?: number }>;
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

const ACP_TOOL_IDENTIFIER_MAP: Record<string, string> = {
  bash: "shell",
  shell: "shell",
  sh: "shell",
  exec: "shell",
  execute: "shell",
  execute_command: "shell",
  run_command: "shell",
  run_shell_command: "shell",
  terminal: "shell",
  read: "read",
  read_file: "read",
  readfile: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  edit: "edit",
  edit_file: "edit",
  editfile: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  patch: "edit",
  apply_patch: "edit",
  str_replace: "edit",
  str_replace_editor: "edit",
  write: "write",
  write_file: "write",
  writefile: "write",
  write_to_file: "write",
  create_file: "write",
  delete: "delete",
  delete_file: "delete",
  remove_file: "delete",
  grep: "grep",
  grep_search: "grep",
  ripgrep: "grep",
  search_files: "grep",
  codebase_search: "grep",
  glob: "glob",
  find_by_name: "glob",
  find_files: "glob",
  file_search: "glob",
  list_dir: "list_dir",
  listdir: "list_dir",
  ls: "list_dir",
  list_directory: "list_dir",
  list_files: "list_dir",
  web_search: "web_search",
  search_web: "web_search",
  google_search: "web_search",
  web_fetch: "web_fetch",
  read_url_content: "web_fetch",
  fetch_url: "web_fetch",
  fetch: "web_fetch",
  todo_write: "todo_write",
  write_todos: "todo_write",
  update_todos: "todo_write",
};

const mapKnownAcpToolIdentifier = (raw: string | undefined): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const mapped = ACP_TOOL_IDENTIFIER_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (/^[\w.:-]+$/.test(trimmed)) return trimmed;
  return undefined;
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const pickNonEmptyString = (
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined => {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
};

/**
 * 把 ACP `tool_call` / `tool_call_update` 归一化成 Flowship `tool-display.ts` 认识的标准工具名。
 * 绝不把人类可读的 `update.title`（例如 `File src/...` 或原始 shell 命令）当成工具名，
 * 避免破坏 `读取了 N 个文件` 分组、`$ <cmd>` 摘要、IDE 路径跳转与底部状态文案。
 */
export const normalizeAcpToolName = (
  update: AcpSessionUpdatePayload,
  existingName?: string,
): string => {
  const flowshipFromName = stripFlowshipMcpToolPrefix(update.name);
  if (flowshipFromName) return flowshipFromName;

  const fromName = mapKnownAcpToolIdentifier(update.name);
  if (fromName) return fromName;

  const kind = (update.kind ?? "").trim().toLowerCase();
  const title = typeof update.title === "string" ? update.title.trim() : "";
  const titleLower = title.toLowerCase();

  const flowshipFromTitle = stripFlowshipMcpToolPrefix(title);
  if (flowshipFromTitle) return flowshipFromTitle;

  // 已缓存精确工具名（如 submit_work / browser_* / ask_user / wait）时，不被后续 update 的泛化 kind 覆盖
  if (existingName && existingName !== "tool") return existingName;

  if (kind === "execute") return "shell";
  if (kind === "read") return "read";
  if (kind === "edit" || kind === "move") {
    if (/^(?:write|create)\b/i.test(title)) return "write";
    return "edit";
  }
  if (kind === "delete") return "delete";
  if (kind === "fetch") return "web_fetch";
  if (kind === "think") return "think";
  if (kind === "search") {
    if (titleLower.includes("web")) return "web_search";
    if (/^(?:list|ls|dir)\b/i.test(title)) return "list_dir";
    if (/^(?:glob|find)\b/i.test(title)) return "glob";
    return "grep";
  }

  const fromTitleId = mapKnownAcpToolIdentifier(title);
  if (fromTitleId) return fromTitleId;

  if (/^(?:file|read|view)\s+/i.test(title)) return "read";
  if (/^(?:edit|modify|patch|update)\s+/i.test(title)) return "edit";
  if (/^(?:write|create)\s+/i.test(title)) return "write";
  if (/^(?:delete|remove)\s+/i.test(title)) return "delete";

  if (
    isPlainRecord(update.rawInput) &&
    pickNonEmptyString(update.rawInput, ["command", "cmd", "CommandLine"])
  ) {
    return "shell";
  }

  if (existingName && existingName !== "tool") return existingName;
  return "tool";
};

/**
 * 把 ACP `rawInput` / `locations` / `title` 补齐成 Flowship 认识的标准 args 字段
 * （`command` / `path` / `pattern` / `query` / `url`），供 `tool-display.ts` 渲染摘要与链接。
 */
export const normalizeAcpToolArgs = (
  toolName: string,
  update: AcpSessionUpdatePayload,
  existingArgs?: unknown,
): unknown => {
  const incoming =
    update.rawInput !== undefined
      ? update.rawInput
      : update.input !== undefined
        ? update.input
        : undefined;

  if (
    incoming !== undefined &&
    !isPlainRecord(incoming) &&
    !isPlainRecord(existingArgs)
  ) {
    return incoming;
  }

  const args: Record<string, unknown> = {
    ...(isPlainRecord(existingArgs) ? existingArgs : {}),
    ...(isPlainRecord(incoming) ? incoming : {}),
  };

  const title = typeof update.title === "string" ? update.title.trim() : "";
  const firstLocationPath = Array.isArray(update.locations)
    ? update.locations.find(
        (loc) => typeof loc?.path === "string" && loc.path.trim().length > 0,
      )?.path?.trim()
    : undefined;

  if (!pickNonEmptyString(args, ["command", "cmd"])) {
    const altCmd = pickNonEmptyString(args, ["CommandLine", "commandLine"]);
    if (altCmd) args.command = altCmd;
  }
  if (!pickNonEmptyString(args, ["path", "file_path", "filePath", "target_file"])) {
    const altPath = pickNonEmptyString(args, [
      "AbsolutePath",
      "TargetFile",
      "SearchPath",
      "DirectoryPath",
    ]);
    if (altPath) args.path = altPath;
  }
  if (!pickNonEmptyString(args, ["pattern", "regex", "query"])) {
    const altPattern = pickNonEmptyString(args, ["Pattern", "Query"]);
    if (altPattern) args.pattern = altPattern;
  }
  if (!pickNonEmptyString(args, ["url"])) {
    const altUrl = pickNonEmptyString(args, ["Url", "URL"]);
    if (altUrl) args.url = altUrl;
  }

  if (toolName === "shell") {
    if (
      !pickNonEmptyString(args, ["command", "cmd"]) &&
      title &&
      !(title.toLowerCase() in ACP_TOOL_IDENTIFIER_MAP)
    ) {
      args.command = title;
    }
  } else if (
    toolName === "read" ||
    toolName === "edit" ||
    toolName === "write" ||
    toolName === "delete"
  ) {
    if (
      !pickNonEmptyString(args, [
        "path",
        "file_path",
        "filePath",
        "target_file",
      ])
    ) {
      const stripped = title.match(
        /^(?:file|read|view|edit|modify|patch|write|create|delete|remove)\s+(.+)$/i,
      )?.[1]?.trim();
      const pathVal = firstLocationPath || stripped;
      if (pathVal) args.path = pathVal;
    }
  } else if (
    toolName === "grep" ||
    toolName === "glob" ||
    toolName === "list_dir"
  ) {
    if (!pickNonEmptyString(args, ["path"]) && firstLocationPath) {
      args.path = firstLocationPath;
    }
    if (
      toolName === "grep" &&
      !pickNonEmptyString(args, ["pattern", "regex", "query"]) &&
      title &&
      !(title.toLowerCase() in ACP_TOOL_IDENTIFIER_MAP)
    ) {
      args.pattern = title.replace(/^(?:search|grep|find)\s+/i, "").trim();
    } else if (
      toolName === "glob" &&
      !pickNonEmptyString(args, ["globPattern", "glob_pattern", "pattern", "path"]) &&
      title &&
      !(title.toLowerCase() in ACP_TOOL_IDENTIFIER_MAP)
    ) {
      args.pattern = title.replace(/^(?:glob|find)\s+/i, "").trim();
    } else if (
      toolName === "list_dir" &&
      !pickNonEmptyString(args, ["path"]) &&
      title &&
      !(title.toLowerCase() in ACP_TOOL_IDENTIFIER_MAP)
    ) {
      args.path = title.replace(/^(?:list|ls|dir|directory)\s+/i, "").trim();
    }
  } else if (toolName === "web_fetch") {
    if (!pickNonEmptyString(args, ["url"]) && /^https?:\/\//i.test(title)) {
      args.url = title;
    }
  } else if (toolName === "web_search") {
    if (
      !pickNonEmptyString(args, ["query"]) &&
      title &&
      !(title.toLowerCase() in ACP_TOOL_IDENTIFIER_MAP)
    ) {
      args.query = title.replace(/^(?:web\s+search|search)\s+/i, "").trim();
    }
  }

  return args;
};

/**
 * 解包 ACP 工具返回：`agy acp` 常把 shell/read 输出包在 `{ output: "..." }` 或
 * `{ stdout, stderr }` 里；解成纯文本，避免落盘与摘要行出现原始 JSON `{"output":"..."}`。
 */
export const extractAcpToolOutput = (
  update: AcpSessionUpdatePayload,
): unknown => {
  const raw = update.rawOutput;
  if (typeof raw === "string") return raw;
  if (isPlainRecord(raw)) {
    if (typeof raw.output === "string") return raw.output;
    const stdout = typeof raw.stdout === "string" ? raw.stdout : "";
    const stderr = typeof raw.stderr === "string" ? raw.stderr : "";
    if (stdout || stderr) {
      return [stdout, stderr].filter(Boolean).join("\n");
    }
    if (typeof raw.text === "string") return raw.text;
    if (raw.content !== undefined) {
      const nested = extractAcpContentText(raw.content);
      if (nested) return nested;
    }
    if (typeof raw.error === "string") return raw.error;
  } else if (Array.isArray(raw)) {
    const text = extractAcpContentText(raw);
    if (text) return text;
  }

  const contentText = extractAcpContentText(update.content);
  if (contentText) return contentText;
  return raw ?? "";
};

const hasAcpToolErrorPayload = (update: AcpSessionUpdatePayload): boolean => {
  if (isPlainRecord(update.rawOutput) && update.rawOutput.isError === true) {
    return true;
  }
  if (isPlainRecord(update.content) && update.content.isError === true) {
    return true;
  }
  return false;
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
  private buffer: Array<SDKMessage | undefined> = [];
  private bufferHead = 0;
  private wakers: Array<() => void> = [];
  private openTools = new Map<string, { name: string; args: unknown }>();
  private nextSyntheticToolId = 0;
  private ended = false;
  private cancelled = false;
  private sawOutput = false;
  private requireExplicitTerminal: boolean;
  status: "running" | "finished" | "cancelled" | "error" = "running";
  private statusListeners = new Set<
    (status: "running" | "finished" | "cancelled" | "error") => void
  >();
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
      /** ACP 模式下必须收到显式 session/prompt 终态；进程提前退出一律按异常处理 */
      requireExplicitTerminal?: boolean;
    },
  ) {
    this.id = `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.requestId = this.id;
    this.onDelta = opts.onDelta;
    this.onStep = opts.onStep;
    this.onCancel = opts.onCancel;
    this.requireExplicitTerminal = opts.requireExplicitTerminal === true;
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

  onDidChangeStatus(
    cb: (status: "running" | "finished" | "cancelled" | "error") => void,
  ): () => void {
    if (this.ended) return () => {};
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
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
      this.fireDelta({
        type: "tool-call-started",
        callId,
        toolCall: {
          type: cached.name,
          args: { toolName: cached.name },
        },
      } as unknown as InteractionUpdate);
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
    this.status = result.status;
    if (this.cancelEscapeTimer) {
      clearTimeout(this.cancelEscapeTimer);
      this.cancelEscapeTimer = null;
    }
    const listeners = [...this.statusListeners];
    this.statusListeners.clear();
    for (const cb of listeners) {
      try {
        cb(result.status);
      } catch {
        /* noop */
      }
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
      let callId = update.toolCallId;
      if (!callId) {
        if (kind === "tool_call_update" && this.openTools.size > 0) {
          const keys = Array.from(this.openTools.keys());
          callId = keys[keys.length - 1];
        } else {
          callId = `agy-acp-tool-${++this.nextSyntheticToolId}`;
        }
      }
      const existing = this.openTools.get(callId);
      const toolName = normalizeAcpToolName(update, existing?.name);
      const args = normalizeAcpToolArgs(toolName, update, existing?.args);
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
        const hasError =
          status === "failed" ||
          status === "error" ||
          status === "cancelled" ||
          hasAcpToolErrorPayload(update);
        const rawOutput = extractAcpToolOutput(update);
        const output =
          status === "cancelled" && rawOutput === "" ? "已取消" : rawOutput;
        this.emitToolFinish(callId, toolName, args, hasError, output);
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
          `agy-step-${typeof su.step_index === "number" ? su.step_index : ++this.nextSyntheticToolId}`;
        const rawToolName = info?.name || su.tool_name || "tool";
        const toolName = stripFlowshipMcpToolPrefix(rawToolName) ?? rawToolName;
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
    if (
      !this.requireExplicitTerminal &&
      code === 0 &&
      this.sawOutput &&
      this.openTools.size === 0
    ) {
      this.flushDanglingTools(false);
      this.settle({ status: "finished" });
      return;
    }
    const detail = stderrTail.trim();
    const fallbackReason = this.requireExplicitTerminal
      ? "Antigravity ACP 进程在完成响应前意外退出"
      : this.openTools.size > 0
        ? "Antigravity CLI 在工具调用未完成时提前退出"
        : "Antigravity CLI 意外退出";
    this.flushDanglingTools(true, detail || fallbackReason);
    this.settle({
      status: "error",
      result: detail
        ? `Antigravity CLI 退出（code=${code}）：${detail}`
        : `${fallbackReason}（code=${code}）`,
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
    for (;;) {
      if (this.bufferHead < this.buffer.length) {
        const msg = this.buffer[this.bufferHead] as SDKMessage;
        this.buffer[this.bufferHead] = undefined;
        this.bufferHead += 1;
        if (this.bufferHead >= 256 && this.bufferHead * 2 >= this.buffer.length) {
          this.buffer = this.buffer.slice(this.bufferHead);
          this.bufferHead = 0;
        }
        yield msg;
        continue;
      }
      if (this.ended) {
        if (this.buffer.length > 0) {
          this.buffer = [];
          this.bufferHead = 0;
        }
        return;
      }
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
  const waitScope = `wait-scope:${randomUUID()}`;
  let conversationId = opts.initialConversationId;
  let child: ChildProcess | null = null;
  let sessionReady = false;
  let suppressingReplay = false;
  let activeRun: AgyRunAdapter | null = null;
  let closed = false;
  let nextRpcId = 1;
  let mcpBridge: FlowshipMcpBridgeHandle | null = null;
  let mcpBridgePromise: Promise<FlowshipMcpBridgeHandle | null> | null = null;
  let mcpBridgeGeneration = 0;

  const ensureMcpBridge = async (): Promise<FlowshipMcpBridgeHandle | null> => {
    if (closed || !opts.input.callerToken || opts.input.readOnly) {
      return null;
    }
    if (mcpBridge) return mcpBridge;
    if (!mcpBridgePromise) {
      const gen = ++mcpBridgeGeneration;
      const starter = opts.deps.startMcpBridge ?? startFlowshipMcpBridge;
      mcpBridgePromise = starter({
        callerToken: opts.input.callerToken,
        ...(opts.input.taskId ? { taskId: opts.input.taskId } : {}),
        waitScope,
        ...(opts.input.systemToolNames
          ? { systemToolNames: opts.input.systemToolNames }
          : {}),
      })
        .then(async (handle) => {
          if (closed || gen !== mcpBridgeGeneration) {
            await handle.close().catch(() => {});
            return null;
          }
          mcpBridge = handle;
          return handle;
        })
        .catch((err) => {
          if (gen === mcpBridgeGeneration) {
            mcpBridgePromise = null;
          }
          throw err;
        });
    }
    return mcpBridgePromise;
  };

  const closeMcpBridge = (): void => {
    mcpBridgeGeneration += 1;
    mcpBridgePromise = null;
    const handle = mcpBridge;
    mcpBridge = null;
    if (handle) {
      void handle.close().catch(() => {});
    }
  };

  const handshakeTimeoutMs = opts.deps.handshakeTimeoutMs ?? 30_000;

  interface PendingRpc {
    resolve: (res: Record<string, unknown>) => void;
    reject: (err: Error & { rpcCode?: number }) => void;
    timer?: ReturnType<typeof setTimeout>;
  }
  const pendingRpcs = new Map<number, PendingRpc>();

  const rejectAllPendingRpcs = (message: string): void => {
    for (const [id, p] of pendingRpcs) {
      if (p.timer) clearTimeout(p.timer);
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
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextRpcId++;
      const entry: PendingRpc = { resolve, reject };
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const pending = pendingRpcs.get(id);
          if (!pending) return;
          pendingRpcs.delete(id);
          if (child === proc) {
            child = null;
            sessionReady = false;
            closeMcpBridge();
            if (proc.exitCode === null && proc.signalCode === null) {
              killChildWithEscalation(proc);
            }
          }
          pending.reject(
            new Error(`Antigravity ACP ${method} 超时（${timeoutMs}ms）`),
          );
        }, timeoutMs);
        entry.timer.unref?.();
      }
      pendingRpcs.set(id, entry);
      try {
        writeJsonRpc(
          proc,
          { jsonrpc: "2.0", id, method, params },
          (err) => {
            const pending = pendingRpcs.get(id);
            if (!pending) return;
            if (pending.timer) clearTimeout(pending.timer);
            pendingRpcs.delete(id);
            pending.reject(
              new Error(`Antigravity ACP 写入失败：${err.message}`),
            );
          },
        );
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer);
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
      if (pending.timer) clearTimeout(pending.timer);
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
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    let stderrBuf = "";
    const stderrLines: string[] = [];
    const pushStderrLines = (text: string) => {
      stderrBuf += text;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        stderrLines.push(t);
        if (stderrLines.length > 20) stderrLines.shift();
      }
    };

    proc.stdout?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      stdoutBuf += typeof buf === "string" ? buf : stdoutDecoder.write(buf);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleAcpLine(proc, line);
      }
    });

    proc.stderr?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      pushStderrLines(typeof buf === "string" ? buf : stderrDecoder.write(buf));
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
      stdoutBuf += stdoutDecoder.end();
      if (stdoutBuf.trim()) {
        handleAcpLine(proc, stdoutBuf);
        stdoutBuf = "";
      }
      const stderrRest = (stderrBuf + stderrDecoder.end()).trim();
      stderrBuf = "";
      if (stderrRest) {
        stderrLines.push(stderrRest);
        if (stderrLines.length > 20) stderrLines.shift();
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
      const alreadySelected =
        typeof modelOpt?.currentValue === "string" &&
        modelOpt.currentValue.trim() === targetModel;
      try {
        const res = await sendRequest(
          proc,
          "session/set_config_option",
          {
            sessionId: sid,
            configId: modelConfigId,
            value: targetModel,
          },
          handshakeTimeoutMs,
        );
        if (Array.isArray(res.configOptions)) {
          configOptions = res.configOptions as AcpConfigOption[];
        }
      } catch (err) {
        const rpcCode = (err as { rpcCode?: number }).rpcCode;
        // 兼容老实现用 session/set_model
        if (rpcCode === -32601) {
          try {
            await sendRequest(
              proc,
              "session/set_model",
              {
                sessionId: sid,
                modelId: targetModel,
              },
              handshakeTimeoutMs,
            );
          } catch (setModelErr) {
            if (!alreadySelected) {
              const detail =
                setModelErr instanceof Error
                  ? setModelErr.message
                  : String(setModelErr);
              throw new Error(
                `Antigravity 切换模型 ${targetModel} 失败：${detail}`,
              );
            }
          }
        } else if (!alreadySelected) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`Antigravity 切换模型 ${targetModel} 失败：${detail}`);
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
        await sendRequest(
          proc,
          "session/set_config_option",
          {
            sessionId: sid,
            configId: thoughtConfigId,
            value: targetLevel,
          },
          handshakeTimeoutMs,
        );
      } catch {
        /* 个别模型不支持该思考档时沿用服务端默认，并向用户提示 */
        try {
          opts.input.onNotice?.(
            `⚠️ 当前模型不支持思考档「${targetLevel}」，已回退为服务端默认思考档。`,
          );
        } catch {
          /* 通知回调异常不能影响主流程 */
        }
      }
    }

    if (opts.input.readOnly) {
      const modeOpt = configOptions.find(
        (o) => configOptionIdOf(o) === "mode" || o.category === "mode",
      );
      const modeConfigId = (modeOpt && configOptionIdOf(modeOpt)) || "mode";
      try {
        await sendRequest(
          proc,
          "session/set_config_option",
          {
            sessionId: sid,
            configId: modeConfigId,
            value: "plan",
          },
          handshakeTimeoutMs,
        );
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
      rejectAllPendingRpcs("Antigravity ACP 会话已重置");
      if (staleChild.exitCode === null && staleChild.signalCode === null) {
        killChildWithEscalation(staleChild);
      }
    }

    const { proc } = spawnAcpChild();

    await sendRequest(
      proc,
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "flowship", version: "1.11.2" },
      },
      handshakeTimeoutMs,
    );

    const bridge = await ensureMcpBridge();
    const acpMcpServers = opts.input.readOnly
      ? []
      : buildAcpMcpServers(opts.input.mcpServers, bridge?.serverConfig);

    let sessionResult: Record<string, unknown>;
    if (conversationId) {
      suppressingReplay = true;
      try {
        try {
          sessionResult = await sendRequest(
            proc,
            "session/resume",
            {
              sessionId: conversationId,
              cwd: opts.cwd,
              mcpServers: acpMcpServers,
            },
            handshakeTimeoutMs,
          );
        } catch (err) {
          const rpcCode = (err as { rpcCode?: number }).rpcCode;
          if (rpcCode === -32601) {
            try {
              sessionResult = await sendRequest(
                proc,
                "session/load",
                {
                  sessionId: conversationId,
                  cwd: opts.cwd,
                  mcpServers: acpMcpServers,
                },
                handshakeTimeoutMs,
              );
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
      sessionResult = await sendRequest(
        proc,
        "session/new",
        {
          cwd: opts.cwd,
          mcpServers: acpMcpServers,
        },
        handshakeTimeoutMs,
      );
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
        requireExplicitTerminal: true,
        onCancel: () => {
          interruptWaits(waitScope, "cancel");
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
      run.onDidChangeStatus(() => {
        if (activeRun === run) activeRun = null;
      });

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
          // 旧版 agy 若不支持 `acp` 子命令：formal Task 强依赖 submit_work / Flowship 工具，直接 fail-fast 报错；
          // 其它模式降级到 stream-json 时显式告警，避免静默失去工具能力（A8）。
          if (!sessionReady && isUnsupportedAcpSubcommandError(msg) && !run.isEnded()) {
            closeMcpBridge();
            if (run.isCancelled()) {
              run.onAcpPromptComplete({ stopReason: "cancelled" });
              return;
            }
            if (opts.input.callerToken && !opts.input.systemToolNames) {
              run.onError(
                "当前 agy CLI 不支持 ACP 子命令，无法挂载 Flowship 工具（submit_work / ask_user / submit_mr 等）；请升级 agy CLI 或切换到其它模型后端。",
              );
              return;
            }
            if (opts.input.callerToken) {
              const noticeText =
                "⚠️ 当前 agy CLI 不支持 ACP，已降级到 stream-json：本会话将无法使用 Flowship 平台工具（ask_user / wait / schedule / submit_mr / browser_* / desktop_*）及用户 MCP。";
              console.warn(`[antigravity-agent-backend] ${noticeText}`);
              try {
                opts.input.onNotice?.(noticeText);
              } catch {
                /* 通知回调异常不能影响主流程 */
              }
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
      interruptWaits(waitScope, "cancel");
      closeMcpBridge();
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
      run.onDidChangeStatus(() => {
        if (activeRun === run) activeRun = null;
      });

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
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    let stderrBuf = "";
    const stderrLines: string[] = [];
    const pushStderrLines = (text: string) => {
      stderrBuf += text;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        stderrLines.push(t);
        if (stderrLines.length > 20) stderrLines.shift();
      }
    };

    proc.stdout?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      stdoutBuf += typeof buf === "string" ? buf : stdoutDecoder.write(buf);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        flushLine(line);
      }
    });

    proc.stderr?.on("data", (buf: Buffer | string) => {
      if (child !== proc) return;
      pushStderrLines(typeof buf === "string" ? buf : stderrDecoder.write(buf));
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
      stdoutBuf += stdoutDecoder.end();
      if (stdoutBuf.trim()) {
        flushLine(stdoutBuf);
        stdoutBuf = "";
      }
      const stderrRest = (stderrBuf + stderrDecoder.end()).trim();
      stderrBuf = "";
      if (stderrRest) {
        stderrLines.push(stderrRest);
        if (stderrLines.length > 20) stderrLines.shift();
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
