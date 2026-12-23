import { z } from "zod";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ForgetCommitSchema = z.object({
  confirmToken: z.string().min(1).max(256),
});

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = ForgetCommitSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("缺少确认令牌", 400, "INVALID_PARAMS");
    }
    const result = await memoryStore.commitForget({
      confirmToken: parsed.data.confirmToken,
    });
    return memoryJson({ ok: true, result });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`执行遗忘失败：${msg}`, 500);
  }
}
