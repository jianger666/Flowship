"use client";

/**
 * 全局任务侧栏（V0.8 侧栏导航、v1.0 改按模式过滤）
 *
 * 常驻左侧、点任务即切换（不再退首页再进）。可展开 / 收起（由 AppShell 控制 open）：
 * 收起时宽度归零、主区获得全宽——任务详情那种复杂布局不被遮挡。
 *
 * v1.0 胶囊双模式（用户拍板）：列表随顶栏模式自动过滤——工作台只显示 task 类、
 * 对话只显示 chat 类；原「类型筛选下拉」删除（模式即筛选、不再叠一层）。
 *
 * 2026-07-20 grok 化再简化（chat 侧）：
 *  - 固定按工作目录/仓库分组（无按状态切换）
 *  - 置顶钉住（新置顶追加末尾、无手动排序）；行内重命名
 *  - 组头「+」预绑该仓新建对话（Home = 不绑）
 *  - 每仓组默认只展 4 条、其余走「展开其余 N 条」；置顶组不限；
 *    当前打开的对话始终露出（超限也展、所在组折叠则自动展开、行滚进可视区）
 *  - 行尾删除换归档：点即归档、无确认，找回去会话管理页
 *  - 归档不断序：粘性序按全量对话（含归档）对、组按全量排——归档只藏行，不搬仓库的位置
 *
 * 内容（自上而下）：
 *  - 顶部一栏：对话模式 =「新建对话」；工作台 = 活跃任务小标题
 *  - 全局全文搜索用 Cmd/Ctrl+K
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  Bell,
  Brain,
  CalendarRange,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Loader2,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { toast } from "sonner";

import { AttentionDrawer, useAttentionSummary } from "@/components/attention-drawer";
import { CorruptTasksNotice } from "@/components/corrupt-tasks-notice";
import { TaskListItem } from "@/components/tasks/task-list-item";
import { Button } from "@/components/ui/button";
import { EmptyHint } from "@/components/ui/empty-hint";
import { LoadingState } from "@/components/ui/loading-state";
import { Tooltip } from "@/components/ui/tooltip";
import { useAppMode } from "@/hooks/use-app-mode";
import { useDialog } from "@/hooks/use-dialog";
import { useNewChat } from "@/hooks/use-new-chat";
import { useTaskList } from "@/hooks/use-task-list";
import { getSettings } from "@/lib/local-store";
import { deriveListLoadView } from "@/lib/load-outcome";
import {
  buildRepoGroups,
  canReconcileChatOrder,
  isSidebarAlwaysShowItem,
  pickVisibleGroupItems,
  reconcileChatListOrder,
  repoPathsForGroupCreate,
  scrollDeltaToReveal,
  type SidebarGroup,
} from "@/lib/sidebar-groups";
import { setTaskArchivedWithReport, setTaskPinned, updateTaskFields } from "@/lib/task-store";
import { runArchiveWithFeedback } from "@/lib/archive-feedback";
import {
  buildArchiveToast,
  buildRestoreToast,
  restoreToastNeeded,
} from "@/lib/worktree-report";
import { isWorktreeTaskLike } from "@/lib/lightweight-task";
import { cn } from "@/lib/utils";
import {
  loadSidebarChatOrder,
  loadSidebarCollapsedGroups,
  loadSidebarPinnedOrder,
  saveSidebarChatOrder,
  saveSidebarCollapsedGroups,
  saveSidebarPinnedOrder,
  SIDEBAR_CHAT_ORDER_EVENT,
} from "@/lib/view-memory";
import type { Task, TaskSummary } from "@/lib/types";

/** 时间分组 key（task 模式保留；置顶单独成组） */
type TimeGroupKey = "pinned" | "today" | "yesterday" | "week" | "earlier";

const TIME_GROUP_ORDER: TimeGroupKey[] = [
  "pinned",
  "today",
  "yesterday",
  "week",
  "earlier",
];

const TIME_GROUP_LABEL: Record<TimeGroupKey, string> = {
  pinned: "置顶",
  today: "今天",
  yesterday: "昨天",
  week: "近 7 天",
  earlier: "更早",
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** 当天 0 点（本地时区） */
const startOfLocalDay = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/**
 * 非置顶项落入时间桶：今天 / 昨天 / 近 7 天（不含今昨）/ 更早。
 * 「近 7 天」= 今天 0 点往前推 7 天内、且不是今天/昨天。
 */
const timeBucketFor = (
  updatedAt: number,
  now: number,
): Exclude<TimeGroupKey, "pinned"> => {
  const todayStart = startOfLocalDay(now);
  const yesterdayStart = todayStart - DAY_MS;
  const weekStart = todayStart - 7 * DAY_MS;
  if (updatedAt >= todayStart) return "today";
  if (updatedAt >= yesterdayStart) return "yesterday";
  if (updatedAt >= weekStart) return "week";
  return "earlier";
};

/** 每仓组默认展示条数，超出走「展开其余 N 条」；置顶组不限 */
const GROUP_VISIBLE_LIMIT = 4;

type TimeGroup = { key: TimeGroupKey; label: string; items: TaskSummary[] };

/** 置顶优先拆组，组内仍按 updatedAt 倒序（sorted 已排好）——仅 task 模式 */
const buildTimeGroups = (sorted: TaskSummary[], now: number): TimeGroup[] => {
  const buckets: Record<TimeGroupKey, TaskSummary[]> = {
    pinned: [],
    today: [],
    yesterday: [],
    week: [],
    earlier: [],
  };
  for (const t of sorted) {
    if (t.pinned) {
      buckets.pinned.push(t);
    } else {
      buckets[timeBucketFor(t.updatedAt, now)].push(t);
    }
  }
  return TIME_GROUP_ORDER.filter((k) => buckets[k].length > 0).map((key) => ({
    key,
    label: TIME_GROUP_LABEL[key],
    items: buckets[key],
  }));
};

interface AppSidebarProps {
  open: boolean;
  /** 展开时的宽度（px）：由 AppShell 持有（可拖动 / 持久化，规则见 lib/sidebar-width） */
  width: number;
  /** 正在拖右缘：关掉宽度过渡动画，否则宽度会跟不上指针、拖起来发黏 */
  resizing?: boolean;
}

// 收起 / 展开侧栏只有一个入口：顶栏左上角（红绿灯右侧）固定位置的开关（AppHeader，⌘B / Ctrl+B 同效）。
// 这里不再放第二个「收起」按钮——收起后它跟着侧栏一起消失，用户就找不到展开在哪（2026-11-10 用户反馈）
export const AppSidebar = ({ open, width, resizing = false }: AppSidebarProps) => {
  const router = useRouter();
  const params = useParams<{ id?: string }>();
  const activeId = params?.id;
  const {
    tasks,
    loaded,
    loadError,
    corrupt,
    upsertTask,
    refresh,
    markArchiving,
    unmarkArchiving,
  } = useTaskList();
  // 列表首拉失败的重试中（按钮转圈 + 防连点）
  const [retryingList, setRetryingList] = useState(false);
  const { prompt, confirm } = useDialog();
  // 当前模式（顶栏胶囊同源）——决定列表过滤 + 顶部按钮形态
  const mode = useAppMode();
  // 折叠中的组 key
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  // 置顶手动序（view-memory 持久化；新置顶追加末尾，恢复归档的置顶也回末尾）
  const [pinnedOrder, setPinnedOrder] = useState<string[]>([]);
  // 对话粘性序（组间 + 组内）；空 = 还没 hydrate，buildRepoGroups 回落 updatedAt
  const [chatOrder, setChatOrder] = useState<string[]>([]);
  const [orderHydrated, setOrderHydrated] = useState(false);
  // 归档中 id（防双击连发；ref 提供同步防重入，state 驱动按钮禁用）
  const [archivingIds, setArchivingIds] = useState<Set<string>>(new Set());
  const archivingIdsRef = useRef<Set<string>>(new Set());
  // 已点「展开其余」的组（默认每组只展 4 条）；置顶组不限、不进这里
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  // 跨模式「待我处理」抽屉（#03a + #16c）
  const [attentionOpen, setAttentionOpen] = useState(false);
  const attentionSummary = useAttentionSummary();
  const { counts: attentionCounts } = attentionSummary;

  // 挂载时读 view-memory（SSR 安全：仅客户端）
  useEffect(() => {
    setCollapsedKeys(loadSidebarCollapsedGroups());
    setPinnedOrder(loadSidebarPinnedOrder());
    setChatOrder(loadSidebarChatOrder());
    setOrderHydrated(true);
  }, []);

  useEffect(() => {
    const onOrder = () => setChatOrder(loadSidebarChatOrder());
    window.addEventListener(SIDEBAR_CHAT_ORDER_EVENT, onOrder);
    return () => window.removeEventListener(SIDEBAR_CHAT_ORDER_EVENT, onOrder);
  }, []);

  // 过滤后的列表。工作台渲染直接用这份（置顶优先 + updatedAt）。
  // 归档默认在侧栏隐藏、去会话管理页找回。
  const sorted = useMemo(() => {
    const filtered = tasks.filter(
      (t) =>
        !t.archived &&
        (mode === "chat" ? t.mode === "chat" : (t.mode ?? "task") === "task"),
    );
    return [...filtered].sort((a, b) => {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap; // 置顶排最上
      return b.updatedAt - a.updatedAt;
    });
  }, [tasks, mode]);

  // 全量对话（含已归档、仅去已删）：粘性序按它对、组顺序也按它排。
  // 归档只藏行：占位留在序里，仓库组就地不动（2026-09-09 用户实测归档后仓库乱跳）
  const allChats = useMemo(() => {
    if (mode !== "chat") return [] as TaskSummary[];
    return tasks.filter((t) => t.mode === "chat");
  }, [tasks, mode]);

  const allChatIds = useMemo(
    () =>
      [...allChats]
        .sort((a, b) => {
          const ap = a.pinned ? 1 : 0;
          const bp = b.pinned ? 1 : 0;
          if (ap !== bp) return bp - ap;
          return b.updatedAt - a.updatedAt;
        })
        .map((t) => t.id),
    [allChats],
  );

  const archivedChatIds = useMemo(
    () => new Set(allChats.filter((t) => t.archived).map((t) => t.id)),
    [allChats],
  );

  // 粘性序对齐全量对话：已有相对位置不动，新窗口插顶，已删丢掉、归档留占位
  useEffect(() => {
    if (!orderHydrated || mode !== "chat") return;
    // 列表还没拉到 / 首拉失败时 allChatIds 是空的：此刻对齐会把粘性序清成 []（V7-08）
    if (!canReconcileChatOrder({ loaded, loadError, chatCount: allChatIds.length })) {
      return;
    }
    setChatOrder((prev) => {
      const prevSet = new Set(prev);
      let next = reconcileChatListOrder(prev, allChatIds);
      // 老数据升级：以前掉队的归档 id 回归时沉底，别把组顶上去（只触发一次）
      const returned = next.filter(
        (id) => !prevSet.has(id) && archivedChatIds.has(id),
      );
      if (returned.length > 0) {
        const returnedSet = new Set(returned);
        next = [
          ...next.filter((id) => !returnedSet.has(id)),
          ...returned,
        ];
      }
      if (
        next.length === prev.length &&
        next.every((id, i) => id === prev[i])
      ) {
        return prev;
      }
      saveSidebarChatOrder(next);
      return next;
    });
  }, [orderHydrated, mode, allChatIds, archivedChatIds, loaded, loadError]);

  // 工作台（work）：时间桶；对话（chat）：仓组
  const timeGroups = useMemo(
    () => (mode === "work" ? buildTimeGroups(sorted, Date.now()) : []),
    [sorted, mode],
  );

  const chatGroups: SidebarGroup[] = useMemo(() => {
    if (mode !== "chat") return [];
    // settings 仓名表（组头 = repos[].name）；进 memo 内读，避免每渲新数组搅依赖
    const repoLookup = (getSettings().repos ?? []).map((r) => ({
      path: r.path,
      name: r.name,
    }));
    // 组顺序按全量（含归档）定、渲染只取未归档：归档藏行不搬组
    const orderPos = new Map(
      buildRepoGroups(allChats, repoLookup, pinnedOrder, chatOrder).map(
        (g, i) => [g.key, i] as const,
      ),
    );
    return buildRepoGroups(sorted, repoLookup, pinnedOrder, chatOrder).sort(
      (a, b) =>
        (orderPos.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
        (orderPos.get(b.key) ?? Number.MAX_SAFE_INTEGER),
    );
  }, [mode, sorted, allChats, pinnedOrder, chatOrder]);

  // 当前打开的对话落在哪个组（对话模式）；不在列表里（归档 / 还没 upsert）= undefined
  const activeGroupKey = useMemo(
    () =>
      activeId
        ? chatGroups.find((g) => g.items.some((t) => t.id === activeId))?.key
        : undefined,
    [chatGroups, activeId],
  );

  // 打开 / 新建的对话所在组若是折叠的 → 自动展开，不然对话开着、侧栏里却看不到它。
  // 只在「当前对话 / 它所在的组」变化时触发（deps 不含 collapsedKeys）：
  // 用户之后手动把当前组折起来不会被立刻弹开
  useEffect(() => {
    if (!activeGroupKey) return;
    setCollapsedKeys((prev) => {
      if (!prev.has(activeGroupKey)) return prev;
      const next = new Set(prev);
      next.delete(activeGroupKey);
      saveSidebarCollapsedGroups(next);
      return next;
    });
  }, [activeId, activeGroupKey]);

  // 当前行滚进侧栏可视区：新建对话落在 Home 组（恒在最底）、切到下方仓组的对话时，
  // 行在可视区外，用户看到的就是「侧栏里没有它」。只滚 nav 自己（不用 scrollIntoView、
  // 免得连带滚动外层）；同一对话 + 同一组只滚一次，用户自己再滚走不拉回来
  const navRef = useRef<HTMLElement | null>(null);
  const revealedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    // 收起态（宽度 0）量不准，等展开后 open 变化再来
    if (!open || !loaded || !activeId) return;
    const key = `${activeId}|${activeGroupKey ?? ""}`;
    if (revealedKeyRef.current === key) return;
    const nav = navRef.current;
    if (!nav) return;
    const row = Array.from(
      nav.querySelectorAll<HTMLElement>("[data-task-id]"),
    ).find((el) => el.dataset.taskId === activeId);
    // 行还没渲染（刚建的对话等 upsert / 组折叠中）：不记 key，依赖变了再试
    if (!row) return;
    revealedKeyRef.current = key;
    const navRect = nav.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const delta = scrollDeltaToReveal(navRect, rowRect);
    if (delta !== 0) nav.scrollTop += delta;
  }, [
    open,
    loaded,
    activeId,
    activeGroupKey,
    sorted,
    collapsedKeys,
    expandedGroups,
  ]);

  // 新建后即时插入列表 + 跳详情
  const handleCreated = (task: Task | TaskSummary) => {
    upsertTask(task);
    router.push(`/tasks/${task.id}`);
  };

  // 一键新建对话（零表单）——逻辑抽进 useNewChat；组头「+」可传 repoPaths 预绑
  const { createChat, creating: creatingChat } = useNewChat(handleCreated);

  const toggleCollapsed = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveSidebarCollapsedGroups(next);
      return next;
    });
  };

  const toggleGroupExpanded = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // 置顶 / 取消置顶：乐观更新 → 失败回滚 + refresh 兜底
  const handlePin = async (task: TaskSummary) => {
    const next = !task.pinned;
    let prevOrder = pinnedOrder;
    upsertTask({ ...task, pinned: next });
    // 新置顶：追加到手动序末尾；取消：从序里摘掉
    setPinnedOrder((prev) => {
      prevOrder = prev;
      const cleaned = prev.filter((id) => id !== task.id);
      const order = next ? [...cleaned, task.id] : cleaned;
      saveSidebarPinnedOrder(order);
      return order;
    });
    try {
      const updated = await setTaskPinned(task.id, next);
      upsertTask(updated);
    } catch (err) {
      upsertTask({ ...task, pinned: task.pinned });
      setPinnedOrder(prevOrder);
      saveSidebarPinnedOrder(prevOrder);
      toast.error(`操作失败：${(err as Error).message}`);
      void refresh();
    }
  };

  // 同名标题消歧（#02c）：当前模式下有 2 条及以上完全同名的条目时，附极轻量 MM-DD 提示
  const duplicateTitles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tasks) {
      if (t.archived) continue;
      if ((mode === "chat") !== (t.mode === "chat")) continue;
      const key = t.title.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [k, c] of counts) if (c >= 2) dups.add(k);
    return dups;
  }, [tasks, mode]);

  const duplicateHintOf = (t: TaskSummary): string | undefined => {
    if (!duplicateTitles.has(t.title.trim())) return undefined;
    const d = new Date(t.updatedAt || t.createdAt);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${mm}-${dd} · ${t.id.slice(-4)}`;
  };

  const renderItem = (t: TaskSummary) => (
    <TaskListItem
      key={t.id}
      task={t}
      active={t.id === activeId}
      onPin={handlePin}
      onArchive={handleArchive}
      // 重命名与无记忆切换是 chat 专属入口；task（工作台）行保持无菜单
      onRename={mode === "chat" ? handleRename : undefined}
      onToggleMemory={mode === "chat" ? handleToggleMemory : undefined}
      archiveDisabled={archivingIds.has(t.id)}
      duplicateHint={duplicateHintOf(t)}
    />
  );

  // 侧栏切换单个对话是否使用记忆
  const handleToggleMemory = async (task: TaskSummary) => {
    const nextExcluded = !(task.memoryExcluded || task.memoryTemporary);
    try {
      const res = await fetch(
        `/api/memory/windows/${encodeURIComponent(task.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ memoryExcluded: nextExcluded }),
        },
      );
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "更新对话记忆状态失败");
      }
      upsertTask({
        ...task,
        memoryExcluded: nextExcluded || undefined,
        memoryTemporary: undefined,
      });
      toast.success(nextExcluded ? "已设为无记忆对话" : "已恢复此对话记忆");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新对话记忆状态失败");
    }
  };

  // 侧栏重命名（仅 chat 行有入口）：复用 chat-view 同源 updateTaskFields + prompt
  const handleRename = async (task: TaskSummary) => {
    const next = await prompt({
      title: "重命名对话",
      defaultValue: task.title,
      placeholder: "对话名称",
      validate: (v) => (v.trim() ? "" : "名称不能为空"),
    });
    if (next === null || next.trim() === task.title) return;
    try {
      const updated = await updateTaskFields(task.id, { title: next.trim() });
      upsertTask(updated);
    } catch (err) {
      toast.error(`重命名失败：${(err as Error).message}`);
    }
  };

  // 归档：idle 点即归档；running 先确认（worktree 任务归档会停机 + 清 worktree），归档后侧栏隐藏，去会话管理页找回/恢复/彻底删除
  // willCleanup 只用于归档前确认框的预告（还没请求，只能预测）；归档后的 toast 一律以服务端回报 report 为准。
  // 口径与服务端 archiveTaskWithReport 一致：isWorktreeTaskLike（task-worktrees.ts isWorktreeTask 的前端同口径）
  const handleArchive = async (task: TaskSummary) => {
    if (archivingIdsRef.current.has(task.id) || archivingIds.has(task.id)) return;
    archivingIdsRef.current.add(task.id);
    const willCleanup = isWorktreeTaskLike(task);
    if (task.runStatus === "running") {
      let ok = false;
      try {
        ok = await confirm({
          title: "当前任务还在执行",
          description: willCleanup
            ? "归档会停止 agent 并清理隔离工作区（分支保留，取消归档后下次推进会自动重建），是否继续归档？"
            : "归档后任务仍在后台跑，是否继续归档？",
          confirmLabel: "归档",
        });
      } catch {
        archivingIdsRef.current.delete(task.id);
        return;
      }
      if (!ok) {
        archivingIdsRef.current.delete(task.id);
        return;
      }
    }
    setArchivingIds((prev) => new Set(prev).add(task.id));
    // 先乐观、再标记：标记窗口内轮询/SSE 回来的旧快照不得盖掉这一笔
    upsertTask({ ...task, archived: true });
    markArchiving(task.id, true);
    // 点了就走 + 进行中反馈 + 成败就地换结果 toast 的时序都在 runArchiveWithFeedback（可单测，见 archive-feedback.ts）；
    // 这里只负责本地状态：落库后的 upsert / 置顶序、失败后恢复行、撤销
    try {
      await runArchiveWithFeedback({
        task,
        activeId,
        willCleanup,
        archive: () => setTaskArchivedWithReport(task.id, true),
        onArchived: ({ task: updated }) => {
          upsertTask(updated);
          setPinnedOrder((prev) => {
            const order = prev.filter((id) => id !== task.id);
            saveSidebarPinnedOrder(order);
            return order;
          });
        },
        // toast 只认服务端回报（清了 / 保留了哪些工作区、取消了几条定时），不再按任务形状预测（review D2b-06）
        resultToast: ({ report }) =>
          buildArchiveToast({
            title: task.title,
            wasRunning: task.runStatus === "running",
            report,
            plainSuffix: "、可在会话管理找回",
          }),
        undoAction: () => ({
          label: "撤销",
          onClick: () => {
            void (async () => {
              // 恢复方向同样标记：窗口内服务端旧快照（archived:true）不得闪掉刚恢复的行
              markArchiving(task.id, false);
              try {
                const { task: restored, report: restoreReport } =
                  await setTaskArchivedWithReport(task.id, false);
                upsertTask(restored);
                // 撤销也把定时找回来了：说一声（没定时就不打扰）
                // （Q9-06：已过点记为「已错过」/ 已用满次数的也要说，不只恢复了才说）
                if (restoreToastNeeded(restoreReport)) {
                  toast.success(buildRestoreToast(task.title, restoreReport));
                }
                // 恢复归档的置顶时把手动序接回去（跟会话页 restorePinnedOrder 同语义），
                // 否则钉还在、序掉到末尾
                if (restored.pinned) {
                  setPinnedOrder((prev) => {
                    if (prev.includes(task.id)) return prev;
                    const order = [...prev, task.id];
                    saveSidebarPinnedOrder(order);
                    return order;
                  });
                }
              } catch (err) {
                toast.error(`撤销失败：${(err as Error).message}`);
              } finally {
                unmarkArchiving(task.id);
              }
            })();
          },
        }),
        onFailed: () => {
          // 先放行再恢复：标记窗口内恢复性 upsert 会被当旧快照拒掉
          unmarkArchiving(task.id);
          upsertTask({ ...task, archived: task.archived });
          void refresh();
        },
        onSettled: () => {
          unmarkArchiving(task.id);
          archivingIdsRef.current.delete(task.id);
          setArchivingIds((prev) => {
            const next = new Set(prev);
            next.delete(task.id);
            return next;
          });
        },
        navigate: (to) => router.push(to),
        toast,
      });
    } finally {
      archivingIdsRef.current.delete(task.id);
    }
  };

  const empty = sorted.length === 0;
  // 首拉失败（没任何旧数据 + 有失败原因）≠「还没有任务」：画失败态 + 重试，不下「没有」的结论
  const listView = deriveListLoadView({
    loaded,
    loadError,
    count: tasks.length,
  });

  const renderChatGroups = (groups: SidebarGroup[]) => (
    <div className="flex flex-col gap-3">
      {groups.map((group) => {
        const collapsed = collapsedKeys.has(group.key);
        const isPinned = group.key === "pinned";
        // 置顶无单一 cwd，不展示「+」；仓组 / Home 可预绑新建
        const createPaths = repoPathsForGroupCreate(group);
        // 非置顶组默认只展 4 条
        const expanded = expandedGroups.has(group.key);
        // 当前打开的对话即使排在第 4 条之后也要露出来（见 pickVisibleGroupItems）；
        // 在跑 / 有后台子代理 / 有未答提问的行同样不许折进「展开其余」（V7-02）：
        // 转圈、等回答这些信号只画在行上，被折叠就等于看不见
        const { visible: visibleItems, hiddenCount } = pickVisibleGroupItems(
          group.items,
          {
            limit: isPinned ? Number.POSITIVE_INFINITY : GROUP_VISIBLE_LIMIT,
            expanded,
            activeId,
            alwaysShow: isSidebarAlwaysShowItem,
          },
        );
        return (
          <div key={group.key} className="flex flex-col gap-0.5">
            <div className="group/header flex w-full items-center gap-0.5 px-1 pt-1.5 pb-0.5">
              <button
                type="button"
                onClick={() => toggleCollapsed(group.key)}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 text-left"
                aria-expanded={!collapsed}
              >
                {collapsed ? (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground/60" />
                )}
                <span className="min-w-0 truncate text-xs font-semibold tracking-wide text-foreground">
                  {group.label}
                </span>
              </button>
              {createPaths !== null && (
                <Tooltip content="在此目录新建对话" side="right" delay={200}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-5 shrink-0 text-muted-foreground opacity-0 hover:text-foreground group-hover/header:opacity-100 focus-visible:opacity-100"
                    disabled={creatingChat}
                    aria-label="在此目录新建对话"
                    onClick={(e) => {
                      e.stopPropagation();
                      void createChat({ repoPaths: createPaths });
                    }}
                  >
                    <Plus className="size-3.5" />
                  </Button>
                </Tooltip>
              )}
            </div>
            {!collapsed && (
              <>
                {visibleItems.map((t) => renderItem(t))}
                {/* 当前对话被露出后可能已无隐藏项（刚好超限 1 条）：此时没有可展开的，不渲染 */}
                {!isPinned &&
                  group.items.length > GROUP_VISIBLE_LIMIT &&
                  (expanded || hiddenCount > 0) && (
                    <button
                      type="button"
                      onClick={() => toggleGroupExpanded(group.key)}
                      aria-expanded={expanded}
                      className="ml-6 flex w-fit items-center gap-1 px-1 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {expanded ? (
                        <ChevronUp className="size-3 shrink-0" />
                      ) : (
                        <ChevronDown className="size-3 shrink-0" />
                      )}
                      {expanded ? "收起" : `展开其余 ${hiddenCount} 条`}
                    </button>
                  )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    // 底色比主区深半档（bg-muted/30）：侧栏与内容区分层、不再「格格不入」（用户点名）——
    // 对标 Cursor / Linear 的侧栏做法；border-r 保留细分隔
    <aside
      aria-hidden={!open}
      // 收起态整棵退出 Tab 序 / 读屏：仅 aria-hidden 时里面的按钮（含底部损坏任务提示）仍能被 Tab 聚焦（V7-12 余项）
      inert={!open}
      className={cn(
        "h-full shrink-0 overflow-hidden border-r border-border/60 bg-muted/30",
        // 开合有 200ms 宽度过渡；拖右缘时必须关掉（见 resizing 的注释）
        !resizing && "transition-[width] duration-200 ease-out motion-reduce:transition-none",
      )}
      style={{ width: open ? width : 0 }}
    >
      {/* 固定内容宽度、收起时被外层裁掉、不挤压换行 */}
      <div className="flex h-full flex-col" style={{ width }}>
        {/* 顶部（v1.0 按模式变）：对话模式 =「新建对话」+「新建无记忆对话」（#10c）；
            工作台模式 = 活跃任务小标题 + 排期入口（#15a）+ 手动建任务（#04c） */}
        <div className="flex items-center gap-1 p-2 pb-1">
          {mode === "chat" ? (
            <>
              <Button
                className="flex-1"
                onClick={() => void createChat()}
                disabled={creatingChat}
              >
                {creatingChat ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Plus />
                )}
                新建对话
              </Button>
              <Tooltip
                content="新建无记忆对话：本窗口不读写长期记忆（不影响全局记忆开关）"
                side="right"
              >
                <span className="inline-flex">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    aria-label="新建无记忆对话"
                    disabled={creatingChat}
                    onClick={() => void createChat({ disableMemory: true })}
                  >
                    <Brain className="size-4 text-muted-foreground" />
                  </Button>
                </span>
              </Tooltip>
            </>
          ) : (
            <div className="flex h-9 flex-1 items-center justify-between gap-1 pl-3 pr-1">
              <span className="text-xs font-medium text-muted-foreground">
                进行中的任务
              </span>
              <div className="flex items-center gap-0.5">
                <Tooltip content="回到我的排期看板" side="bottom">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label="我的排期"
                    onClick={() => router.push("/")}
                  >
                    <CalendarRange className="size-3.5" />
                  </Button>
                </Tooltip>
                <Tooltip content="手动建任务（需求 / 日常）" side="right">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label="手动建任务"
                    onClick={() => router.push("/workitems/new")}
                  >
                    <Plus className="size-4" />
                  </Button>
                </Tooltip>
              </div>
            </div>
          )}
        </div>

        {/* 跨模式「待我处理」（#03a + #16c）与「查找 ⌘K」（#02b）常驻入口 */}
        <div className="flex items-center gap-1.5 px-2 pb-1.5">
          <button
            type="button"
            onClick={() => setAttentionOpen(true)}
            className={cn(
              "flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors",
              attentionCounts.total > 0
                ? "border-warning/40 bg-warning/10 text-foreground hover:bg-warning/15"
                : "border-border/50 bg-background/60 text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Bell className="size-3.5 shrink-0" />
              <span className="truncate">待我处理</span>
            </span>
            <span
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium tabular-nums",
                attentionCounts.total > 0
                  ? "bg-warning/20 text-warning"
                  : "text-muted-foreground",
              )}
            >
              {attentionCounts.total}
            </span>
          </button>
          <Tooltip content="全文搜索与快捷命令（⌘K）" side="right">
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("flowship:open-search"))}
              aria-label="查找"
              className="flex shrink-0 items-center gap-1 rounded-md border border-border/50 bg-background/60 px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
            >
              <Search className="size-3.5" />
              <span className="text-[10px] opacity-75">⌘K</span>
            </button>
          </Tooltip>
        </div>

        {/* 列表滚动区 */}
        <nav
          ref={navRef}
          className="min-h-0 flex-1 overflow-y-auto px-2 pb-2"
        >
          {!loaded ? (
            <LoadingState variant="inline" className="block px-3 py-2" />
          ) : listView === "error" ? (
            <div className="mt-2 flex flex-col items-center gap-2 rounded-md border border-dashed px-3 py-3 text-center">
              <p className="text-xs text-destructive">
                {mode === "chat" ? "对话" : "任务"}列表加载失败：{loadError}
              </p>
              <Button
                variant="outline"
                size="sm"
                disabled={retryingList}
                onClick={() => {
                  setRetryingList(true);
                  void refresh().finally(() => setRetryingList(false));
                }}
              >
                {retryingList ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                重试
              </Button>
            </div>
          ) : empty ? (
            <div className="mt-2">
              <EmptyHint variant="dashed" size="sm" align="center">
                {mode === "chat"
                  ? "还没有对话、点上方新建"
                  : "还没有任务、去看板挑一个需求启动"}
              </EmptyHint>
            </div>
          ) : mode === "chat" ? (
            renderChatGroups(chatGroups)
          ) : (
            <div className="flex flex-col gap-2">
              {timeGroups.map((group) => (
                <div key={group.key} className="flex flex-col gap-0.5">
                  <div className="px-3 pt-1 pb-0.5 text-[11px] text-muted-foreground">
                    {group.label}
                  </div>
                  {group.items.map((t) => renderItem(t))}
                </div>
              ))}
            </div>
          )}
        </nav>

        {/* meta.json 损坏的任务不在列表里（也点不进去）：在滚动区下方给个克制的提示，
            不随长列表滚走；没有损坏时不渲染（F3-02） */}
        <CorruptTasksNotice corrupt={corrupt} listTrusted={loaded && !loadError} />
      </div>
      <AttentionDrawer
        open={attentionOpen}
        onOpenChange={setAttentionOpen}
        summary={attentionSummary}
      />
    </aside>
  );
};
