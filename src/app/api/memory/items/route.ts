import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { sanitizeMemoryText } from "@/lib/server/memory/sanitize";
import { memoryError, memoryJson } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CreateItemSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  scopeId: z.string().min(1).max(128).optional(),
  kind: z.enum(["preference", "fact", "decision", "convention"]).default("preference"),
  slot: z.string().max(120).nullable().optional(),
  content: z.string().min(1).max(1000),
});

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = CreateItemSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }
    const sanitized = sanitizeMemoryText(parsed.data.content);
    if (!sanitized.ok || !sanitized.text.trim()) {
      return memoryError("内容包含敏感信息或为空，无法保存", 400, "SENSITIVE_OR_EMPTY");
    }

    let scopeId = parsed.data.scopeId;
    if (!scopeId) {
      const scope = await memoryStore.ensureScope({
        kind: "personal",
        locator: "personal",
        displayName: "个人",
      });
      scopeId = scope.id;
    }

    const res = await memoryStore.createSaved({
      requestId: parsed.data.requestId || randomUUID(),
      scopeId,
      kind: parsed.data.kind,
      slot: parsed.data.slot ?? null,
      body: sanitized.text,
      origin: "manual",
      state: "active",
    });
    return memoryJson(
      {
        ok: true,
        item: res.item ? { ...res.item, content: res.item.body } : undefined,
        committed: res.committed,
        merged: res.merged,
      },
      res.committed ? 201 : 200,
    );
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`创建记忆失败：${msg}`, 500);
  }
}
