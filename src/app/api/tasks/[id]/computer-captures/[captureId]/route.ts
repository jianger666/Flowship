/**
 * GET /api/tasks/[id]/computer-captures/[captureId]
 *
 * 读取归属于当前任务的电脑操作截图 PNG。
 * - 强校验 taskId 与 captureId 归属关系与路径穿越防护（resolveOwnedCaptureFile）
 * - 响应头 `Cache-Control: private, no-store`
 */

import { promises as fs } from "node:fs";
import { resolveOwnedCaptureFile } from "@/lib/server/computer/store";

interface Ctx {
  params: Promise<{ id: string; captureId: string }>;
}

export const runtime = "nodejs";

export const GET = async (_req: Request, { params }: Ctx) => {
  const { id, captureId } = await params;
  const owned = await resolveOwnedCaptureFile(id, captureId);
  if (!owned) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  try {
    const buf = await fs.readFile(owned.filePath);
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(buf.byteLength),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("Not Found", {
      status: 404,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
};
