import { z } from "zod";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { sanitizeMemoryText } from "@/lib/server/memory/sanitize";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const UpdateItemSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  expectedRevision: z.coerce.number().int().positive(),
  content: z.string().min(1).max(1000).optional(),
  kind: z.enum(["preference", "fact", "decision", "convention"]).optional(),
  slot: z.string().max(120).nullable().optional(),
});

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    if (!id || !SAFE_ID_RE.test(id)) {
      return memoryError("无效的记忆 ID", 400, "INVALID_PARAMS");
    }
    const body = await req.json().catch(() => null);
    const parsed = UpdateItemSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }

    let cleanContent: string | undefined;
    if (parsed.data.content !== undefined) {
      const sanitized = sanitizeMemoryText(parsed.data.content);
      if (!sanitized.ok || !sanitized.text.trim()) {
        return memoryError("内容包含敏感信息或为空", 400, "SENSITIVE_OR_EMPTY");
      }
      cleanContent = sanitized.text;
    }

    const res = await memoryStore.updateSaved({
      id,
      requestId: parsed.data.requestId,
      expectedRevision: parsed.data.expectedRevision,
      ...(cleanContent !== undefined ? { body: cleanContent } : {}),
      ...(parsed.data.kind !== undefined ? { kind: parsed.data.kind } : {}),
      ...(parsed.data.slot !== undefined ? { slot: parsed.data.slot } : {}),
    });
    if (!res.committed) {
      return memoryError("该记忆已被其他操作修改或不存在，请刷新后重试", 409, "REVISION_CONFLICT");
    }
    return memoryJson({ ok: true, item: { ...res.item, content: res.item.body } });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`更新记忆失败：${msg}`, 500);
  }
}

export async function DELETE() {
  return memoryError(
    "删除记忆须先调用 /api/memory/forget/preview 预览影响范围，再通过 /api/memory/forget/commit 提交确认",
    405,
    "FORGET_CONFIRM_REQUIRED",
  );
}
