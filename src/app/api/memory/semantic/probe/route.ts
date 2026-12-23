import { z } from "zod";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { isValidHttpBaseUrl, probeEmbedder } from "@/lib/server/memory/semantic/embedder";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ProbeSchema = z.object({
  semanticEnabled: z.boolean().optional(),
  semanticProvider: z.enum(["local-ngram", "onnx-local", "openai-compat"]).optional(),
  semanticModelId: z.string().max(120).optional(),
  semanticBaseUrl: z
    .string()
    .max(512)
    .refine((v) => v.trim() === "" || isValidHttpBaseUrl(v.trim()), {
      message: "semanticBaseUrl 必须是有效的 http:// 或 https:// 地址",
    })
    .optional(),
  semanticApiKey: z.string().max(512).optional(),
});

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const parsed = ProbeSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return memoryError("探测参数格式错误", 400, "INVALID_PARAMS");
    }
    const policy = await memoryStore.getPolicy();
    const input = parsed.data;
    const normalizeBaseUrl = (u?: string) => (u || "").trim().replace(/\/+$/, "");
    const effectiveProvider = input.semanticProvider ?? policy.semanticProvider;
    const effectiveBaseUrl =
      input.semanticBaseUrl !== undefined ? input.semanticBaseUrl.trim() : policy.semanticBaseUrl;
    const sameProviderAndEndpoint =
      effectiveProvider === policy.semanticProvider &&
      normalizeBaseUrl(effectiveBaseUrl) === normalizeBaseUrl(policy.semanticBaseUrl);
    const effective = {
      semanticEnabled: input.semanticEnabled ?? true,
      semanticProvider: effectiveProvider,
      semanticModelId: input.semanticModelId ?? policy.semanticModelId,
      semanticBaseUrl: effectiveBaseUrl,
      // 仅在同一提供方与同一服务地址下未输入新密钥时才沿用已保存密钥，切换地址绝不泄漏原密钥
      semanticApiKey:
        input.semanticApiKey && input.semanticApiKey.trim().length > 0
          ? input.semanticApiKey.trim()
          : sameProviderAndEndpoint
            ? policy.semanticApiKey
            : "",
    };
    const result = await probeEmbedder(effective);
    return memoryJson({ ok: true, probe: result });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`语义模型探测失败：${msg}`, 500);
  }
}
