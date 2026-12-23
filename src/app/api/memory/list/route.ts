import { memoryStore } from "@/lib/server/memory/store";
import { memoryError, memoryJson } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const state = url.searchParams.get("state") || undefined;
    const scopeId = url.searchParams.get("scopeId") || undefined;
    const kind = url.searchParams.get("kind") || undefined;
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const limitRaw = Number(url.searchParams.get("limit") || "200");
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(200, Math.floor(limitRaw)))
      : 200;

    const listed = await memoryStore.listSaved({
      ...(state && state !== "all" ? { state } : {}),
      ...(scopeId ? { scopeId } : {}),
      ...(kind ? { kind } : {}),
      limit,
    });
    const filtered = q
      ? listed.items.filter(
          (item) =>
            item.body.toLowerCase().includes(q) ||
            (item.slot ?? "").toLowerCase().includes(q) ||
            item.kind.toLowerCase().includes(q),
        )
      : listed.items;
    return memoryJson({
      ok: true,
      items: filtered.map((it) => ({ ...it, content: it.body })),
      total: filtered.length,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`读取记忆列表失败：${msg}`, 500);
  }
}
