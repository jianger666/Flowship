/**
 * 任务全文检索（纯逻辑）
 *
 * 扫 listTasks 摘要：标题命中优先；未命中标题再流式扫 events.jsonl
 * 里 user_reply / assistant_message 的 text，取首个命中片段做摘要。
 * 个人规模任务量（几十~几百）直接读文件即可，不引搜索引擎。
 */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

import { summarizePickBlocks } from "@/lib/pick-blocks";
import { listTasks } from "@/lib/server/task-fs";
import { getEventsLogPath } from "@/lib/server/task-fs-core";
import { findOccurrenceRanges } from "@/lib/text-search-highlight";
import type { TaskMode } from "@/lib/types";

/** 单条搜索结果（API / UI 共用） */
export interface TaskSearchResult {
  taskId: string;
  title: string;
  mode: TaskMode;
  /** 内容命中时的摘要（标题命中可无） */
  snippet?: string;
  /** 正文命中时携带的事件 ID，用于跳进任务后直接定位到该条消息（#02a） */
  eventId?: string;
  matchedIn: "title" | "content";
  /** 排序用时间戳（任务 updatedAt） */
  ts: number;
}

export interface ContentMatch {
  snippet: string;
  eventId?: string;
}

/** 可注入依赖（单测用 tmp 目录 / mock，生产走默认 listTasks + events 路径） */
export interface TaskSearchDeps {
  listSummaries: () => Promise<
    Array<{ id: string; title: string; mode?: TaskMode; updatedAt: number }>
  >;
  getEventsPath: (taskId: string) => string;
}

const DEFAULT_LIMIT = 30;
/** 命中词前后各保留的大致字数 */
const SNIPPET_RADIUS = 40;

/** 内容检索关心的事件 kind */
const CONTENT_KINDS = new Set(["user_reply", "assistant_message"]);

const defaultDeps = (): TaskSearchDeps => ({
  listSummaries: async () => {
    const tasks = await listTasks();
    return tasks.map((t) => ({
      id: t.id,
      title: t.title,
      mode: t.mode,
      updatedAt: t.updatedAt,
    }));
  },
  getEventsPath: getEventsLogPath,
});

/**
 * 大小写不敏感子串匹配；needle 空则永不命中（调用方应先 trim）。
 */
export const includesIgnoreCase = (haystack: string, needle: string): boolean => {
  if (!needle) return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
};

/**
 * 从正文截取命中摘要：命中词前后各 ~radius 字，超出加省略号。
 * 找不到命中（理论上不应发生）则截前 2*radius 字。
 */
export const buildSnippet = (
  text: string,
  query: string,
  radius = SNIPPET_RADIUS,
): string => {
  // 复用 findOccurrenceRanges：与前端高亮同口径，规避 Unicode 大小写折叠改变长度（如 İ）导致的下标偏移
  const first = findOccurrenceRanges(text, query)[0];
  if (!first) {
    const cut = text.slice(0, radius * 2);
    return cut.length < text.length ? `${cut}…` : cut;
  }
  const start = Math.max(0, first.start - radius);
  const end = Math.min(text.length, first.end + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
};

/**
 * 流式读 events.jsonl，遇到首个 user_reply / assistant_message 正文命中即停。
 * 支持 signal 中止（立即关闭 readline 并销毁文件流）；文件不存在 / 读失败 → null。
 */
export const findFirstContentMatch = async (
  eventsPath: string,
  query: string,
  signal?: AbortSignal,
): Promise<ContentMatch | null> => {
  if (signal?.aborted) return null;
  let stream: ReturnType<typeof createReadStream> | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  const onAbort = () => {
    rl?.close();
    stream?.destroy();
  };
  try {
    stream = createReadStream(eventsPath, { encoding: "utf-8" });
    rl = createInterface({ input: stream, crlfDelay: Infinity });
    signal?.addEventListener("abort", onAbort, { once: true });
    for await (const line of rl) {
      if (signal?.aborted) return null;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const ev = parsed as { id?: unknown; kind?: unknown; text?: unknown };
      if (typeof ev.kind !== "string" || !CONTENT_KINDS.has(ev.kind)) continue;
      if (typeof ev.text !== "string" || !ev.text) continue;
      // 用户消息按「用户看到的样子」检索：页面元素块（内置浏览器点选的结果，十几行给 AI 看的样板）先收成
      // `［页面元素：名称］` 标签。否则搜「网页 / 选择器」会命中每一条带元素的消息，
      // 搜用户自己写的话时摘要（命中词前 40 字）也会带出块的末尾样板——用户对那段样板没有感知
      const shown = ev.kind === "user_reply" ? summarizePickBlocks(ev.text) : ev.text;
      if (includesIgnoreCase(shown, query)) {
        return {
          snippet: buildSnippet(shown, query),
          eventId: typeof ev.id === "string" && ev.id ? ev.id : undefined,
        };
      }
    }
    return null;
  } catch {
    // ENOENT / abort 销毁等：无 events 文件、不可读或已中止 → 当无内容命中
    return null;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    rl?.close();
    stream?.destroy();
  }
};

/**
 * 全文检索入口。
 * q 空/全空白 → []；标题命中优先于内容命中，同组内按 updatedAt 倒序；上限 30。
 * 先按 updatedAt 降序排 summaries：第一遍只收标题命中，满 limit 直接返回不扫盘；
 * 未满再扫剩余任务的 events.jsonl，总命中凑满 limit 或收到 signal 中止即提前停止。
 */
export const searchTasks = async (
  q: string,
  deps: TaskSearchDeps = defaultDeps(),
  limit = DEFAULT_LIMIT,
  signal?: AbortSignal,
): Promise<TaskSearchResult[]> => {
  const query = q.trim();
  if (!query || limit <= 0 || signal?.aborted) return [];

  const summaries = await deps.listSummaries();
  if (signal?.aborted) return [];

  const sorted = [...summaries].sort((a, b) => b.updatedAt - a.updatedAt);
  const titleHits: TaskSearchResult[] = [];
  const contentCandidates: Array<{
    id: string;
    title: string;
    mode: TaskMode;
    ts: number;
  }> = [];

  for (const t of sorted) {
    if (signal?.aborted) return [];
    const title = t.title ?? "";
    const mode: TaskMode = t.mode === "chat" ? "chat" : "task";
    const ts = t.updatedAt;

    if (includesIgnoreCase(title, query)) {
      titleHits.push({
        taskId: t.id,
        title,
        mode,
        matchedIn: "title",
        ts,
      });
      if (titleHits.length >= limit) return titleHits;
    } else {
      contentCandidates.push({ id: t.id, title, mode, ts });
    }
  }

  const remaining = limit - titleHits.length;
  const contentHits: TaskSearchResult[] = [];

  for (const c of contentCandidates) {
    if (signal?.aborted) return [];
    if (contentHits.length >= remaining) break;
    const match = await findFirstContentMatch(
      deps.getEventsPath(c.id),
      query,
      signal,
    );
    if (signal?.aborted) return [];
    if (match != null) {
      contentHits.push({
        taskId: c.id,
        title: c.title,
        mode: c.mode,
        snippet: match.snippet,
        ...(match.eventId ? { eventId: match.eventId } : {}),
        matchedIn: "content",
        ts: c.ts,
      });
    }
  }

  return [...titleHits, ...contentHits].slice(0, limit);
};
