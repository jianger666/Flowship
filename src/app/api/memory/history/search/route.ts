import { z } from "zod";
import { memoryStore, type EvidenceRow } from "@/lib/server/memory/store";
import { sanitizeMemoryText } from "@/lib/server/memory/sanitize";
import { buildSafeFtsMatchQuery, tokenizeText } from "@/lib/server/memory/terms";
import {
  clearEmbedderRuntimeFailure,
  recordEmbedderRuntimeFailure,
  resolveEmbedderFromPolicy,
} from "@/lib/server/memory/semantic/embedder";
import { verifyEvidenceRow } from "@/lib/server/memory/references";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HistorySearchSchema = z.object({
  q: z.string().max(500).default(""),
  scopeId: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  beforeTs: z.coerce.number().int().nonnegative().optional(),
  afterTs: z.coerce.number().int().nonnegative().optional(),
});

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = HistorySearchSchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("搜索参数格式错误", 400, "INVALID_PARAMS");
    }
    const rawQ = parsed.data.q || "";
    const scopeId = parsed.data.scopeId;
    const limit = parsed.data.limit ?? 20;
    const validBefore = parsed.data.beforeTs;
    const validAfter = parsed.data.afterTs;

    const cleanRes = sanitizeMemoryText(rawQ, { stripForeign: true, maxChars: 240 });
    const cleanQ = cleanRes.ok ? cleanRes.text.trim() : "";
    if (!cleanQ) {
      return memoryJson({ ok: true, results: [], total: 0 });
    }

    const policy = await memoryStore.getPolicy();
    if (!policy.enabled || !policy.useHistory) {
      return memoryJson({ ok: true, results: [], total: 0 });
    }
    const scopes = await memoryStore.listScopes();
    const scopeIds = scopeId ? [scopeId] : scopes.map((s) => s.id);
    if (scopeIds.length === 0) {
      return memoryJson({ ok: true, results: [], total: 0 });
    }

    const terms = tokenizeText(cleanQ, { forQuery: true });
    const matchQuery = buildSafeFtsMatchQuery(
      terms.effectiveTerms.length > 0 ? terms.effectiveTerms : terms.terms,
    );

    const candidateByKey = new Map<string, EvidenceRow>();

    if (matchQuery) {
      const ftsLists = await Promise.all(
        scopeIds.map((sid) =>
          memoryStore
            .searchEvidenceFts({
              matchQuery,
              scopeId: sid,
              limit,
              beforeTs: validBefore,
              afterTs: validAfter,
            })
            .catch(() => [] as EvidenceRow[]),
        ),
      );
      for (const rows of ftsLists) {
        for (const r of rows) {
          const k = `${r.taskId}:${r.eventId}:${r.part}`;
          if (!candidateByKey.has(k)) candidateByKey.set(k, r);
        }
      }
    }

    // 如开启语义增强，统一使用 resolveEmbedderFromPolicy(policy).embedder（保留 provider/baseUrl/apiKey/降级状态）
    if (policy.semanticEnabled) {
      const embedder = resolveEmbedderFromPolicy(policy).embedder;
      const failureKey = embedder.cacheKey || embedder.modelId;
      try {
        const [qVec] = await embedder.embedBatch([cleanQ], "query");
        clearEmbedderRuntimeFailure(failureKey);
        if (qVec) {
          const vecLists = await Promise.all(
            scopeIds.map((sid) =>
              memoryStore
                .searchEvidenceVec({
                  queryVec: qVec,
                  modelId: embedder.modelId,
                  modelRevision: embedder.revision,
                  scopeId: sid,
                  limit: Math.min(limit, 20),
                  beforeTs: validBefore,
                  afterTs: validAfter,
                })
                .catch(() => [] as EvidenceRow[]),
            ),
          );
          for (const rows of vecLists) {
            for (const r of rows) {
              const k = `${r.taskId}:${r.eventId}:${r.part}`;
              if (!candidateByKey.has(k)) candidateByKey.set(k, r);
            }
          }
        }
      } catch (err) {
        if (embedder.backend !== "local-fallback") {
          recordEmbedderRuntimeFailure(
            failureKey,
            `手动搜索向量化失败（${err instanceof Error ? err.message : String(err)}），已降级为本地 n-gram`,
          );
        }
      }
    }

    const candidates = Array.from(candidateByKey.values()).slice(0, limit * 2);
    const verified = await Promise.all(
      candidates.map((row) => verifyEvidenceRow(row, { includeNeighbors: false })),
    );

    const results = verified
      .filter((v): v is NonNullable<typeof v> => v !== null)
      .filter((v) => {
        if (policy.clearBoundaryTs !== null && v.row.ts <= policy.clearBoundaryTs) return false;
        if (
          policy.excludedTimeRanges.some(
            (r) => v.row.ts >= r.from && (r.to === null || v.row.ts <= r.to),
          )
        ) {
          return false;
        }
        if (
          !policy.includeLegacyBeforeEnable &&
          policy.enabledSince !== null &&
          v.row.ts < policy.enabledSince
        ) {
          return false;
        }
        return true;
      })
      .slice(0, limit)
      .map((v) => ({
        id: `${v.row.taskId}:${v.row.eventId}:${v.row.part}`,
        taskId: v.row.taskId,
        taskTitle: v.taskTitle,
        eventId: v.row.eventId,
        scopeId: v.row.scopeId,
        role: v.row.role,
        ts: v.row.ts,
        excerpt: v.text,
        jumpUrl: `/tasks/${encodeURIComponent(v.row.taskId)}?focusEvent=${encodeURIComponent(v.row.eventId)}`,
      }));

    return memoryJson({ ok: true, results, total: results.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`搜索历史记忆失败：${msg}`, 500);
  }
}
