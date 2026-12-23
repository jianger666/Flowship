/**
 * 回合级全局记忆桥接层：统一给 chat-runner / chat-inject / task-runner / task-question-inject / one-shot 使用。
 *
 * 职责：
 * - 从 Task + settings 规范化 recipientKey（providerId + endpoint）
 * - 统一校验窗口级控制位（memoryPrivate / memoryExcluded / memoryTemporary）与触发来源
 * - 执行明确「记住 / 更新 / 忘掉」指令处理 + 异步记忆召回计划准备（超时/异常全 fail-open）
 * - 提供 reserveExposure / checkBeforeSend / settle 的轻量包装
 */

import { randomBytes } from "node:crypto";
import type { Task } from "@/lib/types";
import { migrateProviderSettings } from "@/lib/agent-provider";
import { readSettingsFile } from "../settings-fs";
import type {
  MemoryChannel,
  MemoryPlan,
  MemoryTrigger,
  MemoryTurn,
} from "./contracts";
import { normalizeRecipientKey } from "./policy";
import { memoryService } from "./service";
import { isMemoryPotentiallyEnabledSync } from "./store";

export interface PreparedTurnMemory {
  turnId: string;
  plan: MemoryPlan;
  /** 仅当 checkBeforeSend 返回 allow 时应注入到本轮 prompt 的文本块 */
  renderedBlock?: string;
  /** 明确记忆管理指令产生的简短回执提示（可附加在记忆段末尾供模型确认） */
  explicitCommandNote?: string;
}

export const newMemoryTurnId = (): string =>
  `mt_${Date.now()}_${randomBytes(4).toString("hex")}`;

const ACTIVE_TURN_IDS_KEY = "__flowshipMemoryActiveTurnIdsV1__";
const ACTIVE_TURN_TTL_MS = 15 * 60_000;

interface ActiveTurnEntry {
  turnId: string;
  trigger: MemoryTrigger;
  updatedAt: number;
}

function getActiveTurnIds(): Map<string, ActiveTurnEntry> {
  const g = globalThis as unknown as Record<string, Map<string, ActiveTurnEntry> | undefined>;
  if (!g[ACTIVE_TURN_IDS_KEY]) g[ACTIVE_TURN_IDS_KEY] = new Map();
  return g[ACTIVE_TURN_IDS_KEY]!;
}

export function setActiveMemoryTurnId(
  taskId: string,
  turnId: string,
  trigger: MemoryTrigger = "local-user",
): void {
  if (!taskId || !turnId) return;
  const map = getActiveTurnIds();
  const prevTurnId = map.get(taskId)?.turnId;
  const now = Date.now();
  if (map.size > 500) {
    for (const [k, v] of map) {
      // 仅淘汰超时的 local-user 记录，外部触发来源（飞书/定时/自动化/外来内容）绝不因 TTL 过期放行
      if (v.trigger === "local-user" && now - v.updatedAt > ACTIVE_TURN_TTL_MS) {
        map.delete(k);
      }
    }
  }
  map.set(taskId, { turnId, trigger, updatedAt: now });
  memoryService.resetToolBudgetForTask(taskId, prevTurnId !== turnId ? prevTurnId : undefined);
}

/** 记录非 local-user 轮次（飞书/定时/自动化/外来内容）的触发来源，供 search_memory 工具硬拦截 */
export function recordActiveMemoryTurnTrigger(
  taskId: string,
  trigger: MemoryTrigger,
  turnId?: string,
): void {
  if (!taskId) return;
  setActiveMemoryTurnId(taskId, turnId || newMemoryTurnId(), trigger);
}

/** 判断当前活跃轮次是否允许 Agent 调用 search_memory（非 local-user 一律拒绝，且不因 15 分钟超时过期放行） */
export function isActiveMemoryTurnAllowedForTool(taskId: string): {
  allowed: boolean;
  trigger?: MemoryTrigger;
} {
  const cur = getActiveTurnIds().get(taskId);
  if (!cur) return { allowed: true };
  if (cur.trigger !== "local-user") {
    return {
      allowed: false,
      trigger: cur.trigger,
    };
  }
  if (Date.now() - cur.updatedAt > ACTIVE_TURN_TTL_MS) return { allowed: true };
  return {
    allowed: true,
    trigger: cur.trigger,
  };
}

export function clearActiveMemoryTurnId(taskId: string, turnId?: string): void {
  const map = getActiveTurnIds();
  const cur = map.get(taskId);
  if (!cur) return;
  if (!turnId || cur.turnId === turnId) {
    map.delete(taskId);
  }
}

/**
 * 为 search_memory 工具解析当前轮次的稳定 turnId：
 * - 若当前任务存在进行中的 prepareMemoryForTurn 轮次，复用该 turnId，使同一轮多次补搜共享 2 次预算；
 * - 否则按 (taskId, callerToken) 生成稳定键，防止每次调用重新随机 turnId 绕过上限。
 */
export function getOrCreateToolMemoryTurnId(taskId: string, callerToken?: string): string {
  const map = getActiveTurnIds();
  const cur = map.get(taskId);
  if (cur) {
    cur.updatedAt = Date.now();
    return cur.turnId;
  }
  return `tool_turn:${taskId}:${callerToken || "default"}`;
}

/** 从 task 与 settings 解析标准化的接收端标识 recipientKey */
export async function resolveTaskRecipientKey(
  task: Pick<Task, "provider" | "model">,
  explicitProviderId?: string,
): Promise<{ providerId: string; recipientKey: string }> {
  let providerId = explicitProviderId || task.provider || "cursor";
  let endpoint: string | undefined;
  try {
    const res = await readSettingsFile();
    if (res.status === "ok") {
      const migrated = migrateProviderSettings(res.settings);
      if (!explicitProviderId && !task.provider) {
        providerId = migrated.provider || "cursor";
      }
      if (providerId !== "cursor" && providerId !== "antigravity") {
        const custom = migrated.customProviders?.find((p) => p.id === providerId);
        if (custom?.baseUrl) {
          endpoint = custom.baseUrl;
        }
      }
    }
  } catch {
    // 读设置失败时退回默认 providerId（fail-safe，由策略层判定是否放行）
  }
  const recipientKey = normalizeRecipientKey({ providerId, baseUrl: endpoint });
  return { providerId, recipientKey };
}

function isScheduleBoilerplateText(text?: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  return (
    trimmed.startsWith("[定时任务") ||
    trimmed.startsWith("[自动任务") ||
    trimmed.startsWith("[Scheduled Task") ||
    trimmed.startsWith("[系统定时")
  );
}

/** 根据任务标记与外部上下文推导 MemoryTrigger */
export function resolveMemoryTrigger(opts: {
  foreignContentTurn?: boolean;
  isFeishuBridge?: boolean;
  isScheduled?: boolean;
  isInternal?: boolean;
}): MemoryTrigger {
  if (opts.foreignContentTurn) return "foreign";
  if (opts.isFeishuBridge) return "bridge";
  if (opts.isScheduled) return "scheduled";
  if (opts.isInternal) return "internal";
  return "local-user";
}

/**
 * 服务端全链路统一来源判定（fail-closed）：
 * 覆盖冷启动、热续接、排队、保活、Task 和飞书/定时/自动化元数据。
 */
export function resolveMemoryTriggerFromOptions(opts: {
  explicitTrigger?: MemoryTrigger;
  foreignContentTurn?: boolean;
  groupNonOwner?: boolean;
  correlatedAnswer?: boolean;
  scheduledTrigger?: boolean;
  triggerSource?: string;
  userReplyMetaExtra?: Record<string, unknown>;
  isFeishuBridge?: boolean;
  isScheduled?: boolean;
  isInternal?: boolean;
  text?: string;
}): MemoryTrigger {
  if (opts.explicitTrigger && opts.explicitTrigger !== "local-user") {
    return opts.explicitTrigger;
  }
  if (opts.foreignContentTurn) return "foreign";
  if (opts.isFeishuBridge || opts.groupNonOwner || opts.correlatedAnswer) return "bridge";
  if (opts.isScheduled || opts.scheduledTrigger) return "scheduled";
  if (opts.isInternal) return "internal";

  const ts = typeof opts.triggerSource === "string" ? opts.triggerSource.toLowerCase() : "";
  if (ts === "scheduled" || ts === "schedule" || ts === "cron") return "scheduled";
  if (ts === "feishu" || ts.startsWith("feishu_") || ts === "bridge") return "bridge";
  if (ts === "browser_handback" || ts === "automation" || ts === "internal" || ts === "system") {
    return "internal";
  }

  const meta = opts.userReplyMetaExtra;
  if (meta && typeof meta === "object") {
    const src = typeof meta.source === "string" ? meta.source.toLowerCase() : "";
    if (
      src === "feishu" ||
      src.startsWith("feishu_") ||
      src === "bridge" ||
      Boolean(meta.feishuMessageId) ||
      Boolean(meta.feishuChatId) ||
      Boolean(meta.feishuOpenId) ||
      Boolean(meta.groupChatId) ||
      meta.fromFeishu === true ||
      meta.isFeishuBridge === true
    ) {
      return "bridge";
    }
    if (
      src === "scheduled" ||
      src === "schedule" ||
      meta.isScheduled === true ||
      Boolean(meta.scheduleId)
    ) {
      return "scheduled";
    }
    if (
      src === "automation" ||
      src === "internal" ||
      src === "system" ||
      meta.isInternal === true
    ) {
      return "internal";
    }
    if (meta.foreignContent === true || src === "foreign") {
      return "foreign";
    }
  }

  if (isScheduleBoilerplateText(opts.text)) {
    return "scheduled";
  }
  return opts.explicitTrigger ?? "local-user";
}

/**
 * 为当前回合准备全局记忆计划（fail-open：任何异常或超时均返回 null，绝不阻断主对话）。
 */
export async function prepareMemoryForTurn(params: {
  task: Task;
  channel: MemoryChannel;
  trigger: MemoryTrigger;
  originalText: string;
  eventId?: string;
  turnId?: string;
  providerId?: string;
  remainingPromptBytes?: number;
  policyDegraded?: boolean;
  recentUserTexts?: string[];
  alreadyInWindowEventIds?: Set<string>;
  signal?: AbortSignal;
}): Promise<PreparedTurnMemory | null> {
  const { task, channel, trigger, originalText } = params;
  const turnId = params.turnId || newMemoryTurnId();

  // 无论全局记忆是否开启或是否拦截，都必须先登记本轮服务端真实来源，供 search_memory 工具硬拦截
  setActiveMemoryTurnId(task.id, turnId, trigger);

  // 全局记忆未启用时零开销同步早退，绝不阻塞热路径或无谓拉起 Worker
  if (!isMemoryPotentiallyEnabledSync()) {
    return null;
  }
  // 窗口级硬拦截：排除/临时窗口/已绑飞书群绝不读取也绝不写入全局记忆；memoryPrivate（仅本机对话）允许本机安全读写
  if (task.memoryExcluded || task.memoryTemporary || task.feishuGroupChatId) {
    return null;
  }
  if (trigger !== "local-user") {
    return null;
  }
  const trimmed = originalText.trim();
  if (!trimmed) return null;

  try {
    const { providerId, recipientKey } = await resolveTaskRecipientKey(
      task,
      params.providerId,
    );

    // 1. 先检查是否为用户的明确「记住 / 更新 / 忘掉」控制指令
    let explicitCommandNote: string | undefined;
    try {
      const cmdRes = await memoryService.handleExplicitCommand({
        taskId: task.id,
        eventId: params.eventId,
        turnId,
        text: trimmed,
      });
      if (cmdRes.handled && cmdRes.message) {
        explicitCommandNote = `[全局记忆系统回执] ${cmdRes.message}`;
      }
    } catch {
      // 显式指令处理失败不阻断本轮
    }

    // 2. 异步准备记忆召回计划（内置超时与策略门禁）
    const turn: MemoryTurn = {
      taskId: task.id,
      turnId,
      channel,
      trigger,
      originalText: trimmed,
      recipientKey,
      providerId,
      signal: params.signal,
      recentUserTexts: params.recentUserTexts,
      alreadyInWindowEventIds: params.alreadyInWindowEventIds,
      policyDegraded: params.policyDegraded,
    };
    const plan = await memoryService.prepare(turn, {
      remainingPromptBytes: params.remainingPromptBytes,
    });

    const parts: string[] = [];
    if (plan.status === "ready" && plan.renderedBlock) {
      parts.push(plan.renderedBlock);
    }
    if (explicitCommandNote) {
      parts.push(explicitCommandNote);
    }

    return {
      turnId,
      plan,
      renderedBlock: parts.length > 0 ? parts.join("\n\n") : undefined,
      explicitCommandNote,
    };
  } catch {
    return null;
  }
}

/**
 * 在发送前登记暴露并执行零 DB IO 同步校验。
 * 即使 prepared 为 null（例如关闭记忆/无记忆窗口/飞书/定时/准备阶段返回 null），
 * 只要传入了 context.taskId 与真实 instanceKey，仍会强制核对旧会话是否标记为 needs_rebuild。
 * 返回 "restart" 时调用方必须放弃复用旧 SDK 会话并走干净重建。
 */
export interface MemorySendGateResult {
  decision: "allow" | "drop" | "restart";
  /** 仅 decision === "allow" 时包含本轮注入的记忆块（含显式指令回执） */
  memorySection?: string;
  /** 显式「记住 / 更新 / 忘掉」指令的系统回执；即使 decision === "drop" 仍应保留给模型确认 */
  explicitCommandNote?: string;
}

/** 统一计算本轮最终应附带到提示词中的记忆/回执文本（allow 带完整记忆块，drop 仅保留显式指令回执，restart 一律清空） */
export function resolveEffectiveMemorySection(
  gate: MemorySendGateResult,
): string | undefined {
  if (gate.decision === "restart") return undefined;
  if (gate.decision === "allow") return gate.memorySection ?? gate.explicitCommandNote;
  return gate.explicitCommandNote;
}

export async function reserveAndCheckMemoryBeforeSend(
  prepared: PreparedTurnMemory | null,
  instanceKey: string,
  agentAnchor?: string,
  context?: { taskId?: string; dataRoot?: string },
): Promise<MemorySendGateResult> {
  const resolvedTaskId = prepared?.plan.taskId ?? context?.taskId;
  const activeEntry = resolvedTaskId ? getActiveTurnIds().get(resolvedTaskId) : undefined;
  if (resolvedTaskId && instanceKey) {
    memoryService.bindTurnSession(
      resolvedTaskId,
      prepared?.turnId ?? activeEntry?.turnId,
      instanceKey,
      agentAnchor,
    );
  }
  if (!prepared) {
    if (context?.taskId && instanceKey) {
      try {
        const exp = await memoryService.verifyExposureIfPending(
          context.taskId,
          instanceKey,
          context.dataRoot,
          { force: true, agentAnchor },
        );
        // 若当前为外部触发（飞书/定时/自动化/外来内容），且该活跃实例或同一 agentAnchor 已接收过私有记忆，强制干净重建
        if (activeEntry && activeEntry.trigger !== "local-user" && exp) {
          return { decision: "restart" };
        }
        const decision = memoryService.checkSessionBeforeSend(
          context.taskId,
          instanceKey,
          context.dataRoot,
        );
        if (decision === "restart") {
          return { decision: "restart" };
        }
      } catch {
        // fail-open only on unexpected infrastructure failure
      }
    }
    return { decision: "allow" };
  }
  try {
    if (prepared.plan.status === "ready" && prepared.plan.sources.length > 0) {
      await memoryService.reserveExposure(prepared.plan, instanceKey, {
        agentAnchor,
        dataRoot: context?.dataRoot,
      });
    } else {
      await memoryService.verifyExposureIfPending(
        prepared.plan.taskId,
        instanceKey,
        context?.dataRoot,
        { force: true, agentAnchor },
      );
    }
    const decision = memoryService.checkBeforeSend(
      prepared.plan,
      instanceKey,
      context?.dataRoot,
    );
    if (decision === "restart") {
      return { decision: "restart" };
    }
    if (decision === "drop") {
      return {
        decision: "drop",
        explicitCommandNote: prepared.explicitCommandNote,
      };
    }
    return {
      decision: "allow",
      memorySection: prepared.renderedBlock,
      explicitCommandNote: prepared.explicitCommandNote,
    };
  } catch {
    return {
      decision: "allow",
      memorySection: prepared.explicitCommandNote,
      explicitCommandNote: prepared.explicitCommandNote,
    };
  }
}

/** 在 SDK 确认受理/失败后结算本轮记忆交付状态 */
export function settleTurnMemory(
  prepared: PreparedTurnMemory | null,
  outcome: "delivered" | "failed" | "unknown",
  instanceKey?: string,
): void {
  if (!prepared) return;
  // 仅当本轮未真正送达 Agent（failed）时立即释放活跃 turnId；delivered 时保留供本轮运行中的 search_memory 共享单轮预算
  if (outcome === "failed") {
    clearActiveMemoryTurnId(prepared.plan.taskId, prepared.turnId);
  }
  try {
    memoryService.settle(prepared.turnId, outcome, instanceKey);
  } catch {
    // best-effort
  }
}
