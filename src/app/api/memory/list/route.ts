import { memoryStore } from "@/lib/server/memory/store";
import { getTaskVisibility } from "@/lib/server/task-fs";
import { readMetaV06 } from "@/lib/server/task-fs-core";
import { memoryError, memoryJson } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isSyntheticEventId(eventId?: string): boolean {
  return !eventId || eventId.startsWith("turn:") || eventId.startsWith("task:");
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const state = url.searchParams.get("state") || undefined;
    const scopeId = url.searchParams.get("scopeId") || undefined;
    const kind = url.searchParams.get("kind") || undefined;
    const q = (url.searchParams.get("q") || "").trim();
    const limitRaw = Number(url.searchParams.get("limit") || "50");
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(200, Math.floor(limitRaw)))
      : 50;
    const offsetRaw = Number(url.searchParams.get("offset") || "0");
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

    const listed = await memoryStore.listSaved({
      ...(state && state !== "all" ? { state } : {}),
      ...(scopeId ? { scopeId } : {}),
      ...(kind ? { kind } : {}),
      ...(q ? { query: q } : {}),
      limit,
      offset,
    });

    // 过滤已删除、已排除、临时或飞书群来源任务及已抑制事件，避免抽屉露出失效或隐私来源
    const taskAllowedCache = new Map<string, boolean>();
    const isTaskSourceAllowed = async (taskId: string): Promise<boolean> => {
      const cached = taskAllowedCache.get(taskId);
      if (cached !== undefined) return cached;
      if (getTaskVisibility(taskId) !== "readable") {
        taskAllowedCache.set(taskId, false);
        return false;
      }
      const [taskSup, tp, meta] = await Promise.all([
        memoryStore.isSuppressed("task", taskId).catch(() => ({ suppressed: false })),
        memoryStore.getTaskPolicy(taskId).catch(() => null),
        readMetaV06(taskId).catch(() => null),
      ]);
      const allowed = Boolean(
        meta &&
          !taskSup.suppressed &&
          !tp?.isExcluded &&
          !tp?.isTemporary &&
          !meta.memoryExcluded &&
          !meta.memoryTemporary &&
          !meta.feishuGroupChatId,
      );
      taskAllowedCache.set(taskId, allowed);
      return allowed;
    };

    const items = await Promise.all(
      listed.items.map(async (it) => {
        if (!it.sources || it.sources.length === 0) {
          return { ...it, content: it.body };
        }
        const filteredSources: typeof it.sources = [];
        for (const s of it.sources) {
          if (!s?.taskId) continue;
          if (!(await isTaskSourceAllowed(s.taskId))) continue;
          if (!isSyntheticEventId(s.eventId)) {
            const evSup = await memoryStore
              .isSuppressed("event", `${s.taskId}:${s.eventId}`)
              .catch(() => ({ suppressed: false }));
            if (evSup.suppressed) continue;
          }
          filteredSources.push(s);
        }
        return { ...it, sources: filteredSources, content: it.body };
      }),
    );

    return memoryJson({
      ok: true,
      items,
      total: listed.total,
      limit,
      offset,
      hasMore: offset + listed.items.length < listed.total,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`读取记忆列表失败：${msg}`, 500);
  }
}
