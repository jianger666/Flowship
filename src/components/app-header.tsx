"use client";

/**
 * 全站顶部条（自定义标题栏、V0.7.x；V0.8 加侧栏 toggle）
 *
 * 用户要 Cursor 式「同色一体顶栏」——消除 mac 原生灰标题栏那条异色横条：
 * - 壳侧（electron-app/main.js）：mac 用 titleBarStyle hiddenInset 隐藏原生栏、红黄绿浮左上；
 *   win 用 titleBarOverlay 让系统画右上角窗口控制按钮。
 * - 本组件：整条设为可拖动窗口区（-webkit-app-region: drag）、交互元素 no-drag。
 *
 * 布局三段：
 *   左：侧栏展开 / 收起 toggle（⌘B（mac）/ Ctrl+B（其它）同效、tooltip 文案按平台显示；状态由 AppShell 持有；mac 让开左上角交通灯）
 *   中：品牌（logo + 名字、点击回首页）——absolute 居中、跨页最稳的锚点
 *   右：功能键（更新 / 主题 / 设置；win 让出右上角窗口控制按钮位）
 *
 * 滚动分隔：不滚时与内容同色无缝；主区滚动 >0（scrolled 由 AppShell 算后传入）才浮现 border-b。
 *
 * Windows：右侧控件让出窗口控制按钮宽度；主题切换时把应用真实 bg/fg 同步给壳更新 overlay。
 */

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { AlarmClock, Blocks, LayoutDashboard, MessageSquare, MessageSquareText, PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import { useEffect, useState } from "react";
import { useTheme } from "next-themes";

import { MrInboxBell } from "@/components/mr-inbox/mr-inbox-bell";
import { ThemeToggle } from "@/components/theme-toggle";
import { UpdateBadge } from "@/components/update-badge";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useAppMode, type AppMode } from "@/hooks/use-app-mode";
import { useTaskList } from "@/hooks/use-task-list";
import { getModShortcutLabel } from "@/lib/keyboard-shortcuts";
import { normalizeShellPlatform } from "@/lib/platform-shortcuts";
import { getLastWorkId, getLastWorkKind } from "@/lib/view-memory";
import {
  syncTitleBarOverlayTheme,
  type TitleBarOverlayTheme,
} from "@/lib/titlebar-overlay";
import { cn } from "@/lib/utils";

declare global {
  interface Window {
    /** Electron preload 暴露的壳能力（仅桌面端有） */
    __shell?: {
      platform: string;
      setTitleBarOverlay: (opts: { color: string; symbolColor: string }) => void;
      markContentReady?: () => void;
      openExternal?: (url: string) => void;
      setInboxBadge?: (payload: { count: number; dataUrl?: string }) => void;
    };
  }
}

interface AppHeaderProps {
  // 侧栏是否展开（决定 toggle 的 aria / title 文案）
  sidebarOpen: boolean;
  // 点 toggle 切换侧栏（状态由 AppShell 持有 + localStorage 记忆）
  onToggleSidebar: () => void;
  // 主区是否已向下滚动（由 AppShell 算、>0 时顶栏浮现分隔线）
  scrolled: boolean;
}

/**
 * 胶囊双模式切换（v1.0 界面重构核心）：顶栏居中、点段切模式——
 * 工作台 → 上次视图（任务 / 甘特，有记忆时）/ `/`（无记忆兜底）、对话 → `/chats`。
 * 当前模式由 URL 推导（useAppMode）、不是本地 state——刷新 / 直开链接不漂移。
 * 中性页（设置 / 能力页）两段都不高亮（用户点名「设置页里为啥工作台 active」）。
 */
const ModeSwitch = ({ mode }: { mode: AppMode | null }) => {
  const router = useRouter();
  const pathname = usePathname();
  // 校验「上次任务」是否还有效（被删 / 归档就别跳、回甘特）——侧栏本来就订着这份列表
  const { tasks, loaded } = useTaskList();
  const segments: Array<{ key: AppMode; label: string; icon: React.ReactNode; href: string }> = [
    { key: "work", label: "工作台", icon: <LayoutDashboard className="size-4" />, href: "/" },
    { key: "chat", label: "对话", icon: <MessageSquare className="size-4" />, href: "/chats" },
  ];
  return (
    <div
      role="tablist"
      aria-label="模式切换"
      className="flex items-center gap-0.5 rounded-full border border-border/70 bg-muted/50 p-0.5"
    >
      {segments.map((s) => {
        const active = mode === s.key;
        return (
          <button
            key={s.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => {
              // 工作台：已在工作台模式里再点一次 = 回甘特「家」
              // （用户实测：详情里点工作台期望回看板，旧 guard 直接吞掉点击）
              if (active && s.key === "work") {
                if (pathname !== "/") router.push("/");
                return;
              }
              // 对话：再点会 /chats → Loading → replace 回同一详情，整页闪一下，保持 no-op
              if (active) return;
              // 从对话 / 中性页切回工作台：恢复上次离开时的视图（跟对话模式对称、
              // 用户拍板「在任务就回任务、在甘特就回甘特」）；没记忆 / 任务被删 / 已归档才回 `/`
              if (s.key === "work") {
                if (getLastWorkKind() === "task") {
                  const lastId = getLastWorkId();
                  if (lastId) {
                    if (!loaded) {
                      // 列表还没回来先信记忆、详情页自己会兜底（无效 id 显示空态回工作台）
                      router.push(`/tasks/${encodeURIComponent(lastId)}`);
                      return;
                    }
                    const t = tasks.find((x) => x.id === lastId);
                    if (t && !t.archived && (t.mode ?? "task") === "task") {
                      router.push(`/tasks/${encodeURIComponent(lastId)}`);
                      return;
                    }
                  }
                }
                router.push("/");
                return;
              }
              router.push(s.href);
            }}
            className={cn(
              // 尺寸加大一档（px-4 py-1.5 text-sm、用户确认「做明显点」）——顶栏一等导航；窄屏适度收紧避免挤占右侧
              "flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors duration-200 sm:gap-1.5 sm:px-4 sm:text-sm",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
              active
                ? "bg-selected text-selected-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {s.icon}
            {s.label}
          </button>
        );
      })}
    </div>
  );
};

export const AppHeader = ({
  sidebarOpen,
  onToggleSidebar,
  scrolled,
}: AppHeaderProps) => {
  // 当前生效主题（深 / 浅）——变化时同步 Windows overlay 底色
  const { resolvedTheme } = useTheme();
  // 平台（"darwin" | "win32" | "linux" | ""）——决定左让交通灯 / 右让控制按钮
  const [platform, setPlatform] = useState("");
  // 当前模式（URL 推导）——胶囊高亮 + 侧栏过滤都用它
  const mode = useAppMode();
  // 中性页（设置 / 能力页）：胶囊两段都不高亮（这两页不属于任一模式）
  const pathname = usePathname();
  const isNeutralPage =
    pathname.startsWith("/settings") ||
    pathname.startsWith("/actions") ||
    pathname.startsWith("/sessions") ||
    pathname.startsWith("/schedules");

  useEffect(() => {
    setPlatform(window.__shell?.platform ?? "");
  }, []);

  // Windows 自定义标题栏：右上角窗口控制按钮条底色 / 图标色跟随应用主题（mac 走 hiddenInset、跳过）
  useEffect(() => {
    const shell = window.__shell;
    if (!shell || shell.platform === "darwin") return;
    // 不读 computed color：主题 token 是 OKLCH，Chromium 可能原样返回 oklch(...)
    // 让 rgb parser 失效，Windows overlay 留在启动期黑色。这里用壳侧同款 hex。
    const theme: TitleBarOverlayTheme =
      resolvedTheme === "dark" ? "dark" : "light";
    const id = requestAnimationFrame(() => {
      syncTitleBarOverlayTheme(theme);
    });
    return () => cancelAnimationFrame(id);
  }, [resolvedTheme]);

  const isWin = platform === "win32";
  const isMac = platform === "darwin";
  // 侧栏 toggle 的键位文案：mac ⌘B、其它 Ctrl+B。platform 是 mount 后才读的 state（SSR / 首次渲染为 ""），
  // 首屏先按 Ctrl+B 渲染、mac 上 mount 后切 ⌘B，不会 hydration 不一致
  const sidebarToggleKeys = getModShortcutLabel(normalizeShellPlatform(platform), "B");

  return (
    <header
      className={cn(
        "sticky top-0 z-40 flex h-14 shrink-0 items-center border-b border-transparent bg-background transition-colors [-webkit-app-region:drag]",
        scrolled && "border-border/70",
      )}
    >
      {/* 左：侧栏 toggle 常驻顶栏（红绿灯右侧、位置固定不随开合跳——展开 / 收起都点这一个）。
          mac 用更大左 padding 让开交通灯、再多留一段间距（用户要「离红绿灯远一点」）。 */}
      {/* v1.0：顶栏去品牌（桌面 app 有 dock 图标 + 窗口标题、顶栏 logo 冗余且突兀——
          用户点名）；回首页 = 点胶囊「工作台」、语义更明确 */}
      <div
        className={cn(
          "flex items-center pl-3 *:[-webkit-app-region:no-drag]",
          isMac && "pl-22",
        )}
      >
        {/* 收起 / 展开侧栏的**唯一**入口（侧栏里不再放第二个按钮——收起后它跟着侧栏消失，用户找不到展开在哪）。
            图标随状态变：展开时是「收起」图标、收起后是「展开」图标；尺寸与右侧功能图标一致 */}
        <Tooltip content={`${sidebarOpen ? "收起侧栏" : "展开侧栏"}（${sidebarToggleKeys}）`}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="[&_svg:not([class*='size-'])]:size-4.5"
            onClick={onToggleSidebar}
            aria-label={sidebarOpen ? "收起侧栏" : "展开侧栏"}
          >
            {sidebarOpen ? <PanelLeftClose /> : <PanelLeftOpen />}
          </Button>
        </Tooltip>
      </div>

      {/* 居中：工作台 / 对话 胶囊切换（v1.0 双模式核心）；窄屏参与 flex 布局避免与右侧按钮重叠，>=640px 保持视觉绝对居中 */}
      <div className="mx-auto shrink-0 px-1 [-webkit-app-region:no-drag] sm:absolute sm:left-1/2 sm:mx-0 sm:-translate-x-1/2 sm:px-0">
        <ModeSwitch mode={isNeutralPage ? null : mode} />
      </div>

      {/* 右：功能键（win 让出右上角窗口控制按钮位；不能让 sm:pr-4 覆盖 win 右间距）；主题 / 设置统一纯图标 ghost、规格对齐 */}
      <div
        className={cn(
          "flex shrink-0 items-center gap-0.5 *:[-webkit-app-region:no-drag] sm:ml-auto sm:gap-1",
          isWin ? "pr-36" : "pr-2 sm:pr-4",
        )}
      >
        {/* 桌面端有新版本就绪时亮起（壳注入版本号后显示） */}
        <UpdateBadge />
        {/* 提测收件箱（QA 拉取式：Inbox 图标 + 未读数 badge + Popover 面板） */}
        <MrInboxBell />
        {/* 主题切换（浅色 / 深色 / 跟随系统） */}
        <ThemeToggle />
        {/* 能力页入口（Action / Skill / MCP 集中管理、v1.0.x）；
            图标升一档尺寸（用户确认「做明显点」）+ [&_svg] 放大 */}
        <Tooltip content="能力（Action / Skill / MCP）">
          <Button
            variant="ghost"
            size="icon"
            className="[&_svg:not([class*='size-'])]:size-4.5"
            nativeButton={false}
            render={
              <Link
                href="/actions"
                className="no-underline"
                aria-label="能力"
              />
            }
          >
            <Blocks />
          </Button>
        </Tooltip>
        <Tooltip content="定时任务">
          <Button
            variant="ghost"
            size="icon"
            className="[&_svg:not([class*='size-'])]:size-4.5"
            nativeButton={false}
            render={
              <Link
                href="/schedules"
                className="no-underline"
                aria-label="定时任务"
              />
            }
          >
            <AlarmClock />
          </Button>
        </Tooltip>
        <Tooltip content="会话管理">
          <Button
            variant="ghost"
            size="icon"
            className="[&_svg:not([class*='size-'])]:size-4.5"
            nativeButton={false}
            render={
              <Link
                href="/sessions"
                className="no-underline"
                aria-label="会话管理"
              />
            }
          >
            <MessageSquareText />
          </Button>
        </Tooltip>
        <Tooltip content="设置">
          <Button
            variant="ghost"
            size="icon"
            className="[&_svg:not([class*='size-'])]:size-4.5"
            nativeButton={false}
            render={
              <Link
                href="/settings"
                className="no-underline"
                aria-label="设置"
              />
            }
          >
            <Settings />
          </Button>
        </Tooltip>
      </div>
    </header>
  );
};
