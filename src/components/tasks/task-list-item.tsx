"use client";

/**
 * 侧栏 / 欢迎页共用的「任务行」（V0.8 侧栏导航）
 *
 * 精简一行：行首指示 + 标题（truncate + hover tooltip 补全）。
 * 当前任务高亮（左侧强调竖条 + 底色）。行尾 hover 出「置顶 / 归档」操作；
 * 已置顶时置顶按钮常显高亮（既是状态标记、又是取消入口）。
 *
 * 行首指示按 runStatus 三态切换（复用同一个槽位、不回到「满屏色点」）：
 *  - running + 有未答提问（等你回答，runStatus 仍是 running）→ 琥珀色脉冲点「待回答」，不转圈（R3-03）
 *  - running       → 转圈（多任务并行时一眼看出哪个 AI 在跑）
 *  - 主 AI 已说完但后台子代理还在跑 → 同样转圈（见 task-background；否则会被画成空闲）
 *  - awaiting_user 且**真有事等你**（task 模式、action 等审阅 / ask 等答案）→ 琥珀色脉冲点
 *  - 其余（idle / error / chat 静息 / approve 后静息）→ 类型图标（对话气泡 / 任务清单）
 * （error 不特殊标：断线类 error 常见、标了反而噪声。）
 *
 * V0.11.x 收窄琥珀点（用户点名「黄点什么时候才会消失」）：V0.11 后 chat 每轮说完、
 * task 交卷等 ack 都停在 awaiting_user——老条件下侧栏几乎满屏常亮黄点、失去注意力信号价值。
 * 现在只有「需要你行动」才亮：等你审阅（awaiting_ack）或 agent 提问等答案（action 还 running）。
 * chat 静息（你一句我一句的正常状态）不亮。
 *
 * 2026-07-20 grok 化（chat 行专属、task 行不回归）：可选重命名（菜单）、
 * 置顶区上/下移、相对时间（标题同行靠右、hover 让位给按钮——副行占高被用户否）。
 * task（工作台）行保持原样：静息单行只标题、活跃才出监控行。
 */

import Link from "next/link";
import { useCallback, useSyncExternalStore } from "react";
import {
  Archive,
  Brain,
  ListTodo,
  Loader2,
  MessageCircle,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Pin,
} from "lucide-react";

import { Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatRelative } from "@/lib/task-display";
import { isLightweightDailyTask } from "@/lib/lightweight-task";
import { isAwaitingAnswer, taskStageLine } from "@/lib/task-stage-line";
import { KEEP_ALIVE_LABEL } from "@/lib/task-header-status";
import { hasBackgroundSubagents } from "@/lib/task-background";
import { cn } from "@/lib/utils";
import { getTaskSeenAt } from "@/lib/view-memory";
import type { TaskSummary } from "@/lib/types";
import { Badge } from "@/components/ui/badge";

/** 同页 markTaskSeen 后派发，驱动侧栏重读 localStorage（storage 事件只跨 tab） */
export const TASK_SEEN_EVENT = "flowship:task-seen";

const subscribeTaskSeen = (onStoreChange: () => void) => {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(TASK_SEEN_EVENT, onStoreChange);
  window.addEventListener("storage", onStoreChange);
  return () => {
    window.removeEventListener(TASK_SEEN_EVENT, onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
};

/** 订阅已读时间戳：markTaskSeen 写 localStorage 后侧栏能立刻熄灭琥珀点 */
const useTaskSeenAt = (taskId: string): number => {
  const getSnapshot = useCallback(() => getTaskSeenAt(taskId), [taskId]);
  return useSyncExternalStore(subscribeTaskSeen, getSnapshot, () => 0);
};

// v1.0.x 监控行降噪（用户实测「有了那么多状态反而更杂乱」）：
// **只有活跃态才出第二行**——运行中 / 待确认 / 待回答 / 待输入；空闲 / 静息 / 失败一律单行只标题。
// 判定逻辑见 @/lib/task-stage-line（可单测）。

const TONE_CLASS: Record<"run" | "wait", string> = {
  run: "text-primary",
  // wait = 「等你行动」信号族、跟琥珀点 / 答题卡同一个品牌色
  wait: "text-brand",
};

// 行首指示：runStatus 优先（运行 / 等你回复）、否则回退类型图标。
// 所有形态统一 size-3.5 占位、保证各行标题左缘对齐。
const LeadingIndicator = ({
  task,
  seenAt,
}: {
  task: TaskSummary;
  seenAt: number;
}) => {
  // AI 提问等你回答（runStatus 仍是 running、前台 curl 在阻塞）：画「等你」的琥珀点，不转圈——
  // 转圈会说「AI 在干活」，与状态行 / 头部徽标 / 本行第二行的「待回答」矛盾（R3-03）
  if (isAwaitingAnswer(task)) {
    return (
      <span
        className="flex size-3.5 shrink-0 items-center justify-center"
        aria-label="待回答"
      >
        <span className="size-2 rounded-full bg-brand" />
      </span>
    );
  }
  // 「答完保持连接」挂着等你说话：**不能转圈**（那会说「AI 在干活」）——
  // 换成「会话等你开口」的图标（不是 loading），与第二行「会话保持中」同口径。
  if (task.keepAliveIdle) {
    return (
      <MessagesSquare
        className="size-3.5 shrink-0 text-brand"
        aria-label={KEEP_ALIVE_LABEL}
      />
    );
  }
  // AI 正在跑：转圈
  if (task.runStatus === "running") {
    return (
      <Loader2
        className="size-3.5 shrink-0 animate-spin text-info"
        aria-label="AI 运行中"
      />
    );
  }
  // 主 AI 说完了、但派到后台的子代理还在干：同样转圈，别画成空闲
  // （runStatus 此刻已是 awaiting_user / idle，只看它会让用户以为「都结束了」）
  if (hasBackgroundSubagents(task)) {
    return (
      <Loader2
        className="size-3.5 shrink-0 animate-spin text-info"
        aria-label="子代理后台运行中"
      />
    );
  }
  // 真有事等你才亮琥珀点（task 模式限定、见文件头 V0.11.x 收窄说明）：
  // - awaiting_ack 且**未读**（v1.1.x：看过详情即清、跟监控行同判定）
  // - hasPendingAsk：agent 提问等答案
  // - action 仍 running 且无 ask：断掉「待输入」——也值得一眼看见、可说话唤醒
  const needsAttention =
    task.runStatus === "awaiting_user" &&
    task.mode !== "chat" &&
    ((task.lastActionStatus === "awaiting_ack" &&
      seenAt < task.updatedAt) ||
      !!task.hasPendingAsk ||
      task.lastActionStatus === "running");
  if (needsAttention) {
    return (
      <span
        className="flex size-3.5 shrink-0 items-center justify-center"
        aria-label="等待你处理"
      >
        <span className="size-2 rounded-full bg-brand" />
      </span>
    );
  }
  // 空闲 / 失败：类型图标（对话 = 气泡、任务 = 清单）
  const Icon = task.mode === "chat" ? MessageCircle : ListTodo;
  return (
    <Icon className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
  );
};

/** 置顶重排已下线（2026-09-09）：行内上/下移箭头跟标题/时间挤在一起、首行 disabled 态还会常显半透明，\n * 用户点名去掉；置顶只保留钉住语义、新置顶追加末尾，序仍走 view-memory。 */
interface TaskListItemProps {
  task: TaskSummary;
  active?: boolean;
  // 点击导航后回调（侧栏可借此做收起等；不传则纯跳转）
  onNavigate?: () => void;
  // 传则行尾 hover 出归档按钮（点即归档、无确认，找回去会话管理页）
  onArchive?: (task: TaskSummary) => void;
  // 归档中禁用（防双击连发）
  archiveDisabled?: boolean;
  // 传则行尾出置顶按钮（已置顶常显高亮、未置顶 hover 出；切换由调用方处理）
  onPin?: (task: TaskSummary) => void;
  // 侧栏重命名（菜单「重命名」；双击入口已砍——误触且会先导航）；不传则无入口
  onRename?: (task: TaskSummary) => void;
  // 侧栏会话级无记忆开关（「此对话不用记忆」/「恢复此对话记忆」）
  onToggleMemory?: (task: TaskSummary) => void;
  // 同名任务/对话较多时由侧栏注入消歧后缀（如日期 + 短 ID，#02c）
  duplicateHint?: string;
}

export const TaskListItem = ({
  task,
  active,
  onNavigate,
  onArchive,
  archiveDisabled,
  onPin,
  onRename,
  onToggleMemory,
  duplicateHint,
}: TaskListItemProps) => {
  const canToggleMemory =
    !!onToggleMemory && task.mode === "chat" && !task.feishuGroupChatId?.trim();
  const memoryOff = Boolean(task.memoryExcluded || task.memoryTemporary);
  const hasMenu = !!onRename || canToggleMemory;
  const hasActions = !!(onPin || onArchive || hasMenu);
  // 订阅已读：打开详情 markTaskSeen 后本行立刻重算、熄灭琥珀点
  const seenAt = useTaskSeenAt(task.id);
  // v1.0：task 行的「阶段 · 状态」监控行（chat 行为 null）
  const stageLine = taskStageLine(task, seenAt);
  // 相对时间副行仅 chat 行（grok 化）；task 行保持工作台原样——静息单行只标题、不占空间
  const subtitle = task.mode === "chat" ? formatRelative(task.updatedAt) : null;

  // 行尾按钮数决定右 padding（避免标题被盖）。按钮最多 3 个（置顶/菜单/归档），
  // >=4 分支走不到，已清理，只留 >=3。
  const actionCount = (onPin ? 1 : 0) + (hasMenu ? 1 : 0) + (onArchive ? 1 : 0);
  const prClass =
    actionCount >= 3 ? "pr-20" : hasActions ? "pr-14" : "pr-2";

  return (
    // data-task-id：侧栏据此把「当前打开的行」滚进可视区（见 app-sidebar 的滚动定位）
    <div className="group/item relative" data-task-id={task.id}>
      {/* 当前任务：左侧 2px 强调竖条（对标 Cursor / Linear 的 active 指示） */}
      {active && (
        <span className="absolute inset-y-1 left-0 z-10 w-0.5 rounded-full bg-primary" />
      )}
      <Link
        href={`/tasks/${task.id}`}
        onClick={onNavigate}
        className={cn(
          "flex min-w-0 items-start gap-2 rounded-md py-1.5 pl-3 text-sm no-underline transition-colors",
          prClass,
          active
            ? "bg-selected font-medium text-selected-foreground"
            : "text-foreground hover:bg-muted/50",
        )}
      >
        {/* 行首指示：runStatus（运行中 / 等你回复）优先、否则类型图标——顶对齐两行 */}
        <span className="mt-0.5">
          <LeadingIndicator task={task} seenAt={seenAt} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {/* 标题 truncate + hover tooltip 补全完整标题（侧栏窄、长标题看不全） */}
          <span className="flex min-w-0 items-center gap-1">
            <Tooltip content={duplicateHint ? `${task.title}（${duplicateHint}）` : task.title}>
              <span className="min-w-0 truncate leading-tight">{task.title}</span>
            </Tooltip>
            {duplicateHint && (
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground/75">
                {duplicateHint}
              </span>
            )}
            {/* 无飞书链接 = 日常轻量态；中性色小徽标、与对话行「对话」徽标同量级 */}
            {task.mode !== "chat" && isLightweightDailyTask(task) && (
              <Badge variant="secondary" size="xs" className="font-normal">
                日常
              </Badge>
            )}
          </span>
          {/* task 活跃态：阶段 · 状态；其余单行只标题 */}
          {stageLine && (
            <span className="flex min-w-0 items-center gap-1 text-[11px] leading-none">
              <span className="min-w-0 truncate text-muted-foreground">
                {stageLine.stage}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className={TONE_CLASS[stageLine.tone]}>{stageLine.status}</span>
            </span>
          )}
        </span>
      </Link>
      {/* chat 相对时间：吸行尾右侧（与 hover 按钮同槽——hover 时按钮浮现、时间隐去），
          不挤标题宽度（标题的右 padding 本来就为按钮槽留好了） */}
      {subtitle && (
        <span className="pointer-events-none absolute inset-y-0 right-2 my-auto flex h-4 items-center text-[11px] tabular-nums text-muted-foreground transition-opacity group-hover/item:opacity-0 group-has-[[data-popup-open]]/item:opacity-0">
          {subtitle}
        </span>
      )}
      {hasActions && (
        <div className="absolute inset-y-0 right-1 my-auto flex h-6 items-center gap-0.5">
          {onPin && (
            <Tooltip content={task.pinned ? "取消置顶" : "置顶"}>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => onPin(task)}
                aria-label={
                  task.pinned ? `取消置顶 ${task.title}` : `置顶 ${task.title}`
                }
                className={cn(
                  "size-6 transition-opacity",
                  task.pinned
                    ? "text-primary opacity-100"
                    : "text-muted-foreground opacity-0 hover:text-foreground group-hover/item:opacity-100 focus-visible:opacity-100",
                )}
              >
                <Pin className={cn("size-3.5", task.pinned && "fill-current")} />
              </Button>
            </Tooltip>
          )}
          {hasMenu && (
            <DropdownMenu>
              <Tooltip content="更多">
                <DropdownMenuTrigger
                  aria-label={`更多操作 ${task.title}`}
                  className={cn(
                    "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-opacity",
                    "opacity-0 hover:bg-accent hover:text-foreground group-hover/item:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring",
                    "data-popup-open:opacity-100",
                  )}
                >
                  <MoreHorizontal className="size-3.5" />
                </DropdownMenuTrigger>
              </Tooltip>
              <DropdownMenuContent align="end" side="bottom" className="min-w-36">
                {onRename && (
                  <DropdownMenuItem
                    onClick={() => onRename(task)}
                    className="gap-2"
                  >
                    <Pencil className="size-3.5" />
                    重命名
                  </DropdownMenuItem>
                )}
                {canToggleMemory && (
                  <DropdownMenuItem
                    onClick={() => onToggleMemory?.(task)}
                    className="gap-2"
                  >
                    <Brain className="size-3.5" />
                    {memoryOff ? "恢复此对话记忆" : "此对话不用记忆"}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onArchive && (
            <Tooltip content="归档">
              <span className="inline-flex">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onArchive(task)}
                  disabled={archiveDisabled}
                  aria-label={`归档 ${task.title}`}
                  className="size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/item:opacity-100 focus-visible:opacity-100 disabled:opacity-50"
                >
                  <Archive className="size-3.5" />
                </Button>
              </span>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
};
