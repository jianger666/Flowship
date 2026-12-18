import type { ActionRecord } from "./task-models";

// ===========================================
// 上下文文档（V0.3、V0.6.0.1 加 image 类型）
// ===========================================
//
// 用户在任务详情页随时加 / 删上下文（飞书文档 URL / 本地路径 / 自由文本 / 截图）、
// agent 在 super-prompt 里看到清单、但内容不全量 inject：
//  - url 类型：agent 用飞书工具（MCP / 内置 CLI）/ fetch 按需拉
//  - path 类型：agent 用 SDK 内置 `read` 工具按需读
//  - text 类型：内容 ≤ 1000 字默认直接 inject、> 1000 字截断
//  - image 类型（V0.6.0.1）：content 是图片绝对路径、agent 用 `read` 工具读、SDK 自动转 vision

export type TaskContextDocType = "url" | "path" | "text" | "image";

export interface TaskContextDoc {
  id: string;
  title: string;
  content: string;
  type: TaskContextDocType;
  createdAt: number;
}

// ===========================================
// 事件流（V0.6：phase_* → action_*）
// ===========================================

export type EventKind =
  | "info"
  | "thinking"
  | "action_start"
  | "action_ack"
  | "tool_call"
  /**
   * 工具执行完成结果（与 tool_call 靠 meta.callId 配对）。
   * 落盘进 events.jsonl。meta 见下方 ToolResultEventMeta。
   */
  | "tool_result"
  /**
   * shell 输出流式增量（ephemeral）。
   * **只走 SSE publish、绝不 append 进 events.jsonl**（防日志爆炸）；
   * 完整输出以同 callId 的 tool_result.meta.output 为准。
   * meta: { callId: string; chunk: string }
   */
  | "tool_output_delta"
  | "user_reply"
  | "assistant_message"
  | "ask_user_request"
  | "ask_user_reply"
  | "error";

/**
 * SSE 控制帧（纯内存 publish、不落 events.jsonl）。
 * 队首 strict 落盘失败时整队作废；前端按 itemIds 精确清除 / 标错 pending。
 * wire 形态：`{ type: "queue_failed", itemIds, reason }`（watch-task 外发）。
 */
export type QueueFailedSseEnvelope = {
  type: "queue_failed";
  itemIds: string[];
  /**
   * 机器可读原因：persist_failed / no_session / task_gone / flush_error
   */
  reason: string;
};

/**
 * watch bootstrap 轻量信封——当前服务端 queue 存活 itemIds（队内 + in-flight）
 * + 有界 recentSettled ledger（断线错过 queue_failed 时可重放对账）。
 * 纯内存快照、不落盘。
 */
export type QueueStateSseEnvelope = {
  type: "queue_state";
  itemIds: string[];
  /** 有界终态 ledger，重连 bootstrap 重放 */
  recentSettled?: Array<{ itemId: string; outcome: string }>;
};

/**
 * tool_result 事件的 meta 契约（批 B 前端按此渲染可展开工具结果 / inline diff）。
 *
 * | 字段 | 类型 | 说明 |
 * |---|---|---|
 * | callId | string | 与 tool_call / tool_output_delta 配对（= SDK call_id） |
 * | name | string | 归一化工具名；MCP 为 `mcp:<server>:<tool>`（名字里的 `:` / `%` 转义成 `%3A` / `%25`，避免 server `a:b` + tool `c` 与 server `a` + tool `b:c` 撞成同一个名字） |
 * | status | "success" \| "error" \| "interrupted" | 完成态；interrupted = run 终结时未收到 SDK 完成帧 |
 * | output | string | 结果文本，上限 8KB（UTF-8 字节）；超限截断 |
 * | truncated | boolean? | output 被截断时为 true |
 * | fullPath | string? | 截断时全量相对路径 `tool-outputs/<callId>.txt` |
 * | exitCode | number? | 仅 shell |
 * | executionTime | number? | 仅 shell，SDK ms |
 * | filePath | string? | 仅 edit / write |
 * | diff | string? | 仅 edit（SDK diffString / unified），上限 16KB（UTF-8 字节） |
 * | diffTruncated | boolean? | diff 被截断 |
 */
export type ToolResultEventMeta = {
  callId: string;
  name: string;
  status: "success" | "error" | "interrupted";
  output: string;
  truncated?: boolean;
  fullPath?: string;
  exitCode?: number;
  executionTime?: number;
  filePath?: string;
  diff?: string;
  diffTruncated?: boolean;
};

/** tool_output_delta 的 meta（ephemeral SSE only） */
export type ToolOutputDeltaEventMeta = {
  callId: string;
  chunk: string;
};

// ask_user 单条问题
export interface AskUserQuestion {
  id: string;
  question: string;
  options?: Array<{ id: string; label: string }>;
  allowText?: boolean;
}

// 用户对单条问题的回答
export interface AskUserAnswer {
  questionId: string;
  answer: string;
  optionId?: string;
}

/**
 * 事件流单条事件
 *
 * V0.6 改：原 `phase?: PhaseId` 改为 `actionId?: string`、指向 ActionRecord.id。
 */
export interface TaskEvent {
  id: string;
  ts: number;
  /**
   * per-task 进程内单调序号（写 jsonl 时在 append 链内发号）。
   * 旧事件无此字段；读取端容忍 undefined。前端本轮不排序、供后续兜底。
   */
  seq?: number;
  kind: EventKind;
  actionId?: string;
  text: string;
  meta?: Record<string, unknown>;
}

// ===========================================
// Artifact 修订快照（V0.5.12 沿用）
// ===========================================
//
// - timestamp：snapshot 时刻（ms epoch）
// - path：相对 `data/tasks/<id>/` 的路径、如 `actions/.revisions/act_3/2026-05-25T05-44-39-123Z.md`
//   完整路径在服务端拼回 `path.join(taskDir(id), rev.path)`、防路径穿越
// - size：字节数、UI dropdown 展示「这条快照大小」无需拉文件
export interface ArtifactRevision {
  timestamp: number;
  path: string;
  size: number;
}

