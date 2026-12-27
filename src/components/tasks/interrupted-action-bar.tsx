"use client";

import { useRef, useState } from "react";
import { Check, Copy, Loader2, MessageSquare, RotateCcw, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import {
  planResumeInterruptedAction,
  type ResumeAdvanceInput,
  type ResumeTaskView,
} from "@/lib/resume-interrupted-action";
import { actionDisplayLabel } from "@/lib/task-display";
import { cn } from "@/lib/utils";

interface Props {
  /** 任务（传整个 Task 即可）：显示与否、还原什么参数都由 planResumeInterruptedAction 判，本组件不碰判定细节 */
  task: ResumeTaskView;
  /**
   * 点「按原参数重跑」（含二次确认通过）后的提交函数：页面把它接到既有的推进提交链路（handleAdvance 同一条），
   * 提交失败的善后（toast / 开推进弹窗）也在页面里做，本组件只负责「点了才发起」。
   */
  onResume: (input: ResumeAdvanceInput) => Promise<void>;
  /** 页面级推进在途（顶部「推进」按钮的 loading 态）：此时禁用，防叠跑 */
  busy?: boolean;
  className?: string;
}

/**
 * 「上次 Action 被服务重启打断」提示条（#07b 语义拆分）：
 * - 明确区分「接着聊（回到输入框补充指令）」与「按原参数重跑（新开一个 action）」
 * - 展示中断原因、原动作编号与模型信息
 * - 支持一键复制脱敏交接说明，便于人工核对或粘贴给同事
 */
export const InterruptedActionBar = ({
  task,
  onResume,
  busy = false,
  className,
}: Props) => {
  const { confirm } = useDialog();
  const [resuming, setResuming] = useState(false);
  const [copied, setCopied] = useState(false);
  const resumingRef = useRef(false);
  const plan = planResumeInterruptedAction(task);
  const planRef = useRef(plan);
  planRef.current = plan;

  if (!plan) return null;
  const { action } = plan;
  const actionTitle = `#${action.n} ${actionDisplayLabel(action)}`;
  const modelName = plan.input.model?.id?.trim() ?? "";

  const handleResume = async () => {
    if (resumingRef.current) return;
    resumingRef.current = true;
    setResuming(true);
    try {
      if (plan.confirm) {
        const ok = await confirm({ ...plan.confirm, defaultFocus: "cancel" });
        if (!ok) return;
        if (planRef.current?.action.id !== action.id) {
          toast.info("任务状态已变化，已取消重跑");
          return;
        }
      }
      await onResume(plan.input);
    } finally {
      resumingRef.current = false;
      setResuming(false);
    }
  };

  const handleFocusChat = () => {
    const el = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-composer-input="true"], textarea[placeholder*="输入"]',
    );
    if (el) {
      el.focus();
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      toast.info("可直接在下方输入框继续与 AI 对话");
    }
  };

  const handleCopyHandoff = async () => {
    const lines = [
      `【中断交接】${actionTitle}`,
      `中断原因：服务重启导致 agent 停止`,
      ...(modelName ? [`原使用模型：${modelName}`] : []),
      `建议处理：先核对当前工作区文件与最近输出，再决定在下方输入框接着聊，或按原参数新开一轮重跑。`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      toast.success("已复制简短交接说明");
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  return (
    <div
      role="note"
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-foreground",
        className,
      )}
    >
      <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{actionTitle}</span>{" "}
        因服务重启中断，agent 已停止
        {modelName ? (
          <span className="ml-1.5 text-muted-foreground">（原模型：{modelName}）</span>
        ) : null}
        。
      </p>
      <div className="flex shrink-0 items-center gap-1.5">
        <Tooltip content="复制脱敏交接说明（不含密钥）">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void handleCopyHandoff()}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            交接说明
          </Button>
        </Tooltip>
        <Tooltip content="回到下方输入框，基于当前进度继续对话">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={handleFocusChat}
          >
            <MessageSquare className="size-3.5" aria-hidden="true" />
            接着聊
          </Button>
        </Tooltip>
        <Tooltip content="用上次的指令和参数新开一个 action 重跑">
          <Button
            type="button"
            size="xs"
            disabled={resuming || busy}
            onClick={() => void handleResume()}
          >
            {resuming ? (
              <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <RotateCcw aria-hidden="true" />
            )}
            按原参数重跑
          </Button>
        </Tooltip>
      </div>
    </div>
  );
};
