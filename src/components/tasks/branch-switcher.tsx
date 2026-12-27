"use client";

/**
 * BranchSwitcher：统一的分支指示 + 切换下拉（2026-08，由 ChatBranchPicker /
 * RepoBranchSwitch 合并而来）
 *
 * 两种形态：
 * - variant="select"：chat 输入条上方的下拉按钮（GitBranch 图标 + 当前分支 + 箭头、
 *   边框 select 样式）；仅当工作目录确认是 git 仓才显示
 * - variant="chip"：task 项目卡片内的轻量 chip（图标 + 等宽分支名、无边框）
 *
 * 两种模式：
 * - 不传 repoPath = chat 单仓（repoPaths[0]、无 worktree 概念、非 git 仓隐藏）
 * - 传 repoPath = task 按仓（worktree 感知；worktree 未建好时弹层只提示、禁切）
 *
 * 弹层：可选顶部警告（warning prop）+ 搜索 + 分支列表 + checkout。
 * 约束：running 时禁用（后端也会 409 兜底）；切分支不改 task 字段、只动 git 工作区。
 *
 * 被其他工作树占用的分支（state.occupied：任务隔离工作区 / 手动 git worktree add 的目录，
 * 含「主仓占着 main」）：git 不让同一分支同时检出到两处，点了只会拿到一条 fatal。
 * 所以这些行置灰、名字下面写明占在哪，hover 的 Tooltip 给完整路径和处理办法——
 * 而不是列成普通可点项、点完才 toast 一段 git 原文（还随系统语言变）。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  GitBranch,
  Loader2,
  RefreshCw,
  Search,
} from "lucide-react";
import { toast } from "sonner";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { dispatchGitBranchChanged } from "@/lib/changes/events";
import {
  occupantOf,
  occupiedBranchHint,
  occupiedBranchMessage,
} from "@/lib/git-branch-occupancy";
import { checkoutTaskBranch, fetchTaskBranches } from "@/lib/task-store";
import { isTestingRequirementTask } from "@/lib/testing-task";
import type { GitBranchState, Task } from "@/lib/types";
import { normalizeRepoPath } from "@/lib/sidebar-groups";
import { cn } from "@/lib/utils";

interface Props {
  task: Task;
  /** 缺省 = chat 单仓（repoPaths[0]）；传值 = task 按仓切换 */
  repoPath?: string;
  variant: "select" | "chip";
  /** 弹层顶部警告（如「切到非任务相关分支…」）；空 = 不显示 */
  warning?: string;
}

/** 未拉取前先用 task 记录的静态分支兜底（gitBranches 优先、测试任务用 repoFeatureBranches）。
 * 路径比对与侧栏分组共用 normalizeRepoPath（去尾斜杠 + 小写），否则 mac 上同仓两写法
 * 分到一组、chip 兜底却认成两个仓，fallback 拿不到显示“游离 HEAD”。 */
const staticBranchOf = (task: Task, repoPath: string): string | null => {
  const git = task.gitBranches?.find(
    (b) => normalizeRepoPath(b.repoPath) === normalizeRepoPath(repoPath),
  );
  if (git?.name) return git.name;
  if (isTestingRequirementTask(task)) {
    // key 同样规范化比对（与上面同因）
    const hit = Object.keys(task.repoFeatureBranches ?? {}).find(
      (k) => normalizeRepoPath(k) === normalizeRepoPath(repoPath),
    );
    const feature = (
      hit ? task.repoFeatureBranches?.[hit] : undefined
    )?.trim();
    if (feature) return feature;
  }
  return null;
};

export const BranchSwitcher = ({ task, repoPath, variant, warning }: Props) => {
  const [state, setState] = useState<GitBranchState | null>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  // 远端拉取中（打开下拉自动拉一次 + 底部手动按钮；后台节流刷新不带 fetch）
  const [refreshing, setRefreshing] = useState(false);
  // 列表加载失败信息：有它才说明「不是没分支、是没拉到」，给重试入口用
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // 分支状态刷新节流（运行中 task.updatedAt 高频变化，git 读取不跟着每事件刷）
  const lastFetchAtRef = useRef(0);
  // 打开自动远端 fetch 节流：同一任务同仓 5 分钟内拉过就不再打远端（弱网下每次打开转半天），
  // 手动「拉取最新分支」按钮不受限；研发刚推分支的场景点一次按钮即可
  const lastRefreshRef = useRef<{
    taskId: string;
    repo: string | undefined;
    at: number;
  } | null>(null);
  const REFRESH_THROTTLE_MS = 5 * 60 * 1000;
  const lastTaskIdRef = useRef<string | undefined>(undefined);

  // 运行中一律锁：分支切换会扰乱 agent 正在用的工作区，服务端 branches route 会回 409
  //（保活挂着时这一轮仍然持有会话与工作区，所以**不**跟 keepAliveIdle 放——另几项靠懒重启生效、它不是）
  const running = task.runStatus === "running";
  // task 隔离 worktree 未建好：只读提示、禁止切换
  const worktreeMissing = state?.worktreeMissing === true;
  // 拉取前 / 拉取失败时的展示兜底（chip 形态用；select 只在确认是 git 仓后显示）
  const fallback = repoPath ? staticBranchOf(task, repoPath) : null;

  useEffect(() => {
    let alive = true;
    const now = Date.now();
    const switchedTask = lastTaskIdRef.current !== task.id;
    lastTaskIdRef.current = task.id;
    // 切 task → 立即刷；同任务按 updatedAt 节流（2s 一次）——
    // worktree 中途从 detached 变成正式分支时 chip 必须跟上（曾实测一直停在「游离 HEAD」）。
    // 只有请求真正落地才更新 lastFetchAtRef：React StrictMode 首次 mount 会立刻 cleanup(alive=false)，
    // 若在请求前就写 lastFetchAtRef，二次 mount 会命中 2s 节流并永久停在骨架屏（#13d）。
    if (!switchedTask && now - lastFetchAtRef.current < 2000) return;
    if (switchedTask) {
      lastFetchAtRef.current = 0;
      setState(null);
      setLoadError(null);
    }
    void fetchTaskBranches(task.id, repoPath)
      .then((s) => {
        if (alive) {
          lastFetchAtRef.current = Date.now();
          setState(s);
          setLoadError(null);
        }
      })
      .catch((err) => {
        if (alive) {
          lastFetchAtRef.current = Date.now();
          setState(null);
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      alive = false;
    };
  }, [task.id, task.runStatus, task.updatedAt, repoPath]);

  // 打开下拉 / 点刷新按钮时拉远端（后台节流刷新不带 fetch，别每几秒打一次远端）
  const handleRefresh = async (silent: boolean) => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const s = await fetchTaskBranches(task.id, repoPath, { refresh: true });
      setState(s);
      setLoadError(null);
      // 手动拉过也记一次，省得紧接着打开再打一遍
      lastRefreshRef.current = { taskId: task.id, repo: repoPath, at: Date.now() };
    } catch (err) {
      if (!silent) toast.error(`拉取最新分支失败：${(err as Error).message}`);
    } finally {
      setRefreshing(false);
    }
  };

  const filtered = useMemo(() => {
    const all = state?.branches ?? [];
    const q = query.trim().toLowerCase();
    return q ? all.filter((b) => b.toLowerCase().includes(q)) : all;
  }, [state?.branches, query]);

  // select（chat）：确认是 git 仓才显示完整下拉；加载失败时给重试入口——
  // 空闲任务 updatedAt 不变、effect 不重跑，失败一次就永远隐身，必须留个手柄。
  // chip（task）：有静态兜底时也显示（如 worktree 未建）
  if (variant === "select" && !state?.isRepo && loadError) {
    return (
      <Tooltip content={`分支列表加载失败（${loadError}），点重试`}>
        <span className="inline-flex min-w-0">
          <button
            type="button"
            onClick={() => void handleRefresh(false)}
            disabled={refreshing}
            className="flex h-7 max-w-56 items-center gap-1.5 rounded-lg border border-dashed border-input bg-transparent px-2.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {refreshing ? (
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
            ) : (
              <GitBranch className="size-3.5 shrink-0" />
            )}
            <span className="flex-1 text-left">分支加载失败，重试</span>
          </button>
        </span>
      </Tooltip>
    );
  }
  if (variant === "select" && !state && !loadError) {
    // 加载期占位：refresh 先 fetch（最长 20s），整块 return null 会让表单布局跳一下
    return (
      <span className="inline-flex min-w-0">
        <span
          aria-hidden
          className="flex h-7 max-w-56 items-center gap-1.5 rounded-lg border border-input bg-transparent px-2.5 text-xs text-muted-foreground"
        >
          <GitBranch className="size-3.5 shrink-0 animate-pulse motion-reduce:animate-none" />
          <span className="h-3 w-20 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        </span>
      </span>
    );
  }
  if (variant === "select" ? !state?.isRepo : state && !state.isRepo && !fallback) {
    return null;
  }

  const label = state?.current ?? fallback ?? "(游离 HEAD)";

  const handleCheckout = async (branch: string) => {
    if (branch === state?.current) {
      setOpen(false);
      return;
    }
    setSaving(true);
    try {
      const next = await checkoutTaskBranch(task.id, branch, repoPath);
      setState(next);
      setOpen(false);
      toast.success(`已切到分支 ${branch}`);
      // 代码改动面板 / chip 跟着切到新分支的改动（不用等下一次轮询或窗口聚焦）
      dispatchGitBranchChanged(task.id);
    } catch (err) {
      toast.error(`切分支失败：${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setQuery("");
      requestAnimationFrame(() => searchRef.current?.focus());
      // 打开即拉远端：研发刚推的分支不 fetch 本地根本没有；同任务同仓 5 分钟内拉过则跳过
      const now = Date.now();
      const last = lastRefreshRef.current;
      if (
        last &&
        last.taskId === task.id &&
        last.repo === repoPath &&
        now - last.at < REFRESH_THROTTLE_MS
      ) {
        return;
      }
      lastRefreshRef.current = { taskId: task.id, repo: repoPath, at: now };
      void handleRefresh(true);
    }
  };

  const tooltip =
    variant === "select"
      ? `当前分支：${label}`
      : running
        ? "agent 运行中、停下才能切分支"
        : label;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {/* PopoverTrigger.render 必须是可交互 DOM；Tooltip 包外层 span（同 combobox / 收件箱坑） */}
      <Tooltip content={tooltip}>
        <span className="inline-flex min-w-0">
          <PopoverTrigger
            render={
              <button
                type="button"
                disabled={running || saving}
                className={cn(
                  variant === "select"
                    ? "flex h-7 max-w-56 items-center gap-1.5 rounded-lg border border-input bg-transparent px-2.5 text-xs outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30 dark:hover:bg-input/50"
                    : "inline-flex max-w-36 shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:bg-muted/50 focus-visible:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                {saving ? (
                  <Loader2
                    className={cn(
                      "shrink-0 animate-spin",
                      variant === "select" ? "size-3.5" : "size-3",
                    )}
                  />
                ) : (
                  <GitBranch
                    className={cn(
                      "shrink-0 text-muted-foreground",
                      variant === "select" ? "size-3.5" : "size-3",
                    )}
                  />
                )}
                <span
                  className={cn(
                    "min-w-0 truncate font-mono",
                    variant === "select" && "flex-1 text-left",
                  )}
                >
                  {label}
                </span>
                {variant === "select" && (
                  <ChevronDown className="pointer-events-none size-3.5 shrink-0 text-muted-foreground" />
                )}
              </button>
            }
          />
        </span>
      </Tooltip>
      <PopoverContent align="start" sideOffset={6} className="w-80 p-0">
        {worktreeMissing ? (
          <div className="flex items-start gap-1.5 px-2.5 py-3 text-[11px] leading-relaxed text-muted-foreground">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span>worktree 尚未就绪，暂不能切换分支。</span>
          </div>
        ) : (
          <>
            {/* 切换前警告（可选） */}
            {warning && (
              <div className="flex items-start gap-1.5 border-b border-warning/40 bg-warning/10 px-2.5 py-2 text-[11px] leading-relaxed text-warning">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>{warning}</span>
              </div>
            )}
            <div className="flex items-center gap-2 border-b px-2.5 py-2">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索分支…"
                className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
              />
            </div>
            <ul className="max-h-72 overflow-y-auto p-1">
              {filtered.length === 0 ? (
                <li className="px-2 py-6 text-center text-xs text-muted-foreground">
                  没有匹配「{query}」的分支
                </li>
              ) : (
                filtered.map((b) => {
                  const selected = b === state?.current;
                  // 被其他工作树占着：git 不让同一分支同时检出到两处、点了只会报 fatal，
                  // 所以不可点并写明原因。当前分支服务端本就不算占用，这里再挡一层只是防御。
                  const occupant = selected
                    ? undefined
                    : occupantOf(state?.occupied, b);
                  const row = (
                    <button
                      type="button"
                      // 拉取中禁切：静默 fetch --prune（最长 20s）和 checkout 同目录并发会撞 index.lock
                      disabled={saving || refreshing}
                      // 占用态用 aria-disabled、不用原生 disabled：原生禁用的按钮收不到 hover / 焦点，
                      // 挂在它上面的 Tooltip（完整路径 + 怎么办）就出不来；点击由下面的守卫挡掉
                      aria-disabled={occupant ? true : undefined}
                      onClick={() => {
                        if (occupant) return;
                        void handleCheckout(b);
                      }}
                      className={cn(
                        "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                        // 占用行不 hover 高亮：高亮等于暗示「可点」
                        occupant
                          ? "cursor-not-allowed text-muted-foreground"
                          : "hover:bg-accent",
                        selected && "bg-selected text-selected-foreground",
                      )}
                    >
                      <Check
                        className={cn(
                          "mt-0.5 size-3.5 shrink-0",
                          selected ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block wrap-anywhere font-mono">
                          {b}
                        </span>
                        {occupant && (
                          <span className="mt-0.5 block text-[11px] leading-snug">
                            {occupiedBranchHint(occupant)}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                  return (
                    <li key={b}>
                      {occupant ? (
                        <Tooltip
                          content={occupiedBranchMessage(b, occupant)}
                          side="right"
                        >
                          {row}
                        </Tooltip>
                      ) : (
                        row
                      )}
                    </li>
                  );
                })
              )}
            </ul>
            <div className="flex items-center gap-2 border-t px-2.5 py-2">
              <button
                type="button"
                onClick={() => void handleRefresh(false)}
                disabled={refreshing || saving}
                className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("size-3.5", refreshing && "animate-spin")}
                />
                {refreshing ? "正在拉取…" : "拉取最新分支"}
              </button>
              <span className="text-[11px] text-muted-foreground">
                含远端新分支
              </span>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
};
