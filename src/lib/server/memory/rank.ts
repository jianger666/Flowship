/**
 * Flowship Global Memory System — RRF Ranking, IDF Coverage Gating & Continuation View
 *
 * 严格遵循 docs/GLOBAL-MEMORY.md 第 08 节：
 * - 多路 RRF 融合：RRF(d) = Σ 1 / (60 + rank_i(d))
 * - 普通轮自动带历史门槛：唯一标识符精确命中 OR (>=2 非泛词锚点且 IDF 加权覆盖率 >= 0.6)
 * - 相邻重叠中文二元组按同一锚点计数，避免单字词虚高
 * - 同事件去重，每窗口最多 2 段，最终按时间线展示
 */

import type { MemoryIntent } from "./contracts";
import type { EvidenceRow } from "./store";
import { tokenizeText } from "./terms";

const RRF_K = 60;

export interface RankedCandidate {
  row: EvidenceRow;
  rrfScore: number;
  finalScore: number;
  ftsRank?: number;
  vecRank?: number;
  secondHopRank?: number;
  recentRank?: number;
  matchedIdentifier: boolean;
  semanticSimilarity: number;
}

/** 融合 FTS、语义向量、第二跳、近期主题四路候选 */
export function fuseCandidatesRrf(inputs: {
  ftsRows: EvidenceRow[];
  vecRows: EvidenceRow[];
  secondHopRows: EvidenceRow[];
  recentRows: EvidenceRow[];
  intent: MemoryIntent;
  queryIdentifiers: string[];
}): RankedCandidate[] {
  const byRid = new Map<number, RankedCandidate>();

  const ensure = (row: EvidenceRow): RankedCandidate => {
    let entry = byRid.get(row.rid);
    if (!entry) {
      entry = {
        row,
        rrfScore: 0,
        finalScore: 0,
        matchedIdentifier: false,
        semanticSimilarity: row.similarity ?? 0,
      };
      byRid.set(row.rid, entry);
    }
    if ((row.similarity ?? 0) > entry.semanticSimilarity) {
      entry.semanticSimilarity = row.similarity ?? 0;
    }
    return entry;
  };

  inputs.ftsRows.forEach((row, idx) => {
    const rank = idx + 1;
    const c = ensure(row);
    c.ftsRank = rank;
    c.rrfScore += 1 / (RRF_K + rank);
  });

  inputs.vecRows.forEach((row, idx) => {
    const rank = idx + 1;
    const c = ensure(row);
    c.vecRank = rank;
    c.rrfScore += 1 / (RRF_K + rank);
  });

  inputs.secondHopRows.forEach((row, idx) => {
    const rank = idx + 1;
    const c = ensure(row);
    c.secondHopRank = rank;
    c.rrfScore += 1 / (RRF_K + rank);
  });

  if (inputs.intent === "continuation" || inputs.intent === "ambiguous-short") {
    inputs.recentRows.forEach((row, idx) => {
      const rank = idx + 1;
      const c = ensure(row);
      c.recentRank = rank;
      c.rrfScore += 0.8 / (RRF_K + rank);
    });
  }

  const now = Date.now();
  const qIds = inputs.queryIdentifiers.map((id) => id.toLowerCase()).filter(Boolean);
  for (const c of byRid.values()) {
    let score = c.rrfScore;
    if (qIds.length > 0 && c.row.terms) {
      const termSet = new Set(c.row.terms.toLowerCase().split(/\s+/));
      if (qIds.some((qid) => termSet.has(qid))) {
        c.matchedIdentifier = true;
        score += 0.025;
      }
    }
    // 用户本人原话优先于助手建议
    if (c.row.role === "user") {
      score *= 1.25;
    } else {
      score *= 0.82;
    }
    // 仅在接续意图时给近期记录适度加权，绝不让昨天的泛泛讨论盖掉半年前精确决定
    if (inputs.intent === "continuation") {
      const ageDays = Math.max(0, (now - c.row.ts) / (24 * 3600_000));
      score += 0.005 / (1 + ageDays / 14);
    }
    c.finalScore = score;
  }

  return [...byRid.values()].sort((a, b) => b.finalScore - a.finalScore || b.row.ts - a.row.ts);
}

/**
 * 统计候选文本命中查询有效词的独立锚点数与 IDF 加权覆盖率。
 * 相邻重叠的中文二元组归并为同一个锚点，防止例如「导出模块」被拆成「导出」「出模」「模块」算 3 个锚点。
 */
export function evaluateTermCoverage(
  candidateText: string,
  queryEffectiveTerms: string[],
  queryIdentifiers: string[],
  dfMap: Record<string, number>,
  totalDocs: number,
): {
  matchedIdentifier: boolean;
  distinctAnchorCount: number;
  weightedCoverage: number;
  hasDecisionCue: boolean;
} {
  const candTokens = tokenizeText(candidateText, { forQuery: false });
  const candSet = new Set(candTokens.terms);
  const candIds = new Set(candTokens.identifiers);

  let matchedIdentifier = false;
  for (const qid of queryIdentifiers) {
    if (candIds.has(qid) || candSet.has(qid)) {
      matchedIdentifier = true;
      break;
    }
  }

  const idf = (term: string): number => {
    const df = dfMap[term] ?? 0;
    return Math.log(1 + (Math.max(1, totalDocs) + 1) / (df + 1));
  };

  let totalIdf = 0;
  let matchedIdf = 0;
  const matchedTerms: string[] = [];

  for (const qt of queryEffectiveTerms) {
    const w = idf(qt);
    totalIdf += w;
    if (candSet.has(qt)) {
      matchedIdf += w;
      matchedTerms.push(qt);
    }
  }

  // 合并连续重叠的中文二元组连通分量（BFS 传递闭包）为同一锚点，防止单个 4 字词拆出 2 个独立锚点
  const cjkBigrams = matchedTerms.filter((t) => /^[\u4e00-\u9fff]{2}$/.test(t));
  const nonBigrams = matchedTerms.filter((t) => !/^[\u4e00-\u9fff]{2}$/.test(t));
  let distinctAnchorCount = nonBigrams.length;
  const visitedBigrams = new Set<string>();
  for (const start of cjkBigrams) {
    if (visitedBigrams.has(start)) continue;
    distinctAnchorCount++;
    const queue = [start];
    visitedBigrams.add(start);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const other of cjkBigrams) {
        if (!visitedBigrams.has(other) && (other[0] === cur[1] || other[1] === cur[0])) {
          visitedBigrams.add(other);
          queue.push(other);
        }
      }
    }
  }

  const weightedCoverage = totalIdf > 0 ? matchedIdf / totalIdf : 0;
  const hasDecisionCue = /(?:最后|最终|决定|定了|拍板|采用|改成|取消|只重传|按分片)/.test(candidateText);

  return {
    matchedIdentifier,
    distinctAnchorCount,
    weightedCoverage,
    hasDecisionCue,
  };
}

/**
 * 过滤并按每事件去重、每窗口最多 2 段、按时间线排序。
 */
export function selectAndOrderEvidence<T extends { row: EvidenceRow; text: string; score: number }>(
  items: T[],
  maxTotal: number,
  maxPerTask = 2,
): T[] {
  const seenEvent = new Set<string>();
  const countByTask = new Map<string, number>();
  const selected: T[] = [];

  // 先按分数降序挑选最相关片段
  const byScore = [...items].sort((a, b) => b.score - a.score || b.row.ts - a.row.ts);
  for (const item of byScore) {
    if (selected.length >= maxTotal) break;
    const evKey = `${item.row.taskId}:${item.row.eventId}`;
    if (seenEvent.has(evKey)) continue;
    const tCount = countByTask.get(item.row.taskId) ?? 0;
    if (tCount >= maxPerTask) continue;
    seenEvent.add(evKey);
    countByTask.set(item.row.taskId, tCount + 1);
    selected.push(item);
  }

  // 最终按时间正序（时间线）展示给模型
  selected.sort((a, b) => a.row.ts - b.row.ts || a.row.rid - b.row.rid);
  return selected;
}

/** 为「接续」意图生成结构化接续视图 */
export function buildContinuationView(
  sources: Array<{ ref: string; role: string; at: number; excerpt: string }>,
): string | undefined {
  if (sources.length === 0) return undefined;
  const lines: string[] = [];
  const first = sources[0]!;
  lines.push(`目标      ${first.excerpt.slice(0, 60)} [${first.ref}]`);

  const decisions = sources.filter(
    (s) => s.role === "user" && /(?:决定|定了|最后|拍板|采用|改成|只重传|分片)/.test(s.excerpt),
  );
  if (decisions.length > 0) {
    for (const d of decisions.slice(0, 2)) {
      const dt = formatShortDate(d.at);
      lines.push(`决定      ${dt} ${d.excerpt.slice(0, 70)} [${d.ref}]`);
    }
  }

  const openItems = sources.filter((s) => /(?:还没定|未定|待定|待确认|没拍板)/.test(s.excerpt));
  // 若后续已有更新决定覆盖了校验失败等未决项，不重复列为未决
  const resolvedLater =
    decisions.length >= 2 &&
    openItems.length > 0 &&
    decisions[decisions.length - 1]!.at > openItems[openItems.length - 1]!.at;
  if (openItems.length > 0 && !resolvedLater) {
    const o = openItems[openItems.length - 1]!;
    lines.push(`未决      ${o.excerpt.slice(0, 70)} [${o.ref}]`);
  }

  lines.push("待核验    以上为历史讨论结论，尚未检查本次代码");
  return lines.join("\n");
}

export function formatShortDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
