/**
 * POST /api/tasks/[id]/upload-file
 *
 * 网页端（无 Electron 原生路径桥接时）拖拽普通文件到输入框的兜底落盘通道：
 * 接收 multipart/form-data 里的 `file`（≤ 20MB），落盘到 `data/tasks/<id>/uploads/`，
 * 返回 `absPath` 塞进 path 附件 pill（与原生「附文件」同通道）。
 */

import { errorResponse } from "@/lib/server/route-helpers";
import { saveDroppedFileAttachment } from "@/lib/server/task-artifacts";
import { getTaskMeta } from "@/lib/server/task-fs";
import { sanitizeId } from "@/lib/server/task-fs-core";

interface Ctx {
  params: Promise<{ id: string }>;
}

export const runtime = "nodejs";

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export const POST = async (req: Request, { params }: Ctx) => {
  const { id } = await params;

  try {
    sanitizeId(id);
  } catch {
    return errorResponse("会话不存在", 404, { code: "not_found" });
  }

  const meta = await getTaskMeta(id);
  if (!meta) return errorResponse("会话不存在", 404, { code: "not_found" });
  if (meta.archived) {
    return errorResponse("已归档会话为只读，无法上传附件，请先恢复会话", 409, {
      code: "task_archived",
    });
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return errorResponse("请求必须是 multipart/form-data");
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return errorResponse("缺少上传文件字段 file");
  }
  if (file.size === 0) {
    return errorResponse("文件内容为空");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return errorResponse(
      `文件过大：${(file.size / 1024 / 1024).toFixed(2)} MB（上限 20 MB）`,
      413,
    );
  }

  try {
    const buf = Buffer.from(await file.arrayBuffer());
    const saved = await saveDroppedFileAttachment(meta.id, file.name, buf);
    return new Response(
      JSON.stringify({ ok: true, absPath: saved.absPath, filename: saved.filename }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("不存在") || message.includes("已删除")) {
      return errorResponse("会话不存在", 404, { code: "not_found" });
    }
    return errorResponse(message, 400);
  }
};
