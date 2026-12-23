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

import { readMetaV06 } from "../task-fs-core";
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
import { getSyncInvalidationSnapshot, hasMemoryDbSync, memoryStore } from "./store";
import { classifyMemoryIntent, detectExplicitMemoryCommand, parseTemporalFilter } from "./terms";

/** 本进程待 settle 的计划缓存（仅存内存，TTL 过期自动清理） */
const ACTIVE_PLANS_KEY = "__flowshipMemoryActivePlansV1__";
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
    const exp = await memoryStore
      .getExposure(
        { taskId, instanceKey, agentAnchor: opts?.agentAnchor },
        { dataRoot: explicitDataRoot, timeoutMs: 1500 },
      )
      .catch(() => null);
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
   * 产品层处理用户明确记忆指令（「记住...」「改用...」「忘掉...」）。
   * 绝不交由模型自行声称已保存或已删除。
   */
  async handleExplicitCommand(params: {
    taskId: string;
    eventId?: string;
    turnId?: string;
    text: string;
    dataRoot?: string;
  }): Promise<{
    handled: boolean;
    action?: "saved" | "pending_candidate" | "forget_requires_confirm" | "rejected_secret" | "disabled";
    itemId?: string;
    message?: string;
    remainderTaskText?: string;
  }> {
    const cmd = detectExplicitMemoryCommand(params.text);
    if (!cmd) return { handled: false };

    const policy = await memoryStore.getPolicy({ dataRoot: params.dataRoot }).catch(() => null);
    if (!policy || !policy.enabled || !policy.useSaved) {
      return {
        handled: true,
        action: "disabled",
        message: "全局记忆当前未开启，请在「设置 → 记忆」中开启后再保存",
        remainderTaskText: cmd.remainderTaskText,
      };
    }

    // 校验当前窗口资格（排除/临时/已绑飞书群窗口绝不允许写入长期记忆）
    const meta = await readMetaV06(params.taskId).catch(() => null);
    const taskPolicy = await memoryStore.getTaskPolicy(params.taskId, { dataRoot: params.dataRoot }).catch(() => null);
    const elig = evaluateTaskMemoryEligibility(meta, taskPolicy);
    if (!elig.canRead) {
      return {
        handled: true,
        action: "disabled",
        message: "当前窗口处于无记忆或群聊隔离状态，不能保存长期记忆",
        remainderTaskText: cmd.remainderTaskText,
      };
    }

    if (cmd.action === "forget") {
      return {
        handled: true,
        action: "forget_requires_confirm",
        message: "遗忘操作需要确认影响范围，请在记忆管理面板或确认卡片中完成删除",
      };
    }

    const clean = sanitizeMemoryText(cmd.body, { stripForeign: true });
    if (!clean.ok) {
      return {
        handled: true,
        action: "rejected_secret",
        message:
          clean.droppedReason === "secret"
            ? "出于安全考虑，不能将疑似密钥、密码或敏感凭据保存为长期记忆"
            : "记忆内容为空，未保存",
        remainderTaskText: cmd.remainderTaskText,
      };
    }
    const scopeInfo =
      cmd.scopeHint === "project" && meta?.repoPaths?.length
        ? resolveScopeLocator(meta.repoPaths)
        : ({ ok: true, kind: "personal", locator: "personal", displayName: "个人", repoPaths: [] } as const);

    if (!scopeInfo.ok) {
      return { handled: false };
    }
    const scope = await memoryStore.ensureScope(
      { kind: scopeInfo.kind, locator: scopeInfo.locator, displayName: scopeInfo.displayName },
      { dataRoot: params.dataRoot },
    );

    const state = cmd.directSaveEligible ? "active" : "pending";
    const sourceEventId =
      params.eventId || (params.turnId ? `turn:${params.turnId}` : `task:${params.taskId}`);
    const res = await memoryStore.createSaved(
      {
        requestId: params.eventId ? `cmd:${params.taskId}:${params.eventId}` : undefined,
        scopeId: scope.id,
        slot: cmd.slot,
        kind: cmd.kind,
        body: clean.text,
        state,
        origin: "explicit",
        sources: [{ taskId: params.taskId, eventId: sourceEventId }],
      },
      { dataRoot: params.dataRoot },
    );

    return {
      handled: true,
      action: state === "active" ? "saved" : "pending_candidate",
      itemId: res.item?.id,
      message:
        state === "active"
          ? `已记住 · ${scope.displayName}`
          : `已生成待确认记忆 · ${scope.displayName}`,
      remainderTaskText: cmd.remainderTaskText,
    };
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
