import { z } from "zod";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ForgetPreviewSchema = z
  .object({
    mode: z.enum(["saved", "event", "task", "all"]),
    savedId: z.string().min(1).max(128).optional(),
    taskId: z.string().min(1).max(128).optional(),
    eventId: z.string().min(1).max(128).optional(),
    alsoExcludeTask: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode === "saved" && !data.savedId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "saved 模式需要 savedId" });
    }
    if (data.mode === "task" && !data.taskId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "task 模式需要 taskId" });
    }
    if (data.mode === "event" && (!data.taskId || !data.eventId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "event 模式需要 taskId 和 eventId" });
    }
  });

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = ForgetPreviewSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }
    const preview = await memoryStore.previewForget(parsed.data);
    return memoryJson({ ok: true, preview });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`生成遗忘预览失败：${msg}`, 500);
  }
}
