import { z } from "zod";
import { getTask, updateTaskMemoryFlags } from "@/lib/server/task-fs";
import { invalidateFeishuOutboundTaskCache } from "@/lib/server/feishu-bridge/outbound";
import { memoryStore } from "@/lib/server/memory/store";
import { notifyTaskEventsDirty } from "@/lib/server/memory/observe";
import { memoryError, memoryJson } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SAFE_TASK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const WindowPolicySchema = z.object({
  memoryPrivate: z.boolean().optional(),
  memoryExcluded: z.boolean().optional(),
  memoryTemporary: z.boolean().optional(),
  mode: z.enum(["normal", "excluded", "private", "temporary"]).optional(),
});

export async function GET(
  _req: Request,
  context: { params: Promise<{ taskId: string }> },
) {
  try {
    const { taskId } = await context.params;
    if (!taskId || !SAFE_TASK_ID_RE.test(taskId)) {
      return memoryError("无效的窗口 ID", 400, "INVALID_PARAMS");
    }
    const task = await getTask(taskId);
    if (!task) return memoryError("窗口不存在", 404);
    const policy = await memoryStore.getTaskPolicy(taskId);
    return memoryJson({
      ok: true,
      taskId,
      isFeishuGroup: Boolean(task.feishuGroupChatId?.trim()),
      memoryPrivate: task.memoryPrivate === true,
      memoryExcluded: task.memoryExcluded === true,
      memoryTemporary: task.memoryTemporary === true,
      policy,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`读取窗口记忆设置失败：${msg}`, 500);
  }
}

export async function PATCH(
  req: Request,
  context: { params: Promise<{ taskId: string }> },
) {
  try {
    const { taskId } = await context.params;
    if (!taskId || !SAFE_TASK_ID_RE.test(taskId)) {
      return memoryError("无效的窗口 ID", 400, "INVALID_PARAMS");
    }
    const body = await req.json().catch(() => null);
    const parsed = WindowPolicySchema.safeParse(body);
    if (!parsed.success) {
      return memoryError("参数格式错误", 400, "INVALID_PARAMS");
    }

    let flags = {
      memoryPrivate: parsed.data.memoryPrivate,
      memoryExcluded: parsed.data.memoryExcluded,
      memoryTemporary: parsed.data.memoryTemporary,
    };
    if (parsed.data.mode) {
      flags = {
        memoryPrivate: parsed.data.mode === "private",
        memoryExcluded: parsed.data.mode === "excluded",
        memoryTemporary: parsed.data.mode === "temporary",
      };
    }

    const prevTask = await getTask(taskId);
    if (!prevTask) return memoryError("窗口不存在", 404);
    const isFeishuGroup = Boolean(prevTask.feishuGroupChatId?.trim());
    if (isFeishuGroup && flags.memoryPrivate === true) {
      return memoryError(
        "群聊窗口已隔离全局记忆，无法设为仅本机对话",
        400,
        "FEISHU_GROUP_ISOLATED",
      );
    }
    if (isFeishuGroup && flags.memoryExcluded === false) {
      return memoryError(
        "群聊窗口已隔离全局记忆，无法开启记忆",
        400,
        "FEISHU_GROUP_ISOLATED",
      );
    }
    // 单字段恢复记忆（memoryExcluded: false）时顺带清除遗留的 memoryTemporary，绝不改动 memoryPrivate
    if (parsed.data.mode === undefined && flags.memoryExcluded === false && prevTask.memoryTemporary === true) {
      flags = { ...flags, memoryTemporary: false };
    }
    const updated = await updateTaskMemoryFlags(taskId, flags);
    if (!updated) return memoryError("窗口不存在", 404);

    // 同步失效飞书出站缓存，防止切到「仅本机对话」后 30 秒内仍命中旧缓存外发
    invalidateFeishuOutboundTaskCache(taskId);

    const isPrivate = updated.memoryPrivate === true;
    const isExcluded = updated.memoryExcluded === true;
    const isTemporary = updated.memoryTemporary === true;
    const privateChanged = (prevTask?.memoryPrivate === true) !== isPrivate;
    // memoryPrivate ("仅本机对话") 仅阻断飞书外发，不排除本机记忆检索与写入；
    // 只有 memoryExcluded / memoryTemporary 才禁用记忆并失效历史证据。
    const disableMemory = isExcluded || isTemporary;

    await memoryStore.upsertTaskPolicy(taskId, {
      isPrivate,
      isExcluded,
      isTemporary,
      historyIncluded: !disableMemory,
      bumpSourceEpoch: disableMemory,
    });

    if (privateChanged) {
      // 切换仅本机对话边界时标记活跃会话重建，避免沿用旧共享上下文（§4.3）
      await memoryStore.markExposureNeedsRebuild({ taskId });
    }

    if (disableMemory) {
      await memoryStore.invalidateTaskEvidence({
        taskId,
        reason: isTemporary ? "task_temporary" : "task_excluded",
      });
    } else {
      notifyTaskEventsDirty(taskId);
    }

    return memoryJson({
      ok: true,
      taskId,
      memoryPrivate: isPrivate,
      memoryExcluded: isExcluded,
      memoryTemporary: isTemporary,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return memoryError(`更新窗口记忆设置失败：${msg}`, 500);
  }
}
