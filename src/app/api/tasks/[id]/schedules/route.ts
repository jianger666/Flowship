/**
 * GET /api/tasks/[id]/schedules
 *
 * 会话内「定时条」的数据源：这个会话的全部定时记录（含已结束的历史，UI 自己按状态分组）。
 * 只读；任务不存在（含非法的会话 id）→ 404；定时文件读不出来 → 500（带 JSON 体 `{ error, code: "read_failed" }`）。
 */

import { validateScheduleCreate } from "@/lib/schedule";
import { errorResponse } from "@/lib/server/route-helpers";
import { ensureScheduleRunnerStarted } from "@/lib/server/schedule-service";
import { createSchedule, readSchedules } from "@/lib/server/schedule-store";
import { getTaskMeta } from "@/lib/server/task-fs";
import { sanitizeId } from "@/lib/server/task-fs-core";

interface Ctx {
  params: Promise<{ id: string }>;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

ensureScheduleRunnerStarted();

export const GET = async (_req: Request, { params }: Ctx) => {
  const { id } = await params;
  // 非法的会话 id（带点 / 斜杠…）taskDir() 会抛：按「会话不存在」处理，不是 500
  try {
    sanitizeId(id);
  } catch {
    return errorResponse("会话不存在", 404, { code: "not_found" });
  }
  const task = await getTaskMeta(id);
  if (!task) return errorResponse("会话不存在", 404, { code: "not_found" });
  let schedules;
  try {
    schedules = await readSchedules(id);
  } catch (err) {
    // 读不出来（EMFILE / EIO / EACCES…）：给前端一个带 JSON 体的 500，而不是 Next 默认的空 500
    console.warn(`[schedules-api] 读取定时失败 task=${id}`, err instanceof Error ? err.message : err);
    return errorResponse("读取定时失败，请稍后重试", 500, { code: "read_failed" });
  }
  return new Response(JSON.stringify({ schedules }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
};

/** #08c 在定时管理页直接新建定时计划（校验与工具调用共用 validateScheduleCreate） */
export const POST = async (req: Request, { params }: Ctx) => {
  const { id } = await params;
  try {
    sanitizeId(id);
  } catch {
    return errorResponse("会话不存在", 404, { code: "not_found" });
  }
  const task = await getTaskMeta(id);
  if (!task) return errorResponse("会话不存在", 404, { code: "not_found" });
  if (task.archived) {
    return errorResponse("已归档会话为只读，无法新建定时计划，请先恢复会话", 409, {
      code: "task_archived",
    });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return errorResponse("请求体格式错误", 400, { code: "bad_request" });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return errorResponse("无法解析 JSON 请求体", 400, { code: "bad_request" });
  }

  const now = Date.now();
  const validated = validateScheduleCreate(body, now);
  if (!validated.ok) {
    return errorResponse(validated.error, 400, { code: "invalid_input" });
  }
  const created = await createSchedule(id, validated.value, now);
  if (!created.ok) {
    return errorResponse(created.error, 400, { code: "create_failed" });
  }
  return new Response(
    JSON.stringify({ schedule: created.record, deduped: created.deduped ?? false }),
    {
      status: 201,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    },
  );
};
