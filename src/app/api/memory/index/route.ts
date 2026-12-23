import { z } from "zod";
import {
  getBackfillProgress,
  pauseBackfill,
  scheduleBackfill,
  triggerIndexRebuild,
} from "@/lib/server/memory/backfill";
import { memoryError, memoryJson } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const IndexActionSchema = z.object({
  action: z.enum(["backfill", "rebuild", "pause", "resume"]),
});

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = IndexActionSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }
    const { action } = parsed.data;
    if (action === "pause") {
      pauseBackfill();
      return memoryJson({ ok: true, action, progress: getBackfillProgress() });
    }
    if (action === "resume") {
      scheduleBackfill({ forceResume: true });
      return memoryJson({ ok: true, action, progress: getBackfillProgress() });
    }
    if (action === "rebuild") {
      await triggerIndexRebuild();
      return memoryJson({ ok: true, action, progress: getBackfillProgress() });
    }
    // backfill
    scheduleBackfill({ forceResume: true });
    return memoryJson({ ok: true, action, progress: getBackfillProgress() });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`索引操作失败：${msg}`, 500);
  }
}
