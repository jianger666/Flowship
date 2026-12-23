/**
 * Flowship Global Memory System — Chinese/English/Identifier Tokenizer,
 * Temporal Parser, Intent Classifier & Explicit Command Detector
 *
 * 索引与查询共用同一套分词版本（MEMORY_TOKENIZER_VERSION）。
 */

import { MAX_QUERY_TERMS, type MemoryIntent, type MemorySavedKind } from "./contracts";
import { sanitizeQueryText } from "./sanitize";

/** 中英文泛词（不作为自动召回的有效锚点） */
const STOP_WORDS = new Set([
  "之前", "以前", "上次", "上回", "那个", "这个", "这些", "那些", "帮我", "帮忙",
  "一下", "可以", "怎么", "什么", "为什么", "为何", "哪里", "哪块", "哪个", "哪些",
  "我们", "你们", "他们", "自己", "现在", "目前", "今天", "明天", "昨天", "时候",
  "问题", "东西", "事情", "地方", "内容", "情况", "方面", "处理", "来着", "没有",
  "不是", "就是", "还是", "或者", "如果", "因为", "所以", "但是", "然后", "已经",
  "还在", "还有", "应该", "需要", "想要", "知道", "记得", "请问", "你好", "您好",
  "谢谢", "好的", "可以吗", "行吗", "对吗", "是吗", "好吗", "继续", "接着", "看看",
  "再看看", "讨论", "聊聊", "说说", "一下吧", "给我", "一个", "一些", "关于", "有关",
  "相关", "如何", "怎样", "是否", "有没有", "能不能", "会不会",
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when",
  "where", "which", "about", "into", "your", "our", "their", "there", "here",
  "please", "help", "make", "just", "like", "some", "more", "very", "also",
  "then", "than", "been", "were", "will", "would", "could", "should", "hello",
  "hi", "hey", "thanks", "thank", "ok", "okay", "yes", "no", "continue",
]);

/** 明确标识符模式（工单号、版本号、错误码、命令、路径、带连字符/下划线代码标识） */
const IDENTIFIER_PATTERN =
  /\b(?:[A-Z]{2,10}-\d{1,8}|v?\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?|[A-Z][A-Z0-9_]{2,}|[a-zA-Z0-9]+(?:_[a-zA-Z0-9]+)+|[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)+|[a-zA-Z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|sql|py|go|rs|java|yml|yaml|env|sh))\b/gi;

/** 将含标点标识符编码为纯字母数字词项，避免被 FTS5 unicode61 拆散 */
export function encodeIdentifierToken(raw: string): string {
  const norm = raw.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return norm ? `id_${norm}` : "";
}

function splitCamelAndSnake(word: string): string[] {
  const out = new Set<string>();
  const lower = word.toLowerCase();
  if (lower.length >= 2) out.add(lower);
  const parts = word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_./:-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter((p) => p.length >= 2);
  for (const p of parts) {
    out.add(p);
  }
  return [...out];
}

export interface TokenizeResult {
  terms: string[];
  identifiers: string[];
  effectiveTerms: string[];
  cjkRuns: string[];
}

export function tokenizeText(raw: string, opts: { forQuery?: boolean } = {}): TokenizeResult {
  const norm = raw.normalize("NFKC");
  const terms = new Set<string>();
  const identifiers = new Set<string>();
  const cjkRuns: string[] = [];

  for (const match of norm.matchAll(IDENTIFIER_PATTERN)) {
    const idRaw = match[0];
    const encoded = encodeIdentifierToken(idRaw);
    if (encoded) {
      identifiers.add(encoded);
      terms.add(encoded);
    }
    for (const sub of splitCamelAndSnake(idRaw)) {
      if (sub.length >= 2) terms.add(sub);
    }
  }

  for (const match of norm.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) {
    const word = match[0];
    for (const sub of splitCamelAndSnake(word)) {
      if (sub.length >= 2) terms.add(sub);
    }
  }
  for (const match of norm.matchAll(/\b\d{3,}\b/g)) {
    terms.add(match[0]);
  }

  // 中文词+数字复合实体（如 模块1、星云3号、阶段2、版本10）保留为高区分度词项
  for (const match of norm.matchAll(/([\u4e00-\u9fff]{1,4})(\d{1,4})([号版期层级代])?/g)) {
    const prefix = match[1]!;
    const digits = match[2]!;
    const suffix = match[3] || "";
    const base = `${prefix}${digits}`;
    identifiers.add(base);
    terms.add(base);
    if (prefix.length > 2) {
      const shortBase = `${prefix.slice(-2)}${digits}`;
      identifiers.add(shortBase);
      terms.add(shortBase);
    }
    if (suffix) {
      const full = `${base}${suffix}`;
      identifiers.add(full);
      terms.add(full);
    }
  }

  for (const match of norm.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    cjkRuns.push(run);
    if (run.length === 1) continue;
    if (run.length >= 2 && run.length <= 4) {
      terms.add(run);
    }
    for (let i = 0; i < run.length - 1; i++) {
      terms.add(run.slice(i, i + 2));
    }
  }

  const allTerms = [...terms];
  const effective: string[] = [];
  for (const t of allTerms) {
    if (STOP_WORDS.has(t)) continue;
    if (t.length === 1) continue;
    effective.push(t);
  }

  let finalEffective = effective;
  if (opts.forQuery && effective.length > MAX_QUERY_TERMS) {
    const scored = effective.map((t) => {
      let prio = 1;
      if (identifiers.has(t)) prio = 4;
      else if (/^[a-z0-9_]+$/.test(t) && t.length >= 3) prio = 3;
      else if (/^[\u4e00-\u9fff]{3,4}$/.test(t)) prio = 2.5;
      return { t, prio };
    });
    scored.sort((a, b) => b.prio - a.prio);
    finalEffective = scored.slice(0, MAX_QUERY_TERMS).map((s) => s.t);
  }

  return {
    terms: allTerms,
    identifiers: [...identifiers],
    effectiveTerms: finalEffective,
    cjkRuns,
  };
}

export function buildFtsTermsString(raw: string): string {
  const { terms } = tokenizeText(raw, { forQuery: false });
  return terms.join(" ");
}

export function buildSafeFtsMatchQuery(terms: string[]): string | null {
  const safe = terms
    .map((t) => t.replace(/["*\0]/g, "").trim())
    .filter((t) => t.length >= 2)
    .slice(0, MAX_QUERY_TERMS);
  if (safe.length === 0) return null;
  return safe.map((t) => `"${t}"`).join(" OR ");
}

export function extractSecondHopEntities(
  texts: string[],
  excludeTerms: Set<string>,
  maxEntities = 3,
): string[] {
  const candidates = new Map<string, number>();

  const addCandidate = (raw: string, weight: number) => {
    const cleaned = raw.trim().replace(/[「」『』《》"'`()（）[\]【】]/g, "");
    if (cleaned.length < 2 || cleaned.length > 24) return;
    if (STOP_WORDS.has(cleaned.toLowerCase())) return;
    if (excludeTerms.has(cleaned.toLowerCase())) return;
    candidates.set(cleaned, (candidates.get(cleaned) ?? 0) + weight);
  };

  for (let idx = 0; idx < texts.length; idx++) {
    const text = texts[idx]!;
    // 首跳排位越靠前的证据权重越高，避免第 5/6 条弱相关证据挤掉第 1 条核心实体
    const rankFactor = 1 / (1 + idx * 0.45);
    for (const m of text.matchAll(/(?:叫做?|命名为|代号为?|称作|称为)\s*[「『"'`]?([\u4e00-\u9fffA-Za-z0-9_-]{2,12})[」』"'`]?/g)) {
      if (m[1]) addCandidate(m[1], 10 * rankFactor);
    }
    for (const m of text.matchAll(/[「『《]([\u4e00-\u9fffA-Za-z0-9_-]{2,16})[」』》]/g)) {
      if (m[1]) addCandidate(m[1], 7 * rankFactor);
    }
    for (const m of text.matchAll(IDENTIFIER_PATTERN)) {
      addCandidate(m[0], 8 * rankFactor);
    }
  }

  return [...candidates.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxEntities)
    .map(([term]) => term);
}

export interface TemporalFilter {
  afterTs?: number;
  beforeTs?: number;
  isAsOfQuery: boolean;
}

export function parseTemporalFilter(
  raw: string,
  nowMs = Date.now(),
  tzOffsetMinutes?: number,
): TemporalFilter {
  const text = raw.normalize("NFKC");
  const now = new Date(nowMs);
  const offsetMin = tzOffsetMinutes ?? now.getTimezoneOffset();
  const localToUtc = (y: number, m0: number, d: number, endOfDay = false): number => {
    const baseUtc = endOfDay
      ? Date.UTC(y, m0, d, 23, 59, 59, 999)
      : Date.UTC(y, m0, d, 0, 0, 0, 0);
    return baseUtc + offsetMin * 60_000;
  };
  const localNow = new Date(nowMs - offsetMin * 60_000);
  const curYear = localNow.getUTCFullYear();
  const curMonth = localNow.getUTCMonth();

  const curDay = localNow.getUTCDate();
  const isValidCalendarDate = (y: number, m: number, d: number): boolean => {
    if (m < 0 || m > 11 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d;
  };

  const asOfFull = text.match(/(?:截至|截止到?|到)\s*(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})[日号]?/);
  if (asOfFull) {
    const y = Number(asOfFull[1]);
    const m = Number(asOfFull[2]) - 1;
    const d = Number(asOfFull[3]);
    if (isValidCalendarDate(y, m, d)) {
      return { beforeTs: localToUtc(y, m, d, true), isAsOfQuery: true };
    }
  }
  const asOfMd = text.match(/(?:截至|截止到?|到)\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (asOfMd) {
    const m = Number(asOfMd[1]) - 1;
    const d = Number(asOfMd[2]);
    const y = m > curMonth || (m === curMonth && d > curDay) ? curYear - 1 : curYear;
    if (isValidCalendarDate(y, m, d)) {
      return { beforeTs: localToUtc(y, m, d, true), isAsOfQuery: true };
    }
  }
  const asOfBefore = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:之前|以前|为止)/);
  if (asOfBefore) {
    const m = Number(asOfBefore[1]) - 1;
    const d = Number(asOfBefore[2]);
    const y = m > curMonth || (m === curMonth && d > curDay) ? curYear - 1 : curYear;
    if (isValidCalendarDate(y, m, d)) {
      return { beforeTs: localToUtc(y, m, d, true), isAsOfQuery: true };
    }
  }

  if (/上个?月/.test(text)) {
    const prevYear = curMonth === 0 ? curYear - 1 : curYear;
    const prevMonth = curMonth === 0 ? 11 : curMonth - 1;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth + 1, 0)).getUTCDate();
    return {
      afterTs: localToUtc(prevYear, prevMonth, 1, false),
      beforeTs: localToUtc(prevYear, prevMonth, lastDay, true),
      isAsOfQuery: false,
    };
  }

  if (/去年/.test(text)) {
    return {
      afterTs: localToUtc(curYear - 1, 0, 1, false),
      beforeTs: localToUtc(curYear - 1, 11, 31, true),
      isAsOfQuery: false,
    };
  }

  return { isAsOfQuery: false };
}

export function classifyMemoryIntent(raw: string): MemoryIntent {
  const text = sanitizeQueryText(raw);
  if (!text) return "unrelated-oneshot";

  if (
    /^(?:你记住了我什么|你都记住了什么|查看记忆|列出.*记忆|把那条.*删|忘掉.*那条|删除.*记忆)/.test(
      text,
    )
  ) {
    return "memory-management";
  }

  if (
    /^(?:你好|您好|hi|hello|hey|在吗|谢谢|好的|ok|okay|收到|明白了)[！!。.?？\s]*$/i.test(text)
  ) {
    return "unrelated-oneshot";
  }

  if (
    /^(?:把这段|把下面|将这段|将下面).{0,20}(?:转成|翻译成|改成|格式化为)\s*(?:json|yaml|xml|csv|英文|中文|markdown)/i.test(
      text,
    )
  ) {
    return "unrelated-oneshot";
  }

  if (
    /(?:接着上次|继续上次|上次到哪|上次停在哪|上次那个.*继续|继续排|接着排)/.test(text) ||
    /^(?:继续|接着做|接着来)[吧呀呢。！!\s]*$/.test(text)
  ) {
    if (text.length <= 8) return "ambiguous-short";
    return "continuation";
  }

  if (
    text.length <= 10 &&
    /^(?:那个呢|上次那个|之前那个|那个问题|后来呢|结果呢)[？?\s]*$/.test(text)
  ) {
    return "ambiguous-short";
  }

  if (
    /(?:之前|以前|当时|那次|上次|上回|曾经|记得|原话|我有答应|我说过|怎么定|拍板|没拍板|为什么.*定|截至|截止|你当时建议)/.test(
      text,
    )
  ) {
    return "explicit-recall";
  }

  const { effectiveTerms, identifiers } = tokenizeText(text, { forQuery: true });
  if (identifiers.length === 0 && effectiveTerms.length <= 2 && text.length <= 20) {
    return "daily-preference";
  }

  return "project-question";
}

export interface ExplicitCommandMatch {
  action: "remember" | "update" | "forget";
  body: string;
  slot: string | null;
  kind: MemorySavedKind;
  scopeHint: "personal" | "project";
  directSaveEligible: boolean;
  remainderTaskText?: string;
}

export function isOneTimeOverride(raw: string): boolean {
  return /(?:仅这次|只这一次|这次先|这次用|本次先|本次用|今天先|今天用|临时用|先别按)/.test(raw);
}

export function detectExplicitMemoryCommand(raw: string): ExplicitCommandMatch | null {
  const text = raw.trim();
  if (!text || text.includes("```") || isOneTimeOverride(text)) return null;
  if (/[？?]$/.test(text) || /^(?:如果|假如|假设|有人说|他说|她说)/.test(text)) {
    return null;
  }

  const forgetMatch = text.match(/^(?:忘掉|忘记|删除记忆|别再记(?:住)?)\s*[：:，,]?\s*(.+)$/);
  if (forgetMatch?.[1]) {
    return {
      action: "forget",
      body: forgetMatch[1].trim(),
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  // 避免裸「改成」在日常改代码指令（如「改成单引号」「改成 pnpm 试试」）里误存长期偏好：
  // 仅当包含长期语义词（以后/默认/偏好/长期）时才允许 ^改成 触发 update。
  const updateMatch =
    text.match(/^(?:从现在起|以后改用|我现在改用|更新偏好)\s*[：:，,]?\s*(.+)$/) ??
    (/(?:以后|默认|偏好|长期)/.test(text)
      ? text.match(/^改成\s*[：:，,]?\s*(.+)$/)
      : null);
  if (updateMatch?.[1]) {
    const content = updateMatch[1].trim();
    const scopeHint = /(?:本项目|当前项目|仅限|这个项目|项目\s*[A-Za-z0-9\u4e00-\u9fff]+)/.test(content)
      ? "project"
      : "personal";
    const slot = inferSlotFromText(content);
    return {
      action: "update",
      body: content,
      slot,
      kind: slot?.startsWith("build.") ? "convention" : "preference",
      scopeHint,
      directSaveEligible: Boolean(slot) && content.length <= 120,
    };
  }

  const rememberMatch = text.match(
    /^(?:请?记住|帮我记住|记一下|以后(?:给我|回答|回复|写|做)?)\s*[：:，,]?\s*(.+)$/,
  );
  if (rememberMatch?.[1]) {
    let body = rememberMatch[1].trim();
    let remainderTaskText: string | undefined;
    const mixed = body.match(/^(.+?)[，,。;；]\s*(?:顺便|另外|然后)\s*(.+)$/);
    if (mixed?.[1] && mixed?.[2]) {
      body = mixed[1].trim();
      remainderTaskText = mixed[2].trim();
    }
    const scopeHint = /(?:本项目|当前项目|仅限|这个项目)/.test(body) ? "project" : "personal";
    const slot = inferSlotFromText(body);
    const directSaveEligible =
      Boolean(slot) &&
      body.length >= 4 &&
      body.length <= 120 &&
      !/(?:不要记住|别记住|不是说)/.test(text);
    return {
      action: "remember",
      body,
      slot,
      kind: slot?.startsWith("build.") ? "convention" : "preference",
      scopeHint,
      directSaveEligible,
      remainderTaskText,
    };
  }

  return null;
}

export function inferSlotFromText(text: string): string | null {
  const lower = text.toLowerCase();
  if (/(?:先给结论|先说结论|结论优先|先列步骤|回复结构|方案.*结论)/.test(text)) {
    return "reply.structure";
  }
  if (/(?:用中文|用英文|使用中文|使用英文|english|简体中文|繁体中文)/.test(lower)) {
    return "reply.language";
  }
  if (/(?:简洁|简短|详细|不要废话|少说废话|语气|风格)/.test(text)) {
    return "reply.style";
  }
  if (/\b(?:pnpm|yarn|npm|bun)\b/.test(lower)) {
    return "build.package_manager";
  }
  if (/(?:缩进|单引号|双引号|分号|typescript|代码风格)/.test(lower)) {
    return "code.style";
  }
  return null;
}

export function extractRuleBasedCandidates(
  text: string,
): Array<{ kind: MemorySavedKind; slot: string | null; value: string; quote: string }> {
  const results: Array<{ kind: MemorySavedKind; slot: string | null; value: string; quote: string }> = [];
  if (!text || text.includes("```") || isOneTimeOverride(text)) return results;
  if (/[？?]$/.test(text.trim())) return results;

  const cmd = detectExplicitMemoryCommand(text);
  if (cmd && (cmd.action === "remember" || cmd.action === "update")) {
    results.push({
      kind: cmd.kind,
      slot: cmd.slot,
      value: cmd.body,
      quote: text.trim().slice(0, 200),
    });
    return results;
  }

  const decisionMatch = text.match(
    /(?:最后就按|最终决定|现在定了|拍板按|统一采用|最终采用)[^。！!\n]{3,80}/,
  );
  if (decisionMatch?.[0]) {
    results.push({
      kind: "decision",
      slot: null,
      value: decisionMatch[0].trim(),
      quote: decisionMatch[0].trim(),
    });
  }

  return results;
}
