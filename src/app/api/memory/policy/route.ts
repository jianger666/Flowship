import { z } from "zod";
import { MemoryApiError, type MemoryPolicy, type MemoryRecipientAllowance } from "@/lib/server/memory/contracts";
import { memoryStore } from "@/lib/server/memory/store";
import { scheduleBackfill, triggerIndexRebuild } from "@/lib/server/memory/backfill";
import { isLoopbackBaseUrl, isValidHttpBaseUrl } from "@/lib/server/memory/semantic/embedder";
import { memoryError, memoryJson } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RecipientAllowanceSchema = z.union([
  z.string().min(1).max(256),
  z.object({
    recipientKey: z.string().min(1).max(256),
    providerId: z.string().min(1).max(120),
    label: z.string().max(120).optional(),
    allowedAt: z.number().int().nonnegative().optional(),
  }),
]);

const UpdatePolicySchema = z.object({
  expectedEpoch: z.number().int().nonnegative().optional(),
  enabled: z.boolean().optional(),
  useSaved: z.boolean().optional(),
  useHistory: z.boolean().optional(),
  includeLegacyBeforeEnable: z.boolean().optional(),
  autoExtract: z.boolean().optional(),
  semanticEnabled: z.boolean().optional(),
  semanticProvider: z.enum(["local-ngram", "onnx-local", "openai-compat"]).optional(),
  semanticModelId: z.string().min(1).max(120).optional(),
  semanticBaseUrl: z
    .string()
    .max(512)
    .refine((v) => v.trim() === "" || isValidHttpBaseUrl(v.trim()), {
      message: "semanticBaseUrl 必须是有效的 http:// 或 https:// 地址",
    })
    .optional(),
  semanticApiKey: z.string().max(512).optional(),
  allowedRecipients: z.array(RecipientAllowanceSchema).max(100).optional(),
  excludedTimeRanges: z
    .array(
      z.object({
        from: z.number().int().nonnegative(),
        to: z.number().int().nonnegative().nullable(),
      }),
    )
    .max(50)
    .optional(),
  dailyExtractLimit: z.number().int().min(0).max(500).optional(),
  remoteBudgetUsd: z.number().min(0).max(1000).optional(),
  resetToAuto: z.boolean().optional(),
});

const sanitizePolicyForClient = (
  policy: MemoryPolicy,
): MemoryPolicy & { semanticApiKeyConfigured: boolean } => ({
  ...policy,
  semanticApiKeyConfigured: Boolean(policy.semanticApiKey && policy.semanticApiKey.trim().length > 0),
  semanticApiKey: "",
});

export async function GET() {
  try {
    const policy = await memoryStore.getPolicy();
    return memoryJson({ ok: true, policy: sanitizePolicyForClient(policy) });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`读取记忆策略失败：${msg}`, 500);
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = UpdatePolicySchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }

    const { allowedRecipients, expectedEpoch, ...rest } = parsed.data;
    const patch: Partial<MemoryPolicy> & { resetToAuto?: boolean } = { ...rest };
    if (allowedRecipients !== undefined) {
      const now = Date.now();
      patch.allowedRecipients = allowedRecipients.map(
        (entry): MemoryRecipientAllowance =>
          typeof entry === "string"
            ? {
                recipientKey: entry,
                providerId: entry.split("@")[0] || entry,
                allowedAt: now,
              }
            : {
                recipientKey: entry.recipientKey,
                providerId: entry.providerId,
                label: entry.label,
                allowedAt: entry.allowedAt ?? now,
              },
      );
    }

    const prev = await memoryStore.getPolicy();
    const effectiveSemanticEnabled = patch.semanticEnabled ?? prev.semanticEnabled;
    const effectiveSemanticProvider = patch.semanticProvider ?? prev.semanticProvider;
    const effectiveBaseUrl = (patch.semanticBaseUrl ?? prev.semanticBaseUrl ?? "").trim();
    const effectiveRemoteBudgetUsd = patch.remoteBudgetUsd ?? prev.remoteBudgetUsd ?? 0;
    if (
      effectiveSemanticEnabled &&
      effectiveSemanticProvider === "openai-compat" &&
      effectiveBaseUrl &&
      !isLoopbackBaseUrl(effectiveBaseUrl) &&
      effectiveRemoteBudgetUsd <= 0
    ) {
      return memoryError(
        "使用远端语义嵌入服务前，请先将远端预算（remoteBudgetUsd）设置为大于 0",
        400,
        "REMOTE_BUDGET_REQUIRED",
      );
    }
    const updated = await memoryStore.updatePolicy({ patch, expectedEpoch });
    const policy = updated.policy;
    if (policy.enabled) {
      const semanticModelChanged =
        policy.semanticEnabled &&
        (!prev.semanticEnabled ||
          policy.semanticProvider !== prev.semanticProvider ||
          policy.semanticModelId !== prev.semanticModelId ||
          policy.semanticBaseUrl !== prev.semanticBaseUrl);
      if (semanticModelChanged) {
        void triggerIndexRebuild().catch(() => {});
      } else if (
        !prev.enabled ||
        (policy.includeLegacyBeforeEnable && !prev.includeLegacyBeforeEnable) ||
        (policy.useHistory && !prev.useHistory)
      ) {
        scheduleBackfill();
      }
    }
    return memoryJson({
      ok: true,
      policy: sanitizePolicyForClient(policy),
      affectedSessions: updated.affectedSessions,
    });
  } catch (err) {
    if (err instanceof MemoryApiError) {
      return memoryError(err.message, err.status, err.code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`更新记忆策略失败：${msg}`, 500);
  }
}
