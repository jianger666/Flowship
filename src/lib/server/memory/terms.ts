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
  action:
    | "remember"
    | "update"
    | "forget"
    | "list"
    | "retract_recent"
    | "clear_all"
    | "exclude_current"
    | "exclude_next"
    | "no_memory_this_turn";
  body: string;
  slot: string | null;
  kind: MemorySavedKind;
  scopeHint: "personal" | "project";
  directSaveEligible: boolean;
  remainderTaskText?: string;
}

export interface V2StrongLearningSignal {
  tier: "strong";
  kind: MemorySavedKind;
  slot: string | null;
  body: string;
  scopeHint: "personal" | "project";
  quote: string;
}

export interface V2WeakLearningSignal {
  tier: "weak";
  kind: MemorySavedKind;
  slot: string;
  valueKey: string;
  body: string;
  scopeHint: "personal" | "project";
  quote: string;
}

export type V2LearningSignal = V2StrongLearningSignal | V2WeakLearningSignal;

export function isOneTimeOverride(raw: string): boolean {
  return /(?:仅这次|只这一次|这次先|这次用|本次先|本次用|今天先|今天用|临时用|临时按|先别按|暂时先|暂时用|这轮先|先试试|试试看)/.test(
    raw,
  );
}

function isNonControlQuestionOrCopywriting(text: string): boolean {
  // 问句（如「忘记密码怎么办」「如何忘记...」）绝不当作记忆控制指令
  if (/[？?]$/.test(text)) return true;
  if (/^(?:怎么|如何|为什么|为何|请问|帮我写|写一句|写一段|翻译|解释)/.test(text)) {
    return true;
  }
  return false;
}

export function detectExplicitMemoryCommand(raw: string): ExplicitCommandMatch | null {
  const text = raw.trim();
  if (!text || text.includes("```")) return null;

  // 1. 行内排除与单轮不用记忆（即使包含「这次」也优先识别）
  if (
    /^(?:这段|这句话|这句|这条|上面这段|刚才这段|刚才那句|上条)?(?:别记|不要记|别记住|不要记住)[。！!\s]*$/.test(
      text,
    ) ||
    /(?:[，,。；;]\s*|\s+)(?:这段别记|这句话别记|这条别记|这段不要记)[。！!\s]*$/.test(text)
  ) {
    return {
      action: "exclude_current",
      body: text,
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  if (
    /^(?:下条消息|下一条消息|下一条|下条|接下来这条)(?:不要记|别记|别记住|不要记住)[。！!\s]*$/.test(
      text,
    )
  ) {
    return {
      action: "exclude_next",
      body: text,
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  if (
    /^(?:这次|本轮|这一轮)(?:别|不要)(?:参考|使用|用)(?:以前的对话|历史对话|历史记忆|过往对话|记忆)/.test(
      text,
    )
  ) {
    return {
      action: "no_memory_this_turn",
      body: text,
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  // 2. 查看记忆列表（「你记得我什么？」允许问号）
  if (
    /^(?:你记住了我什么|你都记住了什么|你记得我什么|你现在记得我什么|你对我记住了什么|查看我的记忆|列出我的记忆|你记了我什么)[？?！!。.\s]*$/.test(
      text,
    )
  ) {
    return {
      action: "list",
      body: text,
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  // 3. 撤销最近误用/误学记忆（「这不是我的偏好，是客户的要求」「刚才那条别再用了」）
  if (
    /^(?:这不是我的偏好|那不是我的偏好|这不是我的习惯|刚才那条别再用了|刚刚那条别再用了|刚才引用的那条别再用了|那条别再用了|别再用刚才那条)/.test(
      text,
    )
  ) {
    return {
      action: "retract_recent",
      body: text,
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  // 4. 清空全部记忆（仍需二次确认）
  if (
    /^(?:请|帮我)?(?:清空|清除|删除)(?:所有|全部)(?:全局)?记忆[。！!\s]*$/.test(text)
  ) {
    return {
      action: "clear_all",
      body: text,
      slot: null,
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  if (isOneTimeOverride(text) || isNonControlQuestionOrCopywriting(text)) return null;
  if (/^(?:如果|假如|假设|有人说|他说|她说|客户说|同事说)/.test(text)) {
    return null;
  }

  // 5. 忘掉单条记忆（排除「忘记密码怎么办」等非记忆语义）
  const forgetMatch = text.match(
    /^(?:请|帮我)?(?:忘掉|忘记|删除记忆|别再记(?:住)?)\s*[：:，,]?\s*(.+)$/,
  );
  if (forgetMatch?.[1]) {
    const rawTarget = forgetMatch[1].trim().replace(/[。！!]+$/, "");
    if (
      !rawTarget ||
      /^(?:密码|账号|登录|带钥匙|关灯|吃药|回消息|怎么|如何|为什么)/.test(rawTarget) ||
      /(?:怎么办|怎么找回|如何找回|咋办)$/.test(rawTarget)
    ) {
      return null;
    }
    return {
      action: "forget",
      body: rawTarget,
      slot: inferSlotFromText(rawTarget),
      kind: "preference",
      scopeHint: "personal",
      directSaveEligible: false,
    };
  }

  // 6. 更新既有偏好/称呼/工具习惯
  const renameMatch = text.match(
    /^(?:把我的称呼改成|把称呼改成|以后叫我|叫我)\s*[：:，,]?\s*([\u4e00-\u9fffA-Za-z0-9_.-]{1,24})[。！!\s]*$/,
  );
  if (renameMatch?.[1]) {
    const name = renameMatch[1].trim();
    return {
      action: "update",
      body: `称呼我为${name}`,
      slot: "user.name",
      kind: "fact",
      scopeHint: "personal",
      directSaveEligible: true,
    };
  }

  // 避免裸「改成」在日常改代码指令（如「改成单引号」「改成 pnpm 试试」）里误存长期偏好：
  // 仅当包含长期语义词（以后/默认/偏好/长期）时才允许 ^改成 触发 update。
  const updateMatch =
    text.match(/^(?:从现在起|以后改用|我现在改用|我现在统一用|更新偏好)\s*[：:，,]?\s*(.+)$/) ??
    (/(?:以后|默认|偏好|长期)/.test(text)
      ? text.match(/^改成\s*[：:，,]?\s*(.+)$/)
      : null);
  if (updateMatch?.[1]) {
    const rawContent = updateMatch[1].trim().replace(/[。！!]+$/, "").replace(/了$/, "").trim();
    const scopeHint = /(?:本项目|当前项目|仅限|这个项目|这个仓库|项目\s*[A-Za-z0-9\u4e00-\u9fff]+)/.test(
      rawContent,
    )
      ? "project"
      : "personal";
    const slot = inferSlotFromText(rawContent);
    const content =
      slot === "build.package_manager" && /^(?:pnpm|yarn|npm|bun)$/i.test(rawContent)
        ? `改用 ${rawContent}`
        : rawContent;
    return {
      action: "update",
      body: content,
      slot,
      kind: slot?.startsWith("build.") ? "convention" : "preference",
      scopeHint,
      directSaveEligible: content.length >= 2 && content.length <= 160,
    };
  }

  // 7. 明确记住（V2：所有明确指令直接生效，不再走 pending 队列）
  const rememberMatch = text.match(
    /^(?:请?记住|帮我记住|记一下|以后(?:给我|回答|回复|写|做|都)?)\s*[：:，,]?\s*(.+)$/,
  );
  if (rememberMatch?.[1]) {
    let body = rememberMatch[1].trim();
    let remainderTaskText: string | undefined;
    const mixed = body.match(/^(.+?)[，,。;；]\s*(?:顺便|另外|然后)\s*(.+)$/);
    if (mixed?.[1] && mixed?.[2]) {
      body = mixed[1].trim();
      remainderTaskText = mixed[2].trim();
    }
    body = body.replace(/[。！!]+$/, "").trim();
    const scopeHint = /(?:本项目|当前项目|仅限|这个项目|这个仓库)/.test(body)
      ? "project"
      : "personal";
    const slot = inferSlotFromText(body);
    const kind: MemorySavedKind =
      slot === "user.name" || slot === "user.background"
        ? "fact"
        : slot?.startsWith("build.")
          ? "convention"
          : "preference";
    const directSaveEligible =
      body.length >= 2 &&
      body.length <= 160 &&
      !/(?:不要记住|别记住|不是说)/.test(text);
    return {
      action: "remember",
      body,
      slot,
      kind,
      scopeHint,
      directSaveEligible,
      remainderTaskText,
    };
  }

  return null;
}

export function inferSlotFromText(text: string): string | null {
  const lower = text.toLowerCase();
  if (/(?:我叫|叫我|称呼)/.test(text)) {
    return "user.name";
  }
  if (
    /(?:先给结论|先说结论|先看结论|结论优先|先列步骤|直接给步骤|先给步骤|先看风险|先说风险|回复顺序|回答顺序|回复结构|方案.*结论)/.test(
      text,
    )
  ) {
    return "reply.structure";
  }
  if (/(?:用中文|用英文|使用中文|使用英文|english|简体中文|繁体中文|全英文|英文回复|中文回复)/.test(lower)) {
    return "reply.language";
  }
  if (/(?:简洁|简短|详细|不要废话|少说废话|语气|风格|精简|直奔主题)/.test(text)) {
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

function normalizeSubjectKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
}

/** 句子级过滤：跳过代码、问句、假设/提议、第三方引语、一次性临时覆盖 */
function shouldSkipSentenceForLearning(sentence: string): boolean {
  const s = sentence.trim();
  if (s.length < 4 || s.length > 220) return true;
  if (s.includes("```") || /^[`>]|^https?:\/\//.test(s)) return true;
  if (/[？?]$/.test(s)) return true;
  if (isOneTimeOverride(s)) return true;
  // 问句/提议/假设
  if (
    /(?:^|\s)(?:如果|假如|假设|要是|万一|要不要|是不是|能不能|可不可以|怎么|如何|为什么|请问|是否)/.test(
      s,
    ) ||
    /(?:好像定了|似乎定了|好像是|大概是|建议用|建议采用|可以考虑|也许用|或许用|不妨试试|先试试|试试看|不确定|待定|还没定|再看看)/.test(
      s,
    )
  ) {
    return true;
  }
  // 第三方观点/引语（绝不把客户、同事、助手的偏好误认为用户本人）
  if (
    /(?:客户说|客户要求|客户希望|客户习惯|客户偏好|同事说|老板说|产品说|甲方说|乙方说|对方说|别人说|朋友说|有人说|他说|她说|他们说|助手建议|AI建议|模型建议|听说|据说|文档里说|文章里说)/.test(
      s,
    )
  ) {
    return true;
  }
  // 明确不记
  if (/(?:别记|不要记|别记住|不要记住)/.test(s)) return true;
  return false;
}

/**
 * V2 本地自动学习抽取器（无模型调用、零打扰、句子级过滤）：
 * - 强信号：明确长期自我偏好、带日期的个人背景事实、项目已拍板决定、项目模块别名/约定 -> 直接生效 active
 * - 弱信号：口语化零星风格提示（如「回答再短些」「详细一点」）-> 记入 weak_signal，30 天内 2 个独立对话重复后才自动生效
 */
export function extractV2LearningSignals(
  rawText: string,
  opts: { hasProjectScope?: boolean; nowMs?: number } = {},
): V2LearningSignal[] {
  if (!rawText || rawText.includes("```")) return [];
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  // 显式记忆控制指令由 handleExplicitCommand 单独处理，不重复走静默抽取
  if (detectExplicitMemoryCommand(trimmed)) return [];

  const signals: V2LearningSignal[] = [];
  const seenKeys = new Set<string>();
  const nowDate = new Date(opts.nowMs ?? Date.now());
  const dateTag = `${nowDate.getFullYear()}年${nowDate.getMonth() + 1}月`;

  const sentences = trimmed
    .split(/[\n。！!；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (shouldSkipSentenceForLearning(sentence)) continue;

    // 1. 项目模块内部别名/代号（如「导出模块内部叫海盐」）
    const aliasMatch = sentence.match(
      /([\u4e00-\u9fffA-Za-z0-9_-]{2,12})(?:内部叫|叫作|叫做|代号为?|命名为|称为)\s*[「『"'`]?([\u4e00-\u9fffA-Za-z0-9_-]{2,12})[」』"'`]?/,
    );
    if (aliasMatch?.[1] && aliasMatch?.[2]) {
      const subject = aliasMatch[1].trim();
      const alias = aliasMatch[2].trim();
      const slot = `project.alias:${normalizeSubjectKey(subject)}`;
      if (!seenKeys.has(slot)) {
        seenKeys.add(slot);
        signals.push({
          tier: "strong",
          kind: "fact",
          slot,
          body: `${subject}内部叫${alias}`,
          scopeHint: opts.hasProjectScope ? "project" : "personal",
          quote: sentence.slice(0, 160),
        });
      }
      continue;
    }

    // 2. 项目/仓库工具约定（如「这个仓库统一用 pnpm」「咱们项目都用 yarn」）
    const repoToolMatch = sentence.match(
      /(?:这个仓库|这个项目|本项目|当前项目|咱们项目|仓库里).{0,10}(?:统一用|都用|统一采用|使用|改用)\s*(pnpm|yarn|npm|bun|TypeScript|vitest|pytest|poetry|uv)\b/i,
    );
    if (repoToolMatch?.[1]) {
      const tool = repoToolMatch[1];
      const lowerTool = tool.toLowerCase();
      const slot = ["pnpm", "yarn", "npm", "bun"].includes(lowerTool)
        ? "build.package_manager"
        : `project.tool:${lowerTool}`;
      if (!seenKeys.has(slot)) {
        seenKeys.add(slot);
        signals.push({
          tier: "strong",
          kind: "convention",
          slot,
          body: `本项目统一使用 ${tool}`,
          scopeHint: opts.hasProjectScope ? "project" : "personal",
          quote: sentence.slice(0, 160),
        });
      }
      continue;
    }

    // 3. 项目已拍板决定（如「海盐最终采用分片续传」「最后就按分片续传做，校验先放一放」）
    const decisionMatch = sentence.match(
      /^([\u4e00-\u9fffA-Za-z0-9_-]{1,16})?\s*(?:最后就按|最终决定|最终采用|最终方案是|现在定了|拍板按|拍板用|统一采用|确定采用|定下来用|已经定了)(.{3,90})$/,
    );
    if (decisionMatch?.[2]) {
      const subjectRaw = decisionMatch[1]?.trim() || "";
      const subjKey =
        subjectRaw && !/^(?:我们|咱们|这里|这个|目前|现在|那)$/.test(subjectRaw)
          ? normalizeSubjectKey(subjectRaw)
          : "";
      const slot = subjKey ? `project.decision:${subjKey}` : null;
      const key = slot || `decision:${sentence.slice(0, 40)}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        signals.push({
          tier: "strong",
          kind: "decision",
          slot,
          body: sentence.slice(0, 140),
          scopeHint: opts.hasProjectScope ? "project" : "personal",
          quote: sentence.slice(0, 160),
        });
      }
      continue;
    }

    // 4. 明确自我陈述的长期偏好（必须包含本人锚点或长期习惯词）
    const hasSelfLongTermAnchor =
      /(?:我平时|我一般|我习惯|我看.{0,6}习惯|我更喜欢|我比较喜欢|我偏好|我倾向于?|我一直习惯|我默认|对我来说.*习惯|以后都|默认都)/.test(
        sentence,
      );
    if (hasSelfLongTermAnchor) {
      const isProjectScoped = /(?:这个项目|本项目|这个仓库|当前项目)/.test(sentence);
      const scopeHint = isProjectScoped && opts.hasProjectScope ? "project" : "personal";
      const clauses = sentence.split(/[，,]+/).map((c) => c.trim()).filter((c) => c.length >= 4);
      const clauseSlots = clauses.map((c) => ({ clause: c, slot: inferSlotFromText(c) }));
      const distinctSlots = new Set(clauseSlots.map((cs) => cs.slot).filter(Boolean));
      if (clauses.length > 1 && distinctSlots.size >= 2) {
        for (const { clause, slot } of clauseSlots) {
          if (!slot) continue;
          const key = `strong:${slot}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            signals.push({
              tier: "strong",
              kind: slot.startsWith("build.") ? "convention" : "preference",
              slot,
              body: clause.slice(0, 140),
              scopeHint,
              quote: sentence.slice(0, 160),
            });
          }
        }
      } else {
        // 混合「长期习惯 + 本轮任务请求」句子（如「我一般先看风险，顺便帮我审这个 PR」）仅保留习惯分句，剥离尾部任务指令
        const TASK_CLAUSE_CUE =
          /^(?:顺便|另外|然后|帮我|请帮|帮忙|麻烦|看下|看看|审一下|审这个|写个|写一下|给我|解释一下|分析一下|改一下|查一下|找一下|处理一下|做一下)/;
        const keptClauses: string[] = [];
        for (let i = 0; i < clauses.length; i++) {
          const c = clauses[i]!;
          if (
            i > 0 &&
            (TASK_CLAUSE_CUE.test(c) ||
              (/(?:帮我|请帮|审这个|审一下|写个|看下这个|看看这个)/.test(c) &&
                !inferSlotFromText(c)))
          ) {
            break;
          }
          keptClauses.push(c);
        }
        const cleanedBody = (keptClauses.length > 0 ? keptClauses.join("，") : sentence).slice(0, 140);
        const slot = inferSlotFromText(cleanedBody);
        const key = slot ? `strong:${slot}` : `strong:${cleanedBody.slice(0, 40)}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          signals.push({
            tier: "strong",
            kind: slot?.startsWith("build.") ? "convention" : "preference",
            slot,
            body: cleanedBody,
            scopeHint,
            quote: sentence.slice(0, 160),
          });
        }
      }
      continue;
    }

    // 5. 自我介绍与带日期的个人职业/背景事实（如「我叫阿江」「我做前端已经八年了」）
    const nameMatch = sentence.match(/^我叫([\u4e00-\u9fffA-Za-z0-9_.-]{1,16})$/);
    if (nameMatch?.[1]) {
      if (!seenKeys.has("user.name")) {
        seenKeys.add("user.name");
        signals.push({
          tier: "strong",
          kind: "fact",
          slot: "user.name",
          body: `称呼我为${nameMatch[1]}`,
          scopeHint: "personal",
          quote: sentence,
        });
      }
      continue;
    }

    const tenureMatch = sentence.match(
      /^我(?:做|从事|写|干)([\u4e00-\u9fffA-Za-z0-9+/]{2,16})(?:已经|有|快)?([一二三四五六七八九十两\d]{1,3})年(?:多|了)?$/,
    );
    if (tenureMatch?.[1] && tenureMatch?.[2]) {
      const slot = "user.background";
      if (!seenKeys.has(slot)) {
        seenKeys.add(slot);
        signals.push({
          tier: "strong",
          kind: "fact",
          slot,
          body: `${sentence}（${dateTag}提到）`,
          scopeHint: "personal",
          quote: sentence,
        });
      }
      continue;
    }

    // 6. 弱信号：口语化零星风格反馈（单次不生效，30 天内 2 个独立对话重复后才自动生效）
    if (/(?:回答再短些|再短一点|简短一点|简洁一点|说短点|精简一点|太长了.*短)/.test(sentence)) {
      const key = "weak:reply.style:concise";
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        signals.push({
          tier: "weak",
          kind: "preference",
          slot: "reply.style",
          valueKey: "concise",
          body: "回答尽量简洁简短",
          scopeHint: "personal",
          quote: sentence.slice(0, 120),
        });
      }
      continue;
    }

    if (/(?:回答再详细些|再详细一点|详细一点|写详细些|多给点细节)/.test(sentence)) {
      const key = "weak:reply.style:detailed";
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        signals.push({
          tier: "weak",
          kind: "preference",
          slot: "reply.style",
          valueKey: "detailed",
          body: "回答尽量详细展开",
          scopeHint: "personal",
          quote: sentence.slice(0, 120),
        });
      }
      continue;
    }

    if (/^(?:先给结论|先说结论|给个结论先|先看结论)[。！!\s]*$/.test(sentence)) {
      const key = "weak:reply.structure:conclusion_first";
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        signals.push({
          tier: "weak",
          kind: "preference",
          slot: "reply.structure",
          valueKey: "conclusion_first",
          body: "回答先给结论，再展开细节",
          scopeHint: "personal",
          quote: sentence.slice(0, 120),
        });
      }
      continue;
    }
  }

  return signals;
}

export function extractRuleBasedCandidates(
  text: string,
): Array<{ kind: MemorySavedKind; slot: string | null; value: string; quote: string }> {
  const signals = extractV2LearningSignals(text, { hasProjectScope: true });
  return signals
    .filter((s): s is V2StrongLearningSignal => s.tier === "strong")
    .map((s) => ({
      kind: s.kind,
      slot: s.slot,
      value: s.body,
      quote: s.quote,
    }));
}
