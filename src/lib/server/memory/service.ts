/**
 * Flowship Global Memory System — Unified Service Façade
 *
 * 实现 docs/GLOBAL-MEMORY.md 第 09 节的核心契约：
 * - prepare(turn)            异步准备本轮记忆计划（超时保护、策略与接收端校验、检索、渲染）
 * - reserveExposure(plan)    发送前持久登记会话暴露边界
 * - checkBeforeSend(plan)    发送前最后一个同步段的零 DB IO 校验（allow / drop / restart）
 * - settle(turnId, outcome)  SDK 受理后登记已交付引用（仅真实投递才记录）
 * - searchMemoryForTool()    Agent 只读按需补搜工具（每轮限 2 次、每次 3 段、累计 4 KiB）
 * - handleExplicitCommand()  产品层明确「记住 / 更新 / 忘掉」控制处理
 * - getStatusSummary()       设置页与状态接口完整健康/进度/统计汇总
 */

import { readEventsTail, readMetaV06 } from "../task-fs-core";
import { listTasks } from "../task-fs";
import { getBackfillProgress, scheduleBackfill } from "./backfill";
import {
  EXPLICIT_RECALL_PREPARE_TIMEOUT_MS,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TOOL_QUERY_CHARS,
  MAX_TOOL_SNIPPETS_PER_CALL,
  MAX_TOOL_TOTAL_BYTES_PER_TURN,
  PLAN_TTL_MS,
  REGULAR_PREPARE_TIMEOUT_MS,
  type MemoryPlan,
  type MemoryService,
  type MemoryStatusSummary,
  type MemoryTurn,
} from "./contracts";
import {
  consumeTurnCrossScope,
  evaluateTaskMemoryEligibility,
  isRecipientAllowed,
  isTriggerAllowedToRead,
  resolveScopeLocator,
} from "./policy";
import { renderMemoryBlock } from "./render";
import { retrieveMemoryForTurn } from "./retrieve";
import { sanitizeMemoryText, sanitizeQueryText } from "./sanitize";
import { resolveEmbedderFromPolicy } from "./semantic/embedder";
import { getSyncInvalidationSnapshot, hasMemoryDbSync, memoryStore, syncBlockInProcess } from "./store";
import {
  classifyMemoryIntent,
  detectExplicitMemoryCommand,
  extractV2LearningSignals,
  parseTemporalFilter,
  tokenizeText,
} from "./terms";

/** 本进程待 settle 的计划缓存（仅存内存，TTL 过期自动清理） */
const ACTIVE_PLANS_KEY = "__flowshipMemoryActivePlansV1__";
const DELIVERED_TURNS_KEY = "__flowshipMemoryDeliveredTurnsV1__";
const TOOL_BUDGET_KEY = "__flowshipMemoryToolBudgetsV1__";
const TURN_SESSIONS_KEY = "__flowshipMemoryTurnSessionsV1__";

interface ToolTurnBudget {
  calls: number;
  bytes: number;
  deliveredSourceKeys: Set<string>;
  commitChain: Promise<void>;
}

interface BoundTurnSession {
  taskId: string;
  instanceKey: string;
  agentAnchor?: string;
  updatedAt: number;
}

function getActivePlans(): Map<string, MemoryPlan> {
  const g = globalThis as unknown as Record<string, Map<string, MemoryPlan> | undefined>;
  if (!g[ACTIVE_PLANS_KEY]) g[ACTIVE_PLANS_KEY] = new Map();
  return g[ACTIVE_PLANS_KEY]!;
}

function getToolBudgets(): Map<string, ToolTurnBudget> {
  const g = globalThis as unknown as Record<string, Map<string, ToolTurnBudget> | undefined>;
  if (!g[TOOL_BUDGET_KEY]) g[TOOL_BUDGET_KEY] = new Map();
  return g[TOOL_BUDGET_KEY]!;
}

function getBoundTurnSessions(): Map<string, BoundTurnSession> {
  const g = globalThis as unknown as Record<string, Map<string, BoundTurnSession> | undefined>;
  if (!g[TURN_SESSIONS_KEY]) g[TURN_SESSIONS_KEY] = new Map();
  return g[TURN_SESSIONS_KEY]!;
}

function getDeliveredTurns(): Map<string, { turnId: string; at: number }> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, { turnId: string; at: number }> | undefined
  >;
  if (!g[DELIVERED_TURNS_KEY]) g[DELIVERED_TURNS_KEY] = new Map();
  return g[DELIVERED_TURNS_KEY]!;
}

export function markTurnMemoryDelivered(taskId: string, turnId: string): void {
  if (!taskId || !turnId) return;
  const map = getDeliveredTurns();
  if (map.size > 500) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(taskId, { turnId, at: Date.now() });
}

export function getDeliveredMemoryTurnIdForTask(taskId: string): string | undefined {
  const entry = getDeliveredTurns().get(taskId);
  if (!entry) return undefined;
  if (Date.now() - entry.at > 15 * 60_000) {
    getDeliveredTurns().delete(taskId);
    return undefined;
  }
  return entry.turnId;
}

export function clearDeliveredMemoryTurnId(taskId: string, turnId?: string): void {
  const map = getDeliveredTurns();
  const entry = map.get(taskId);
  if (!entry) return;
  if (!turnId || entry.turnId === turnId) {
    map.delete(taskId);
  }
}

function makeEmptyPlan(
  turn: MemoryTurn,
  status: MemoryPlan["status"],
  reason?: string,
  policyEpoch = 0,
): MemoryPlan {
  return {
    taskId: turn.taskId,
    turnId: turn.turnId,
    recipientKey: turn.recipientKey,
    status,
    intent: classifyMemoryIntent(turn.originalText),
    policyEpoch,
    scopeIds: [],
    sources: [],
    expiresAt: Date.now() + PLAN_TTL_MS,
    reason,
  };
}

class FlowshipMemoryService implements MemoryService {
  async prepare(
    turn: MemoryTurn,
    opts?: { remainingPromptBytes?: number; dataRoot?: string },
  ): Promise<MemoryPlan> {
    // 1. 触发来源硬门禁：仅 local-user 允许读取记忆
    if (!isTriggerAllowedToRead(turn.trigger)) {
      return makeEmptyPlan(turn, "denied", `trigger_denied:${turn.trigger}`);
    }
    if (turn.policyDegraded) {
      return makeEmptyPlan(turn, "denied", "policy_degraded");
    }

    // 2. 读取健康状态与全局策略
    const intent = classifyMemoryIntent(turn.originalText);
    const isExplicit = intent === "explicit-recall" || intent === "continuation";
    const timeoutMs = isExplicit
      ? EXPLICIT_RECALL_PREPARE_TIMEOUT_MS
      : REGULAR_PREPARE_TIMEOUT_MS;

    let policy;
    try {
      const health = await memoryStore.health({ dataRoot: opts?.dataRoot, timeoutMs });
      if (health.health !== "ok") {
        return makeEmptyPlan(turn, "unavailable", health.health);
      }
      policy = await memoryStore.getPolicy({
        dataRoot: opts?.dataRoot,
        timeoutMs,
        signal: turn.signal,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "timeout" || code === "aborted") {
        return makeEmptyPlan(turn, "timeout", code);
      }
      return makeEmptyPlan(turn, "unavailable", code || "store_error");
    }

    if (!policy.enabled || (!policy.useSaved && !policy.useHistory)) {
      return makeEmptyPlan(turn, "off", "memory_disabled", policy.policyEpoch);
    }

    // 3. 校验接收端许可（providerId + 规范化 endpoint）
    if (!isRecipientAllowed(policy, turn.recipientKey)) {
      return makeEmptyPlan(turn, "denied", "recipient_not_allowed", policy.policyEpoch);
    }

    // 4. 校验任务级资格（排除/临时/飞书群绑定）
    const meta = await readMetaV06(turn.taskId).catch(() => null);
    const taskPolicy = await memoryStore
      .getTaskPolicy(turn.taskId, { dataRoot: opts?.dataRoot, timeoutMs, signal: turn.signal })
      .catch(() => null);
    const elig = evaluateTaskMemoryEligibility(meta, taskPolicy);
    if (!elig.canRead) {
      return makeEmptyPlan(turn, "denied", elig.denyReason, policy.policyEpoch);
    }

    // 5. 计算本轮可见 Scope 列表
    const scopeInfo = resolveScopeLocator(meta?.repoPaths);
    if (!scopeInfo.ok) {
      return makeEmptyPlan(turn, "denied", scopeInfo.reason, policy.policyEpoch);
    }

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: opts?.dataRoot },
    );
    const primaryScope =
      scopeInfo.kind === "personal"
        ? personalScope
        : await memoryStore.ensureScope(
            {
              kind: "project",
              locator: scopeInfo.locator,
              displayName: scopeInfo.displayName,
            },
            { dataRoot: opts?.dataRoot },
          );

    const scopeIds = [primaryScope.id];
    const scopeLabels = new Map<string, string>([
      [personalScope.id, "个人"],
      [primaryScope.id, primaryScope.displayName || scopeInfo.displayName],
    ]);
    if (primaryScope.id !== personalScope.id) {
      scopeIds.push(personalScope.id);
    }

    // 检查是否存在绑定本 turnId 的一次性跨项目授权
    const grantedCrossScope =
      turn.explicitCrossScopeId ?? consumeTurnCrossScope(turn.turnId, turn.taskId);
    if (grantedCrossScope && !scopeIds.includes(grantedCrossScope)) {
      const allScopes = await memoryStore.listScopes({ dataRoot: opts?.dataRoot }).catch(() => []);
      const targetScope = allScopes.find((s) => s.id === grantedCrossScope);
      if (targetScope) {
        scopeIds.push(targetScope.id);
        scopeLabels.set(targetScope.id, targetScope.displayName);
      }
    }

    // 若为空白个人窗口且用户提到了已知项目名但未授权跨项目，生成一次性跨项目建议（绝不越权自动查）
    let crossProjectSuggestion: { scopeId: string; displayName: string } | undefined;
    if (scopeInfo.kind === "personal" && !grantedCrossScope && isExplicit) {
      const allScopes = await memoryStore.listScopes({ dataRoot: opts?.dataRoot }).catch(() => []);
      for (const s of allScopes) {
        if (s.kind === "project" && s.displayName.length >= 2 && turn.originalText.includes(s.displayName)) {
          crossProjectSuggestion = { scopeId: s.id, displayName: s.displayName };
          break;
        }
      }
    }

    // 6. 执行检索（带超时保护）
    try {
      const retrieveResult = await retrieveMemoryForTurn({
        taskId: turn.taskId,
        queryText: turn.originalText,
        scopeIds,
        primaryScopeId: primaryScope.id,
        scopeLabels,
        policy,
        recentUserTexts: turn.recentUserTexts,
        alreadyInWindowEventIds: turn.alreadyInWindowEventIds,
        sessionDeliveredKeys: turn.sessionDeliveredKeys,
        nowMs: turn.nowMs,
        tzOffsetMinutes: turn.tzOffsetMinutes,
        signal: turn.signal,
        timeoutMs,
        dataRoot: opts?.dataRoot,
      });

      const rendered = renderMemoryBlock({
        sources: retrieveResult.sources,
        intent: retrieveResult.intent,
        continuationView: retrieveResult.continuationView,
        remainingPromptBytes: opts?.remainingPromptBytes,
      });

      const bf = getBackfillProgress();
      const plan: MemoryPlan = {
        taskId: turn.taskId,
        turnId: turn.turnId,
        recipientKey: turn.recipientKey,
        status: rendered.keptSources.length > 0 ? "ready" : "empty",
        intent: retrieveResult.intent,
        policyEpoch: policy.policyEpoch,
        scopeIds,
        sources: rendered.keptSources,
        continuationView: retrieveResult.continuationView,
        crossProjectSuggestion,
        renderedBlock: rendered.renderedBlock,
        renderedBytes: rendered.bytes,
        estimatedTokens: rendered.estimatedTokens,
        expiresAt: Date.now() + PLAN_TTL_MS,
        backfillProgress: bf.total > 0 ? { indexed: bf.indexed, total: bf.total } : undefined,
      };

      if (plan.status === "ready") {
        const plans = getActivePlans();
        const now = Date.now();
        for (const [k, v] of plans) {
          if (now > v.expiresAt) plans.delete(k);
        }
        plans.set(turn.turnId, plan);
      }
      return plan;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "timeout" || code === "aborted") {
        return makeEmptyPlan(turn, "timeout", code, policy.policyEpoch);
      }
      return makeEmptyPlan(turn, "unavailable", code || "retrieve_error", policy.policyEpoch);
    }
  }

  async reserveExposure(
    plan: MemoryPlan,
    instanceKey: string,
    opts?: { agentAnchor?: string; dataRoot?: string },
  ): Promise<boolean> {
    if (plan.status !== "ready" || plan.sources.length === 0) {
      // 无命中不产生磁盘写
      return false;
    }
    try {
      await memoryStore.reserveExposure(
        {
          taskId: plan.taskId,
          instanceKey,
          recipientKey: plan.recipientKey,
          audience: "private",
          policyEpoch: plan.policyEpoch,
          agentAnchor: opts?.agentAnchor,
        },
        { dataRoot: opts?.dataRoot, timeoutMs: 2000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 核对 SQLite 中的 session_exposure，避免旧污染实例在无命中轮次或 prepare 返回 null 时被误放行。
   * - 当 opts.force 为 true 且 memory.sqlite 存在时，强制核对一次 SQLite 状态；
   * - 当进程内存在待核对/全量失效标记时同样核对 SQLite。
   */
  /** 绑定当前轮次/任务对应的活跃 SDK 会话标识，供仅通过 search_memory 补搜时登记 session_exposure */
  bindTurnSession(
    taskId: string,
    turnId: string | undefined,
    instanceKey: string,
    agentAnchor?: string,
  ): void {
    if (!taskId || !instanceKey) return;
    const map = getBoundTurnSessions();
    if (map.size > 1000) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    const entry: BoundTurnSession = { taskId, instanceKey, agentAnchor, updatedAt: Date.now() };
    map.set(`task:${taskId}`, entry);
    if (turnId) {
      map.set(`turn:${turnId}`, entry);
    }
  }

  getBoundTurnSession(taskId: string, turnId?: string): BoundTurnSession | null {
    const map = getBoundTurnSessions();
    if (turnId) {
      const byTurn = map.get(`turn:${turnId}`);
      if (byTurn) return byTurn;
    }
    return map.get(`task:${taskId}`) ?? null;
  }

  async verifyExposureIfPending(
    taskId: string,
    instanceKey: string,
    explicitDataRoot?: string,
    opts?: { force?: boolean; agentAnchor?: string },
  ): Promise<Record<string, unknown> | null> {
    const snap = getSyncInvalidationSnapshot(explicitDataRoot);
    const instId = `${taskId}:${instanceKey}`;
    const hasPendingMark =
      snap.tasksWithPendingExposureCheck.has(taskId) ||
      snap.invalidatedTaskAllInstances.has(taskId) ||
      snap.invalidatedInstances.has(instId);
    if (!hasPendingMark) {
      if (!opts?.force || !hasMemoryDbSync(explicitDataRoot)) {
        return null;
      }
    }
    let exp: Record<string, unknown> | null;
    try {
      exp = await memoryStore.getExposure(
        { taskId, instanceKey, agentAnchor: opts?.agentAnchor },
        { dataRoot: explicitDataRoot, timeoutMs: 1500 },
      );
    } catch {
      // RPC 超时或 Worker 异常时保持 fail-closed，绝不清空进程内失效标记
      return null;
    }
    if (exp && (exp as { state?: string }).state === "needs_rebuild") {
      snap.invalidatedInstances.add(instId);
      snap.freshlyReservedInstances.delete(instId);
    } else if (exp === null || (exp as { state?: string }).state !== "needs_rebuild") {
      snap.invalidatedInstances.delete(instId);
      snap.freshlyReservedInstances.add(instId);
    }
    return exp;
  }

  /**
   * 仅校验旧会话是否因遗忘/策略变更/排除而必须重建（不依赖 MemoryPlan，供 prepared === null 路径使用）。
   */
  checkSessionBeforeSend(
    taskId: string,
    instanceKey: string,
    explicitDataRoot?: string,
  ): "allow" | "restart" {
    const snap = getSyncInvalidationSnapshot(explicitDataRoot);
    if (snap.hardBlockedInProcess) return "restart";
    const instanceId = `${taskId}:${instanceKey}`;
    if (snap.invalidatedInstances.has(instanceId)) {
      return "restart";
    }
    if (
      snap.invalidatedTaskAllInstances.has(taskId) &&
      !snap.freshlyReservedInstances.has(instanceId)
    ) {
      return "restart";
    }
    return "allow";
  }

  /** 在新一轮开始时清理该任务遗留的旧 turnId 及 fallback 补搜预算 */
  resetToolBudgetForTask(taskId: string, prevTurnId?: string): void {
    const budgets = getToolBudgets();
    if (prevTurnId) budgets.delete(prevTurnId);
    const fallbackPrefix = `tool_turn:${taskId}:`;
    for (const k of budgets.keys()) {
      if (k.startsWith(fallbackPrefix)) budgets.delete(k);
    }
  }

  /**
   * 同步校验（零 DB IO，仅读取进程内失效快照）：
   * - restart：原会话已暴露内容因遗忘/策略变更/排除失效，必须走干净会话重建
   * - drop：本轮新计划过期或策略/接收端已变，去掉本次新增片段
   * - allow：放行投递
   */
  checkBeforeSend(
    plan: MemoryPlan,
    instanceKey: string,
    explicitDataRoot?: string,
  ): "allow" | "drop" | "restart" {
    const snap = getSyncInvalidationSnapshot(explicitDataRoot);
    if (snap.hardBlockedInProcess) return "restart";

    const instanceId = `${plan.taskId}:${instanceKey}`;
    if (snap.invalidatedInstances.has(instanceId)) {
      return "restart";
    }
    if (
      snap.invalidatedTaskAllInstances.has(plan.taskId) &&
      !snap.freshlyReservedInstances.has(instanceId)
    ) {
      return "restart";
    }

    if (Date.now() > plan.expiresAt) {
      return "drop";
    }
    if (!snap.enabled || snap.policyEpoch !== plan.policyEpoch) {
      return "drop";
    }
    if (!snap.allowedRecipientKeys.has(plan.recipientKey)) {
      return "drop";
    }
    if (snap.excludedTaskIds.has(plan.taskId)) {
      return "drop";
    }

    for (const s of plan.sources) {
      if (s.taskId && snap.excludedTaskIds.has(s.taskId)) {
        return "drop";
      }
      if (s.taskId && s.eventId && snap.suppressedEventKeys.has(`${s.taskId}:${s.eventId}`)) {
        return "drop";
      }
      if (s.taskId) {
        const curEpoch = snap.taskSourceEpochs.get(s.taskId);
        if (curEpoch !== undefined && curEpoch > s.sourceEpoch && s.role !== "saved") {
          return "drop";
        }
      }
    }

    return "allow";
  }

  settle(
    turnId: string,
    outcome: "delivered" | "failed" | "unknown",
    instanceKey?: string,
    explicitDataRoot?: string,
  ): void {
    const plans = getActivePlans();
    const plan = plans.get(turnId);
    plans.delete(turnId);
    if (outcome !== "delivered") {
      getToolBudgets().delete(turnId);
    }

    if (!plan || outcome !== "delivered" || plan.sources.length === 0) {
      // 失败或未知结果绝不向 UI 声称「已参考」
      return;
    }

    const refs = plan.sources.map((s) => ({
      refId: s.ref,
      sourceKey: s.sourceKey,
      sourceType: (s.role === "saved" ? "saved" : "evidence") as "saved" | "evidence",
      sourceTaskId: s.taskId,
      sourceEventId: s.eventId,
      savedId: s.savedId,
      role: s.role,
      scopeLabel: s.scopeLabel,
      at: s.at,
      revision: s.revision,
    }));

    markTurnMemoryDelivered(plan.taskId, plan.turnId);
    void memoryStore
      .recordDeliveryRefs(
        {
          turnId: plan.turnId,
          taskId: plan.taskId,
          instanceKey,
          refs,
        },
        { dataRoot: explicitDataRoot },
      )
      .catch(() => {});
  }

  /**
   * Agent 只读按需补搜工具执行入口（docs/GLOBAL-MEMORY.md §11.3）：
   * - 仅允许当前私有运行调用
   * - 查询 <= 200 字，每轮最多 2 次、每次最多 3 段、累计 <= 4 KiB
   * - 复用完全相同的范围、时间、去重与引用规则
   */
  async searchMemoryForTool(params: {
    taskId: string;
    turnId: string;
    recipientKey: string;
    query: string;
    before?: string;
    after?: string;
    dataRoot?: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    snippets: Array<{ ref: string; role: string; date: string; scope: string; text: string }>;
    count: number;
  }> {
    const cleanQuery = sanitizeQueryText(params.query || "").slice(0, MAX_TOOL_QUERY_CHARS);
    if (!cleanQuery) {
      return { ok: false, error: "查询词不能为空", snippets: [], count: 0 };
    }

    const budgets = getToolBudgets();
    if (budgets.size > 500) {
      const oldestKey = budgets.keys().next().value;
      if (oldestKey !== undefined) budgets.delete(oldestKey);
    }
    let tb = budgets.get(params.turnId);
    if (!tb) {
      tb = {
        calls: 0,
        bytes: 0,
        deliveredSourceKeys: new Set(),
        commitChain: Promise.resolve(),
      };
      budgets.set(params.turnId, tb);
    }
    if (tb.calls >= MAX_TOOL_CALLS_PER_TURN) {
      return { ok: false, error: "本轮历史补搜次数已达上限", snippets: [], count: 0 };
    }
    if (tb.bytes >= MAX_TOOL_TOTAL_BYTES_PER_TURN) {
      return { ok: false, error: "本轮历史补搜内容额度已满", snippets: [], count: 0 };
    }
    // 第一个 await 前原子预占本轮调用次数，防止 Promise.all 并发绕过单轮 2 次预算
    const callIndex = ++tb.calls;

    const policy = await memoryStore.getPolicy({ dataRoot: params.dataRoot });
    if (!policy.enabled || !policy.useHistory) {
      return { ok: false, error: "历史记忆功能未开启", snippets: [], count: 0 };
    }
    if (!isRecipientAllowed(policy, params.recipientKey)) {
      return { ok: false, error: "当前模型提供方未获准接收记忆", snippets: [], count: 0 };
    }

    const meta = await readMetaV06(params.taskId).catch(() => null);
    const taskPolicy = await memoryStore.getTaskPolicy(params.taskId, { dataRoot: params.dataRoot });
    const elig = evaluateTaskMemoryEligibility(meta, taskPolicy);
    if (!elig.canRead) {
      return { ok: false, error: "当前窗口不允许检索历史记忆", snippets: [], count: 0 };
    }

    const scopeInfo = resolveScopeLocator(meta?.repoPaths);
    if (!scopeInfo.ok) {
      return { ok: false, error: "无法确定当前项目范围", snippets: [], count: 0 };
    }
    const primaryScope = await memoryStore.ensureScope(
      { kind: scopeInfo.kind, locator: scopeInfo.locator, displayName: scopeInfo.displayName },
      { dataRoot: params.dataRoot },
    );

    const parseDateMs = (s?: string): number | undefined => {
      if (!s) return undefined;
      const t = Date.parse(s);
      if (!Number.isNaN(t)) return t;
      const tf = parseTemporalFilter(s);
      return tf.beforeTs ?? tf.afterTs;
    };

    const res = await retrieveMemoryForTurn({
      taskId: params.taskId,
      queryText: cleanQuery,
      scopeIds: [primaryScope.id],
      primaryScopeId: primaryScope.id,
      scopeLabels: new Map([[primaryScope.id, primaryScope.displayName || scopeInfo.displayName]]),
      policy,
      explicitAfterTs: parseDateMs(params.after),
      explicitBeforeTs: parseDateMs(params.before),
      forceExplicitRecall: true,
      sessionDeliveredKeys: new Set(tb.deliveredSourceKeys),
      dataRoot: params.dataRoot,
    });

    const snippets: Array<{ ref: string; role: string; date: string; scope: string; text: string }> = [];
    const deliveryRefs: Array<{
      refId: string;
      sourceKey: string;
      sourceType: "evidence";
      sourceTaskId?: string;
      sourceEventId?: string;
      role: "user" | "assistant";
      scopeLabel: string;
      at: number;
      revision: string;
    }> = [];

    // 串行提交累计字节预算与已交付去重集合，消除并发写竞争
    const commitBudget = tb.commitChain.then(() => {
      const historyOnly = res.sources.filter((s) => s.role !== "saved");
      for (const s of historyOnly) {
        if (snippets.length >= MAX_TOOL_SNIPPETS_PER_CALL) break;
        if (tb!.deliveredSourceKeys.has(s.sourceKey)) continue;
        const pieceBytes = Buffer.byteLength(s.excerpt, "utf-8");
        if (tb!.bytes + pieceBytes > MAX_TOOL_TOTAL_BYTES_PER_TURN) break;
        tb!.bytes += pieceBytes;
        tb!.deliveredSourceKeys.add(s.sourceKey);
        const refId = `T${callIndex}_${snippets.length + 1}`;
        snippets.push({
          ref: refId,
          role: s.role,
          date: new Date(s.at).toISOString().slice(0, 10),
          scope: s.scopeLabel,
          text: s.excerpt,
        });
        deliveryRefs.push({
          refId,
          sourceKey: s.sourceKey,
          sourceType: "evidence",
          sourceTaskId: s.taskId,
          sourceEventId: s.eventId,
          role: s.role as "user" | "assistant",
          scopeLabel: s.scopeLabel,
          at: s.at,
          revision: s.revision,
        });
      }
    });
    tb.commitChain = commitBudget.catch(() => {});
    await commitBudget;

    if (deliveryRefs.length > 0) {
      const bound = this.getBoundTurnSession(params.taskId, params.turnId);
      if (bound?.instanceKey) {
        await memoryStore
          .reserveExposure(
            {
              taskId: params.taskId,
              instanceKey: bound.instanceKey,
              recipientKey: params.recipientKey,
              audience: "private",
              policyEpoch: policy.policyEpoch,
              agentAnchor: bound.agentAnchor,
            },
            { dataRoot: params.dataRoot, timeoutMs: 2000 },
          )
          .catch(() => {});
      }
      markTurnMemoryDelivered(params.taskId, params.turnId);
      await memoryStore
        .recordDeliveryRefs(
          {
            turnId: params.turnId,
            taskId: params.taskId,
            instanceKey: bound?.instanceKey,
            refs: deliveryRefs,
          },
          { dataRoot: params.dataRoot },
        )
        .catch(() => {});
    }

    return { ok: true, snippets, count: snippets.length };
  }

  /**
   * 产品层处理用户明确记忆指令（「记住...」「改用...」「忘掉...」「你记得我什么」「这不是我的偏好」「这段别记」「下条消息不要记」「这次别参考以前的对话」「清空所有记忆」）。
   * 绝不交由模型自行声称已保存或已删除，只有本地实际提交成功后才返回已生效回执。
   */
  async handleExplicitCommand(params: {
    taskId: string;
    eventId?: string;
    turnId?: string;
    text: string;
    dataRoot?: string;
  }): Promise<{
    handled: boolean;
    action?:
      | "saved"
      | "updated"
      | "forgotten"
      | "listed"
      | "retracted"
      | "excluded_current"
      | "excluded_next"
      | "no_memory_this_turn"
      | "pending_candidate"
      | "forget_requires_confirm"
      | "ambiguous_target"
      | "not_found"
      | "rejected_secret"
      | "disabled";
    itemId?: string;
    message?: string;
    remainderTaskText?: string;
    skipRecall?: boolean;
    skipLearning?: boolean;
  }> {
    const cmd = detectExplicitMemoryCommand(params.text);
    if (!cmd) return { handled: false };

    // 单轮不用记忆 / 行内排除不依赖 useSaved 开关
    if (cmd.action === "no_memory_this_turn") {
      return {
        handled: true,
        action: "no_memory_this_turn",
        skipRecall: true,
        skipLearning: true,
        message: "本轮不使用过往记忆。",
      };
    }
    if (cmd.action === "exclude_next") {
      return {
        handled: true,
        action: "excluded_next",
        skipLearning: true,
        message: "好的，下一条消息不会记入记忆。",
      };
    }
    if (cmd.action === "exclude_current") {
      const eventIdsToSuppress: string[] = [];
      if (params.eventId) eventIdsToSuppress.push(params.eventId);
      // 若用户单独发送「这段别记」「刚才那句别记」等回指上一条的排除指令，同时抑制紧邻的上一条本人 user_reply
      const isStandaloneBackref =
        /^(?:这段|这句话|这句|这条|上面这段|刚才这段|刚才那句|上条)?(?:别记|不要记|别记住|不要记住)[。！!\s]*$/.test(
          params.text.trim(),
        );
      if (isStandaloneBackref) {
        try {
          const { events } = await readEventsTail(params.taskId, 20);
          for (let i = events.length - 1; i >= 0; i--) {
            const ev = events[i];
            if (ev?.kind === "user_reply" && ev.id && ev.id !== params.eventId) {
              eventIdsToSuppress.push(ev.id);
              break;
            }
          }
        } catch {
          // ignore missing events file
        }
      }
      for (const evId of eventIdsToSuppress) {
        syncBlockInProcess(
          { kind: "event_suppress", taskId: params.taskId, eventId: evId },
          params.dataRoot,
        );
        try {
          const preview = await memoryStore.previewForget(
            { mode: "event", taskId: params.taskId, eventId: evId },
            { dataRoot: params.dataRoot },
          );
          await memoryStore.commitForget(
            { confirmToken: preview.confirmToken },
            { dataRoot: params.dataRoot },
          );
        } catch {
          // best-effort suppress
        }
      }
      return {
        handled: true,
        action: "excluded_current",
        skipLearning: true,
        message: "好的，这段内容不记入记忆。",
      };
    }

    const policy = await memoryStore.getPolicy({ dataRoot: params.dataRoot }).catch(() => null);
    if (!policy || !policy.enabled || !policy.useSaved) {
      return {
        handled: true,
        action: "disabled",
        message: "记忆当前已暂停，请在「设置 → 偏好设置 → 记忆」中开启。",
        remainderTaskText: cmd.remainderTaskText,
      };
    }

    // 校验当前窗口资格（排除/临时/已绑飞书群窗口绝不允许读写长期记忆）
    const meta = await readMetaV06(params.taskId).catch(() => null);
    const taskPolicy = await memoryStore
      .getTaskPolicy(params.taskId, { dataRoot: params.dataRoot })
      .catch(() => null);
    const elig = evaluateTaskMemoryEligibility(meta, taskPolicy);
    if (!elig.canRead) {
      return {
        handled: true,
        action: "disabled",
        message: "当前对话处于无记忆或群聊隔离状态，不能读取或保存长期记忆。",
        remainderTaskText: cmd.remainderTaskText,
      };
    }

    // 解析当前窗口可见范围（个人 + 当前项目）
    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: params.dataRoot },
    );
    const visibleScopeIds = [personalScope.id];
    let projectScope: { id: string; displayName: string } | null = null;
    if (meta?.repoPaths?.length) {
      const projInfo = resolveScopeLocator(meta.repoPaths);
      if (projInfo.ok && projInfo.kind === "project") {
        const ensuredProj = await memoryStore.ensureScope(
          { kind: "project", locator: projInfo.locator, displayName: projInfo.displayName },
          { dataRoot: params.dataRoot },
        );
        projectScope = {
          id: ensuredProj.id,
          displayName: ensuredProj.displayName || projInfo.displayName,
        };
        visibleScopeIds.unshift(projectScope.id);
      }
    }

    // 清空全部记忆：高影响操作仍须二次确认，绝不静默删光
    if (cmd.action === "clear_all") {
      return {
        handled: true,
        action: "forget_requires_confirm",
        message: "清空全部记忆需要你二次确认后才会执行（原聊天记录会保留）。请前往「设置 → 偏好设置 → 记忆 → 管理」点击清空记忆。",
      };
    }

    // 查看当前已生效记忆（「你记得我什么？」）
    if (cmd.action === "list") {
      const items = await memoryStore.getActiveSavedForScopes(
        { scopeIds: visibleScopeIds },
        { dataRoot: params.dataRoot },
      );
      if (items.length === 0) {
        return {
          handled: true,
          action: "listed",
          message: "目前还没有为你保存长期记忆。",
        };
      }
      const lines = items
        .slice(0, 12)
        .map((it) => `- [${it.scopeName || "个人"}] ${it.body}`)
        .join("\n");
      return {
        handled: true,
        action: "listed",
        message: `当前在本对话可见范围内记住了以下 ${items.length} 条内容（如实向用户概括，不编造额外条目）：\n${lines}`,
      };
    }

    // 撤销最近一轮刚参考的记忆（「这不是我的偏好，是客户的要求」「刚才那条别再用了」）
    if (cmd.action === "retract_recent") {
      const recentRefs = await memoryStore
        .getRecentDeliveryRefsForTask(params.taskId, 8, { dataRoot: params.dataRoot })
        .catch(() => []);
      const savedRefs = recentRefs.filter((r) => r.sourceType === "saved" && r.savedId);
      const targetRefs = savedRefs.length > 0 ? savedRefs : recentRefs;
      if (targetRefs.length === 0) {
        return {
          handled: true,
          action: "not_found",
          message: "刚才的回复没有引用过往记忆，因此没有可撤销的条目。",
        };
      }
      if (targetRefs.length === 1) {
        const ref = targetRefs[0]!;
        try {
          const preview = ref.savedId
            ? await memoryStore.previewForget(
                { mode: "saved", savedId: ref.savedId },
                { dataRoot: params.dataRoot },
              )
            : ref.sourceTaskId && ref.sourceEventId
              ? await memoryStore.previewForget(
                  { mode: "event", taskId: ref.sourceTaskId, eventId: ref.sourceEventId },
                  { dataRoot: params.dataRoot },
                )
              : null;
          if (preview) {
            const committed = await memoryStore.commitForget(
              { confirmToken: preview.confirmToken },
              { dataRoot: params.dataRoot },
            );
            if (committed.committed) {
              return {
                handled: true,
                action: "retracted",
                itemId: ref.savedId ?? undefined,
                message: "已移除刚才参考的那条记忆，后续不会再沿用。",
              };
            }
          }
        } catch {
          // fall through
        }
        return {
          handled: true,
          action: "not_found",
          message: "未能移除刚才那条记忆，你可以在「设置 → 偏好设置 → 记忆 → 管理」中手动删除。",
        };
      }
      const labels = targetRefs
        .slice(0, 5)
        .map(
          (r, i) =>
            `${i + 1}. ${r.scopeLabel}（${r.sourceType === "saved" ? "已记住的偏好或决策" : "过往对话片段"}）`,
        )
        .join("、");
      return {
        handled: true,
        action: "ambiguous_target",
        message: `上一轮参考了多条记录（${labels}），请说明要忘掉哪一条，或直接在消息下方的「查看依据」里点「不再参考」。`,
      };
    }

    // 单条明确遗忘（「忘掉我对回复顺序的偏好」「忘掉我喜欢用英文这件事」）
    if (cmd.action === "forget") {
      const activeItems = await memoryStore.getActiveSavedForScopes(
        { scopeIds: visibleScopeIds },
        { dataRoot: params.dataRoot },
      );
      const targetLower = cmd.body.toLowerCase();
      const targetTerms = tokenizeText(cmd.body, { forQuery: true }).effectiveTerms;
      const scored = activeItems
        .map((item) => {
          let score = 0;
          if (cmd.slot && item.slot === cmd.slot) score += 10;
          const bodyLower = item.body.toLowerCase();
          if (bodyLower.includes(targetLower) || targetLower.includes(bodyLower)) score += 6;
          for (const t of targetTerms) {
            if (bodyLower.includes(t.toLowerCase())) score += 2;
          }
          return { item, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      if (scored.length === 0) {
        return {
          handled: true,
          action: "not_found",
          message: "当前没有找到与之对应的已保存记忆。",
        };
      }

      // 若最高分明显唯一（仅一条匹配，或第一名严格领先第二名 >= 4 分），直接完成单条预览+提交
      const top = scored[0]!;
      const isUnique = scored.length === 1 || top.score - scored[1]!.score >= 4;
      if (!isUnique) {
        const choices = scored
          .slice(0, 4)
          .map((s, idx) => `${idx + 1}. ${s.item.body}`)
          .join("；");
        return {
          handled: true,
          action: "ambiguous_target",
          message: `匹配到多条相近记忆（${choices}），请告诉我具体要忘掉哪一条。`,
        };
      }

      try {
        const preview = await memoryStore.previewForget(
          { mode: "saved", savedId: top.item.id },
          { dataRoot: params.dataRoot },
        );
        const committed = await memoryStore.commitForget(
          { confirmToken: preview.confirmToken },
          { dataRoot: params.dataRoot },
        );
        if (committed.committed) {
          return {
            handled: true,
            action: "forgotten",
            itemId: top.item.id,
            message: `已忘掉这条记忆：${top.item.body}`,
          };
        }
      } catch {
        // fall through
      }
      return {
        handled: true,
        action: "not_found",
        message: "未能完成遗忘操作，请稍后再试或在记忆管理中删除。",
      };
    }

    // 明确记住 / 更新（V2：直接 active 生效，绝不产生 pending）
    const clean = sanitizeMemoryText(cmd.body, { stripForeign: true });
    if (!clean.ok) {
      return {
        handled: true,
        action: "rejected_secret",
        message:
          clean.droppedReason === "secret"
            ? "出于安全考虑，不能将疑似密钥、密码或敏感凭据保存为长期记忆。"
            : "记忆内容为空，未保存。",
        remainderTaskText: cmd.remainderTaskText,
      };
    }
    const targetScope =
      cmd.scopeHint === "project" && projectScope ? projectScope : personalScope;

    const sourceEventId =
      params.eventId || (params.turnId ? `turn:${params.turnId}` : `task:${params.taskId}`);
    const res = await memoryStore.createSaved(
      {
        requestId: params.eventId ? `cmd:${params.taskId}:${params.eventId}` : undefined,
        scopeId: targetScope.id,
        slot: cmd.slot,
        kind: cmd.kind,
        body: clean.text,
        state: "active",
        origin: "explicit",
        sources: [{ taskId: params.taskId, eventId: sourceEventId }],
      },
      { dataRoot: params.dataRoot },
    );

    if (!res.item) {
      return {
        handled: true,
        action: "not_found",
        message: "未能保存这条记忆，请稍后再试。",
        remainderTaskText: cmd.remainderTaskText,
      };
    }

    return {
      handled: true,
      action: cmd.action === "update" ? "updated" : "saved",
      itemId: res.item.id,
      message:
        cmd.action === "update"
          ? `已更新偏好（${targetScope.displayName}）。`
          : `已记住（${targetScope.displayName}）。`,
      remainderTaskText: cmd.remainderTaskText,
    };
  }

  /**
   * V2 静默自动学习入口（在本地用户正常发言时同步/异步执行，零回执、零弹窗、零 pending）：
   * - 尊重老用户显式关闭自动提炼的意愿（userOverrides.explicitAutoExtractOff）
   * - 强信号直接 active；弱信号入 weak_signal（30 天内 2 个独立对话重复后自动转正）
   */
  async processSilentAutoLearning(params: {
    taskId: string;
    eventId?: string;
    turnId?: string;
    text: string;
    nowMs?: number;
    dataRoot?: string;
  }): Promise<{ savedCount: number; weakCount: number }> {
    const policy = await memoryStore.getPolicy({ dataRoot: params.dataRoot }).catch(() => null);
    if (
      !policy ||
      !policy.enabled ||
      !policy.useSaved ||
      !policy.autoExtract ||
      policy.userOverrides?.explicitAutoExtractOff
    ) {
      return { savedCount: 0, weakCount: 0 };
    }

    const meta = await readMetaV06(params.taskId).catch(() => null);
    const taskPolicy = await memoryStore
      .getTaskPolicy(params.taskId, { dataRoot: params.dataRoot })
      .catch(() => null);
    const elig = evaluateTaskMemoryEligibility(meta, taskPolicy);
    if (!elig.canRead || !elig.canWriteHistory) {
      return { savedCount: 0, weakCount: 0 };
    }

    const hasProjectScope = Boolean(meta?.repoPaths?.length);
    const signals = extractV2LearningSignals(params.text, {
      hasProjectScope,
      nowMs: params.nowMs,
    });
    if (signals.length === 0) return { savedCount: 0, weakCount: 0 };

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: params.dataRoot },
    );
    let projectScope: { id: string } | null = null;
    if (hasProjectScope && meta?.repoPaths?.length) {
      const scopeInfo = resolveScopeLocator(meta.repoPaths);
      if (scopeInfo.ok && scopeInfo.kind === "project") {
        projectScope = await memoryStore.ensureScope(
          { kind: "project", locator: scopeInfo.locator, displayName: scopeInfo.displayName },
          { dataRoot: params.dataRoot },
        );
      }
    }

    const sourceEventId =
      params.eventId || (params.turnId ? `turn:${params.turnId}` : `task:${params.taskId}`);
    let savedCount = 0;
    let weakCount = 0;

    for (const sig of signals) {
      const clean = sanitizeMemoryText(sig.body, { stripForeign: true });
      if (!clean.ok || !clean.text) continue;
      const targetScopeId =
        sig.scopeHint === "project" && projectScope ? projectScope.id : personalScope.id;
      if (sig.tier === "strong") {
        const res = await memoryStore
          .createSaved(
            {
              requestId: `v2auto:${params.taskId}:${sourceEventId}:${sig.slot || sig.kind}:${clean.text.slice(0, 24)}`,
              scopeId: targetScopeId,
              slot: sig.slot,
              kind: sig.kind,
              body: clean.text,
              state: "active",
              origin: "suggested",
              effectiveAt: params.nowMs ?? Date.now(),
              sources: [{ taskId: params.taskId, eventId: sourceEventId }],
            },
            { dataRoot: params.dataRoot },
          )
          .catch(() => ({ committed: false }));
        if (res.committed) savedCount++;
      } else {
        const res = await memoryStore
          .recordWeakSignal(
            {
              scopeId: targetScopeId,
              slot: sig.slot,
              valueKey: sig.valueKey,
              body: clean.text,
              kind: sig.kind,
              taskId: params.taskId,
              eventId: sourceEventId,
              nowMs: params.nowMs ?? Date.now(),
            },
            { dataRoot: params.dataRoot },
          )
          .catch(() => ({ promoted: false, count: 0 }));
        if (res.promoted) savedCount++;
        else if ((res.count ?? 0) > 0) weakCount++;
      }
    }
    return { savedCount, weakCount };
  }

  /** 获取完整状态汇总（设置页 & GET /api/memory/status） */
  async getStatusSummary(explicitDataRoot?: string): Promise<MemoryStatusSummary> {
    const health = await memoryStore.health({ dataRoot: explicitDataRoot });
    const bf = getBackfillProgress();

    if (health.health !== "ok") {
      const fallbackPolicy = {
        profileId: "",
        enabled: false,
        useSaved: false,
        useHistory: false,
        includeLegacyBeforeEnable: false,
        autoExtract: false,
        semanticEnabled: false,
        semanticProvider: "local-ngram" as const,
        semanticModelId: "local-ngram-v1",
        semanticBaseUrl: "",
        semanticApiKey: "",
        allowedRecipients: [],
        excludedTimeRanges: [],
        enabledSince: null,
        clearBoundaryTs: null,
        policyEpoch: 0,
        privacyVersion: 1,
        dailyExtractLimit: 20,
        dailyExtractUsed: 0,
        dailyExtractResetAt: 0,
        remoteBudgetUsd: 0,
        policyVersion: 2,
        configMode: "custom" as const,
        userOverrides: {},
        migrationNotice: null,
      };
      return {
        health: health.health,
        healthMessage: health.healthMessage,
        sqliteSupported: health.sqliteSupported,
        fts5Supported: health.fts5Supported,
        secureDeleteSupported: health.secureDeleteSupported,
        policy: fallbackPolicy,
        semanticRuntime: resolveEmbedderFromPolicy(fallbackPolicy).runtime,
        counts: {
          savedActive: 0,
          savedPending: 0,
          indexedTasks: 0,
          totalEligibleTasks: 0,
          excludedTasks: 0,
          evidenceChunks: 0,
          semanticVectors: 0,
        },
        backfill: bf,
        scopes: [],
      };
    }

    const [policy, counts, scopes, allTasks] = await Promise.all([
      memoryStore.getPolicy({ dataRoot: explicitDataRoot }),
      memoryStore.getStatusCounts({ dataRoot: explicitDataRoot }),
      memoryStore.listScopes({ dataRoot: explicitDataRoot }),
      listTasks().catch(() => []),
    ]);

    return {
      health: health.health,
      healthMessage: health.healthMessage || undefined,
      sqliteSupported: health.sqliteSupported,
      fts5Supported: health.fts5Supported,
      secureDeleteSupported: health.secureDeleteSupported,
      policy,
      semanticRuntime: resolveEmbedderFromPolicy(policy).runtime,
      counts: {
        ...counts,
        totalEligibleTasks: Math.max(0, allTasks.length - counts.excludedTasks),
      },
      backfill: {
        ...bf,
        indexed: Math.max(bf.indexed, counts.indexedTasks),
        total: Math.max(bf.total, allTasks.length),
      },
      scopes,
    };
  }
}

export const memoryService = new FlowshipMemoryService();
export { scheduleBackfill };
