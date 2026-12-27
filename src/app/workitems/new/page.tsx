"use client";

/**
 * 手动建任务页：看板「手动建任务」入口 + 收件箱「改bug」引流入口
 *
 * 手动路径：不经飞书排期预览——标题 / 飞书链接都手填（有些需求没排到甘特、看板上没有入口）。
 * 引流路径（2026-07-15）：收件箱 bug 无对应开发中任务时带 query 进来——
 *   ?fixBug=1&name=<bug 名>&url=<story 或 bug URL>&bugUrl=<bug URL>&storyName=<关联需求名>
 *   标题 / 飞书链接预填、创建成功后跳任务页深链打开推进弹窗（预选「改bug」、用户确认后启动）；
 *   预置 action / skill 被删 → confirm 重建后再跳深链。
 * 启动表单复用 TaskLaunchForm。
 */

import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Bug, Copy, FileText } from "lucide-react";
import { toast } from "sonner";

import { TaskLaunchForm } from "@/components/tasks/task-launch-form";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { LoadingState } from "@/components/ui/loading-state";
import { useDialog } from "@/hooks/use-dialog";
import { useMrInbox } from "@/hooks/use-mr-inbox";
import { useTaskList } from "@/hooks/use-task-list";
import {
  checkFixBugPreset,
  reinstallFixBugPreset,
} from "@/lib/fix-bug-advance";
import { safeHttpUrl } from "@/lib/workitem-link";
import type { Task } from "@/lib/types";

const ManualLaunchInner = () => {
  const router = useRouter();
  const sp = useSearchParams();
  const { upsertTask } = useTaskList();
  const { setSeen } = useMrInbox();
  const { confirm } = useDialog();

  // 收件箱「改bug」引流参数 + 对话/浏览器「整理为任务」预填参数（#16a / #12b）
  const fixBug = sp.get("fixBug") === "1";
  const bugName = sp.get("name") ?? "";
  const draftSnippet = (sp.get("draft") ?? "").trim();
  // query 里的链接会进 href / 落盘到任务：只放行 http(s)，拒绝 javascript: / data: 等
  const prefillUrl = safeHttpUrl(sp.get("url"));
  const bugUrl = safeHttpUrl(sp.get("bugUrl"));
  const storyName = sp.get("storyName") ?? undefined;
  const isFixBugFlow = fixBug && !!bugUrl;

  const handleCreated = (task: Task) => {
    upsertTask(task);
    if (!isFixBugFlow) {
      router.replace(`/tasks/${task.id}`);
      return;
    }
    // 创建后跳深链打开推进弹窗（预选改bug、用户确认后启动——不再自动 POST advance）
    void (async () => {
      try {
        let status = await checkFixBugPreset();
        if (status === "missing") {
          const ok = await confirm({
            title: "重建「改bug」预置？",
            description:
              "改bug 预置不可用。重建将恢复出厂版本（覆盖对该 action 的修改）。",
            confirmLabel: "重建",
          });
          if (!ok) {
            router.replace(`/tasks/${task.id}`);
            return;
          }
          await reinstallFixBugPreset();
          status = await checkFixBugPreset();
          if (status === "missing") {
            toast.error("重建后预置仍缺失、请到能力页检查");
            router.replace(`/tasks/${task.id}`);
            return;
          }
        }
        void setSeen(bugUrl, true);
        toast.success("任务已创建");
        const q = new URLSearchParams({
          advance: "fix-bug",
          bugTitle: bugName,
          bugUrl,
          ...(storyName ? { storyName } : {}),
        });
        router.replace(`/tasks/${task.id}?${q.toString()}`);
      } catch (err) {
        toast.error(
          `任务已创建、但打开改bug失败：${err instanceof Error ? err.message : String(err)}`,
        );
        router.replace(`/tasks/${task.id}`);
      }
    })();
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-5 overflow-y-auto px-6 py-5">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={() => router.push("/")} className="gap-1 px-2">
          <ArrowLeft className="size-4" />
          看板
        </Button>
        <Separator orientation="vertical" className="h-4" />
        <span className="text-sm text-muted-foreground">
          {isFixBugFlow ? "新建改bug任务" : "手动建任务"}
        </span>
      </div>

      {isFixBugFlow && (
        <div className="flex items-center gap-3 rounded-md border border-warning/30 bg-warning/5 px-4 py-3 text-sm">
          <Bug className="size-4 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">
            将修复：
            <a
              href={bugUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium hover:underline"
            >
              {bugName || bugUrl}
            </a>
            {storyName ? `（关联：${storyName}）` : ""}
          </span>
        </div>
      )}

      {!isFixBugFlow && draftSnippet && (
        <div className="rounded-md border border-border/70 bg-muted/25 px-4 py-3 text-xs">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <FileText className="size-3.5 text-muted-foreground" />
              带入的上下文摘录（建完任务后可直接粘到推进指令）
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                void navigator.clipboard
                  .writeText(draftSnippet)
                  .then(() => toast.success("已复制摘录"))
                  .catch(() => toast.error("复制失败"));
              }}
              className="gap-1"
            >
              <Copy className="size-3" />
              复制摘录
            </Button>
          </div>
          <p className="line-clamp-4 whitespace-pre-wrap text-muted-foreground">
            {draftSnippet}
          </p>
        </div>
      )}

      <TaskLaunchForm
        initialTitle={isFixBugFlow ? `改bug：${bugName}` : bugName}
        feishuStoryUrl={prefillUrl}
        onCreated={handleCreated}
      />
    </div>
  );
};

const ManualLaunchPage = () => (
  <Suspense fallback={<LoadingState variant="block" />}>
    <ManualLaunchInner />
  </Suspense>
);

export default ManualLaunchPage;
