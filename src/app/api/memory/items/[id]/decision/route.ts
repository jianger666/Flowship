import { z } from "zod";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { sanitizeMemoryText } from "@/lib/server/memory/sanitize";
import { memoryError, memoryJson } from "../../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const DecisionSchema = z.object({
  decision: z.enum(["accept", "approve", "dismiss"]),
  expectedRevision: z.coerce.number().int().positive().optional(),
  requestId: z.string().min(1).max(128).optional(),
  body: z.string().min(1).max(500).optional(),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    if (!id || !SAFE_ID_RE.test(id)) {
      return memoryError("无效的记忆 ID", 400, "INVALID_PARAMS");
    }
    const body = await req.json().catch(() => null);
    const parsed = DecisionSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }
    let cleanBody: string | undefined;
    if (parsed.data.body !== undefined) {
      const sanitized = sanitizeMemoryText(parsed.data.body);
      if (!sanitized.ok || !sanitized.text.trim()) {
        return memoryError("内容包含敏感信息或为空，无法保存", 400, "SENSITIVE_OR_EMPTY");
      }
      cleanBody = sanitized.text;
    }
    const normalizedDecision: "accept" | "dismiss" =
      parsed.data.decision === "dismiss" ? "dismiss" : "accept";
    const res = await memoryStore.decideSaved({
      id,
      decision: normalizedDecision,
      expectedRevision: parsed.data.expectedRevision,
      requestId: parsed.data.requestId,
      body: cleanBody,
    });
    if (!res.committed) {
      return memoryError("候选记忆状态已变更，请刷新后重试", 409, "CONFLICT");
    }
    return memoryJson({ ok: true, item: res.item });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`审批候选记忆失败：${msg}`, 500);
  }
}
