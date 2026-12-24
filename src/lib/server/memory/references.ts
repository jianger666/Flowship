/**
 * Flowship Global Memory System — Source Verification, Byte-Offset Re-read & Neighbor Context
 *
 * - 发送前 / 展开原文前按 [byteStart, byteEnd) 精确重读 events.jsonl
 * - 核验 taskId、eventId、role、HMAC sourceDigest、当前任务可读性与排除状态
 * - 邻居上下文严格限制在同一任务、同主题内，绝不跨过群消息、被遗忘事件或任务边界
 */

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { TaskEvent } from "@/lib/types";
import { EVENTS_FILE, readMetaV06, taskDir } from "../task-fs-core";
import { getTaskVisibility } from "../task-fs";
import type { MemoryDeliveryRef } from "./contracts";
import {
  isForeignOrMixedEvent,
  isMemoryExcludedEvent,
  isScheduledSystemEvent,
} from "./observe";
import { chunkSanitizedText, sanitizeMemoryText } from "./sanitize";
import { memoryStore, type EvidenceRow } from "./store";

export interface VerifiedEvidence {
  row: EvidenceRow;
  text: string;
  taskTitle: string;
  neighborTexts: Array<{ eventId: string; role: "user" | "assistant"; ts: number; text: string }>;
}

/** 从 events.jsonl 按精确字节半开区间读取单行并解析 */
export async function readEventAtByteRange(
  taskId: string,
  byteStart: number,
  byteEnd: number,
): Promise<TaskEvent | null> {
  if (byteStart < 0 || byteEnd <= byteStart || byteEnd - byteStart > 4 * 1024 * 1024) {
    return null;
  }
  const filePath = path.join(taskDir(taskId), EVENTS_FILE);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const len = byteEnd - byteStart;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buf, 0, len, byteStart);
    if (bytesRead !== len) return null;
    const line = buf.toString("utf-8").trim();
    if (!line) return null;
    const parsed = JSON.parse(line) as TaskEvent;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.kind !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** 校验单条候选证据的原文完整性、可见性与排除状态 */
export async function verifyEvidenceRow(
  row: EvidenceRow,
  opts: { includeNeighbors?: boolean; dataRoot?: string } = {},
): Promise<VerifiedEvidence | null> {
  // 1. 检查任务是否仍可见（未删除、未进入墓碑）
  const visibility = getTaskVisibility(row.taskId);
  if (visibility !== "readable") {
    return null;
  }
  const meta = await readMetaV06(row.taskId).catch(() => null);
  if (!meta || meta.memoryExcluded || meta.memoryTemporary || meta.feishuGroupChatId) {
    return null;
  }

  // 2. 检查事件级与任务级屏蔽及窗口排除状态/区间
  const [taskSup, evSup, tp] = await Promise.all([
    memoryStore.isSuppressed("task", row.taskId, { dataRoot: opts.dataRoot }),
    memoryStore.isSuppressed("event", `${row.taskId}:${row.eventId}`, { dataRoot: opts.dataRoot }),
    memoryStore.getTaskPolicy(row.taskId, { dataRoot: opts.dataRoot }),
  ]);
  if (taskSup.suppressed || evSup.suppressed || tp?.isExcluded || tp?.isTemporary) {
    return null;
  }
  if (tp?.excludedRanges?.some((r) => row.ts >= r.from && (r.to === null || row.ts <= r.to))) {
    return null;
  }

  // 3. 按字节偏移重读原行
  const ev = await readEventAtByteRange(row.taskId, row.byteStart, row.byteEnd);
  if (!ev || ev.id !== row.eventId) {
    // 偏移失效，后台标记该任务待重建
    memoryStore
      .invalidateTaskEvidence({ taskId: row.taskId, reason: "offset_mismatch" }, { dataRoot: opts.dataRoot })
      .catch(() => {});
    return null;
  }

  const expectedKind = row.role === "user" ? "user_reply" : "assistant_message";
  if (ev.kind !== expectedKind) {
    return null;
  }
  if (
    isForeignOrMixedEvent(ev) ||
    isMemoryExcludedEvent(ev) ||
    (ev.kind === "user_reply" && isScheduledSystemEvent(ev))
  ) {
    return null;
  }
  if (
    typeof ev.ts === "number" &&
    tp?.excludedRanges?.some((r) => ev.ts >= r.from && (r.to === null || ev.ts <= r.to))
  ) {
    return null;
  }

  // 4. 再次清洗脱敏并复核切片与 HMAC 指纹
  const rawText = typeof ev.text === "string" ? ev.text : "";
  const sanitized = sanitizeMemoryText(rawText, { stripForeign: true });
  if (!sanitized.ok) return null;

  const chunks = chunkSanitizedText(sanitized.text);
  const chunkText = chunks[row.part];
  if (!chunkText) return null;

  const digest = await memoryStore.computeDigest(
    "source",
    `${row.taskId}:${row.eventId}:${row.part}:${row.role}:${chunkText}`,
    { dataRoot: opts.dataRoot },
  );
  if (digest !== row.sourceDigest) {
    memoryStore
      .invalidateTaskEvidence({ taskId: row.taskId, reason: "digest_mismatch" }, { dataRoot: opts.dataRoot })
      .catch(() => {});
    return null;
  }

  // 5. 可选读取同窗口相邻 1~2 条干净上下文（绝不跨过群消息、屏蔽事件或边界）
  const neighborTexts: Array<{ eventId: string; role: "user" | "assistant"; ts: number; text: string }> = [];
  if (opts.includeNeighbors) {
    const neighbors = await readSafeNeighborEvents(row.taskId, row.eventId, row.byteStart, row.byteEnd, opts.dataRoot);
    neighborTexts.push(...neighbors);
  }

  return {
    row,
    text: chunkText,
    taskTitle: meta.title || "未命名对话",
    neighborTexts,
  };
}

/** 读取目标事件前后各 1 条安全邻居事件（用于回查确认/否决，严格过滤） */
async function readSafeNeighborEvents(
  taskId: string,
  targetEventId: string,
  byteStart: number,
  byteEnd: number,
  explicitDataRoot?: string,
): Promise<Array<{ eventId: string; role: "user" | "assistant"; ts: number; text: string }>> {
  const filePath = path.join(taskDir(taskId), EVENTS_FILE);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    const windowStart = Math.max(0, byteStart - 8192);
    const windowEnd = Math.min(stat.size, byteEnd + 8192);
    const len = windowEnd - windowStart;
    if (len <= 0) return [];

    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buf, 0, len, windowStart);
    const lines = buf.subarray(0, bytesRead).toString("utf-8").split("\n");
    const parsed: TaskEvent[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("{") || !t.endsWith("}")) continue;
      try {
        const obj = JSON.parse(t) as TaskEvent;
        if (obj?.id && obj?.kind) parsed.push(obj);
      } catch {
        // skip partial boundary lines
      }
    }
    const idx = parsed.findIndex((e) => e.id === targetEventId);
    if (idx < 0) return [];

    const out: Array<{ eventId: string; role: "user" | "assistant"; ts: number; text: string }> = [];
    const candidateIndices = [idx - 1, idx + 1].filter((i) => i >= 0 && i < parsed.length);
    for (const i of candidateIndices) {
      const ev = parsed[i]!;
      if (ev.kind !== "user_reply" && ev.kind !== "assistant_message") continue;
      // 绝不跨过群聊、飞书外部来源、排除事件或定时系统事件
      if (
        isForeignOrMixedEvent(ev) ||
        isMemoryExcludedEvent(ev) ||
        (ev.kind === "user_reply" && isScheduledSystemEvent(ev))
      ) {
        continue;
      }
      const sup = await memoryStore.isSuppressed("event", `${taskId}:${ev.id}`, {
        dataRoot: explicitDataRoot,
      });
      if (sup.suppressed) continue;
      const clean = sanitizeMemoryText(ev.text || "", { stripForeign: true, maxChars: 240 });
      if (!clean.ok) continue;
      out.push({
        eventId: ev.id,
        role: ev.kind === "user_reply" ? "user" : "assistant",
        ts: ev.ts,
        text: clean.text,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface ResolvedReferenceItem {
  refId: string;
  available: boolean;
  unavailableReason?: string;
  sourceType: "saved" | "evidence";
  role: "user" | "assistant" | "saved";
  scopeLabel: string;
  at: number;
  taskId?: string;
  taskTitle?: string;
  eventId?: string;
  savedId?: string;
  excerpt?: string;
  stale?: boolean;
}

/**
 * 展开并实时重新验权某轮已交付的引用列表。
 * 来源已删除或被排除时只返回 `available: false`（「来源已不可用」），绝不返回任何缓存残片。
 */
export async function resolveDeliveryReferences(
  refs: MemoryDeliveryRef[],
  opts: { dataRoot?: string } = {},
): Promise<ResolvedReferenceItem[]> {
  const results: ResolvedReferenceItem[] = [];
  for (const r of refs) {
    if (r.status === "invalidated") {
      results.push({
        refId: r.refId,
        available: false,
        unavailableReason: "来源已不可用",
        sourceType: r.sourceType,
        role: r.role,
        scopeLabel: r.scopeLabel,
        at: r.at,
      });
      continue;
    }

    if (r.sourceType === "saved" && r.savedId) {
      const item = await memoryStore.getSavedById(r.savedId, { dataRoot: opts.dataRoot });
      const found = item && item.state === "active" ? item : undefined;
      if (!found) {
        results.push({
          refId: r.refId,
          available: false,
          unavailableReason: "来源已不可用",
          sourceType: "saved",
          role: "saved",
          scopeLabel: r.scopeLabel,
          at: r.at,
        });
        continue;
      }
      let sourceTaskId: string | undefined;
      let sourceTaskTitle: string | undefined;
      let sourceEventId: string | undefined;
      for (const s of found.sources ?? []) {
        if (
          !s?.taskId ||
          !s?.eventId ||
          s.eventId.startsWith("turn:") ||
          s.eventId.startsWith("task:")
        ) {
          continue;
        }
        if (getTaskVisibility(s.taskId) !== "readable") continue;
        const [taskSup, evSup, tp] = await Promise.all([
          memoryStore.isSuppressed("task", s.taskId, { dataRoot: opts.dataRoot }),
          memoryStore.isSuppressed("event", `${s.taskId}:${s.eventId}`, { dataRoot: opts.dataRoot }),
          memoryStore.getTaskPolicy(s.taskId, { dataRoot: opts.dataRoot }),
        ]);
        if (taskSup.suppressed || evSup.suppressed || tp?.isExcluded || tp?.isTemporary) {
          continue;
        }
        const meta = await readMetaV06(s.taskId).catch(() => null);
        if (!meta || meta.memoryExcluded || meta.memoryTemporary || meta.feishuGroupChatId) {
          continue;
        }
        sourceTaskId = s.taskId;
        sourceTaskTitle = meta.title || "未命名对话";
        sourceEventId = s.eventId;
        break;
      }
      results.push({
        refId: r.refId,
        available: true,
        sourceType: "saved",
        role: "saved",
        scopeLabel: found.scopeName || r.scopeLabel,
        at: found.effectiveAt,
        savedId: found.id,
        excerpt: found.body,
        stale: found.stale,
        ...(sourceTaskId ? { taskId: sourceTaskId, taskTitle: sourceTaskTitle, eventId: sourceEventId } : {}),
      });
      continue;
    }

    if (r.sourceType === "evidence" && r.sourceTaskId && r.sourceEventId) {
      const visibility = getTaskVisibility(r.sourceTaskId);
      const [taskSup, evSup, tp] = await Promise.all([
        memoryStore.isSuppressed("task", r.sourceTaskId, { dataRoot: opts.dataRoot }),
        memoryStore.isSuppressed("event", `${r.sourceTaskId}:${r.sourceEventId}`, {
          dataRoot: opts.dataRoot,
        }),
        memoryStore.getTaskPolicy(r.sourceTaskId, { dataRoot: opts.dataRoot }),
      ]);
      if (
        visibility !== "readable" ||
        taskSup.suppressed ||
        evSup.suppressed ||
        tp?.isExcluded ||
        tp?.isTemporary
      ) {
        results.push({
          refId: r.refId,
          available: false,
          unavailableReason: "来源已不可用",
          sourceType: "evidence",
          role: r.role,
          scopeLabel: r.scopeLabel,
          at: r.at,
        });
        continue;
      }

      const meta = await readMetaV06(r.sourceTaskId).catch(() => null);
      if (!meta || meta.memoryExcluded || meta.memoryTemporary || meta.feishuGroupChatId) {
        results.push({
          refId: r.refId,
          available: false,
          unavailableReason: "来源已不可用",
          sourceType: "evidence",
          role: r.role,
          scopeLabel: r.scopeLabel,
          at: r.at,
        });
        continue;
      }

      // 定位原始事件文本（不暴露任意路径参数，仅由已交付的 taskId + eventId 查）
      const excerpt = await readVerifiedEventExcerpt(r.sourceTaskId, r.sourceEventId);
      if (!excerpt) {
        results.push({
          refId: r.refId,
          available: false,
          unavailableReason: "来源已不可用",
          sourceType: "evidence",
          role: r.role,
          scopeLabel: r.scopeLabel,
          at: r.at,
        });
        continue;
      }

      results.push({
        refId: r.refId,
        available: true,
        sourceType: "evidence",
        role: r.role,
        scopeLabel: r.scopeLabel,
        at: r.at,
        taskId: r.sourceTaskId,
        taskTitle: meta.title || "未命名对话",
        eventId: r.sourceEventId,
        excerpt,
      });
      continue;
    }

    results.push({
      refId: r.refId,
      available: false,
      unavailableReason: "来源已不可用",
      sourceType: r.sourceType,
      role: r.role,
      scopeLabel: r.scopeLabel,
      at: r.at,
    });
  }
  return results;
}

async function readVerifiedEventExcerpt(taskId: string, eventId: string): Promise<string | null> {
  const filePath = path.join(taskDir(taskId), EVENTS_FILE);
  const stream = createReadStream(filePath, { encoding: "utf-8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.includes(eventId)) continue;
      try {
        const ev = JSON.parse(line) as TaskEvent;
        if (ev.id !== eventId) continue;
        if (ev.kind !== "user_reply" && ev.kind !== "assistant_message") return null;
        if (
          isForeignOrMixedEvent(ev) ||
          isMemoryExcludedEvent(ev) ||
          (ev.kind === "user_reply" && isScheduledSystemEvent(ev))
        ) {
          return null;
        }
        const clean = sanitizeMemoryText(ev.text || "", { stripForeign: true, maxChars: 300 });
        return clean.ok ? clean.text : null;
      } catch {
        // skip
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }
}
