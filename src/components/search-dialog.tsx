"use client";

/**
 * 搜索 + 命令面板（Cmd/Ctrl+K 单一入口、cmdk 风格）
 *
 * - 无搜索词：命令条目（新建对话 / 设置 / 工作台 / 对话列表 / 快捷键表）
 * - 有搜索词：全文搜索（GET /api/search、标题 + 对话内容）+ 命中的命令
 * - 侧栏放大镜按钮打开；本组件自挂 Cmd/Ctrl+K keydown
 * - 原独立 CommandPalette 已并入本组件退役（2026-07-21、避免双 Cmd+K 心智）
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import {
  Brain,
  Clock,
  FilePlus2,
  FolderGit2,
  History,
  Keyboard,
  LayoutDashboard,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";

import { KeyboardShortcutsDialog } from "@/components/keyboard-shortcuts-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyHint } from "@/components/ui/empty-hint";
import { Input } from "@/components/ui/input";
import { LoadingState } from "@/components/ui/loading-state";
import { useNewChat } from "@/hooks/use-new-chat";
import { useTaskList } from "@/hooks/use-task-list";
import { createModHotkeyHandler } from "@/components/hotkey-handler";
import { isModCombo } from "@/lib/keyboard-shortcuts";
import { findOccurrenceRanges } from "@/lib/text-search-highlight";
import type { TaskMode } from "@/lib/types";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/lib/ime";

const DEBOUNCE_MS = 300;

/** 与 /api/search 返回条目对齐（客户端自持、避免 import server 模块） */
type SearchHit = {
  taskId: string;
  title: string;
  mode: TaskMode;
  snippet?: string;
  eventId?: string;
  matchedIn: "title" | "content";
  ts: number;
};

type SearchApiResponse = {
  ok: boolean;
  results?: SearchHit[];
  error?: string;
};

/** 命令条目（原命令面板 actions 并入） */
type CommandEntry = {
  key: string;
  label: string;
  icon: ReactNode;
  run: () => void;
};

/** 混合列表项：命令在前、搜索结果在后（键盘索引统一编号） */
type ListItem =
  | { kind: "command"; entry: CommandEntry }
  | { kind: "hit"; hit: SearchHit };

/** mode 徽章文案 */
const modeLabel = (mode: TaskMode): string =>
  mode === "chat" ? "对话" : "任务";

/**
 * 把 snippet / 标题里命中的 query 用 <mark> 高亮（大小写不敏感、逐段切）。
 */
const highlightMatch = (text: string, query: string): ReactNode => {
  if (!query.trim() || !text) return text;
  // 区间走 lib 的 findOccurrenceRanges：小写化可能改变长度（İ），不能直接拿小写串下标切原文
  const ranges = findOccurrenceRanges(text, query);
  if (ranges.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  ranges.forEach((r, i) => {
    if (r.start > cursor) parts.push(text.slice(cursor, r.start));
    parts.push(
      <mark
        key={`m-${i}`}
        className="rounded-sm bg-primary/20 px-0.5 text-primary"
      >
        {text.slice(r.start, r.end)}
      </mark>,
    );
    cursor = r.end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
};

export const SearchDialog = ({
  showTrigger = true,
}: {
  /** 侧栏放大镜已改本地搜索；全局仍靠 Cmd/Ctrl+K，触发按钮可选 */
  showTrigger?: boolean;
}) => {
  const router = useRouter();
  const { upsertTask } = useTaskList();
  // 面板开关
  const [open, setOpen] = useState(false);
  // 快捷键表弹窗（命令条目唤起、原 global-shortcuts 持有的状态并入）
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // 搜索框文案
  const [query, setQuery] = useState("");
  // debounce 后真正用来请求的词
  const [debouncedQuery, setDebouncedQuery] = useState("");
  // 结果列表 + 对应规范化查询（仅当 resultsQuery === trimmed 时才合入可执行列表，防旧词结果被 Enter/点击误执行）
  const [results, setResults] = useState<SearchHit[]>([]);
  const [resultsQuery, setResultsQuery] = useState("");
  // 搜索服务错误（区分“搜索失败”与“确实无匹配”）
  const [searchError, setSearchError] = useState<string | null>(null);
  // 重试计数
  const [retryNonce, setRetryNonce] = useState(0);
  // 请求中
  const [loading, setLoading] = useState(false);
  // 键盘高亮索引
  const [activeIndex, setActiveIndex] = useState(0);
  // 列表容器：高亮项滚进视口
  const listRef = useRef<HTMLDivElement | null>(null);
  // 最新请求序号：丢弃过期响应
  const reqSeqRef = useRef(0);
  // 打开前聚焦的 DOM：仅在「未导航退出（Esc / 点遮罩）」时恢复焦点（#13c）
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedByActionRef = useRef(false);

  // 新建对话：与侧栏同一 hook（插列表 + 跳详情）
  const { createChat } = useNewChat((task) => {
    upsertTask(task);
    router.push(`/tasks/${task.id}`);
  });

  // Cmd/Ctrl+K 全局唤起 + 侧栏「查找 ⌘K」事件唤起（#02b）
  useEffect(() => {
    // 长按 repeat 帧只吞默认行为、不切换（否则按住时面板开关闪烁）
    const onKeyDown = createModHotkeyHandler(
      (e: globalThis.KeyboardEvent) => isModCombo(e, "k"),
      () => setOpen((v) => !v),
    );
    const onOpenEvent = () => setOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("flowship:open-search", onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("flowship:open-search", onOpenEvent);
    };
  }, []);

  // 打开时记录当前焦点并清空状态；未触发跳转直接关闭时恢复焦点
  useEffect(() => {
    if (open) {
      closedByActionRef.current = false;
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        previousFocusRef.current = active;
      }
      setQuery("");
      setDebouncedQuery("");
      setResults([]);
      setResultsQuery("");
      setSearchError(null);
      setLoading(false);
      setActiveIndex(0);
      return;
    }
    if (!closedByActionRef.current) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && document.contains(prev)) {
        requestAnimationFrame(() => prev.focus());
      }
    } else {
      previousFocusRef.current = null;
    }
  }, [open]);

  // 输入 debounce
  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [query]);

  // 调搜索 API
  useEffect(() => {
    const q = debouncedQuery.trim();
    if (!open) return;
    if (!q) {
      reqSeqRef.current++;
      setResults([]);
      setResultsQuery("");
      setSearchError(null);
      setLoading(false);
      return;
    }

    const seq = ++reqSeqRef.current;
    setLoading(true);
    setSearchError(null);
    const ac = new AbortController();

    void (async () => {
      try {
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(q)}`,
          { signal: ac.signal },
        );
        const data = (await res.json().catch(() => null)) as SearchApiResponse | null;
        if (seq !== reqSeqRef.current) return;
        if (!res.ok || !data?.ok || !Array.isArray(data.results)) {
          setResults([]);
          setResultsQuery("");
          setSearchError(data?.error?.trim() || `搜索失败（HTTP ${res.status}）`);
          return;
        }
        setResults(data.results);
        setResultsQuery(q);
        setSearchError(null);
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        if (seq !== reqSeqRef.current) return;
        setResults([]);
        setResultsQuery("");
        setSearchError(
          err instanceof Error && err.message.trim()
            ? `搜索服务异常：${err.message}`
            : "搜索服务暂时不可用",
        );
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    })();

    return () => ac.abort();
  }, [debouncedQuery, open, retryNonce]);

  const close = useCallback((byAction = false) => {
    closedByActionRef.current = byAction;
    setOpen(false);
  }, []);

  const goTo = useCallback(
    (hit: SearchHit) => {
      close(true);
      const basePath = `/tasks/${hit.taskId}`;
      const isSameTask =
        typeof window !== "undefined" && window.location.pathname === basePath;
      if (isSameTask && hit.eventId) {
        // 同会话内跳转不往 URL 塞 ?focusEvent=，避免刷新时再次跳回旧消息
        window.dispatchEvent(
          new CustomEvent("flowship:focus-event", {
            detail: { taskId: hit.taskId, eventId: hit.eventId },
          }),
        );
        return;
      }
      const target = hit.eventId
        ? `${basePath}?focusEvent=${encodeURIComponent(hit.eventId)}`
        : basePath;
      router.push(target);
      if (hit.eventId) {
        window.dispatchEvent(
          new CustomEvent("flowship:focus-event", {
            detail: { taskId: hit.taskId, eventId: hit.eventId },
          }),
        );
      }
    },
    [close, router],
  );

  // 命令条目：每渲染重算（O(常数)、run 闭包引用每渲染都新、memo 反而要 disable 依赖）
  const buildCommands = (): CommandEntry[] => {
    const q = query.trim().toLowerCase();
    const all: CommandEntry[] = [
      {
        key: "__new_chat__",
        label: "新建对话",
        icon: <Plus className="size-4" />,
        run: () => {
          close(true);
          void createChat();
        },
      },
      {
        key: "__new_workitem__",
        label: "手动建任务",
        icon: <FilePlus2 className="size-4" />,
        run: () => {
          close(true);
          router.push("/workitems/new");
        },
      },
      {
        key: "__work_tab__",
        label: "打开工作台 / 排期",
        icon: <LayoutDashboard className="size-4" />,
        run: () => {
          close(true);
          router.push("/");
        },
      },
      {
        key: "__chat_tab__",
        label: "打开对话列表",
        icon: <MessageSquare className="size-4" />,
        run: () => {
          close(true);
          router.push("/chats");
        },
      },
      {
        key: "__schedules__",
        label: "定时计划",
        icon: <Clock className="size-4" />,
        run: () => {
          close(true);
          router.push("/schedules");
        },
      },
      {
        key: "__sessions__",
        label: "会话与归档管理",
        icon: <History className="size-4" />,
        run: () => {
          close(true);
          router.push("/sessions");
        },
      },
      {
        key: "__capabilities__",
        label: "能力中心（Action / Skill / MCP / Rules）",
        icon: <Sparkles className="size-4" />,
        run: () => {
          close(true);
          router.push("/actions");
        },
      },
      {
        key: "__repos_settings__",
        label: "仓库配置",
        icon: <FolderGit2 className="size-4" />,
        run: () => {
          close(true);
          router.push("/settings?focus=repos");
        },
      },
      {
        key: "__memory_settings__",
        label: "记忆设置",
        icon: <Brain className="size-4" />,
        run: () => {
          close(true);
          router.push("/settings?focus=prefs");
        },
      },
      {
        key: "__settings__",
        label: "打开设置",
        icon: <Settings className="size-4" />,
        run: () => {
          close(true);
          router.push("/settings");
        },
      },
      {
        key: "__shortcuts__",
        label: "键盘快捷键",
        icon: <Keyboard className="size-4" />,
        run: () => {
          close(true);
          setShortcutsOpen(true);
        },
      },
    ];
    return q ? all.filter((a) => a.label.toLowerCase().includes(q)) : all;
  };

  const trimmed = query.trim();
  const commands = buildCommands();
  // 只有当搜索结果归属的查询与当前输入完全一致时，才加入可执行列表（防切词后 Enter / 点击误进旧会话）
  const matchingResults =
    trimmed.length > 0 && resultsQuery === trimmed ? results : [];
  // 混合列表：命令在前、搜索结果在后（键盘索引统一编号）
  const items: ListItem[] = [
    ...commands.map((entry): ListItem => ({ kind: "command", entry })),
    ...matchingResults.map((hit): ListItem => ({ kind: "hit", hit })),
  ];

  // 高亮跟随实时过滤列表：commands 按 query 即时滤、results 按 debounce——
  // 只跟 debouncedQuery/results 会在输入过程中让 activeIndex 指到已消失的旧项。
  // 依赖 items.length + 首项 key，列表一变就重置；越界再 clamp 兜底。
  // R29：键入或用方向键期间锁定键盘选择，静止鼠标不抢占高亮；鼠标真实移动后才接管
  const pointerMovedRef = useRef(false);
  const itemsSignature =
    items.length === 0
      ? "empty"
      : `${items.length}:${items[0]!.kind === "command" ? items[0]!.entry.key : items[0]!.hit.taskId}`;
  useEffect(() => {
    pointerMovedRef.current = false;
    setActiveIndex(0);
  }, [itemsSignature]);

  // Enter / 箭头用的安全索引：列表变短时不指向空洞
  const safeActiveIndex =
    items.length === 0 ? 0 : Math.min(activeIndex, items.length - 1);

  const runActive = () => {
    const item = items[safeActiveIndex];
    if (!item) return;
    if (item.kind === "command") item.entry.run();
    else goTo(item.hit);
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      pointerMovedRef.current = false;
      setActiveIndex((i) => {
        const cur = items.length === 0 ? 0 : Math.min(i, items.length - 1);
        return items.length ? (cur + 1) % items.length : 0;
      });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      pointerMovedRef.current = false;
      setActiveIndex((i) => {
        const cur = items.length === 0 ? 0 : Math.min(i, items.length - 1);
        return items.length ? (cur - 1 + items.length) % items.length : 0;
      });
    } else if (e.key === "Enter") {
      e.preventDefault();
      runActive();
    }
  };

  // 高亮项滚进视口
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-search-index="${safeActiveIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [safeActiveIndex]);

  // 防抖窗口（300ms）内 query 已变但 debouncedQuery 尚未追上时视为等待态，避免闪现「没有匹配结果」
  const isPending =
    loading || (trimmed.length > 0 && trimmed !== debouncedQuery.trim());
  const showError = !isPending && trimmed.length > 0 && searchError !== null;
  const showEmpty = !isPending && trimmed.length > 0 && items.length === 0;

  return (
    <>
      {showTrigger ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="搜索对话"
          onClick={() => setOpen(true)}
          className="shrink-0"
        >
          <Search className="size-4" />
        </Button>
      ) : null}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="gap-0 p-0 sm:max-w-lg"
        >
          <DialogTitle className="sr-only">搜索对话</DialogTitle>
          <div className="border-b p-2">
            <Input
              value={query}
              onChange={(e) => {
                pointerMovedRef.current = false;
                setQuery(e.target.value);
              }}
              onKeyDown={onInputKeyDown}
              placeholder="搜索对话或命令…"
              autoFocus
              className="h-8 border-none shadow-none focus-visible:ring-0 dark:bg-transparent"
            />
          </div>
          <div
            ref={listRef}
            onPointerMove={() => {
              pointerMovedRef.current = true;
            }}
            className="max-h-80 overflow-y-auto p-1.5"
          >
            {showEmpty && !showError ? (
              <div role="status" aria-live="polite">
                <EmptyHint size="sm" align="center">
                  没有匹配结果
                </EmptyHint>
              </div>
            ) : (
              <>
                {items.map((item, i) =>
                  item.kind === "command" ? (
                    <button
                      key={item.entry.key}
                      type="button"
                      data-search-index={i}
                      onClick={item.entry.run}
                      onMouseEnter={() => {
                        if (pointerMovedRef.current) setActiveIndex(i);
                      }}
                      onFocus={() => setActiveIndex(i)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm",
                        // 键盘高亮是瞬时态、走 accent（选中态规范只管持久选中）
                        i === safeActiveIndex && "bg-accent text-accent-foreground",
                      )}
                    >
                      <span className="shrink-0 text-muted-foreground">
                        {item.entry.icon}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {highlightMatch(item.entry.label, trimmed)}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        操作
                      </span>
                    </button>
                  ) : (
                    <button
                      key={item.hit.taskId}
                      type="button"
                      data-search-index={i}
                      onClick={() => goTo(item.hit)}
                      onMouseEnter={() => {
                        if (pointerMovedRef.current) setActiveIndex(i);
                      }}
                      onFocus={() => setActiveIndex(i)}
                      className={cn(
                        "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2.5 py-2 text-left",
                        i === safeActiveIndex && "bg-accent text-accent-foreground",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm">
                          {highlightMatch(item.hit.title || "未命名", trimmed)}
                        </span>
                        <Badge variant="secondary" size="xs">
                          {modeLabel(item.hit.mode)}
                        </Badge>
                      </div>
                      {item.hit.snippet ? (
                        <span className="line-clamp-2 text-xs text-muted-foreground">
                          {highlightMatch(item.hit.snippet, trimmed)}
                        </span>
                      ) : null}
                    </button>
                  ),
                )}
                {showError && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs text-destructive"
                  >
                    <span className="min-w-0 truncate">{searchError}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 shrink-0 px-2 text-xs"
                      onClick={() => setRetryNonce((n) => n + 1)}
                    >
                      重试
                    </Button>
                  </div>
                )}
                {isPending && trimmed.length > 0 && (
                  <div role="status" aria-live="polite">
                    <LoadingState variant="inline" className="block px-3 py-2" />
                  </div>
                )}
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <KeyboardShortcutsDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
      />
    </>
  );
};
