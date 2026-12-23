import { memoryStore } from "@/lib/server/memory/store";
import { resolveDeliveryReferences } from "@/lib/server/memory/references";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SAFE_TURN_ID_RE = /^[a-zA-Z0-9_:-]{1,128}$/;

export async function GET(
  _req: Request,
  context: { params: Promise<{ turnId: string }> },
) {
  try {
    const { turnId } = await context.params;
    if (!turnId || !SAFE_TURN_ID_RE.test(turnId)) {
      return memoryError("无效的 turnId", 400, "INVALID_PARAMS");
    }
    const refs = await memoryStore.getDeliveryRefsByTurn(turnId);
    const resolved = await resolveDeliveryReferences(refs);
    return memoryJson({ ok: true, turnId, references: resolved });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`读取记忆引用失败：${msg}`, 500);
  }
}
