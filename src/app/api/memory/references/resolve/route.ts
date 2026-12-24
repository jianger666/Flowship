import { z } from "zod";
import { readEvents, readMetaV06 } from "@/lib/server/task-fs-core";
import { getTaskVisibility } from "@/lib/server/task-fs";
import { memoryStore } from "@/lib/server/memory/store";
import { readEventAtByteRange } from "@/lib/server/memory/references";
import {
  isForeignOrMixedEvent,
  isMemoryExcludedEvent,
  isScheduledSystemEvent,
} from "@/lib/server/memory/observe";
import { isTimestampExcludedByPolicy } from "@/lib/server/memory/policy";
import { sanitizeMemoryText } from "@/lib/server/memory/sanitize";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SAFE_TASK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_EVENT_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

const ResolveRefSchema = z.object({
  taskId: z.string().min(1).max(128).regex(SAFE_TASK_ID_RE),
  eventId: z.string().min(1).max(128).regex(SAFE_EVENT_ID_RE),
  byteStart: z.number().int().nonnegative().optional(),
  byteEnd: z.number().int().positive().optional(),
});

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = ResolveRefSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }
    const { taskId, eventId, byteStart, byteEnd } = parsed.data;

    if (getTaskVisibility(taskId) !== "readable") {
      return memoryJson({ ok: true, valid: false, reason: "原对话已被删除或不可访问" });
    }
    const [policy, meta, taskSup, evSup, tp] = await Promise.all([
      memoryStore.getPolicy(),
      readMetaV06(taskId).catch(() => null),
      memoryStore.isSuppressed("task", taskId),
      memoryStore.isSuppressed("event", `${taskId}:${eventId}`),
      memoryStore.getTaskPolicy(taskId),
    ]);
    if (
      !meta ||
      meta.memoryExcluded ||
      meta.memoryTemporary ||
      meta.feishuGroupChatId ||
      taskSup.suppressed ||
      evSup.suppressed ||
      tp?.isExcluded ||
      tp?.isTemporary
    ) {
      return memoryJson({ ok: true, valid: false, reason: "来源已被排除或遗忘" });
    }

    let ev =
      byteStart !== undefined && byteEnd !== undefined
        ? await readEventAtByteRange(taskId, byteStart, byteEnd)
        : null;
    if (!ev || ev.id !== eventId) {
      const events = await readEvents(taskId).catch(() => []);
      ev = events.find((e) => e.id === eventId) ?? null;
    }

    if (!ev) {
      return memoryJson({ ok: true, valid: false, reason: "原消息已被删除或回退" });
    }

    if (
      (ev.kind !== "user_reply" && ev.kind !== "assistant_message") ||
      isForeignOrMixedEvent(ev) ||
      isMemoryExcludedEvent(ev) ||
      (ev.kind === "user_reply" && isScheduledSystemEvent(ev))
    ) {
      return memoryJson({ ok: true, valid: false, reason: "来源已被排除或遗忘" });
    }

    const evTs = typeof ev.ts === "number" ? ev.ts : 0;
    const isLegacyEvent = Boolean(
      policy.enabledSince !== null && (evTs === 0 || evTs < policy.enabledSince),
    );
    if (
      isTimestampExcludedByPolicy(evTs, policy, isLegacyEvent) ||
      tp?.excludedRanges?.some((r) => evTs >= r.from && (r.to === null || evTs <= r.to))
    ) {
      return memoryJson({ ok: true, valid: false, reason: "来源已被排除或遗忘" });
    }

    const clean = sanitizeMemoryText(typeof ev.text === "string" ? ev.text : "", {
      stripForeign: true,
      maxChars: 300,
    });
    if (!clean.ok) {
      return memoryJson({ ok: true, valid: false, reason: "原消息包含敏感信息或不可引用内容" });
    }

    return memoryJson({
      ok: true,
      valid: true,
      jumpUrl: `/tasks/${encodeURIComponent(taskId)}?focusEvent=${encodeURIComponent(eventId)}`,
      taskTitle: meta.title || "未命名对话",
      event: {
        id: ev.id,
        kind: ev.kind,
        ts: ev.ts,
        excerpt: clean.text,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`校验记忆来源失败：${msg}`, 500);
  }
}
