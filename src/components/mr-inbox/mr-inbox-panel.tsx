"use client";

/**
 * 收件箱面板（公共组件、单一来源）
 *
 * 三分组：待测 MR / 我的 BUG / 待回归——按 settings.userRole 显隐。
 * 两处复用：顶栏 Popover + 任务详情提醒条（filterWorkItemId 只滤待测 MR）。
 */

import { useRef, useState, useEffect, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Bug,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  EyeOff,
  GitMerge,
  Inbox,
  Layers,
  RefreshCw,
  Undo2,
  Wrench,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { OverflowTooltip, Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyHint } from "@/components/ui/empty-hint";
import { LoadingState } from "@/components/ui/loading-state";
import { useDialog } from "@/hooks/use-dialog";
import { useMergeMr } from "@/hooks/use-merge-mr";
import {
  useMrInbox,
  type BugInboxEntry,
  type BugTransitionOption,
  type MrInboxEntry,
} from "@/hooks/use-mr-inbox";
import { useTaskList } from "@/hooks/use-task-list";
import { extractFeishuStoryId } from "@/lib/branch-template";
import {
  checkFixBugPreset,
  reinstallFixBugPreset,
} from "@/lib/fix-bug-advance";
import { getSettings } from "@/lib/local-store";
import {
  describeIgnoredEntry,
  type IgnoredEntry,
} from "@/lib/mr-inbox-ignored-meta";
import { describeRegressionTransition } from "@/lib/mr-inbox-messages";
import { formatInboxScanNotice } from "@/lib/mr-inbox-state";
import {
  buildStoryUrlFromBug,
  describeMrMergeStatus,
  inboxGroupsVisibleForRole,
  type InboxGroupId,
  type MrInboxMrDetail,
} from "@/lib/mr-inbox";
import { formatRelative } from "@/lib/task-display";
import { cn } from "@/lib/utils";
import { resolveTaskLookup } from "@/lib/workitem-link";

interface MrInboxPanelProps {
  /** 只显示指定工作项的待测 MR（任务详情提醒条） */
  filterWorkItemId?: string;
  className?: string;
}

/**
 * 小 chip（优先级 / 状态 / MR 可合性）。
 * 2026-07-28 胶囊家族收口：原来是手写 span 拼 `h-5 rounded-4xl` + 各自的 tone class，
 * 跟 Badge 长得一模一样；现在只做 tone → Badge variant 的映射，视觉单一来源在 Badge。
 */
const CHIP_VARIANT = {
  muted: "secondary",
  ok: "success",
  danger: "destructive",
  warn: "warning",
} as const;

const Chip = ({
  children,
  tone = "muted",
  title,
}: {
  children: ReactNode;
  tone?: keyof typeof CHIP_VARIANT;
  title?: string;
}) => (
  <Tooltip content={title ?? ""}>
    <Badge variant={CHIP_VARIANT[tone]}>
      {children}
    </Badge>
  </Tooltip>
);

/**
 * MR 可合性 chip（待测 MR 行 / 待回归 bug 行共用）。
 * 入参是 mr 对象本身，避免绑死 MrInboxEntry。
 */
const MrStatusChip = ({
  mr,
  mrError,
}: {
  mr?: MrInboxMrDetail | null;
  mrError?: string;
}) => {
  if (mrError) {
    return (
      <Chip tone="danger" title={mrError}>
        详情获取失败
      </Chip>
    );
  }
  if (!mr) return null;
  // N1-02：状态文案 / tone 由纯函数决定（草稿 / CI / 审批 / 讨论 / rebase / 阻塞各有各的话）
  const chip = describeMrMergeStatus(mr);
  return (
    <Chip tone={chip.tone} title={chip.hint}>
      {chip.label}
    </Chip>
  );
};

/** 分组标题 + 各自空态 */
const GroupSection = ({
  title,
  icon,
  count,
  emptyText,
  children,
}: {
  title: string;
  icon: ReactNode;
  count: number;
  emptyText: string;
  children: ReactNode;
}) => (
  <section className="flex flex-col">
    <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-muted-foreground">
      {icon}
      {title}
      {count > 0 && (
        <span className="font-normal tabular-nums">({count})</span>
      )}
    </div>
    {count === 0 ? (
      <div className="px-3 pb-2">
        <EmptyHint size="sm" align="center">
          {emptyText}
        </EmptyHint>
      </div>
    ) : (
      <ul className="px-1">{children}</ul>
    )}
  </section>
);

const SeenToggle = ({
  unread,
  onToggle,
}: {
  unread: boolean;
  onToggle: () => void;
}) => (
  <Button
    variant="ghost"
    size="sm"
    className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
    onClick={onToggle}
  >
    {unread ? (
      <>
        <Check className="size-3" />
        标已读
      </>
    ) : (
      <>
        <Undo2 className="size-3" />
        取消已读
      </>
    )}
  </Button>
);

/** 忽略按钮（与标已读同排同款 ghost；二次确认在调用方） */
const IgnoreButton = ({
  onIgnore,
  disabled = false,
}: {
  onIgnore: () => void;
  disabled?: boolean;
}) => (
  <Button
    variant="ghost"
    size="sm"
    className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
    disabled={disabled}
    onClick={onIgnore}
  >
    <EyeOff className="size-3" />
    忽略
  </Button>
);

/** 三组行共用：确认 → ignoreItem → toast（带「撤销」，S13-19：忽略不再是无法恢复的永久操作） */
const useIgnoreHandler = (url: string) => {
  const { ignoreItem, restoreIgnored } = useMrInbox();
  const { confirm } = useDialog();
  const [ignoring, setIgnoring] = useState(false);
  const ignoringRef = useRef(false);
  const handleIgnore = async () => {
    if (ignoringRef.current) return;
    ignoringRef.current = true;
    try {
      const ok = await confirm({
        title: "忽略此条？",
        description: "忽略后不再出现在收件箱（可在面板底部「已忽略」里恢复）。",
        destructive: true,
        confirmLabel: "忽略",
      });
      if (!ok) return;
      setIgnoring(true);
      const snapshot = await ignoreItem(url);
      toast.success("已忽略", {
        // 限时撤销入口；常驻恢复入口见面板底部「已忽略」
        duration: 8000,
        action: {
          label: "撤销",
          onClick: () => {
            void restoreIgnored(snapshot)
              .then(() => toast.success("已撤销忽略"))
              .catch((err) =>
                toast.error(
                  `撤销失败：${err instanceof Error ? err.message : String(err)}`,
                ),
              );
          },
        },
      });
    } catch (err) {
      toast.error(
        `忽略失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      ignoringRef.current = false;
      setIgnoring(false);
    }
  };
  return { ignoring, handleIgnore };
};

/**
 * 常驻「已忽略(N)」入口：折叠区块，列出已忽略条目 + 「恢复」（复用 restoreIgnored → DELETE /ignore）。
 * 旧数据没存标题时回落显示 url。数据来自 GET /api/mr-inbox/ignore，忽略 / 恢复后按 ignoredRev 重拉。
 */
const IgnoredSection = () => {
  const { restoreIgnored, ignoredRev } = useMrInbox();
  const [items, setItems] = useState<IgnoredEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [restoringUrl, setRestoringUrl] = useState<string | null>(null);
  const restoringRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/mr-inbox/ignore");
        if (!res.ok) return;
        const body = (await res.json()) as { items?: IgnoredEntry[] };
        if (!cancelled && Array.isArray(body.items)) setItems(body.items);
      } catch {
        // 列表只是辅助入口、拉不到就当没有
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ignoredRev]);

  if (items.length === 0) return null;

  const handleRestore = async (url: string) => {
    if (restoringRef.current) return;
    restoringRef.current = true;
    setRestoringUrl(url);
    try {
      await restoreIgnored({ url });
      toast.success("已恢复");
    } catch (err) {
      toast.error(
        `恢复失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      restoringRef.current = false;
      setRestoringUrl(null);
    }
  };

  return (
    <section className="flex flex-col border-t pt-1">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <EyeOff className="size-3.5" />
        已忽略
        <span className="font-normal tabular-nums">({items.length})</span>
        <ChevronDown
          className={cn("ml-auto size-3.5 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <ul className="px-1">
          {items.map((it) => {
            const { title, sub } = describeIgnoredEntry(it);
            return (
              <li
                key={it.url}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex text-xs">
                    <OverflowTooltip text={title} />
                  </div>
                  {sub && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {sub}
                    </div>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  disabled={restoringUrl !== null}
                  onClick={() => void handleRestore(it.url)}
                >
                  {restoringUrl === it.url ? (
                    <RefreshCw className="size-3 animate-spin" />
                  ) : (
                    <Undo2 className="size-3" />
                  )}
                  恢复
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};

const MrInboxRow = ({ entry }: { entry: MrInboxEntry }) => {
  const { data, setSeen } = useMrInbox();
  const { ignoring, handleIgnore } = useIgnoreHandler(entry.mrUrl);
  // 合并（确认框 + 请求 + 提示 + 防重入）与待回归行共用一份：hooks/use-merge-mr.ts
  const { merging, merge } = useMergeMr();
  const unread = entry.seenAtMs === null;

  const mrTitle =
    entry.mr?.title ||
    (() => {
      const m = entry.mrUrl.match(/([^/]+)\/-\/merge_requests\/(\d+)$/);
      return m ? `${m[1]} !${m[2]}` : entry.mrUrl;
    })();

  const handleMerge = () =>
    merge({
      mrUrl: entry.mrUrl,
      title: mrTitle,
      sourceBranch: entry.mr?.sourceBranch,
      targetBranch: entry.mr?.targetBranch,
      headSha: entry.mr?.headSha,
    });

  return (
    <li
      className={cn(
        "group relative flex flex-col gap-1 rounded-md px-3 py-2.5 transition-colors hover:bg-muted/50",
        !unread && "opacity-60",
      )}
    >
      {unread && (
        <span
          aria-label="未读"
          className="absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-full bg-primary"
        />
      )}
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        {entry.workItemUrl ? (
          <Tooltip content={entry.workItemName}>
            <a
              href={entry.workItemUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-0 truncate hover:text-foreground hover:underline"
            >
              {entry.workItemName}
            </a>
          </Tooltip>
        ) : (
          <Tooltip content={entry.workItemName}>
            <span className="min-w-0 truncate">
              {entry.workItemName}
            </span>
          </Tooltip>
        )}
        <span className="shrink-0">
          {entry.commentAtMs > 0 ? formatRelative(entry.commentAtMs) : ""}
        </span>
      </div>
      {/* 标题左 + 可合性 chip 右，与 BUG 行视觉对齐 */}
      <div className="flex items-center justify-between gap-2">
        <Tooltip content={mrTitle}>
          <span className="min-w-0 truncate text-sm font-medium">
            {mrTitle}
          </span>
        </Tooltip>
        <span className="flex shrink-0 items-center gap-1">
          <MrStatusChip mr={entry.mr} mrError={entry.mrError} />
        </span>
      </div>
      {entry.commentSnippet && (
        <p className="line-clamp-2 text-xs text-muted-foreground">
          {entry.commentSnippet}
        </p>
      )}
      <div className="mt-0.5 flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          nativeButton={false}
          render={
            <a
              href={entry.mrUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="no-underline"
            />
          }
        >
          <ExternalLink className="size-3" />
          打开 MR
        </Button>
        <SeenToggle
          unread={unread}
          onToggle={() => void setSeen(entry.mrUrl, unread)}
        />
        <IgnoreButton disabled={ignoring} onIgnore={() => void handleIgnore()} />
        {data?.gitTokenConfigured && entry.mr?.mergeable && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            disabled={merging}
            onClick={() => void handleMerge()}
          >
            {merging ? (
              <RefreshCw className="size-3 animate-spin" />
            ) : (
              <GitMerge className="size-3" />
            )}
            合并
          </Button>
        )}
      </div>
    </li>
  );
};

/**
 * 我的 BUG 行：「改bug」跳任务页深链打开推进弹窗（2026-07-15：不再直接 POST advance、
 * 预填指令 + 预选「改bug」、用户确认后启动）。
 * 预置 action / skill 被删 → confirm 重建后再继续。
 * 无对应任务（story 已合并 / 从未建过）→ 引导去「新建改bug任务」（预填 bug 上下文、
 * 创建后深链打开推进弹窗预选「改bug」、用户确认后启动，见 /workitems/new 的 fixBug 引流参数）。
 * 状态 chip 可点下拉就地流转（懒加载可流转目标）。
 */
const MyBugRow = ({ entry }: { entry: BugInboxEntry }) => {
  const { setSeen, listBugTransitions, transitionBug } = useMrInbox();
  const { tasks, loaded: tasksLoaded, loadError: tasksLoadError } = useTaskList();
  const { confirm } = useDialog();
  const router = useRouter();
  const { ignoring, handleIgnore } = useIgnoreHandler(entry.bugUrl);
  // 推进请求进行中（按钮 disabled + 转圈、防双击）
  const [fixing, setFixing] = useState(false);
  const fixingRef = useRef(false);
  // 状态流转进行中（chip 转圈、防双击）
  const [transitioning, setTransitioning] = useState(false);
  // 下拉是否打开（打开时懒加载可流转列表）
  const [menuOpen, setMenuOpen] = useState(false);
  // 可流转目标（null = 未拉 / 加载中用 loading 态）
  const [transitions, setTransitions] = useState<BugTransitionOption[] | null>(
    null,
  );
  // 拉流转列表失败文案（空 = 无错）
  const [transitionsError, setTransitionsError] = useState("");
  // 正在拉流转列表
  const [loadingTransitions, setLoadingTransitions] = useState(false);
  const unread = entry.seenAtMs === null;

  // 流转列表请求代数：statusLabel 变化 / 新请求发起时 +1，迟到的过期响应直接丢弃
  const transitionsReqIdRef = useRef(0);

  const loadTransitions = () => {
    const reqId = ++transitionsReqIdRef.current;
    setLoadingTransitions(true);
    setTransitionsError("");
    void listBugTransitions({
      projectKey: entry.projectKey,
      workItemId: entry.workItemId,
    })
      .then((list) => {
        if (transitionsReqIdRef.current !== reqId) return;
        setTransitions(list);
      })
      .catch((err) => {
        if (transitionsReqIdRef.current !== reqId) return;
        // 保持 transitions === null：报错后关掉再开菜单能重试（[] 会被守卫当「已加载」卡死）
        setTransitionsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (transitionsReqIdRef.current !== reqId) return;
        setLoadingTransitions(false);
      });
  };

  // 状态变了 → 旧可流转列表作废（含 in-flight 请求），下次打开重新懒加载；
  // 菜单还开着就立刻按新状态重拉，避免呈现「无 loading 无错误无列表」的空白菜单
  useEffect(() => {
    transitionsReqIdRef.current += 1;
    setTransitions(null);
    setTransitionsError("");
    setLoadingTransitions(false);
    if (menuOpen) loadTransitions();
    // 只在 statusLabel 变化时跑（menuOpen / loadTransitions 取当次 render 快照）——
    // menuOpen 进 deps 会让开关菜单误清列表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.statusLabel]);

  const handleFix = async () => {
    if (fixingRef.current) return;
    const storyId = entry.relatedStoryId?.trim();
    const hit = storyId
      ? tasks.find(
          (t) =>
            t.mode !== "chat" &&
            t.repoStatus === "developing" &&
            extractFeishuStoryId(t.feishuStoryUrl) === storyId,
        )
      : undefined;
    // 任务列表首次加载完成前 tasks 是空的、hit 必然为空：此时不能当「没有对应任务」去引导新建
    // （会为已有任务重复建一个）。没有 storyId 时本来就没法匹配，与列表是否就绪无关
    const lookup = storyId
      ? resolveTaskLookup(tasksLoaded, hit, {
          loadError: tasksLoadError,
          taskCount: tasks.length,
        })
      : "miss";
    if (lookup === "pending") {
      toast.info("任务列表还在加载，稍等一下再点");
      return;
    }
    // 列表首拉失败（loaded 也是 true、tasks 空）：不知道有没有对应任务，别引导新建（会为已有任务重复建一个）
    if (lookup === "unknown") {
      toast.error(`任务列表加载失败，没法判断有没有对应任务：${tasksLoadError}`);
      return;
    }
    if (!hit) {
      // 死路打通（2026-07-14）：原来只 toast「找不到对应任务」就没下文了——
      // 线上 bug 的 story 任务早已合并归档、这是常态而非异常。改为引导新建改bug任务。
      fixingRef.current = true;
      try {
        const ok = await confirm({
          title: "新建改bug任务？",
          description: `没有找到${
            entry.relatedStoryName ? `「${entry.relatedStoryName}」` : "关联需求"
          }对应的开发中任务（可能已合并归档）。新建一个任务来改这个 bug。`,
          confirmLabel: "去新建",
        });
        if (!ok) return;
        const q = new URLSearchParams({
          fixBug: "1",
          name: entry.name,
          // 任务的飞书链接优先挂关联 story（之后同 story 的 bug「改bug」能匹配上这个任务）、
          // 推不出 story URL 时退 bug 自身链接
          url:
            buildStoryUrlFromBug(entry.bugUrl, entry.relatedStoryId) ??
            entry.bugUrl,
          bugUrl: entry.bugUrl,
          ...(entry.relatedStoryName ? { storyName: entry.relatedStoryName } : {}),
        });
        router.push(`/workitems/new?${q.toString()}`);
      } finally {
        fixingRef.current = false;
      }
      return;
    }
    // 任务正在跑：不叠加推进、跳过去看现场
    if (hit.runStatus === "running") {
      toast.error("该任务正在运行、等它完成后再推进");
      router.push(`/tasks/${encodeURIComponent(hit.id)}`);
      return;
    }
    fixingRef.current = true;
    setFixing(true);
    try {
      // 预置得在推进弹窗可选列表里才有意义——缺失则 confirm 重建后再跳深链
      let status = await checkFixBugPreset();
      if (status === "missing") {
        const ok = await confirm({
          title: "重建「改bug」预置？",
          description:
            "改bug 预置不可用。重建将恢复出厂版本（覆盖对该 action 的修改）。",
          confirmLabel: "重建",
        });
        if (!ok) return;
        await reinstallFixBugPreset();
        status = await checkFixBugPreset();
        if (status === "missing") {
          toast.error("重建后预置仍缺失、请到能力页检查");
          return;
        }
      }
      // 点了就算处理中：跳深链前标已读（不再等推进成功）
      void setSeen(entry.bugUrl, true);
      const q = new URLSearchParams({
        advance: "fix-bug",
        bugTitle: entry.name,
        bugUrl: entry.bugUrl,
        ...(entry.relatedStoryName
          ? { storyName: entry.relatedStoryName }
          : {}),
      });
      router.push(`/tasks/${encodeURIComponent(hit.id)}?${q.toString()}`);
    } catch (err) {
      toast.error(
        `打开改bug失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      fixingRef.current = false;
      setFixing(false);
    }
  };

  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open || transitions !== null || loadingTransitions) return;
    loadTransitions();
  };

  const handlePickTransition = async (opt: BugTransitionOption) => {
    if (transitioning) return;
    setMenuOpen(false);
    setTransitioning(true);
    try {
      const result = await transitionBug({
        bugUrl: entry.bugUrl,
        projectKey: entry.projectKey,
        workItemId: entry.workItemId,
        action: "transition",
        transitionId: opt.transitionId,
        targetStateKey: opt.targetStateKey,
        targetStateLabel: opt.targetStateLabel,
      });
      const label = result.targetStateLabel || opt.targetStateLabel;
      toast.success(`已流转到 ${label}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const bugUrl =
        err && typeof err === "object" && "bugUrl" in err
          ? String((err as { bugUrl?: string }).bugUrl || entry.bugUrl)
          : entry.bugUrl;
      if (message.includes("必填字段")) {
        toast.error(message, {
          action: {
            label: "去飞书",
            onClick: () => {
              window.open(bugUrl, "_blank", "noopener,noreferrer");
            },
          },
        });
      } else {
        toast.error(`流转失败：${message}`);
      }
    } finally {
      setTransitioning(false);
    }
  };

  return (
    <li
      className={cn(
        "group relative flex flex-col gap-1 rounded-md px-3 py-2.5 transition-colors hover:bg-muted/50",
        !unread && "opacity-60",
      )}
    >
      {unread && (
        <span
          aria-label="未读"
          className="absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-full bg-primary"
        />
      )}
      {/* 标题左、优先级 + 可点状态 chip 靠右（justify-between）。
          标题作 flex item 参与收缩（min-w-0）才能出省略号——inline-flex w-fit 不收缩、
          长标题会把右侧 chip 挤扁（2026-07-15 用户反馈）；不 grow、右侧空白仍不可点 */}
      <div className="flex items-center justify-between gap-2">
        <Tooltip content={entry.name}>
          <a
            href={entry.bugUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-0 truncate text-sm font-medium hover:underline"
          >
            {entry.name}
          </a>
        </Tooltip>
        <span className="flex shrink-0 items-center gap-1">
          {entry.priorityLabel && <Chip tone="warn">{entry.priorityLabel}</Chip>}
          <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
            {/* outline 小 chip：边框 + chevron 明示可点（与 Regression 静态 chip 区分） */}
            <Tooltip content="切换状态">
              <DropdownMenuTrigger
                disabled={transitioning}
                className={cn(
                  "inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded-4xl border border-input bg-background px-2 text-[11px] text-muted-foreground outline-none",
                  "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
              {transitioning ? (
                <RefreshCw className="size-3 animate-spin" />
              ) : (
                <>
                  {entry.statusLabel || "—"}
                  <ChevronDown className="size-3 opacity-70" />
                </>
              )}
            </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" className="min-w-36">
              {loadingTransitions && (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">
                  加载中…
                </div>
              )}
              {!loadingTransitions && transitionsError && (
                <div className="px-2 py-1.5 text-xs text-destructive">
                  {transitionsError}
                </div>
              )}
              {!loadingTransitions &&
                !transitionsError &&
                transitions &&
                transitions.length === 0 && (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">
                    无可流转状态
                  </div>
                )}
              {!loadingTransitions &&
                transitions?.map((opt) => (
                  <DropdownMenuItem
                    key={opt.transitionId}
                    onClick={() => void handlePickTransition(opt)}
                  >
                    {opt.targetStateLabel}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      {entry.relatedStoryName && (
        <Tooltip content={entry.relatedStoryName}>
          <p className="truncate text-xs text-muted-foreground">
            关联：{entry.relatedStoryName}
          </p>
        </Tooltip>
      )}
      <div className="mt-0.5 flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          disabled={fixing}
          onClick={() => void handleFix()}
        >
          {fixing ? (
            <RefreshCw className="size-3 animate-spin" />
          ) : (
            <Wrench className="size-3" />
          )}
          改bug
        </Button>
        <SeenToggle
          unread={unread}
          onToggle={() => void setSeen(entry.bugUrl, unread)}
        />
        <IgnoreButton disabled={ignoring} onIgnore={() => void handleIgnore()} />
      </div>
    </li>
  );
};

/** 待回归行：通过 / 不通过 + 关联 MR 可合时「合并」（语义独立、不耦合） */
const RegressionBugRow = ({ entry }: { entry: BugInboxEntry }) => {
  const { data, setSeen, transitionBug } = useMrInbox();
  const { confirm, prompt } = useDialog();
  const { ignoring, handleIgnore } = useIgnoreHandler(entry.bugUrl);
  // pass / reject 进行中（哪个按钮 busy）；合并走共享 hook（hooks/use-merge-mr.ts）
  const [busy, setBusy] = useState<"pass" | "reject" | null>(null);
  const busyRef = useRef(false);
  const { merging, merge } = useMergeMr();
  const unread = entry.seenAtMs === null;

  const runTransition = async (action: "pass" | "reject", reason?: string) => {
    setBusy(action);
    try {
      const result = await transitionBug({
        bugUrl: entry.bugUrl,
        projectKey: entry.projectKey,
        workItemId: entry.workItemId,
        action,
        reason,
      });
      const outcome = describeRegressionTransition(action, result);
      if (outcome.level === "warning") {
        // 已流转、但原因评论没发出去（Q21-02）：不是失败、也别说「已写评论」——给个「去飞书」补发
        toast.warning(outcome.text, {
          action: {
            label: "去飞书",
            onClick: () => {
              window.open(entry.bugUrl, "_blank", "noopener,noreferrer");
            },
          },
        });
      } else {
        toast.success(outcome.text);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const bugUrl =
        err && typeof err === "object" && "bugUrl" in err
          ? String((err as { bugUrl?: string }).bugUrl || entry.bugUrl)
          : entry.bugUrl;
      if (message.includes("必填字段")) {
        toast.error(message, {
          action: {
            label: "去飞书",
            onClick: () => {
              window.open(bugUrl, "_blank", "noopener,noreferrer");
            },
          },
        });
      } else {
        toast.error(`流转失败：${message}`);
      }
    } finally {
      setBusy(null);
    }
  };

  const handlePass = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const ok = await confirm({
        title: "确认回归通过？",
        description: entry.name,
        confirmLabel: "通过并关闭",
      });
      if (!ok) return;
      await runTransition("pass");
    } finally {
      busyRef.current = false;
    }
  };

  const handleReject = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const reason = await prompt({
        title: "打回原因",
        defaultValue: "",
        confirmLabel: "不通过",
        validate: (v) => (v.trim() ? "" : "请填写打回原因"),
      });
      if (reason === null) return;
      await runTransition("reject", reason.trim());
    } finally {
      busyRef.current = false;
    }
  };

  const handleMerge = () => {
    if (!entry.mrUrl || !entry.mr) return;
    return merge({
      mrUrl: entry.mrUrl,
      title: entry.mr.title || entry.mrUrl,
      sourceBranch: entry.mr.sourceBranch,
      targetBranch: entry.mr.targetBranch,
      headSha: entry.mr.headSha,
    });
  };

  return (
    <li
      className={cn(
        "group relative flex flex-col gap-1 rounded-md px-3 py-2.5 transition-colors hover:bg-muted/50",
        !unread && "opacity-60",
      )}
    >
      {unread && (
        <span
          aria-label="未读"
          className="absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-full bg-primary"
        />
      )}
      {/* 标题左、状态 + MR chip 靠右 */}
      <div className="flex items-center justify-between gap-2">
        <Tooltip content={entry.name}>
          <a
            href={entry.bugUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-0 truncate text-sm font-medium hover:underline"
          >
            {entry.name}
          </a>
        </Tooltip>
        <span className="flex shrink-0 items-center gap-1">
          <Chip tone="ok">{entry.statusLabel || "RESOLVED"}</Chip>
          <MrStatusChip mr={entry.mr} mrError={entry.mrError} />
        </span>
      </div>
      {entry.relatedStoryName && (
        <Tooltip content={entry.relatedStoryName}>
          <p className="truncate text-xs text-muted-foreground">
            关联：{entry.relatedStoryName}
          </p>
        </Tooltip>
      )}
      <div className="mt-0.5 flex items-center gap-1">
        {/* 有关联 MR 时始终给「打开 MR」——冲突/检查中/无 token 时合并按钮隐藏，QA 仍需跳 GitLab */}
        {entry.mrUrl && (
          <Tooltip content="在 GitLab 打开 MR">
            <Button
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              nativeButton={false}
              render={
                <a
                  href={entry.mrUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="no-underline"
                />
              }
            >
              <ExternalLink className="size-3" />
              打开 MR
            </Button>
          </Tooltip>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          disabled={busy !== null || merging}
          onClick={() => void handlePass()}
        >
          {busy === "pass" ? (
            <RefreshCw className="size-3 animate-spin" />
          ) : (
            <CheckCircle2 className="size-3" />
          )}
          通过
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          disabled={busy !== null || merging}
          onClick={() => void handleReject()}
        >
          {busy === "reject" ? (
            <RefreshCw className="size-3 animate-spin" />
          ) : (
            <XCircle className="size-3" />
          )}
          不通过
        </Button>
        {/* 与通过/不通过相邻、语义独立；仅可合时出按钮（对齐待测 MR 行） */}
        {data?.gitTokenConfigured && entry.mrUrl && entry.mr?.mergeable && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            disabled={busy !== null || merging}
            onClick={() => void handleMerge()}
          >
            {merging ? (
              <RefreshCw className="size-3 animate-spin" />
            ) : (
              <GitMerge className="size-3" />
            )}
            合并
          </Button>
        )}
        <SeenToggle
          unread={unread}
          onToggle={() => void setSeen(entry.bugUrl, unread)}
        />
        <IgnoreButton disabled={ignoring} onIgnore={() => void handleIgnore()} />
      </div>
    </li>
  );
};

type InboxQuickFilter = "all" | "unread" | "mergeable" | "blocked";

export const MrInboxPanel = ({
  filterWorkItemId,
  className,
}: MrInboxPanelProps) => {
  const { data, refreshing, scanNotice, refresh, markAllSeen } = useMrInbox();
  // 「全部已读」请求进行中（按钮 disabled + 转圈、防双击）
  const [markingAll, setMarkingAll] = useState(false);
  const markingAllRef = useRef(false);
  // #09c：快速筛选（全部 / 未读 / 可合并 / 被阻塞）与按需求聚合视图
  const [quickFilter, setQuickFilter] = useState<InboxQuickFilter>("all");
  const [groupByStory, setGroupByStory] = useState(false);

  // 完整 Popover 才出「全部已读」；任务详情条（带 filter）不占位
  const isFullPanel = !filterWorkItemId;

  // 角色显隐：读本地 settings（与扫描端一致）；任务条场景强制只看 MR 组
  const visible = filterWorkItemId
    ? new Set<InboxGroupId>(["pendingMr"])
    : inboxGroupsVisibleForRole(getSettings().userRole);

  const rawPendingMr =
    data?.status === "ok"
      ? filterWorkItemId
        ? data.pendingMr.filter((it) => it.workItemId === filterWorkItemId)
        : data.pendingMr
      : [];
  const rawMyBugs = data?.status === "ok" && visible.has("myBugs") ? data.myBugs : [];
  const rawPendingRegression =
    data?.status === "ok" && visible.has("pendingRegression")
      ? data.pendingRegression
      : [];

  const matchMrFilter = (it: MrInboxEntry): boolean => {
    if (quickFilter === "unread") return it.seenAtMs === null;
    if (quickFilter === "mergeable") return it.mr?.mergeable === true;
    if (quickFilter === "blocked") {
      if (it.mrError) return true;
      if (!it.mr) return false;
      const tone = describeMrMergeStatus(it.mr).tone;
      return tone === "danger" || tone === "warn";
    }
    return true;
  };
  const matchBugFilter = (it: BugInboxEntry): boolean => {
    if (quickFilter === "unread") return it.seenAtMs === null;
    if (quickFilter === "mergeable") return it.mr?.mergeable === true;
    if (quickFilter === "blocked") {
      if (it.mrError) return true;
      if (!it.mr) return false;
      const tone = describeMrMergeStatus(it.mr).tone;
      return tone === "danger" || tone === "warn";
    }
    return true;
  };

  const pendingMr = isFullPanel ? rawPendingMr.filter(matchMrFilter) : rawPendingMr;
  const myBugs = isFullPanel ? rawMyBugs.filter(matchBugFilter) : rawMyBugs;
  const pendingRegression = isFullPanel
    ? rawPendingRegression.filter(matchBugFilter)
    : rawPendingRegression;

  const showMr = visible.has("pendingMr");
  const showMyBugs = visible.has("myBugs");
  const showRegression = visible.has("pendingRegression");

  const unreadHere =
    pendingMr.filter((it) => it.seenAtMs === null).length +
    myBugs.filter((it) => it.seenAtMs === null).length +
    pendingRegression.filter((it) => it.seenAtMs === null).length;

  const handleMarkAllSeen = async () => {
    if (markingAllRef.current) return;
    // 只扫当前角色可见分组里的未读（与 unreadHere 同源）
    const urls: string[] = [];
    if (showMr) {
      for (const it of pendingMr) {
        if (it.seenAtMs === null) urls.push(it.mrUrl);
      }
    }
    if (showMyBugs) {
      for (const it of myBugs) {
        if (it.seenAtMs === null) urls.push(it.bugUrl);
      }
    }
    if (showRegression) {
      for (const it of pendingRegression) {
        if (it.seenAtMs === null) urls.push(it.bugUrl);
      }
    }
    if (urls.length === 0) return;
    markingAllRef.current = true;
    setMarkingAll(true);
    try {
      await markAllSeen(urls);
      toast.success("已全部标为已读");
    } catch (err) {
      toast.error(
        `全部已读失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      markingAllRef.current = false;
      setMarkingAll(false);
    }
  };

  return (
    <div className={cn("flex w-95 max-w-[92vw] flex-col", className)}>
      <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <Inbox className="size-4 text-muted-foreground" />
          收件箱
          {unreadHere > 0 && (
            <span className="text-xs font-normal text-muted-foreground">
              {unreadHere} 条未读
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {/* 完整面板 + 有未读才出；任务详情条 filter 模式不显示 */}
          {isFullPanel && unreadHere > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => void handleMarkAllSeen()}
              disabled={markingAll}
            >
              {markingAll ? (
                <RefreshCw className="size-3.5 animate-spin" />
              ) : (
                <CheckCheck className="size-3.5" />
              )}
              全部已读
            </Button>
          )}
          <Tooltip content="重新扫描">
            <span className="inline-flex">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => void refresh({ force: true })}
                disabled={refreshing}
                aria-label="刷新收件箱"
              >
                <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
              </Button>
            </span>
          </Tooltip>
        </div>
      </div>

      {/* S13-05：扫描失败时保留上一次成功的列表，只在列表上方挂错误条 */}
      {/* N1-01：按场景给准确文案（整轮失败 / 保留旧表 / 合并展示 / 无旧表的残表），不再一律写「下方为上次结果」 */}
      {data?.status === "ok" && scanNotice && (
        <div
          role="status"
          className="mx-3 mb-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs text-warning"
        >
          {formatInboxScanNotice(scanNotice)}——
          <button
            type="button"
            className="cursor-pointer underline hover:text-foreground"
            onClick={() => void refresh({ force: true })}
            disabled={refreshing}
          >
            重试
          </button>
        </div>
      )}

      {data?.status === "ok" && data.gitTokenConfigured === false && showMr && (
        <div className="mx-3 mb-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
          未配置 GitLab Token、仅展示 MR 链接——
          <Link href="/settings" className="underline hover:text-foreground">
            去设置页配置
          </Link>
        </div>
      )}

      {!data ? (
        <div className="px-3 pb-3">
          <LoadingState variant="inline" label="扫描收件箱中…" />
        </div>
      ) : data.status === "not_installed" ? (
        <div className="px-3 pb-3">
          <EmptyHint>
            meegle CLI 未安装——
            <Link href="/settings" className="underline hover:text-foreground">
              去设置页
            </Link>
            安装并授权后这里会汇总待办。
          </EmptyHint>
        </div>
      ) : data.status === "not_authed" ? (
        <div className="px-3 pb-3">
          <EmptyHint>
            meegle 未登录——
            <Link href="/settings" className="underline hover:text-foreground">
              去设置页授权
            </Link>
            后这里会汇总待办。
          </EmptyHint>
        </div>
      ) : data.status === "error" ? (
        <div className="px-3 pb-3">
          <EmptyHint>
            扫描失败：{data.message || "未知错误"}——
            <button
              type="button"
              className="cursor-pointer underline hover:text-foreground"
              onClick={() => void refresh({ force: true })}
            >
              重试
            </button>
          </EmptyHint>
        </div>
      ) : (
        <div className="flex flex-col">
          {/* #09c：快速筛选芯片 + 按需求聚合开关 */}
          {isFullPanel && (
            <div className="flex flex-wrap items-center gap-1 border-b border-border/50 px-3 pb-2 text-[11px]">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "unread", label: "未读" },
                  { id: "mergeable", label: "可合并" },
                  { id: "blocked", label: "被阻塞" },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setQuickFilter(chip.id)}
                  className={cn(
                    "cursor-pointer rounded-full px-2 py-0.5 transition-colors",
                    quickFilter === chip.id
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted/60 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {chip.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setGroupByStory((v) => !v)}
                className={cn(
                  "ml-auto inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 transition-colors",
                  groupByStory
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <Layers className="size-3" />
                按需求聚合
              </button>
            </div>
          )}
          <div className="max-h-105 space-y-2 overflow-y-auto pt-1 pb-1">
            {groupByStory && isFullPanel ? (
              (() => {
                const groups = new Map<
                  string,
                  {
                    title: string;
                    mrs: MrInboxEntry[];
                    bugs: BugInboxEntry[];
                    regs: BugInboxEntry[];
                  }
                >();
                const ensure = (
                  projectKey: string | undefined,
                  storyId: string | undefined,
                  name: string,
                ) => {
                  const cleanProject = projectKey?.trim() || "";
                  const cleanId = storyId?.trim() || "";
                  const cleanName = name.trim();
                  // R15：优先按 projectKey + 需求 ID 稳定分组，防止不同项目的同名需求合并
                  const key = cleanId
                    ? `${cleanProject || "_"}:${cleanId}`
                    : cleanName
                      ? `unlinked:${cleanProject || "_"}:${cleanName}`
                      : "unlinked:none";
                  const displayTitle = cleanId
                    ? `${cleanName || "未命名需求"}（${cleanProject ? `${cleanProject} ` : ""}#${cleanId}）`
                    : cleanName
                      ? `${cleanName}（关联待确认）`
                      : "未关联需求";
                  if (!groups.has(key)) {
                    groups.set(key, { title: displayTitle, mrs: [], bugs: [], regs: [] });
                  }
                  return groups.get(key)!;
                };
                if (showMr) {
                  pendingMr.forEach((m) =>
                    ensure(m.projectKey, m.workItemId, m.workItemName).mrs.push(m),
                  );
                }
                if (showMyBugs) {
                  myBugs.forEach((b) =>
                    ensure(b.projectKey, b.relatedStoryId, b.relatedStoryName ?? "").bugs.push(b),
                  );
                }
                if (showRegression) {
                  pendingRegression.forEach((r) =>
                    ensure(r.projectKey, r.relatedStoryId, r.relatedStoryName ?? "").regs.push(r),
                  );
                }
                const entries = Array.from(groups.entries());
                if (entries.length === 0) {
                  return (
                    <div className="px-3 py-4">
                      <EmptyHint size="sm" align="center">
                        当前筛选条件下没有条目
                      </EmptyHint>
                    </div>
                  );
                }
                return entries.map(([groupKey, bucket]) => (
                  <GroupSection
                    key={groupKey}
                    title={bucket.title}
                    icon={<Layers className="size-3.5" />}
                    count={bucket.mrs.length + bucket.bugs.length + bucket.regs.length}
                    emptyText=""
                  >
                    {bucket.mrs.map((entry) => (
                      <MrInboxRow key={`mr-${entry.mrUrl}`} entry={entry} />
                    ))}
                    {bucket.bugs.map((entry) => (
                      <MyBugRow key={`bug-${entry.bugUrl}`} entry={entry} />
                    ))}
                    {bucket.regs.map((entry) => (
                      <RegressionBugRow key={`reg-${entry.bugUrl}`} entry={entry} />
                    ))}
                  </GroupSection>
                ));
              })()
            ) : (
              <>
                {showMr && (
                  <GroupSection
                    title="待测 MR"
                    icon={<GitMerge className="size-3.5" />}
                    count={pendingMr.length}
                    emptyText={
                      refreshing
                        ? "扫描中…"
                        : filterWorkItemId
                          ? "本需求暂无待测 MR"
                          : quickFilter !== "all"
                            ? "当前筛选下没有待测 MR"
                            : "没有待测的 MR"
                    }
                  >
                    {pendingMr.map((entry) => (
                      <MrInboxRow key={entry.mrUrl} entry={entry} />
                    ))}
                  </GroupSection>
                )}
                {showMyBugs && (
                  <GroupSection
                    title="我的 BUG"
                    icon={<Bug className="size-3.5" />}
                    count={myBugs.length}
                    emptyText={
                      refreshing
                        ? "扫描中…"
                        : quickFilter !== "all"
                          ? "当前筛选下没有 BUG"
                          : "没有待修的 BUG"
                    }
                  >
                    {myBugs.map((entry) => (
                      <MyBugRow key={entry.bugUrl} entry={entry} />
                    ))}
                  </GroupSection>
                )}
                {showRegression && (
                  <GroupSection
                    title="待回归"
                    icon={<CheckCircle2 className="size-3.5" />}
                    count={pendingRegression.length}
                    emptyText={
                      refreshing
                        ? "扫描中…"
                        : quickFilter !== "all"
                          ? "当前筛选下没有待回归 BUG"
                          : "没有待回归的 BUG"
                    }
                  >
                    {pendingRegression.map((entry) => (
                      <RegressionBugRow key={entry.bugUrl} entry={entry} />
                    ))}
                  </GroupSection>
                )}
              </>
            )}
            {/* 完整面板才出；任务详情条（filter 模式）不占位 */}
            {isFullPanel && <IgnoredSection />}
          </div>
        </div>
      )}
    </div>
  );
};
