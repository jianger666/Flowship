/**
 * Flowship Global Memory System — Multi-Path & Two-Hop Retrieval Engine
 *
 * 严格遵循 docs/GLOBAL-MEMORY.md 第 08 节与第 12 节：
 * - 范围隔离先于候选截断（先过滤 scopeId 与时间边界，再取 Top-K）
 * - 多路召回：固定偏好 + 精确标识符 + FTS5 BM25 + 本地语义向量 + 近期主题
 * - 二跳追查：从首跳可信证据中抽取实体（最多 3 个），同范围同截止时间追查后续决定（如「后来、改成、定了、最终」）
 * - 上限保护：最多 2 跳、总共最多 80 个去重候选
 * - 发送前全部候选按字节偏移回查原文与 HMAC 校验
 */

import fs from "node:fs/promises";
import path from "node:path";
import { EVENTS_FILE, taskDir } from "../task-fs-core";
import { getTaskVisibility, listTasks } from "../task-fs";
import type { TaskEvent } from "@/lib/types";
import {
  EXPLICIT_RECALL_BUDGET,
  MAX_TWO_HOP_CANDIDATES,
  MAX_TWO_HOP_ENTITIES,
  REGULAR_BUDGET,
  type MemoryIntent,
  type MemoryPlanSource,
  type MemoryPolicy,
  type SavedMemoryItem,
} from "./contracts";
import { evaluateTaskMemoryEligibility, resolveScopeLocator } from "./policy";
import {
  buildContinuationView,
  evaluateTermCoverage,
  fuseCandidatesRrf,
  selectAndOrderEvidence,
} from "./rank";
import { verifyEvidenceRow, type VerifiedEvidence } from "./references";
import { sanitizeMemoryText, sanitizeQueryText } from "./sanitize";
import {
  clearEmbedderRuntimeFailure,
  recordEmbedderRuntimeFailure,
  resolveEmbedderFromPolicy,
} from "./semantic/embedder";
import {
  isForeignOrMixedEvent,
  isMemoryExcludedEvent,
  isScheduledSystemEvent,
} from "./observe";
import { memoryStore, type EvidenceRow } from "./store";
import {
  buildSafeFtsMatchQuery,
  classifyMemoryIntent,
  detectExplicitMemoryCommand,
  extractSecondHopEntities,
  parseTemporalFilter,
  tokenizeText,
} from "./terms";

export interface RetrieveParams {
  taskId: string;
  queryText: string;
  scopeIds: string[];
  primaryScopeId: string;
  scopeLabels: Map<string, string>;
  policy: MemoryPolicy;
  recentUserTexts?: string[];
  alreadyInWindowEventIds?: Set<string>;
  sessionDeliveredKeys?: Set<string>;
  nowMs?: number;
  tzOffsetMinutes?: number;
  explicitAfterTs?: number;
  explicitBeforeTs?: number;
  forceExplicitRecall?: boolean;
  allowAssistantEvidence?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  dataRoot?: string;
}

export interface RetrieveResult {
  intent: MemoryIntent;
  sources: MemoryPlanSource[];
  continuationView?: string;
  totalCandidatesEvaluated: number;
  twoHopEntities: string[];
}


export async function retrieveMemoryForTurn(params: RetrieveParams): Promise<RetrieveResult> {
  const cleanedQuery = sanitizeQueryText(params.queryText);
  let intent: MemoryIntent = params.forceExplicitRecall
    ? "explicit-recall"
    : classifyMemoryIntent(cleanedQuery);

  // 极短/歧义提问时用当前窗口最近两条本人输入补实体
  let effectiveQuery = cleanedQuery;
  if (intent === "ambiguous-short" && params.recentUserTexts && params.recentUserTexts.length > 0) {
    const supplement = params.recentUserTexts
      .slice(-2)
      .map((t) => sanitizeQueryText(t))
      .filter(Boolean)
      .join(" ");
    if (supplement) {
      effectiveQuery = `${supplement} ${cleanedQuery}`.trim();
      intent = "continuation";
    }
  }

  // 记忆管理意图或完全无关闲聊：不取历史（仅在非管理类时按需取通用偏好）
  if (intent === "memory-management") {
    return { intent, sources: [], totalCandidatesEvaluated: 0, twoHopEntities: [] };
  }

  const temporal = parseTemporalFilter(effectiveQuery, params.nowMs, params.tzOffsetMinutes);
  const afterTs = params.explicitAfterTs ?? temporal.afterTs;
  const beforeTs = params.explicitBeforeTs ?? temporal.beforeTs;

  const isExplicit =
    params.forceExplicitRecall || intent === "explicit-recall" || intent === "continuation";
  const budget = isExplicit ? EXPLICIT_RECALL_BUDGET : REGULAR_BUDGET;

  const sources: MemoryPlanSource[] = [];
  let savedRefIdx = 1;
  let histRefIdx = 1;

  // ===========================================
  // 1. 已保存记忆（偏好 / 项目决定 / 约定）
  // ===========================================
  if (params.policy.useSaved && intent !== "unrelated-oneshot") {
    const savedItems = await memoryStore.getActiveSavedForScopes(
      {
        scopeIds: params.scopeIds,
        asOfTs: temporal.isAsOfQuery && beforeTs ? beforeTs : null,
      },
      { dataRoot: params.dataRoot, signal: params.signal, timeoutMs: params.timeoutMs },
    );

    const selectedSaved = rankSavedItems(
      savedItems,
      effectiveQuery,
      params.primaryScopeId,
      budget.maxSaved,
      intent,
    );
    for (const item of selectedSaved) {
      const dedupKey = `saved:${item.id}:v${item.revision}`;
      if (params.sessionDeliveredKeys?.has(dedupKey)) {
        continue;
      }
      sources.push({
        ref: `M${savedRefIdx++}`,
        sourceKey: `saved:${item.id}`,
        sourceEpoch: params.policy.policyEpoch,
        revision: String(item.revision),
        role: "saved",
        at: item.effectiveAt,
        excerpt: item.body,
        scopeId: item.scopeId,
        scopeLabel: item.scopeName || params.scopeLabels.get(item.scopeId) || "个人",
        savedId: item.id,
        stale: item.stale,
        kind: item.kind,
        slot: item.slot,
      });
    }
  }

  // 日常简单偏好问句或无关闲聊：跳过历史检索
  if (
    !params.policy.useHistory ||
    intent === "unrelated-oneshot" ||
    intent === "daily-preference" ||
    intent === "ambiguous-short"
  ) {
    return { intent, sources, totalCandidatesEvaluated: 0, twoHopEntities: [] };
  }

  // ===========================================
  // 2. 阶段 A & B：构造查询 + 多路取候选
  // ===========================================
  const tokenized = tokenizeText(effectiveQuery, { forQuery: true });
  const matchQuery = buildSafeFtsMatchQuery(tokenized.effectiveTerms);
  const ftsRows: EvidenceRow[] = [];
  const vecRows: EvidenceRow[] = [];
  const recentRows: EvidenceRow[] = [];

  const allowAssistant =
    params.allowAssistantEvidence ??
    /(?:你当时建议|你之前建议|当时建议|助手.*说)/.test(effectiveQuery);

  // 决定检索历史的范围：项目窗口只查当前项目范围（不把无项目个人闲聊混进来）；无项目窗口查个人范围
  const historyScopeIds = params.scopeIds.filter((sid) => {
    const label = params.scopeLabels.get(sid);
    if (params.scopeIds.length > 1 && label === "个人" && sid !== params.primaryScopeId) {
      return false;
    }
    return true;
  });

  // 并发执行各范围的 FTS / 语义 / 近期召回
  const embedder = params.policy.semanticEnabled
    ? resolveEmbedderFromPolicy(params.policy).embedder
    : null;
  let queryVec: Float32Array | null = null;
  if (embedder && effectiveQuery.length >= 2) {
    const failureKey = embedder.cacheKey || embedder.modelId;
    try {
      const vecs = await embedder.embedBatch([effectiveQuery], "query", params.signal);
      clearEmbedderRuntimeFailure(failureKey);
      queryVec = vecs[0] ?? null;
    } catch (err) {
      if (embedder.backend !== "local-fallback") {
        recordEmbedderRuntimeFailure(
          failureKey,
          `查询向量化失败（${err instanceof Error ? err.message : String(err)}），已降级为本地 n-gram`,
        );
      }
      queryVec = null;
    }
  }

  for (const scopeId of historyScopeIds) {
    if (params.signal?.aborted) break;
    const [fts, vec, recent] = await Promise.all([
      matchQuery
        ? memoryStore
            .searchEvidenceFts(
              {
                matchQuery,
                scopeId,
                excludeTaskId: params.taskId,
                afterTs,
                beforeTs,
                limit: 40,
              },
              { dataRoot: params.dataRoot, signal: params.signal, timeoutMs: params.timeoutMs },
            )
            .catch(() => [] as EvidenceRow[])
        : Promise.resolve([] as EvidenceRow[]),
      queryVec && embedder
        ? memoryStore
            .searchEvidenceVec(
              {
                queryVec,
                modelId: embedder.modelId,
                modelRevision: embedder.revision,
                scopeId,
                excludeTaskId: params.taskId,
                afterTs,
                beforeTs,
                limit: 30,
              },
              { dataRoot: params.dataRoot, signal: params.signal, timeoutMs: params.timeoutMs },
            )
            .catch(() => [] as EvidenceRow[])
        : Promise.resolve([] as EvidenceRow[]),
      intent === "continuation"
        ? memoryStore
            .getRecentEvidence(
              {
                scopeId,
                excludeTaskId: params.taskId,
                afterTs,
                beforeTs,
                limit: 5,
              },
              { dataRoot: params.dataRoot, signal: params.signal, timeoutMs: params.timeoutMs },
            )
            .catch(() => [] as EvidenceRow[])
        : Promise.resolve([] as EvidenceRow[]),
    ]);
    ftsRows.push(...fts);
    vecRows.push(...vec);
    recentRows.push(...recent);
  }

  // 首跳初步融合 & 校验前 6 条原文（用于第二跳实体抽取）
  const hop1Ranked = fuseCandidatesRrf({
    ftsRows,
    vecRows,
    secondHopRows: [],
    recentRows,
    intent,
    queryIdentifiers: tokenized.identifiers,
  });

  const verifiedMap = new Map<number, VerifiedEvidence>();
  const hop1Top = hop1Ranked.slice(0, 4);
  const hop1Verified = await Promise.all(
    hop1Top.map((c) => verifyEvidenceRow(c.row, { includeNeighbors: false, dataRoot: params.dataRoot })),
  );
  const hop1ValidTexts: string[] = [];
  for (const v of hop1Verified) {
    if (!v) continue;
    verifiedMap.set(v.row.rid, v);
    if (v.row.role === "user" || allowAssistant) {
      hop1ValidTexts.push(v.text);
    }
  }

  // ===========================================
  // 3. 阶段 D：二跳实体追查（同范围、同截止时间）
  // ===========================================
  const secondHopRows: EvidenceRow[] = [];
  const excludeLower = new Set(tokenized.effectiveTerms.map((t) => t.toLowerCase()));
  const twoHopEntities =
    hop1ValidTexts.length > 0
      ? extractSecondHopEntities(hop1ValidTexts, excludeLower, MAX_TWO_HOP_ENTITIES)
      : [];

  if (twoHopEntities.length > 0 && !params.signal?.aborted) {
    // 仅用抽取出的实体词发起二跳 FTS 检索（绝不把「最终/确定」等高频决策泛词 OR 进去污染召回）
    const entityTerms = [
      ...new Set(twoHopEntities.flatMap((e) => tokenizeText(e, { forQuery: true }).effectiveTerms)),
    ].slice(0, 12);
    const hop2Match = buildSafeFtsMatchQuery(entityTerms);
    if (hop2Match) {
      for (const scopeId of historyScopeIds) {
        const rows = await memoryStore
          .searchEvidenceFts(
            {
              matchQuery: hop2Match,
              scopeId,
              excludeTaskId: params.taskId,
              afterTs,
              beforeTs,
              limit: 30,
            },
            { dataRoot: params.dataRoot, signal: params.signal, timeoutMs: params.timeoutMs },
          )
          .catch(() => [] as EvidenceRow[]);
        secondHopRows.push(...rows);
      }
    }
  }

  // ===========================================
  // 4. 最终 RRF 融合 + 上限 80 去重 + 原文校验 + 门槛过滤
  // ===========================================
  const allRanked = fuseCandidatesRrf({
    ftsRows,
    vecRows,
    secondHopRows,
    recentRows,
    intent,
    queryIdentifiers: tokenized.identifiers,
  }).slice(0, MAX_TWO_HOP_CANDIDATES);

  // 获取文档频率以计算 IDF 加权覆盖率
  const dfInfo =
    tokenized.effectiveTerms.length > 0 && historyScopeIds.length > 0
      ? await memoryStore
          .getDocumentFrequencies(
            { scopeId: historyScopeIds[0]!, terms: tokenized.effectiveTerms },
            { dataRoot: params.dataRoot, signal: params.signal, timeoutMs: params.timeoutMs },
          )
          .catch(() => ({ totalDocs: 1, df: {} as Record<string, number> }))
      : { totalDocs: 1, df: {} as Record<string, number> };

  // 对尚未校验的前 16 个候选 + 前 6 个二跳候选进行按字节回查验证，避免二跳单路候选被首跳双路噪声挤出
  const toVerifyMap = new Map<number, (typeof allRanked)[number]>();
  for (const c of allRanked.slice(0, 16)) {
    toVerifyMap.set(c.row.rid, c);
  }
  if (secondHopRows.length > 0) {
    let addedHop2 = 0;
    for (const c of allRanked) {
      if (c.secondHopRank !== undefined && !toVerifyMap.has(c.row.rid)) {
        toVerifyMap.set(c.row.rid, c);
        addedHop2++;
        if (addedHop2 >= 6) break;
      }
    }
  }
  const toVerify = [...toVerifyMap.values()];
  await Promise.all(
    toVerify.map(async (c) => {
      if (verifiedMap.has(c.row.rid)) return;
      const v = await verifyEvidenceRow(c.row, {
        includeNeighbors: isExplicit,
        dataRoot: params.dataRoot,
      });
      if (v) verifiedMap.set(c.row.rid, v);
    }),
  );

  // 合并实体词用于判定二跳命中相关性
  const entityLower = twoHopEntities.map((e) => e.toLowerCase());

  const qualifying: Array<{ row: EvidenceRow; text: string; score: number; verified: VerifiedEvidence }> = [];
  for (const c of toVerify) {
    const v = verifiedMap.get(c.row.rid);
    if (!v) continue;
    // 同窗口去重
    if (params.alreadyInWindowEventIds?.has(v.row.eventId)) continue;
    // 排除策略时间段或全局清空边界
    if (params.policy.clearBoundaryTs !== null && v.row.ts <= params.policy.clearBoundaryTs) {
      continue;
    }
    if (
      params.policy.excludedTimeRanges.some(
        (r) => v.row.ts >= r.from && (r.to === null || v.row.ts <= r.to),
      )
    ) {
      continue;
    }
    if (
      !params.policy.includeLegacyBeforeEnable &&
      params.policy.enabledSince !== null &&
      v.row.ts < params.policy.enabledSince
    ) {
      continue;
    }
    // 助手回复只在允许时参与，且降低权重
    if (v.row.role === "assistant" && !allowAssistant && !isExplicit) {
      continue;
    }

    const cov = evaluateTermCoverage(
      v.text,
      tokenized.effectiveTerms,
      tokenized.identifiers,
      dfInfo.df,
      dfInfo.totalDocs,
    );
    const textLower = v.text.toLowerCase();
    const matchedEntityIdx = entityLower.findIndex((ent) => textLower.includes(ent));
    const hitsSecondHopEntity = matchedEntityIdx >= 0;

    // 门槛判断（docs/GLOBAL-MEMORY.md §8.2）
    let passes = false;
    if (cov.matchedIdentifier) {
      passes = true;
    } else if (isExplicit) {
      // 明确回忆/接续：放宽到 1 个有效锚点、或二跳实体命中、或高语义相似度
      passes =
        cov.distinctAnchorCount >= 1 ||
        hitsSecondHopEntity ||
        c.semanticSimilarity >= 0.32 ||
        (intent === "continuation" && c.recentRank !== undefined);
    } else {
      // 普通问题自动带历史：>=2 个独立非泛词锚点且 IDF 加权覆盖率 >= 0.6，或高置信语义命中（>= 0.55）
      passes =
        (cov.distinctAnchorCount >= 2 && cov.weightedCoverage >= 0.6) ||
        (params.policy.semanticEnabled && c.semanticSimilarity >= 0.55);
    }

    if (!passes) continue;

    let boostedScore = c.finalScore;
    if (cov.matchedIdentifier) boostedScore += 0.08;
    if (hitsSecondHopEntity) {
      // 主二跳实体（排位 0）严格高于次级实体，避免次级实体靠时间戳反超
      boostedScore += matchedEntityIdx === 0 ? 0.08 : matchedEntityIdx === 1 ? 0.045 : 0.025;
    }
    if (cov.hasDecisionCue && v.row.role === "user") boostedScore += 0.03;
    if (v.row.role === "assistant") boostedScore *= 0.7;

    qualifying.push({
      row: v.row,
      text: v.text,
      score: boostedScore,
      verified: v,
    });
  }

  // V2 即时可用兜底：当后台尚未完成增量索引或回填时，扫描同范围最近未索引对话的 events.jsonl 尾部
  if (!params.signal?.aborted && qualifying.length < budget.maxHistory && historyScopeIds.length > 0) {
    const alreadyKeys = new Set(qualifying.map((q) => `${q.row.taskId}:${q.row.eventId}`));
    const liveFallback = await scanRecentUnindexedFallback({
      currentTaskId: params.taskId,
      historyScopeIds,
      policy: params.policy,
      effectiveTerms: tokenized.effectiveTerms,
      identifiers: tokenized.identifiers,
      df: dfInfo.df,
      totalDocs: dfInfo.totalDocs,
      isExplicit,
      intent,
      allowAssistant,
      afterTs,
      beforeTs,
      alreadyKeys,
      alreadyInWindowEventIds: params.alreadyInWindowEventIds,
      dataRoot: params.dataRoot,
      signal: params.signal,
    });
    qualifying.push(...liveFallback);
  }

  const chosen = selectAndOrderEvidence(qualifying, budget.maxHistory, 2);

  for (const item of chosen) {
    const dedupKey = `ev:${item.row.taskId}:${item.row.eventId}:${item.row.sourceDigest}`;
    if (params.sessionDeliveredKeys?.has(dedupKey)) {
      continue;
    }
    sources.push({
      ref: `H${histRefIdx++}`,
      sourceKey: `ev:${item.row.taskId}:${item.row.eventId}`,
      sourceEpoch: item.row.generation,
      revision: item.row.sourceDigest.slice(0, 12),
      role: item.row.role,
      at: item.row.ts,
      excerpt: item.text,
      scopeId: item.row.scopeId,
      scopeLabel: params.scopeLabels.get(item.row.scopeId) || "当前项目",
      taskId: item.row.taskId,
      eventId: item.row.eventId,
    });
  }

  const historySources = sources.filter((s) => s.role !== "saved");
  const continuationView =
    intent === "continuation" && historySources.length > 0
      ? buildContinuationView(historySources)
      : undefined;

  return {
    intent,
    sources,
    continuationView,
    totalCandidatesEvaluated: allRanked.length,
    twoHopEntities,
  };
}

/** 对已保存记忆按项目优先、同槽位去重（项目特例覆盖个人默认）、相关性排序 */
function rankSavedItems(
  items: SavedMemoryItem[],
  query: string,
  primaryScopeId: string,
  maxCount: number,
  intent: MemoryIntent,
): SavedMemoryItem[] {
  if (items.length === 0) return [];
  const qLower = query.toLowerCase();
  const qTerms = new Set(tokenizeText(query, { forQuery: true }).effectiveTerms);

  // 同 slot 项目特例优先覆盖个人默认
  const bySlot = new Map<string, SavedMemoryItem>();
  const slotless: SavedMemoryItem[] = [];

  for (const item of items) {
    if (item.slot) {
      const existing = bySlot.get(item.slot);
      if (!existing) {
        bySlot.set(item.slot, item);
      } else if (item.scopeId === primaryScopeId && existing.scopeId !== primaryScopeId) {
        bySlot.set(item.slot, item);
      } else if (item.scopeId === existing.scopeId && item.updatedAt > existing.updatedAt) {
        bySlot.set(item.slot, item);
      }
    } else {
      slotless.push(item);
    }
  }

  const deduped = [...bySlot.values(), ...slotless];
  const scored: Array<{ item: SavedMemoryItem; score: number }> = [];
  for (const item of deduped) {
    const itemTerms = tokenizeText(item.body, { forQuery: false }).effectiveTerms;
    let overlap = 0;
    for (const t of itemTerms) {
      if (qTerms.has(t) || qLower.includes(t)) overlap++;
    }
    const isAlwaysApplicable =
      item.origin === "manual" ||
      item.origin === "explicit" ||
      item.kind === "preference" ||
      item.slot === "user.name" ||
      item.slot === "user.background" ||
      item.slot === "build.package_manager" ||
      Boolean(item.slot?.startsWith("reply.")) ||
      Boolean(item.slot?.startsWith("code."));

    // 自动学习到的项目事实/决策/代号/工具约定仅在查询相关（有词项重合）或接续意图时注入，避免污染无关问题
    if (!isAlwaysApplicable && overlap === 0 && intent !== "continuation") {
      continue;
    }

    let score = 1;
    // 同项目优先于个人通用
    if (item.scopeId === primaryScopeId && item.scopeKind === "project") score += 2.5;
    // 通用回复格式/语言/风格偏好在所有正常对话中默认适用
    if (
      item.kind === "preference" &&
      (!item.slot || item.slot.startsWith("reply.") || item.slot.startsWith("code."))
    ) {
      score += 2.0;
    }
    score += Math.min(overlap, 4) * 0.8;
    scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
  return scored.slice(0, maxCount).map((s) => s.item);
}

/**
 * 即时可用兜底：扫描同范围内最近活跃但尚未落索引的对话 events.jsonl 尾部，
 * 保证用户在窗口 A 刚聊完立刻切到窗口 B 时，无需等待后台回填完成也能命中刚讨论的内容。
 * 严格复用与主索引一致的权限、排除区间、遗忘抑制、清空边界和脱敏门禁。
 */
async function scanRecentUnindexedFallback(params: {
  currentTaskId: string;
  historyScopeIds: string[];
  policy: MemoryPolicy;
  effectiveTerms: string[];
  identifiers: string[];
  df: Record<string, number>;
  totalDocs: number;
  isExplicit: boolean;
  intent: MemoryIntent;
  allowAssistant: boolean;
  afterTs?: number;
  beforeTs?: number;
  alreadyKeys: Set<string>;
  alreadyInWindowEventIds?: Set<string>;
  dataRoot?: string;
  signal?: AbortSignal;
}): Promise<Array<{ row: EvidenceRow; text: string; score: number; verified: VerifiedEvidence }>> {
  const results: Array<{ row: EvidenceRow; text: string; score: number; verified: VerifiedEvidence }> = [];
  if (params.effectiveTerms.length === 0 && params.identifiers.length === 0 && params.intent !== "continuation") {
    return results;
  }

  let tasks;
  let allScopes;
  let scanStates: Array<Record<string, unknown>> = [];
  try {
    [tasks, allScopes, scanStates] = await Promise.all([
      listTasks(),
      memoryStore.listScopes({ dataRoot: params.dataRoot }),
      memoryStore.listScanStates({ dataRoot: params.dataRoot }).catch(() => [] as Array<Record<string, unknown>>),
    ]);
  } catch {
    return results;
  }

  const scanStateByTaskId = new Map<string, Record<string, unknown>>();
  for (const s of scanStates) {
    const tid = String(s.task_id ?? s.taskId ?? "");
    if (tid) scanStateByTaskId.set(tid, s);
  }

  const scopeLocatorById = new Map<string, { kind: string; locator: string }>();
  for (const s of allScopes) {
    if (params.historyScopeIds.includes(s.id)) {
      scopeLocatorById.set(s.id, { kind: s.kind, locator: s.locator });
    }
  }
  if (scopeLocatorById.size === 0) return results;

  const recentTasks = tasks
    .filter((t) => t.id !== params.currentTaskId && getTaskVisibility(t.id) === "readable")
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
    .slice(0, 10);

  let fakeRid = -1;
  for (const task of recentTasks) {
    if (params.signal?.aborted) break;
    const scopeInfo = resolveScopeLocator(task.repoPaths);
    if (!scopeInfo.ok) continue;
    let matchedScopeId: string | null = null;
    for (const [sid, loc] of scopeLocatorById) {
      if (loc.kind === scopeInfo.kind && loc.locator === scopeInfo.locator) {
        matchedScopeId = sid;
        break;
      }
    }
    if (!matchedScopeId) continue;

    const taskPolicy = await memoryStore
      .getTaskPolicy(task.id, { dataRoot: params.dataRoot })
      .catch(() => null);
    const elig = evaluateTaskMemoryEligibility(task, taskPolicy);
    if (elig.isExcluded || !elig.canWriteHistory) continue;

    const supTask = await memoryStore
      .isSuppressed("task", task.id, { dataRoot: params.dataRoot })
      .catch(() => ({ suppressed: false }));
    if (supTask.suppressed) continue;

    const filePath = path.join(taskDir(task.id), EVENTS_FILE);
    let rawTail = "";
    const ss = scanStateByTaskId.get(task.id);
    let startOffset = 0;
    try {
      const st = await fs.stat(filePath);
      if (st.size === 0) continue;
      const indexedOffset = Number(ss?.byte_offset ?? ss?.byteOffset ?? 0);
      const pubGen = Number(ss?.published_generation ?? ss?.publishedGeneration ?? 0);
      const scanStatus = String(ss?.status ?? "");
      // 已完整索引至 EOF 且无新增字节的任务直接跳过，避免热路径每轮重复读盘
      if (
        pubGen > 0 &&
        indexedOffset >= st.size &&
        (scanStatus === "done" || scanStatus === "ok" || scanStatus === "idle")
      ) {
        continue;
      }
      if (st.size > 64 * 1024) {
        if (
          pubGen > 0 &&
          indexedOffset > 0 &&
          st.size > indexedOffset &&
          st.size - indexedOffset <= 64 * 1024
        ) {
          // 前部已由后台索引器校验入库，仅扫描新增的 <=64 KiB 尾部
          startOffset = indexedOffset;
        } else {
          // 超过 64 KiB 且未完成前缀校验的大文件交给后台索引器处理，防止漏判前部的飞书/混合来源事件
          continue;
        }
      } else if (pubGen > 0 && indexedOffset > 0 && indexedOffset < st.size) {
        startOffset = indexedOffset;
      }
      const readLen = st.size - startOffset;
      if (readLen <= 0) continue;
      const handle = await fs.open(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(readLen);
        const { bytesRead } = await handle.read(buf, 0, readLen, startOffset);
        rawTail = buf.subarray(0, bytesRead).toString("utf-8");
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      continue;
    }

    const lines = rawTail.split("\n");
    const excludedRanges = taskPolicy?.excludedRanges ?? [];
    const firstPrivateBoundary = taskPolicy?.firstPrivateDeliveryTs ?? null;

    // 先按时间正序过滤：与 observe.ts 保持完全一致的混合来源整任务拒绝与定时消息配对暂停逻辑
    const eligibleEvents: Array<{ ev: TaskEvent; role: "user" | "assistant"; ts: number; text: string }> = [];
    let foundMixed = false;
    let pauseAssistantPairing =
      startOffset > 0 &&
      Boolean(ss?.pause_assistant_pairing ?? ss?.pauseAssistantPairing);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let ev: TaskEvent;
      try {
        ev = JSON.parse(line) as TaskEvent;
      } catch {
        pauseAssistantPairing = true;
        continue;
      }
      if (!ev || typeof ev.id !== "string" || typeof ev.kind !== "string") continue;
      if (isForeignOrMixedEvent(ev)) {
        foundMixed = true;
        break;
      }
      if (ev.kind !== "user_reply" && ev.kind !== "assistant_message") continue;
      if (ev.kind === "user_reply" && isScheduledSystemEvent(ev)) {
        pauseAssistantPairing = true;
        continue;
      }
      const ts = typeof ev.ts === "number" && ev.ts > 0 ? ev.ts : (task.createdAt || 0);
      if (
        isMemoryExcludedEvent(ev) ||
        params.policy.excludedTimeRanges.some((r) => ts >= r.from && (r.to === null || ts <= r.to)) ||
        excludedRanges.some((r) => ts >= r.from && (r.to === null || ts <= r.to))
      ) {
        if (ev.kind === "user_reply") pauseAssistantPairing = true;
        continue;
      }
      if (
        !params.policy.includeLegacyBeforeEnable &&
        params.policy.enabledSince !== null &&
        (ts === 0 || ts < params.policy.enabledSince)
      ) {
        if (ev.kind === "user_reply") pauseAssistantPairing = true;
        continue;
      }
      const role: "user" | "assistant" = ev.kind === "user_reply" ? "user" : "assistant";
      if (role === "user") {
        pauseAssistantPairing = false;
      } else {
        if (pauseAssistantPairing) continue;
        if (firstPrivateBoundary !== null && ts >= firstPrivateBoundary) continue;
      }
      if (params.policy.clearBoundaryTs !== null && (ts === 0 || ts <= params.policy.clearBoundaryTs)) {
        continue;
      }
      if (params.afterTs !== undefined && ts < params.afterTs) continue;
      if (params.beforeTs !== undefined && ts > params.beforeTs) continue;
      if (role === "assistant" && !params.allowAssistant && !params.isExplicit) continue;
      if (params.alreadyKeys.has(`${task.id}:${ev.id}`)) continue;
      if (params.alreadyInWindowEventIds?.has(ev.id)) continue;

      const rawText = typeof ev.text === "string" ? ev.text : "";
      if (role === "user" && detectExplicitMemoryCommand(rawText)) continue;
      const sanitized = sanitizeMemoryText(rawText, { stripForeign: true });
      if (!sanitized.ok || !sanitized.text) continue;
      eligibleEvents.push({ ev, role, ts, text: sanitized.text });
    }
    if (foundMixed) continue;

    for (let i = eligibleEvents.length - 1; i >= 0; i--) {
      const { ev, role, ts, text: cleanText } = eligibleEvents[i]!;
      const sanitized = { ok: true, text: cleanText };

      const cov = evaluateTermCoverage(
        sanitized.text,
        params.effectiveTerms,
        params.identifiers,
        params.df,
        params.totalDocs,
      );
      let passes = false;
      if (cov.matchedIdentifier) {
        passes = true;
      } else if (params.isExplicit) {
        passes = cov.distinctAnchorCount >= 1 || params.intent === "continuation";
      } else {
        passes = cov.distinctAnchorCount >= 2 && cov.weightedCoverage >= 0.6;
      }
      if (!passes) continue;

      const supEvent = await memoryStore
        .isSuppressed("event", `${task.id}:${ev.id}`, { dataRoot: params.dataRoot })
        .catch(() => ({ suppressed: false }));
      if (supEvent.suppressed) continue;

      const row: EvidenceRow = {
        rid: fakeRid--,
        taskId: task.id,
        scopeId: matchedScopeId,
        generation: 0,
        eventId: ev.id,
        part: 0,
        role,
        ts,
        byteStart: 0,
        byteEnd: 0,
        sourceDigest: `live_${ev.id}`,
        terms: "",
        isLegacy: false,
      };
      const baseScore =
        (cov.matchedIdentifier ? 0.09 : 0.02) +
        cov.weightedCoverage * 0.04 +
        (cov.hasDecisionCue && role === "user" ? 0.03 : 0);
      results.push({
        row,
        text: sanitized.text,
        score: role === "assistant" ? baseScore * 0.7 : baseScore,
        verified: {
          row,
          text: sanitized.text,
          taskTitle: task.title || "未命名对话",
          neighborTexts: [],
        },
      });
      params.alreadyKeys.add(`${task.id}:${ev.id}`);
      if (results.length >= 6) return results;
    }
  }
  return results;
}
