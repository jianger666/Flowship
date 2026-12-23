import { memoryService } from "@/lib/server/memory/service";
import { memoryError, memoryJson } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const summary = await memoryService.getStatusSummary();
    const safePolicy = {
      ...summary.policy,
      semanticApiKeyConfigured: Boolean(
        summary.policy.semanticApiKey && summary.policy.semanticApiKey.trim().length > 0,
      ),
      semanticApiKey: "",
    };
    return memoryJson({ ok: true, ...summary, policy: safePolicy });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`读取记忆状态失败：${msg}`, 500);
  }
}
