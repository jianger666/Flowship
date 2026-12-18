/**
 * /api/tasks
 *
 *   GET  → 任务列表
 *   POST → 创建任务（body: NewTaskInput）
 *
 * V0.6.0.1 改造：
 *   - 重新引入 mode（"task" | "chat"、对齐 V0.5 概念）
 *   - mode="task"：title / repoPaths 必填；feishuStoryUrl 选填（空 = 日常轻量态、强制原仓）
 *   - mode="chat"：自由对话、title / repoPaths / feishuStoryUrl 全选填（title 缺省自动补「未命名对话 MM-DD HH:mm」）
 *
 * 路由只做 IO + 校验、状态推进 / 业务规则归 task-fs.ts。
 */

import { NextResponse } from "next/server";
import {
  commitReadableTaskListResponse,
  createTask,
  listTasksWithCorrupt,
  SettingsUnreadableError,
} from "@/lib/server/task-fs";
import { ensureFeishuBridgeBootstrapped } from "@/lib/server/feishu-bridge/bootstrap";
import { failpoint } from "@/lib/server/failpoints";
import { prewarmTaskWorkspace } from "@/lib/server/task-runner";
import { getBackgroundSubagentCount } from "@/lib/server/subagent-background";
import { hasMessageWaiter } from "@/lib/server/session-wait";
import { scheduleLiveTaskIds } from "@/lib/server/schedule-store";
import { markLiveScheduleTasks } from "@/lib/task-list-poll";
import { isValidReqId } from "@/lib/req-id";
import { firstNonLocalRepoPath } from "@/lib/unc-path";
import { ANTIGRAVITY_TASK_MODE_UNSUPPORTED_MESSAGE } from "@/lib/agent-provider";
import { buildPlaceholderChatTitle } from "@/lib/task-display";
import {
  isAntigravityProvider,
  USER_ROLES,
  type NewTaskInput,
  type TaskMode,
  type TaskSummary,
  type UserRole,
} from "@/lib/types";

// 飞书桥接 bootstrap 锚点：任务列表是 app 启动后最早被请求的 API 之一，
// 挂这里保证 server 起来后桥接 consumer/出向 tap 尽快就位
//（不能挂 instrumentation：该 bundle 不吃 serverExternalPackages、会把
// @cursor/sdk 拖进 webpack 编译炸掉全部路由，2026-07-19 dev 冒烟踩过）
ensureFeishuBridgeBootstrapped();

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === "string" && v.trim().length > 0;

const sanitizeRepoPaths = (v: unknown): string[] => {
  if (!Array.isArray(v)) return [];
  return v
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.trim());
};

const sanitizeMode = (v: unknown): TaskMode => {
  return v === "chat" ? "chat" : "task";
};

// V0.6.3：per-repo 分支映射清洗（线上分支 / 被测业务分支等共用）。只收 plain object + string value、去空
const sanitizeRepoBranchMap = (
  v: unknown,
): Record<string, string> | undefined => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string" && val.trim()) out[k] = val.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * 给列表里在跑后台子代理的任务补 `backgroundSubagentCount`（纯内存读数；> 0 才带，其余行 payload 不变）。
 * 主 AI 说完一轮后 runStatus 回等待态、子代理还在后台干——列表只看 runStatus 会把它画成「空闲」。
 */
const withBackgroundSubagentCounts = (tasks: TaskSummary[]): TaskSummary[] =>
  tasks.map((t) => {
    const count = getBackgroundSubagentCount(t.id);
    return count > 0 ? { ...t, backgroundSubagentCount: count } : t;
  });

/**
 * 给列表里挂着「答完保持连接」的任务补 `keepAliveIdle`（纯内存读数；true 才带，其余行 payload 不变）。
 * 这时 runStatus 仍是 running（那条等消息的等待还活着），但 AI 没在干活、是在等你说话——
 * 侧栏 / 头部的「运行中」转圈会误导成「AI 在干活」（用户 v1.10.7 截图指出）。
 */
const withKeepAliveIdle = (tasks: TaskSummary[]): TaskSummary[] =>
  tasks.map((t) => (hasMessageWaiter(t.id) ? { ...t, keepAliveIdle: true } : t));

export const GET = async () => {
  try {
    const listed = await listTasksWithCorrupt();
    // 再给「还有会触发的定时」的会话打 hasLiveSchedule（读进程内索引、不读盘；没有 live 定时时 payload 不变）：
    // 客户端据此在没有别的轮询理由时低频兜底刷新，定时唤醒的 run 才有机会被看见 / 通知
    const tasks = markLiveScheduleTasks(
      withKeepAliveIdle(withBackgroundSubagentCounts(listed.tasks)),
      scheduleLiveTaskIds(),
    );
    // helper 与 Response 之间可插入删除——提交点再 filter
    await failpoint("httpRead.afterHelper");
    return commitReadableTaskListResponse(tasks, (filtered) => ({
      tasks: filtered,
      // meta.json 损坏而无法列出的任务（独立数组、不混进 tasks）；没有损坏时不带字段、payload 不变
      ...(listed.corrupt.length > 0 ? { corrupt: listed.corrupt } : {}),
    }));
  } catch (err) {
    console.error("[GET /api/tasks] failed", err);
    return NextResponse.json({ error: "list_failed" }, { status: 500 });
  }
};

export const POST = async (req: Request) => {
  try {
    const body = (await req.json()) as Partial<NewTaskInput>;

    const mode = sanitizeMode(body.mode);
    const isChat = mode === "chat";

    // chat 模式 title/repo/链接全选填；task 模式 title 必填、飞书链接选填（空=日常轻量态）
    if (!isChat) {
      if (!isNonEmptyString(body.title)) {
        return NextResponse.json({ error: "title 必填" }, { status: 400 });
      }
    }

    const repoPaths = sanitizeRepoPaths(body.repoPaths);
    // UNC / WSL / 非本机磁盘仓库：创建处就拒并写明原因（Q4-01）。放行的话后面 repo-branches / repo-remote-meta
    // 都会 400（R12-01 守卫），任务却已建出来、表单只显示「非 git 仓库」，用户不知道为什么
    const rejectedRepo = firstNonLocalRepoPath(repoPaths);
    if (rejectedRepo) {
      return NextResponse.json({ error: rejectedRepo.reason }, { status: 400 });
    }
    if (!isChat && repoPaths.length === 0) {
      return NextResponse.json(
        { error: "repoPaths 至少 1 个仓库" },
        { status: 400 },
      );
    }

    // 非法编号早报错、别默默丢弃（口径跟 PATCH /api/tasks/[id] 一致：
    // 一边 400 一边静默回退派生值的话，用户只在其中一个入口能发现自己填错了）
    if (isNonEmptyString(body.reqId) && !isValidReqId(body.reqId)) {
      return NextResponse.json(
        { error: "需求编号只能用字母数字与 . _ -、且以字母数字开头" },
        { status: 400 },
      );
    }

    const provider =
      typeof body.provider === "string" && body.provider.trim()
        ? body.provider.trim()
        : undefined;
    if (mode === "task" && isAntigravityProvider(provider)) {
      return NextResponse.json(
        { error: ANTIGRAVITY_TASK_MODE_UNSUPPORTED_MESSAGE },
        { status: 400 },
      );
    }

    // chat 模式未填 title 时补占位「对话 · MM-DD HH:mm」（侧栏窄、标题尽量短；
    // 用户发首条消息后由 chat-reply 用 deriveChatTitleFromMessage 覆盖、单一源见 task-display）
    const title = isNonEmptyString(body.title)
      ? body.title.trim()
      : isChat
        ? buildPlaceholderChatTitle()
        : "";

    const task = await createTask({
      title,
      repoPaths,
      mode,
      workRole:
        USER_ROLES.includes(body.workRole as UserRole)
          ? (body.workRole as UserRole)
          : undefined,
      repoBaseBranches: sanitizeRepoBranchMap(body.repoBaseBranches),
      repoFeatureBranches: sanitizeRepoBranchMap(body.repoFeatureBranches),
      // V0.6.25 修 pre-existing bug：V0.6.7 的 test/dev/模板 三个 per-repo 快照之前在 route 层漏接、
      // new-task-dialog 快照了但没落库（ship 提测目标分支一直回退 default test）、一并补上
      repoTestBranches: sanitizeRepoBranchMap(body.repoTestBranches),
      repoDevBranches: sanitizeRepoBranchMap(body.repoDevBranches),
      repoBranchTemplates: sanitizeRepoBranchMap(body.repoBranchTemplates),
      feishuStoryUrl: isNonEmptyString(body.feishuStoryUrl)
        ? body.feishuStoryUrl.trim()
        : undefined,
      // wk 需求编号（手填、可空）——非法字面上面已 400；createTask 里的 normalizeReqId 仍兜一道
      reqId: isNonEmptyString(body.reqId) ? body.reqId.trim() : undefined,
      disabledMcpServers:
        Array.isArray(body.disabledMcpServers) &&
        body.disabledMcpServers.every((s) => typeof s === "string")
          ? body.disabledMcpServers
          : undefined,
      // V0.10：隔离开关（缺省 task 默认 true）；无飞书链接时 createTask 内强制 false
      isolateWorktree:
        typeof body.isolateWorktree === "boolean"
          ? body.isolateWorktree
          : undefined,
      model: body.model,
      provider,
    });
    // v1.1.x 提速：隔离工作区后台预热（fire-and-forget、chat / 非隔离任务内部 no-op）——
    // worktree 首建 + 依赖克隆不再算进第一次推进的等待时间
    prewarmTaskWorkspace(task.id);
    return NextResponse.json({ task }, { status: 201 });
  } catch (err) {
    // config.json 读不出来、无法确认只读仓标记：暂时性故障、重试可恢复 → 503，不是服务端 bug 的 500。
    // `error` 放给人看的文案（前端 task-store 把它当 Error.message、各调用方 toast 直接显示），
    // 稳定错误码另放 `code`（task-store 会透传成 ApiRequestError.code）
    if (err instanceof SettingsUnreadableError) {
      console.warn("[POST /api/tasks] 读取设置失败、已取消创建任务");
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus },
      );
    }
    console.error("[POST /api/tasks] failed", err);
    return NextResponse.json({ error: "create_failed" }, { status: 500 });
  }
};
