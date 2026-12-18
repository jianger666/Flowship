"use client";

/**
 * 设置页（壳子）
 *
 * 组卡按用户心智（2026-08-18：模型提供方从「连接」拆成独立一栏）：
 *   模型（Cursor SDK / 自定义两块目录，默认提供方在目录下面）/ 连接（GitLab Token + 飞书集成 + 环境配置）/
 *   团队（wk 流程：WK 产出目录 + Delivery Hub）/
 *   偏好（跳转 IDE + 分支模板 + 提交快捷键 + 续用 Agent）/ 内置浏览器 / 电脑操作 / 仓库。
 * 各配置块以「节」组件（*-card.tsx 里的 XxxSection）拼进组卡、左侧锚点导航七项（与卡片自上而下的顺序一致）。
 * 内置浏览器、电脑操作两张卡曾游离在导航之外：滚到它们时导航高亮会停在「偏好」、也点不到——2026-11-24 用户要求
 * 「浏览器单独一个 tab」后并入导航（仍是长滚动 + 锚点，不是切页签：别回到「每个页签只有一两项」的旧布局）。
 * 存储已搬去 /sessions 会话管理（会话 tab + 存储占用 tab），设置不再挂载。
 *
 * - 能力类配置（MCP / Skill / Action）在 /actions 能力页 tab 管理
 * - 旧深链兼容：?focus=api-key → 模型、feishu|git|env → 连接、profile|preference → 偏好、
 *   mcp / skills → 重定向 /actions?tab=；?focus=model 本身就是模型栏、不再映射
 *
 * 拆分约定：状态管理 → hooks；配置节 → components/settings/*-card.tsx；本文件只组合。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, CircleAlert } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ChoiceButton } from "@/components/ui/choice-button";
import { LoadingState } from "@/components/ui/loading-state";
import { Separator } from "@/components/ui/separator";

import { useSettings } from "@/hooks/use-settings";
import { useModels } from "@/hooks/use-models";
import { useApiKeyInfo } from "@/hooks/use-api-key-info";
import { normalizeBrowserTabSaver } from "@/lib/browser-tab-saver";
import { getSettings } from "@/lib/local-store";
import { describeSettingsUnreadable } from "@/lib/settings-unreadable";
import { describeSettingsLoadFailure } from "@/lib/settings-load-state";
import { describeRetryPending } from "@/lib/settings-retry-pending";
import { createScrollSpy, type ScrollSpy } from "@/lib/settings-scroll-end";
import { scrollAnchorIntoContainer } from "@/lib/scroll-anchor";
import {
  ANTIGRAVITY_PROVIDER_ID,
  CURSOR_PROVIDER_ID,
  DEFAULT_MEEGLE_PROJECT,
  defaultModelForProvider,
  isCursorProvider,
  type AgentProviderId,
  type CustomProviderConfig,
} from "@/lib/types";
import { cn } from "@/lib/utils";

import { AntigravitySection } from "@/components/settings/antigravity-card";
import { ApiKeySection, DefaultModelSection } from "@/components/settings/api-key-card";
import {
  CustomProviderList,
  DefaultProviderSection,
} from "@/components/settings/custom-provider-card";
import { RepoCard } from "@/components/settings/repo-card";
import { DataTransferCard } from "@/components/settings/data-transfer-card";
import { GitLabSection } from "@/components/settings/git-card";
import { PreferenceSections } from "@/components/settings/preference-card";
import { BrowserSection } from "@/components/settings/browser-card";
import { ComputerUseSection } from "@/components/settings/computer-use-card";
import { CompanyEnvSection } from "@/components/settings/company-env-card";
import { CheckUpdateButton } from "@/components/settings/check-update-button";
import { DiagnosticsButton } from "@/components/settings/diagnostics-button";
import { FeishuCliSection } from "@/components/settings/feishu-cli-card";
import { WkHarnessSection } from "@/components/settings/wk-harness-card";
import { useWhatsNew } from "@/components/whats-new-host";
import { emptyCompanyEnv } from "@/lib/company-env";
import { hasWhatsNewFor } from "@/lib/whats-new";

// 左侧锚点导航（八组，顺序 = 卡片自上而下的顺序）：id 同 ?focus= 取值（card-<id>）
const NAV_ITEMS: Array<{ focus: string; label: string }> = [
  { focus: "model", label: "模型" },
  { focus: "connect", label: "连接" },
  { focus: "team", label: "团队" },
  { focus: "prefs", label: "偏好" },
  { focus: "browser", label: "内置浏览器" },
  { focus: "computer-use", label: "电脑操作" },
  { focus: "repos", label: "仓库" },
  { focus: "data", label: "数据" },
];

// 旧 focus 值 → 新分组（全站 settingsUrl("api-key") 等旧跳转不断链）
const LEGACY_FOCUS: Record<string, string> = {
  // 凭据曾挂在连接卡；现在模型栏自己就是 id=model、不用再映射
  "api-key": "model",
  feishu: "connect",
  git: "connect",
  // 曾短暂独立「环境」分组 → 并回连接
  env: "connect",
  profile: "prefs",
  preference: "prefs",
};

// 能力类 focus（已迁去 /actions 能力页）→ 对应 tab 的重定向表
const CAPABILITY_FOCUS: Record<string, string> = {
  mcp: "mcp",
  skills: "skills",
};

const SettingsPage = () => {
  const router = useRouter();
  const { openCurrent: openWhatsNew } = useWhatsNew();
  const {
    settings,
    loaded,
    unreadable,
    loadFailed,
    retrying,
    retryLoad,
    retryPending,
    dirty,
    update,
    saveFieldValue,
  } = useSettings();
  const { models, loading: modelsLoading, error: modelsError, fetchModels } = useModels();
  // API Key 归属信息（Cursor.me）——拉模型时顺便拉、展示在 Key 下面
  const { info: apiKeyInfo, fetchInfo } = useApiKeyInfo();

  // 新建对话用的默认提供方；Cursor 凭据始终可见，自定义条目在下面目录里
  const provider: AgentProviderId = settings.provider ?? CURSOR_PROVIDER_ID;
  const customProviders: CustomProviderConfig[] = useMemo(
    () => settings.customProviders ?? [],
    [settings.customProviders],
  );

  // 拉 Cursor 模型列表（进页 / 改 Key）。自定义条目各自在行内拉。
  const pullCursorModels = useCallback(
    (apiKey: string, options?: { manual?: boolean }) => {
      if (!apiKey.trim()) {
        void fetchModels({ provider: CURSOR_PROVIDER_ID, apiKey: "" }, options);
        // S13-15：清空 key 也要清掉账号信息块（否则上一把 key 的姓名 / 邮箱一直挂着）
        void fetchInfo("", options);
        return;
      }
      void fetchModels({ provider: CURSOR_PROVIDER_ID, apiKey }, options);
      void fetchInfo(apiKey, options);
    },
    [fetchModels, fetchInfo],
  );

  const handleApiKeyCommit = (value: string) => {
    // S13-15：值没变（只是点进去又点出来）不重复 PUT、不重复拉模型 / 账号信息；
    // 上次保存失败时 getSettings() 已回滚成旧值，这里仍视为有变化、会重试
    if (value === getSettings().apiKey) return;
    saveFieldValue("apiKey", value);
    pullCursorModels(value);
  };

  const handleCustomProvidersCommit = (next: CustomProviderConfig[]) => {
    saveFieldValue("customProviders", next);
  };

  const handleProviderChange = (next: AgentProviderId) => {
    saveFieldValue("provider", next);
    if (isCursorProvider(next)) pullCursorModels(settings.apiKey);
  };

  // 仓库提交：只落盘 repos（host 不进 settings、推进 / ship 时按任务仓库 remote 现推）
  const handleReposCommit = (next: typeof settings.repos) => {
    saveFieldValue("repos", next);
  };

  // 桌面端壳注入的版本号（web 版没有、不显示）；useEffect 读防 hydration mismatch
  const [appVersion, setAppVersion] = useState<string | null>(null);
  useEffect(() => {
    setAppVersion(window.__appVersion ?? null);
  }, []);

  // 进设置页若当前 provider 已配好凭据就自动拉一次——读 SWR 缓存秒出模型。
  // 用 ref 保证只跑一次。
  const didInitValidate = useRef(false);
  useEffect(() => {
    // 加载失败时 settings.apiKey 只是默认空串、不拉；「重试加载」成功后（loadFailed 翻 false）再用真实 key 拉一次
    if (!loaded || loadFailed || didInitValidate.current) return;
    didInitValidate.current = true;
    pullCursorModels(settings.apiKey);
  }, [loaded, loadFailed, pullCursorModels, settings.apiKey]);

  // 当前导航高亮项（点导航 / 滚动跟随都更新）
  const [activeFocus, setActiveFocus] = useState<string>(NAV_ITEMS[0].focus);
  // 高亮的三个来源（点导航 / 深链、IntersectionObserver、滚到底）都经这一个控制器：点导航 / 深链之后有一段锁定期，期间滚动跟随不改高亮（R20-12，逻辑与单测见 settings-scroll-end）。
  // 惰性创建一次（useRef），setActiveFocus 是稳定的 setState，所以回调里拿到的控制器永远是同一个
  const scrollSpyRef = useRef<ScrollSpy | null>(null);
  if (!scrollSpyRef.current) {
    scrollSpyRef.current = createScrollSpy(
      { now: () => Date.now(), setActive: setActiveFocus },
      NAV_ITEMS[NAV_ITEMS.length - 1]!.focus,
    );
  }
  const scrollSpy = scrollSpyRef.current;
  // ?focus= 锚点定位 + 短暂高亮
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // 点导航：滚到对应组卡 + 短暂高亮 ring
  const scrollToFocus = useCallback((focus: string) => {
    const id = `card-${focus}`;
    const el = document.getElementById(id);
    if (!el) return;
    scrollSpy.navigate(focus);
    // 只滚主区自己：scrollIntoView 会连带滚外壳（body 是 h-screen overflow-hidden，用户滚不动、脚本照样能滚）——
    // 点「仓库」这类最靠下的项，主区滚到底也对不齐顶部，浏览器就接着拽外壳：整个应用被往上拽、可视区只剩一截
    scrollAnchorIntoContainer(el);
    setHighlightId(id);
    window.setTimeout(() => setHighlightId(null), 1600);
  }, [scrollSpy]);

  useEffect(() => {
    if (!loaded) return;
    const raw = new URLSearchParams(window.location.search).get("focus");
    if (!raw) return;
    // 存储已并入会话管理：?focus=storage → /sessions
    if (raw === "storage") {
      router.replace("/sessions");
      return;
    }
    // 能力类 focus 重定向去能力页
    if (CAPABILITY_FOCUS[raw]) {
      router.replace(`/actions?tab=${CAPABILITY_FOCUS[raw]}`);
      return;
    }
    // 加载失败时卡片区整体不渲染（见下面的 {!loadFailed && …}），此时没有锚点可滚；
    // 依赖里带上 loadFailed：首次加载失败后「重试加载」成功，卡片才出现，这个 effect 才会再跑一次把 ?focus= 深链滚到位（S-6）。
    // 不会重复滚动：loadFailed 只在「重试加载」成功时由 true 翻 false 一次；成功加载后它不再变
    if (loadFailed) return;
    const focus = LEGACY_FOCUS[raw] ?? raw;
    requestAnimationFrame(() => scrollToFocus(focus));
  }, [loaded, loadFailed, router, scrollToFocus]);

  // 滚动跟随高亮：观察每张组卡、视口上半区内最靠前的算当前节
  // 依赖同样带 loadFailed（S-6）：卡片受 !loadFailed 控制，失败态下没有节点可观察；重试成功后卡片渲染出来才能挂上观察器。
  // 观察器每次重建前先 disconnect（cleanup），loadFailed 只翻一次，不会叠多个观察器
  useEffect(() => {
    if (!loaded || loadFailed) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const first = visible[0]?.target?.id;
        if (first?.startsWith("card-")) scrollSpy.observed(first.slice(5));
      },
      // 上缘 20% ~ 下缘 60% 之间算「当前在看」——偏向靠上的卡片
      { rootMargin: "-20% 0px -60% 0px" },
    );
    for (const item of NAV_ITEMS) {
      const el = document.getElementById(`card-${item.focus}`);
      if (el) observer.observe(el);
    }
    // 最后一张卡太短、滚到底也进不了上面的观察区间时：滚到底就高亮最后一项（S-8g）。
    // 滚动容器是 AppShell 的主区（不是 window），scroll 不冒泡，所以在 document 上用捕获阶段听，并只认包含最后一张卡的那个容器
    const lastFocus = NAV_ITEMS[NAV_ITEMS.length - 1]!.focus;
    const lastCard = document.getElementById(`card-${lastFocus}`);
    const onScroll = (e: Event) => {
      const box = e.target;
      if (box instanceof HTMLElement && lastCard && box.contains(lastCard)) scrollSpy.scrolled(box);
    };
    document.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [loaded, loadFailed, scrollSpy]);

  // 组卡外层包稳定 id + 锚点高亮 ring；scroll-mt 要 ≥ sticky 返回顶栏高度（~7rem）、
  // 否则锚点定位后卡片标题被浮顶盖住
  const wrapCard = (focus: string, node: ReactNode) => (
    <div
      id={`card-${focus}`}
      className={cn(
        "scroll-mt-28 rounded-xl transition-shadow duration-300",
        highlightId === `card-${focus}` && "ring-2 ring-primary/60",
      )}
    >
      {node}
    </div>
  );

  if (!loaded) {
    return <LoadingState variant="hero" />;
  }

  // 读取阶段没拿到磁盘上的真实配置（config.json 不可读，或网络 / 服务没就绪等瞬时失败）：
  // settings 此时只是默认值，渲染表单会误导用户以为配置丢了、还会诱导去改——改了也存不进去
  // （存了反而会以默认值覆盖磁盘，所以保存链也一律拒写）。所以只在顶部给明确原因 + 「重试加载」，卡片区整体不渲染
  const unreadableText = unreadable
    ? describeSettingsUnreadable(unreadable.reason)
    : null;
  const loadFailureText =
    unreadableText ?? (loadFailed ? describeSettingsLoadFailure() : null);

  // 首次保存失败、正在自动重试的字段（R20-11）：界面显示的是新值、磁盘上仍是旧值，常驻挂在浮顶栏里（滚到哪都看得见），重试成功 / 被拒 / 放弃后自动消失
  const retryNotice = describeRetryPending(retryPending);

  // 返回 = 回来路（任务详情 / 首页都可能）、无历史（直开 /settings）兜底回首页
  const handleBack = () => {
    if (window.history.length > 1) router.back();
    else router.push("/");
  };

  return (
    <div className="mx-auto flex max-w-5xl gap-8 px-6 py-8">
      {/* 左侧锚点导航：sticky 跟随、点击定位、滚动高亮当前节。
          top-8 必须 = 容器 py-8：sticky 吸附位和自然位重合、开始滚动那一刻不跳 8px
          （用户实测「出现顶栏分隔线时导航动一下」的根因） */}
      <nav className="sticky top-8 hidden h-fit w-40 shrink-0 flex-col gap-0.5 self-start md:flex">
        <div className="mb-2 px-2 text-xs font-medium text-muted-foreground">设置</div>
        {NAV_ITEMS.map((item) => (
          <ChoiceButton
            key={item.focus}
            shape="tab"
            selected={activeFocus === item.focus}
            onClick={() => scrollToFocus(item.focus)}
            className="w-full cursor-pointer"
          >
            {item.label}
          </ChoiceButton>
        ))}
        {/* 能力入口指路（MCP / Skill / Action 已迁能力页） */}
        <div className="mt-3 border-t pt-2">
          <button
            type="button"
            onClick={() => router.push("/actions")}
            className="w-full cursor-pointer rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          >
            能力 →
          </button>
        </div>
      </nav>

      {/* 右侧内容列（保持长滚动） */}
      <div className="min-w-0 max-w-3xl flex-1 space-y-6">
        {/* 窄屏（<768px）横向滚动分区导航：替代左侧隐藏的锚点栏 */}
        <nav
          aria-label="设置分区导航"
          className="-mx-2 flex items-center gap-1 overflow-x-auto px-2 pb-1 md:hidden"
        >
          {NAV_ITEMS.map((item) => (
            <ChoiceButton
              key={item.focus}
              shape="tab"
              selected={activeFocus === item.focus}
              onClick={() => scrollToFocus(item.focus)}
              className="shrink-0 cursor-pointer"
            >
              {item.label}
            </ChoiceButton>
          ))}
        </nav>

        {/* 顶部返回链接 + 页标题——sticky 浮顶：长页滚到底也能一眼找到回去的路
            （2026-07-15 用户反馈「滚到下边不知道怎么回去」）。
            -mt-8/pt-8 抵消容器 py-8：吸附时盖住上方 32px 滚动区、自然位置不变不跳动 */}
        <div className="sticky top-0 z-20 -mx-2 -mt-8 bg-background/95 px-2 pb-3 pt-8 backdrop-blur">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 mb-2 px-2"
            onClick={handleBack}
          >
            <ArrowLeft />
            返回
          </Button>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold">设置</h1>
            {appVersion && (
              <Tooltip content="桌面端版本号">
                <span className="text-xs text-muted-foreground">
                  v{appVersion}
                </span>
              </Tooltip>
            )}
            {appVersion && hasWhatsNewFor(appVersion) ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={openWhatsNew}
              >
                本版更新
              </Button>
            ) : null}
            <DiagnosticsButton />
            <CheckUpdateButton />
          </div>
          {retryNotice && (
            <div
              role="status"
              className="mt-2 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2"
            >
              <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <div className="min-w-0 text-xs leading-relaxed text-muted-foreground">
                <span className="font-medium text-foreground">{retryNotice.headline}。</span>
                {retryNotice.detail}
              </div>
            </div>
          )}
        </div>

        {loadFailureText && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/5 p-3"
          >
            <div className="flex items-start gap-2">
              <CircleAlert
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-destructive"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-sm font-medium text-foreground">
                  {loadFailureText.headline}
                </div>
                <div className="text-sm leading-relaxed text-muted-foreground">
                  {loadFailureText.detail}
                </div>
                {unreadable && unreadable.reason && (
                  <div className="font-mono text-xs break-all text-muted-foreground">
                    原因：{unreadable.reason}
                  </div>
                )}
                <div className="pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={retrying}
                    onClick={() => void retryLoad()}
                  >
                    {retrying ? "重试中…" : "重试加载"}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {!loadFailed && (
          <>
        {/* ---- 模型：提供方 + 凭据 + 默认模型 ---- */}
        {wrapCard(
          "model",
          <Card>
            <CardHeader>
              <CardTitle>模型</CardTitle>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="space-y-3">
                <div className="text-sm">Cursor SDK</div>
                <div className="space-y-4 rounded-md border border-border/60 p-4">
                  <ApiKeySection
                    apiKey={settings.apiKey}
                    info={apiKeyInfo}
                    onChange={(v) => update("apiKey", v)}
                    onCommit={handleApiKeyCommit}
                    className="py-0 first:pt-0 last:pb-0"
                  />
                  <div className="space-y-2 border-t border-border/60 pt-4">
                    <DefaultModelSection
                      models={models}
                      modelSelection={defaultModelForProvider(
                        settings,
                        CURSOR_PROVIDER_ID,
                      )}
                      onModelChange={(next) => {
                        saveFieldValue("defaultModel", next);
                      }}
                      canRefreshModels={!!settings.apiKey?.trim()}
                      onModelsRefresh={() =>
                        pullCursorModels(settings.apiKey, { manual: true })
                      }
                      modelsRefreshing={modelsLoading}
                      modelsError={modelsError}
                      providerId={CURSOR_PROVIDER_ID}
                      className="py-0 first:pt-0 last:pb-0"
                    />
                  </div>
                </div>
              </div>
              <AntigravitySection
                antigravityPath={settings.antigravityPath ?? ""}
                onPathChange={(v) => update("antigravityPath", v)}
                onPathCommit={(v) =>
                  saveFieldValue("antigravityPath", v.trim() || undefined)
                }
                defaultModel={defaultModelForProvider(
                  settings,
                  ANTIGRAVITY_PROVIDER_ID,
                )}
                onDefaultModelChange={(next) =>
                  saveFieldValue("antigravityDefaultModel", next)
                }
              />
              <CustomProviderList
                items={customProviders}
                onChange={(next) => update("customProviders", next)}
                onCommit={handleCustomProvidersCommit}
                defaultProvider={provider}
                onDefaultProviderChange={handleProviderChange}
              />
              <DefaultProviderSection
                value={provider}
                settings={settings}
                onChange={handleProviderChange}
                className="py-0 first:pt-0 last:pb-0"
              />
            </CardContent>
          </Card>,
        )}

        {/* ---- 连接：GitLab / 飞书 / 公司环境（模型凭据已拆走）---- */}
        {wrapCard(
          "connect",
          <Card>
            <CardHeader>
              <CardTitle>连接</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              <GitLabSection
                gitToken={settings.gitToken ?? ""}
                onTokenChange={(v) => update("gitToken", v)}
                onTokenCommit={(v) => saveFieldValue("gitToken", v)}
              />
              <Separator />
              <FeishuCliSection
                meegleProject={settings.meegleProject ?? { ...DEFAULT_MEEGLE_PROJECT }}
                onMeegleProjectChange={(v) => saveFieldValue("meegleProject", v)}
                feishuChatBridge={settings.feishuChatBridge === true}
                feishuChatBridgeSaved={!dirty.feishuChatBridge}
                onFeishuChatBridgeChange={(v) =>
                  saveFieldValue("feishuChatBridge", v)
                }
                feishuBridgeStreaming={settings.feishuBridgeStreaming !== false}
                onFeishuBridgeStreamingChange={(v) =>
                  saveFieldValue("feishuBridgeStreaming", v)
                }
                feishuGroupNonOwnerGuard={settings.feishuGroupNonOwnerGuard !== false}
                onFeishuGroupNonOwnerGuardChange={(v) =>
                  saveFieldValue("feishuGroupNonOwnerGuard", v)
                }
                feishuGroupBotsEqualRights={settings.feishuGroupBotsEqualRights === true}
                onFeishuGroupBotsEqualRightsChange={(v) =>
                  saveFieldValue("feishuGroupBotsEqualRights", v)
                }
              />
              <Separator />
              <CompanyEnvSection
                value={settings.companyEnv ?? emptyCompanyEnv()}
                onChange={(next) => update("companyEnv", next)}
                onCommit={(next) => saveFieldValue("companyEnv", next)}
              />
            </CardContent>
          </Card>,
        )}

        {/* ---- 团队：wk-harness 接入（WK 产出目录 + Delivery Hub，写 ~/.wk/config.yaml、不进 settings） ---- */}
        {wrapCard(
          "team",
          <Card>
            <CardHeader>
              <CardTitle>团队</CardTitle>
            </CardHeader>
            <CardContent>
              <WkHarnessSection />
            </CardContent>
          </Card>,
        )}

        {/* ---- 偏好：统一设置行（每项一行「名称+说明 | 控件」、divide-y 分隔——
             原「三小节各自小标题」层级太多、用户实测「还是有点乱」后定型） ---- */}
        {wrapCard(
          "prefs",
          <Card>
            <CardHeader>
              <CardTitle>偏好</CardTitle>
            </CardHeader>
            <CardContent>
              <PreferenceSections
                jumpIde={settings.jumpIde ?? "cursor"}
                onJumpIdeChange={(v) => saveFieldValue("jumpIde", v)}
                linkOpenMode={settings.linkOpenMode ?? "builtin"}
                onLinkOpenModeChange={(v) => saveFieldValue("linkOpenMode", v)}
                userRole={settings.userRole}
                onUserRoleChange={(v) => saveFieldValue("userRole", v)}
                branchTemplate={settings.branchTemplate ?? ""}
                onBranchTemplateChange={(v) => update("branchTemplate", v)}
                onBranchTemplateCommit={(v) => saveFieldValue("branchTemplate", v)}
                submitShortcut={settings.submitShortcut ?? "mod-enter"}
                keepAliveAfterReply={settings.keepAliveAfterReply === true}
                onSubmitShortcutChange={(v) => saveFieldValue("submitShortcut", v)}
                onKeepAliveAfterReplyChange={(v) =>
                  saveFieldValue("keepAliveAfterReply", v)
                }
                advanceReuseSession={settings.advanceReuseSession !== false}
                onAdvanceReuseSessionChange={(v) =>
                  saveFieldValue("advanceReuseSession", v)
                }
                agentShellGitBash={settings.agentShellGitBash ?? false}
                onAgentShellGitBashChange={(v) =>
                  saveFieldValue("agentShellGitBash", v)
                }
                isolateWorktreeDefault={settings.isolateWorktreeDefault ?? true}
                onIsolateWorktreeDefaultChange={(v) =>
                  saveFieldValue("isolateWorktreeDefault", v)
                }
                feishuBridgeKeepAwake={settings.feishuBridgeKeepAwake !== false}
                onFeishuBridgeKeepAwakeChange={(v) =>
                  saveFieldValue("feishuBridgeKeepAwake", v)
                }
                />
            </CardContent>
          </Card>,
        )}

        {/* ---- 内置浏览器（桌面端）：AI 权限开关 + 标签页上限 + 清登录态；左侧导航有独立入口（id=card-browser） ---- */}
        {wrapCard(
          "browser",
          <Card>
            <CardHeader>
              <CardTitle>内置浏览器</CardTitle>
            </CardHeader>
            <CardContent>
              <BrowserSection
                evaluateEnabled={settings.browserEvaluateEnabled !== false}
                onEvaluateEnabledChange={(v) =>
                  saveFieldValue("browserEvaluateEnabled", v)
                }
                recordInputValues={settings.browserRecordInputValues !== false}
                onRecordInputValuesChange={(v) =>
                  saveFieldValue("browserRecordInputValues", v)
                }
                storageAccess={settings.browserStorageAccess !== false}
                onStorageAccessChange={(v) =>
                  saveFieldValue("browserStorageAccess", v)
                }
                pagePermissions={settings.browserPagePermissions !== false}
                onPagePermissionsChange={(v) =>
                  saveFieldValue("browserPagePermissions", v)
                }
                trustLoopbackCerts={settings.browserTrustLoopbackCerts !== false}
                onTrustLoopbackCertsChange={(v) =>
                  saveFieldValue("browserTrustLoopbackCerts", v)
                }
                networkBodyRead={settings.browserNetworkBodyRead !== false}
                onNetworkBodyReadChange={(v) =>
                  saveFieldValue("browserNetworkBodyRead", v)
                }
                advancedTools={settings.browserAdvancedTools !== false}
                onAdvancedToolsChange={(v) =>
                  saveFieldValue("browserAdvancedTools", v)
                }
                maxTabs={settings.browserMaxTabs ?? 20}
                onMaxTabsChange={(v) => saveFieldValue("browserMaxTabs", v)}
                tabSaver={normalizeBrowserTabSaver(settings.browserTabSaver)}
                onTabSaverChange={(v) => saveFieldValue("browserTabSaver", v)}
                tabSaverKeepAlive={settings.browserTabSaverKeepAlive ?? []}
                onTabSaverKeepAliveChange={(v) =>
                  saveFieldValue("browserTabSaverKeepAlive", v)
                }
              />
            </CardContent>
          </Card>,
        )}

        {/* ---- 电脑操作（桌面端）：总开关 + macOS 权限 + 「锁屏时也能用」；同内置浏览器卡、左侧导航有独立入口（id=card-computer-use）。
             开关走 saveFieldValue 落盘；开机密码绝不进 settings、只经 window.__computerUse 进系统钥匙串 ---- */}
        {wrapCard(
          "computer-use",
          <Card>
            <CardHeader>
              <CardTitle>电脑操作</CardTitle>
            </CardHeader>
            <CardContent>
              <ComputerUseSection
                enabled={settings.computerUse === true}
                onEnabledChange={(v) => saveFieldValue("computerUse", v)}
                lockedAccess={settings.computerUseLockedAccess === true}
                onLockedAccessChange={(v) =>
                  saveFieldValue("computerUseLockedAccess", v)
                }
              />
            </CardContent>
          </Card>,
        )}

        {/* ---- 仓库 ---- */}
        {wrapCard(
          "repos",
          <RepoCard
            repos={settings.repos}
            onChange={(next) => update("repos", next)}
            onCommit={handleReposCommit}
          />,
        )}

        {/* ---- 数据：导出成 zip 搬到另一台电脑 / 导入后重启替换（导入安排在本卡里展示待生效状态） ---- */}
        {wrapCard("data", <DataTransferCard />)}
          </>
        )}
      </div>
    </div>
  );
};

export default SettingsPage;
