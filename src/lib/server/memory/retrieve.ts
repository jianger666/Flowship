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
import {
  buildContinuationView,
  evaluateTermCoverage,
  fuseCandidatesRrf,
  selectAndOrderEvidence,
} from "./rank";
import { verifyEvidenceRow, type VerifiedEvidence } from "./references";
import { sanitizeQueryText } from "./sanitize";
import {
  clearEmbedderRuntimeFailure,
  recordEmbedderRuntimeFailure,
  resolveEmbedderFromPolicy,
} from "./semantic/embedder";
import { memoryStore, type EvidenceRow } from "./store";
import {
  buildSafeFtsMatchQuery,
  classifyMemoryIntent,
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

    const selectedSaved = rankSavedItems(savedItems, effectiveQuery, params.primaryScopeId, budget.maxSaved);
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
  const scored = deduped.map((item) => {
    let score = 1;
    // 同项目优先于个人通用
    if (item.scopeId === primaryScopeId && item.scopeKind === "project") score += 2.5;
    // 通用回复格式/语言/风格偏好在所有正常对话中默认适用（不要求查询包含偏好关键词）
    if (
      item.kind === "preference" &&
      (!item.slot || item.slot.startsWith("reply.") || item.slot.startsWith("code."))
    ) {
      score += 2.0;
    }
    // 关键词重合加分
    const itemTerms = tokenizeText(item.body, { forQuery: false }).effectiveTerms;
    let overlap = 0;
    for (const t of itemTerms) {
      if (qTerms.has(t) || qLower.includes(t)) overlap++;
    }
    score += Math.min(overlap, 4) * 0.8;
    return { item, score };
  });

  scored.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
  return scored.slice(0, maxCount).map((s) => s.item);
}
