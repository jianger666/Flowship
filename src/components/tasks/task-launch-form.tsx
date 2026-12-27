"use client";

/**
 * 任务启动表单（V0.14、原 NewTaskDialog 的表单核心内联成页面组件）
 *
 * 两条入口：
 * - 看板点工作项 → 预览页（工作项详情 + 本表单）→ 标题 / 飞书链接预填（恒为需求任务）
 * - 看板「手动建任务」→ `/workitems/new`（无预填）→ 顶部显式二选「需求任务 / 日常任务」
 *
 * 手动路径任务类型（纯 UI、不落 schema）：
 * - 需求任务（默认）：飞书链接必填；QA 可填被测业务分支；非测试角色可选 worktree
 * - 日常任务：隐藏链接与分支相关字段；提交 storyUrl 空 → 服务端轻量态（原仓当前分支）
 * 切换模式草稿保留（切走再切回链接 / 分支仍在 state）
 *
 * 目标仓库每次留空、用户自己选。缺项点启动：对应 Field 标 warning，不在按钮旁挂黄字。
 */

import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Plug, Rocket } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox-row";
import { ChoiceButton } from "@/components/ui/choice-button";
import { FeatureBranchesField } from "@/components/tasks/feature-branches-field";
import { EmptyHint } from "@/components/ui/empty-hint";
import { Field } from "@/components/ui/field";
import { Form } from "@/components/ui/form";
import { Label } from "@/components/ui/label";
import { LoadingState } from "@/components/ui/loading-state";
import { ProviderModelPicker } from "@/components/ui/provider-model-picker";
import { MultiSelect } from "@/components/ui/multi-select";
import { Input } from "@/components/ui/input";
import { McpToggleList } from "@/components/tasks/mcp-toggle-list";
import { WkActivateFields } from "@/components/tasks/wk-activate-fields";
import { useCursorMcp } from "@/hooks/use-cursor-mcp";
import { useModels } from "@/hooks/use-models";
import { useRepoBranches } from "@/hooks/use-repo-branches";
import { resolveBranchTemplate } from "@/lib/branch-template";
import {
  getSettings,
  getSettingsUnreadable,
  initSettings,
  isSettingsLoaded,
} from "@/lib/local-store";
import {
  describeLaunchSettingsFailure,
  launchSettingsPhase,
  resolveLaunchReposView,
  type LaunchSettingsPhase,
  needsRemoteBranchRefresh,
  notGitRootRepoPaths,
} from "@/lib/launch-repos-state";
import {
  activateWkRequirement,
  fetchWkActivateContext,
  matchHubOwnerValue,
  wkActivateFieldErrors,
  type HubOwnerOption,
  type WkActivateFieldErrors,
} from "@/lib/wk-activate";
import {
  getModelCredsForProvider,
  hasModelCredsForProvider,
} from "@/lib/agent-provider";
import { reqIdPatchValue } from "@/lib/req-id";
import {
  resolveLaunchIsolateWorktree,
  roleSupportsWorktree,
} from "@/lib/role-worktree";
import { settingsUrl } from "@/lib/settings-link";
import { buildDefaultDailyTaskTitle } from "@/lib/task-display";
import { createTask } from "@/lib/task-store";

import {
  CURSOR_PROVIDER_ID,
  defaultModelForProvider,
  isAntigravityProvider,
  type ModelSelection,
  type RepoConfig,
  type Task,
  type UserRole,
} from "@/lib/types";

/** 手动建任务时的显式模式（看板预填路径不展示、恒走需求） */
type LaunchKind = "requirement" | "daily";

type LaunchFieldErrorKey =
  | "title"
  | "storyUrl"
  | "repos"
  | keyof WkActivateFieldErrors;

interface Props {
  /** 工作项名（标题预填、可改；手动入口传空） */
  initialTitle: string;
  /** 工作项详情页 URL；有值则固定带入、空则表单内可粘贴 */
  feishuStoryUrl: string;
  onCreated: (task: Task) => void;
}

const DRAFT_STORAGE_PREFIX = "flowship:task-launch-draft:";

interface TaskLaunchDraft {
  title?: string;
  storyUrl?: string;
  reqId?: string;
  launchKind?: LaunchKind;
  repoPaths?: string[];
  featureBranches?: Record<string, string>;
  runInRepo?: boolean;
}

export const TaskLaunchForm = ({ initialTitle, feishuStoryUrl, onCreated }: Props) => {
  const draftKey = `${DRAFT_STORAGE_PREFIX}${feishuStoryUrl.trim() || "new"}`;
  // 外部预填入口（?name=...&draft=...）：不读、不写、提交时也不清 "new" 手动建单草稿
  const isExternalPrefill = !feishuStoryUrl.trim() && Boolean(initialTitle.trim());
  const draftHydratedRef = useRef(false);
  // 任务标题（预填工作项名、可改）
  const [title, setTitle] = useState(initialTitle);
  // 飞书链接：预填路径用 prop；手动路径本地可编辑（初始空时放开输入）
  const [storyUrl, setStoryUrl] = useState(feishuStoryUrl);
  // wk 需求编号（团队规范的 REQ-ID）：手填或启动时激活写入；空 = 没有编号
  const [reqId, setReqId] = useState("");
  // 启动时激活（给技术 Owner 用）：默认关；Hub 没配 / 已手填编号则整块不出现
  const [wantActivate, setWantActivate] = useState(false);
  const [activateHubReady, setActivateHubReady] = useState(false);
  const [activateOwners, setActivateOwners] = useState<HubOwnerOption[]>([]);
  const [techOwner, setTechOwner] = useState("");
  const [semanticCode, setSemanticCode] = useState("");
  const [businessLine, setBusinessLine] = useState("");
  const [plannedOnlineDate, setPlannedOnlineDate] = useState("");
  // 有预填则隐藏链接框（看板进）；无预填才露出可编辑输入 + 模式二选
  const urlEditable = !feishuStoryUrl.trim();
  // 手动路径：需求任务（默认）/ 日常任务；切走再切回不丢草稿
  const [launchKind, setLaunchKind] = useState<LaunchKind>("requirement");
  // 目标仓库：每次留空，用户自己选
  const [repoPaths, setRepoPaths] = useState<string[]>([]);
  // QA 被测业务分支（日常模式隐藏、state 保留）
  const [featureBranches, setFeatureBranches] = useState<Record<string, string>>({});
  // 仓库下拉源（settings）
  const [repos, setRepos] = useState<RepoConfig[]>([]);
  // MCP 黑名单（默认设置页快照、可临时增减）
  const { names: availableMcp } = useCursorMcp(true);
  const [disabledMcp, setDisabledMcp] = useState<string[]>([]);
  const [mcpExpanded, setMcpExpanded] = useState(false);
  // 逃生口：直接在原仓库运行
  const [runInRepo, setRunInRepo] = useState(false);
  // null = 设置尚未加载；测试角色不渲染 worktree UI，提交时也强制不隔离。
  const [userRole, setUserRole] = useState<UserRole | undefined | null>(null);
  // 本单提供方（默认设置页默认项，可在表单里改、不改全局）
  const [pickedProvider, setPickedProvider] = useState(CURSOR_PROVIDER_ID);
  // 模型（默认：当前 pickedProvider 的 defaultModelForProvider）
  const [pickedModel, setPickedModel] = useState<ModelSelection>({ id: "" });
  const [defaultModelId, setDefaultModelId] = useState("");
  const { models: availableModels, fetchModels } = useModels();
  // 轻量调用（不 fetch）：所有角色都要——给「不是 git 仓根」提示用（D2a-03）
  const lightBranchMap = useRepoBranches(repoPaths);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  // 点启动后才出现的字段校验（Field.error，warning 色）
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<LaunchFieldErrorKey, string>>
  >({});

  // 手动 + 选了日常 → 轻量态 UI；看板预填恒为需求任务
  const isDailyLaunch = urlEditable && launchKind === "daily";
  // 只有 QA 的「被测业务分支」框要最新的远端分支：别的角色不发 refresh（服务端 git fetch --prune，D2a-01）
  const branchMap = useRepoBranches(
    needsRemoteBranchRefresh({
      isDailyLaunch,
      userRole,
      repoCount: repoPaths.length,
    })
      ? repoPaths
      : [],
    { refresh: true },
  );
  const notRootRepoPaths = notGitRootRepoPaths(repoPaths, lightBranchMap);

  // 设置读取阶段：loading（init 在途）/ ready（读到真实配置）/ failed（没读到、getSettings() 只是默认值）。
  // 仓库区只认它 + 仓库数（lib/launch-repos-state）——以前 init 失败也照样预填默认值、
  // 对用户说反话「还没配置仓库」且永不重试（第二轮 review V11-04）
  const [settingsPhase, setSettingsPhase] =
    useState<LaunchSettingsPhase>("loading");
  // config.json 本身读不了（区别于网络 / 服务没就绪这类瞬时失败）：失败提示多给一个「去设置页查看」入口
  const [settingsUnreadable, setSettingsUnreadable] = useState(false);
  const [retryingSettings, setRetryingSettings] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // init 结束后把 local-store 的结果灌进表单；mount 与「重试」共用（isAlive：卸载后迟到的回调不再 setState）
  const applyLoadedSettings = (isAlive: () => boolean) => {
    const loaded = isSettingsLoaded();
    setSettingsUnreadable(getSettingsUnreadable() !== null);
    setSettingsPhase(launchSettingsPhase(loaded));
    // 没读到磁盘上的真实配置：getSettings() 只是默认值（repos = []、角色 / 提供方 / worktree 偏好都是占位）——
    // 不拿它预填（否则默认值被当成用户配置），也不据此说「还没配置仓库」；等用户点「重试」
    if (!loaded) return;
    const s = getSettings();
    const providerId = s.provider ?? CURSOR_PROVIDER_ID;
    const defaultModel = defaultModelForProvider(s, providerId);
    setPickedProvider(providerId);
    setUserRole(s.userRole);
    setRepos(s.repos);
    setDisabledMcp(s.disabledMcpServers ?? []);
    setDefaultModelId(defaultModel?.id ?? "");
    setPickedModel(defaultModel?.id?.trim() ? defaultModel : { id: "" });
    // v1.1.x：隔离工作区默认值走设置页偏好（只读型用法可默认直跑原仓）、表单可临时改
    setRunInRepo(s.isolateWorktreeDefault === false);
    void fetchWkActivateContext()
      .then((ctx) => {
        if (!isAlive()) return;
        setActivateHubReady(ctx.hubReady);
        setActivateOwners(ctx.owners);
        setTechOwner((prev) => prev || matchHubOwnerValue(ctx.owners, ctx.ownerName));
      })
      .catch(() => {
        /* 读不到就当没配 Hub，不挡启动 */
      });
    void fetchModels(
      hasModelCredsForProvider(s, providerId)
        ? { ...getModelCredsForProvider(s, providerId), provider: providerId }
        : { apiKey: "", provider: providerId },
    );
  };

  // mount：await initSettings 后再读 cache 预填（冷启动同步 getSettings 会拿到 DEFAULT_SETTINGS）
  useEffect(() => {
    let alive = true;
    void (async () => {
      await initSettings();
      if (!alive) return;
      applyLoadedSettings(() => alive);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅 mount 预填一次
  }, []);

  // 「重试」：失败态下重新读设置。initSettings 失败会清空单飞 promise，所以这里会真的重发请求；
  // 成功 → 照 mount 的口径预填（提供方 / 模型 / 角色 / 仓库都换成真实配置）、仓库区换回选择器
  const handleRetrySettings = async () => {
    if (retryingSettings) return;
    setRetryingSettings(true);
    try {
      await initSettings();
    } finally {
      if (mountedRef.current) {
        applyLoadedSettings(() => mountedRef.current);
        setRetryingSettings(false);
      }
    }
  };

  // 恢复未提交草稿（按 workitem URL 或 new 区分，刷新 / 误退不丢已填项，#04e）
  // 外部预填入口既不读也不写 "new" 草稿，避免冲掉用户手动填了一半的建单草稿
  useEffect(() => {
    if (typeof window === "undefined" || isExternalPrefill || draftHydratedRef.current) return;
    draftHydratedRef.current = true;
    try {
      const raw = window.sessionStorage.getItem(draftKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as TaskLaunchDraft;
      if (parsed.title && !initialTitle.trim()) setTitle(parsed.title);
      if (parsed.storyUrl && !feishuStoryUrl.trim()) setStoryUrl(parsed.storyUrl);
      if (parsed.reqId) setReqId(parsed.reqId);
      if (parsed.launchKind === "daily" || parsed.launchKind === "requirement") {
        setLaunchKind(parsed.launchKind);
      }
      if (Array.isArray(parsed.repoPaths) && parsed.repoPaths.length > 0) {
        setRepoPaths(parsed.repoPaths);
      }
      if (parsed.featureBranches && typeof parsed.featureBranches === "object") {
        setFeatureBranches(parsed.featureBranches);
      }
      if (typeof parsed.runInRepo === "boolean") {
        setRunInRepo(parsed.runInRepo);
      }
    } catch {
      /* ignore malformed draft */
    }
  }, [draftKey, initialTitle, feishuStoryUrl, isExternalPrefill]);

  // 持续保存草稿到 sessionStorage
  useEffect(() => {
    if (typeof window === "undefined" || isExternalPrefill || !draftHydratedRef.current) return;
    const draft: TaskLaunchDraft = {
      title,
      storyUrl,
      reqId,
      launchKind,
      repoPaths,
      featureBranches,
      runInRepo,
    };
    try {
      window.sessionStorage.setItem(draftKey, JSON.stringify(draft));
    } catch {
      /* ignore quota */
    }
  }, [draftKey, isExternalPrefill, title, storyUrl, reqId, launchKind, repoPaths, featureBranches, runInRepo]);

  // initialTitle 异步到位（详情拉回来）时回填未被用户改过的标题
  useEffect(() => {
    setTitle((cur) => (cur.trim() ? cur : initialTitle));
  }, [initialTitle]);

  // 预填 URL 晚到（query 异步）时补上；手动路径不覆盖用户已粘贴的
  useEffect(() => {
    if (feishuStoryUrl.trim()) {
      setStoryUrl((cur) => (cur.trim() ? cur : feishuStoryUrl));
    }
  }, [feishuStoryUrl]);

  // 日常模式强制原仓（不建分支 / worktree）
  const forceOriginalRepo = isDailyLaunch;
  const showWorktreeOptions =
    userRole !== null && roleSupportsWorktree(userRole);

  // 激活块：需求任务 + Hub 已配 + 没手填编号 + 非 QA
  const showActivate = Boolean(
    !isDailyLaunch &&
      userRole !== "qa" &&
      activateHubReady &&
      !reqId.trim(),
  );
  const activateEnabled = showActivate && wantActivate;
  const canEnableActivate = activateOwners.length > 0;

  const clearFieldError = (key: LaunchFieldErrorKey) => {
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const collectLaunchErrors = (): Partial<
    Record<LaunchFieldErrorKey, string>
  > => {
    const errors: Partial<Record<LaunchFieldErrorKey, string>> = {};
    if (!isDailyLaunch) {
      if (!title.trim()) errors.title = "请填写";
      if (!storyUrl.trim()) {
        errors.storyUrl = urlEditable
          ? "请填写"
          : "工作项链接缺失、回看板重新进入";
      }
    }
    if (repoPaths.length === 0) errors.repos = "请选择";
    if (activateEnabled) {
      Object.assign(
        errors,
        wkActivateFieldErrors({
          semanticCode,
          businessLine,
          plannedOnlineDate,
          techOwner,
        }),
      );
    }
    return errors;
  };

  const handleLaunch = async () => {
    if (submittingRef.current || submitting) return;
    if (settingsPhase === "loading") return;
    // 设置没读到：仓库 / 角色 / 提供方 / worktree 偏好全是默认值占位，不拿它去校验或建任务——指路到「重试」
    if (settingsPhase === "failed") {
      toast.error("设置读取失败，先点「目标仓库」处的「重试」", {
        id: "launch-settings-failed",
      });
      return;
    }
    const errors = collectLaunchErrors();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (errors.storyUrl && !urlEditable) {
        toast.error(errors.storyUrl);
      }
      // 聚焦并滚动到首个校验失败的字段（#13c）
      const focusOrder: Array<[LaunchFieldErrorKey, string]> = [
        ["title", "l-title"],
        ["storyUrl", "l-story-url"],
        ["repos", "l-repos-field"],
      ];
      for (const [key, domId] of focusOrder) {
        if (!errors[key]) continue;
        const el = document.getElementById(domId);
        if (el) {
          el.scrollIntoView({ block: "center", behavior: "smooth" });
          const focusable =
            el instanceof HTMLInputElement || el instanceof HTMLButtonElement
              ? el
              : el.querySelector<HTMLElement>("button, input, [tabindex]");
          focusable?.focus();
        }
        break;
      }
      return;
    }
    setFieldErrors({});
    // 点下去就冻结：激活等待期间再改 worktree 勾选，不能改到即将创建的任务
    const isolateWorktree = resolveLaunchIsolateWorktree({
      role: userRole ?? undefined,
      forceOriginalRepo,
      runInRepo,
    });
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const settings = getSettings();
      const model = pickedModel.id?.trim() ? pickedModel : undefined;

      // 从 settings 快照选中仓的分支配置（settings 在 localStorage、server 读不到、建 task 时固化）
      const repoBaseBranches: Record<string, string> = {};
      const repoTestBranches: Record<string, string> = {};
      const repoDevBranches: Record<string, string> = {};
      const repoBranchTemplates: Record<string, string> = {};
      const repoFeatureBranches: Record<string, string> = {};
      for (const p of repoPaths) {
        const repo = settings.repos.find((r) => r.path === p);
        const ob = repo?.onlineBranch?.trim();
        if (ob) repoBaseBranches[p] = ob;
        const tb = repo?.testBranch?.trim();
        if (tb) repoTestBranches[p] = tb;
        const db = repo?.devBranch?.trim();
        if (db) repoDevBranches[p] = db;
        repoBranchTemplates[p] = resolveBranchTemplate(
          repo?.branchTemplate,
          settings.branchTemplate,
        );
        // 仅 QA 提交被测业务分支；日常 / fe/be 不走 repoFeatureBranches
        if (!isDailyLaunch && userRole === "qa") {
          const fb = featureBranches[p]?.trim();
          if (fb) repoFeatureBranches[p] = fb;
        }
      }

      let launchedReqId = isDailyLaunch
        ? undefined
        : (reqIdPatchValue(reqId) ?? undefined);
      if (activateEnabled) {
        const ownerOpt = activateOwners.find((o) => o.value === techOwner);
        const activated = await activateWkRequirement({
          projectUrl: storyUrl.trim(),
          projectName: title.trim(),
          semanticCode,
          businessLine,
          plannedOnlineDate,
          techOwner,
          techOwnerName: ownerOpt?.label,
        });
        launchedReqId = activated.reqId;
        setReqId(activated.reqId);
        setWantActivate(false);
        toast.success(
          activated.alreadyActivated
            ? `该工作项已激活，使用 ${activated.reqId}`
            : `已激活 ${activated.reqId}`,
        );
      }

      const task = await createTask({
        mode: "task",
        // 角色语义随任务固化，后续全局切角色不改变旧任务的分支行为。
        workRole: userRole ?? undefined,
        // 日常留空 → 自动「日常 · <首仓短名> · MM-DD HH:mm」；需求任务提交前 Field 已拦空标题
        title: title.trim()
          ? title.trim()
          : buildDefaultDailyTaskTitle(repoPaths),
        repoPaths,
        // 日常 → 空链接触发服务端轻量态；需求 → 必有链接
        feishuStoryUrl: isDailyLaunch ? undefined : storyUrl.trim() || undefined,
        reqId: launchedReqId,
        repoBaseBranches:
          Object.keys(repoBaseBranches).length > 0 ? repoBaseBranches : undefined,
        repoFeatureBranches:
          Object.keys(repoFeatureBranches).length > 0
            ? repoFeatureBranches
            : undefined,
        repoTestBranches:
          Object.keys(repoTestBranches).length > 0 ? repoTestBranches : undefined,
        repoDevBranches:
          Object.keys(repoDevBranches).length > 0 ? repoDevBranches : undefined,
        repoBranchTemplates:
          Object.keys(repoBranchTemplates).length > 0
            ? repoBranchTemplates
            : undefined,
        disabledMcpServers: disabledMcp.length > 0 ? disabledMcp : undefined,
        // 测试角色永不创建 worktree；其它角色仍按日常 / 用户选择决定。
        isolateWorktree,
        model,
        provider: pickedProvider,
      });
      try {
        if (!isExternalPrefill) {
          window.sessionStorage.removeItem(draftKey);
        }
      } catch {
        /* ignore */
      }
      onCreated(task);
    } catch (err) {
      toast.error(`启动失败：${(err as Error).message}`);
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // 「目标仓库」区画什么：loading / failed / picker / empty 四态（lib/launch-repos-state）
  const reposView = resolveLaunchReposView({
    phase: settingsPhase,
    repoCount: repos.length,
  });
  const settingsFailure = describeLaunchSettingsFailure(settingsUnreadable);

  return (
    <Form
      disabled={submitting}
      className="flex flex-col gap-4 rounded-xl bg-card p-4 text-card-foreground ring-1 ring-foreground/10"
    >
      {/* 手动入口：显式二选，避免「留空链接」隐式触发日常 */}
      {urlEditable && (
        <div className="grid gap-1.5">
          <Label>任务类型</Label>
          <div className="flex flex-wrap gap-1.5">
            <ChoiceButton
              shape="chip"
              selected={launchKind === "requirement"}
              onClick={() => setLaunchKind("requirement")}
            >
              需求任务
            </ChoiceButton>
            <ChoiceButton
              shape="chip"
              selected={launchKind === "daily"}
              onClick={() => setLaunchKind("daily")}
            >
              日常任务
            </ChoiceButton>
          </div>
          <p className="text-xs text-muted-foreground">
            {launchKind === "daily"
              ? "直接在原仓库当前分支运行，适合排查、修复或临时改动"
              : "关联飞书工作项，默认隔离 worktree，支持方案、实现与提测完整流程"}
          </p>
        </div>
      )}

      {/* 标题：需求任务必填；日常选填（留空提交时自动命名） */}
      <Field
        htmlFor="l-title"
        label="任务标题"
        required={!isDailyLaunch}
        error={fieldErrors.title}
      >
          <Input
            id="l-title"
            value={title}
            aria-invalid={!!fieldErrors.title}
            onChange={(e) => {
              setTitle(e.target.value);
              clearFieldError("title");
            }}
            placeholder={isDailyLaunch ? "留空自动命名" : "任务标题"}
          />
      </Field>

      {/* 飞书链接：需求任务必填（手动可编辑 / 看板预填隐藏）；日常任务整段隐藏、草稿保留 */}
      {urlEditable && !isDailyLaunch && (
        <Field
          htmlFor="l-story-url"
          label="飞书工作项链接"
          required
          error={fieldErrors.storyUrl}
        >
          <Input
            id="l-story-url"
            value={storyUrl}
            aria-invalid={!!fieldErrors.storyUrl}
            onChange={(e) => {
              setStoryUrl(e.target.value);
              clearFieldError("storyUrl");
            }}
            placeholder="粘贴飞书工作项链接"
          />
        </Field>
      )}

      {/* 激活在 REQ-ID 上面：勾上后编号由 Hub 生成，不必先填 */}
      {showActivate && (
        <WkActivateFields
          enabled={wantActivate}
          onEnabledChange={(next) => {
            setWantActivate(next);
            if (!next) {
              setFieldErrors((prev) => {
                const nextErrors = { ...prev };
                delete nextErrors.semanticCode;
                delete nextErrors.businessLine;
                delete nextErrors.plannedOnlineDate;
                delete nextErrors.techOwner;
                return nextErrors;
              });
            }
          }}
          canEnable={canEnableActivate}
          owners={activateOwners}
          techOwner={techOwner}
          onTechOwnerChange={(next) => {
            setTechOwner(next);
            clearFieldError("techOwner");
          }}
          semanticCode={semanticCode}
          onSemanticCodeChange={(next) => {
            setSemanticCode(next);
            clearFieldError("semanticCode");
          }}
          businessLine={businessLine}
          onBusinessLineChange={(next) => {
            setBusinessLine(next);
            clearFieldError("businessLine");
          }}
          plannedOnlineDate={plannedOnlineDate}
          onPlannedOnlineDateChange={(next) => {
            setPlannedOnlineDate(next);
            clearFieldError("plannedOnlineDate");
          }}
          errors={{
            semanticCode: fieldErrors.semanticCode,
            businessLine: fieldErrors.businessLine,
            plannedOnlineDate: fieldErrors.plannedOnlineDate,
            techOwner: fieldErrors.techOwner,
          }}
        />
      )}

      {/* wk 需求编号：选填、拿到编号后也能在任务详情页补。
          日常任务不出现（推进面板本来就不给日常任务出 wk 流程组） */}
      {!isDailyLaunch && userRole !== "qa" && (
        <Field
          htmlFor="l-req-id"
          label="REQ-ID"
          description={
            activateEnabled ? "激活后由 Hub 生成" : "可后补"
          }
        >
          <Input
            id="l-req-id"
            value={activateEnabled ? "" : reqId}
            disabled={activateEnabled}
            onChange={(e) => setReqId(e.target.value)}
          />
        </Field>
      )}

      <div id="l-repos-field">
      <Field
        label="目标仓库"
        required
        error={fieldErrors.repos}
      >
        {reposView === "loading" ? (
          <LoadingState variant="inline" label="读取设置中…" />
        ) : reposView === "failed" ? (
          // 设置没读到：说「读取失败 + 重试」，不说「还没配置仓库」（默认值里的空数组不是用户的配置）
          <EmptyHint size="sm" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="min-w-0 flex-1 basis-48">{settingsFailure.message}</span>
            <span className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={retryingSettings}
                onClick={() => void handleRetrySettings()}
              >
                {retryingSettings ? "重试中…" : "重试"}
              </Button>
              {settingsFailure.showSettingsLink && (
                <a
                  href={settingsUrl("repos")}
                  className="text-primary underline-offset-2 hover:underline"
                >
                  去设置页查看
                </a>
              )}
            </span>
          </EmptyHint>
        ) : reposView === "picker" ? (
          <MultiSelect<RepoConfig>
            options={repos}
            value={repoPaths}
            onChange={(next) => {
              setRepoPaths(next);
              if (next.length > 0) clearFieldError("repos");
            }}
            getKey={(r) => r.path}
            placeholder="选择仓库（可多选）"
            getSearchText={(r) => `${r.name} ${r.path}`}
            searchPlaceholder="搜索仓库名 / 路径"
            renderOption={(r) => (
              <>
                <span className="block w-full truncate font-medium">{r.name}</span>
                <span className="block w-full truncate text-xs text-muted-foreground">
                  {r.path}
                </span>
              </>
            )}
            renderTrigger={(selected) => {
              if (selected.length === 1) {
                const r = selected[0]!;
                return (
                  <>
                    <span className="shrink-0 font-medium">{r.name}</span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {r.path}
                    </span>
                  </>
                );
              }
              return (
                <>
                  <span className="shrink-0 font-medium">已选 {selected.length} 个</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {selected.map((r) => r.name).join(" + ")}
                  </span>
                </>
              );
            }}
          />
        ) : (
          <EmptyHint size="sm">
            还没配置仓库——
            <a
              href={settingsUrl("repos")}
              className="text-primary underline-offset-2 hover:underline"
            >
              去设置页添加
            </a>
          </EmptyHint>
        )}
        {notRootRepoPaths.length > 0 && (
          <p className="text-xs text-warning">
            {notRootRepoPaths
              .map((p) => repos.find((r) => r.path === p)?.name ?? p)
              .join("、")}
            {" "}
            不是 git 仓库根目录（是仓库里的子目录）：不会创建隔离工作区，也不会建分支，AI 会直接改这个目录
          </p>
        )}
      </Field>
      </div>

      {/* 角色选择已隐藏（v1.1.x 用户拍板「去掉」）：默认自适应——AI 从需求 + 仓库
          自己判断视角、比每单点一次枚举更省；字段保留在数据层、editing 兜底 */}

      {/* QA 需求任务：被测业务分支（可后补）；fe/be 不再展示分支字段 */}
      {!isDailyLaunch && userRole === "qa" && repoPaths.length > 0 && (
        <FeatureBranchesField
          repoPaths={repoPaths}
          repoNameOf={(p) => repos.find((r) => r.path === p)?.name ?? p}
          featureBranches={featureBranches}
          onChange={setFeatureBranches}
          branchMap={branchMap}
          hint="开发分支还没建立时可以留空，先做需求分析和测试用例；分支就绪后可在任务内编辑补上"
        />
      )}

      {/* 模型 */}
      <div className="grid gap-1.5">
        <Label>模型</Label>
        <ProviderModelPicker
          variant="full"
          providerId={pickedProvider}
          onProviderChange={(nextId) => {
            const s = getSettings();
            setPickedProvider(nextId);
            const nextModel = defaultModelForProvider(s, nextId);
            setDefaultModelId(nextModel?.id ?? "");
            setPickedModel(nextModel?.id?.trim() ? nextModel : { id: "" });
            void fetchModels(
              hasModelCredsForProvider(s, nextId)
                ? { ...getModelCredsForProvider(s, nextId), provider: nextId }
                : { apiKey: "", provider: nextId },
            );
          }}
          models={availableModels}
          selection={pickedModel}
          onModelChange={setPickedModel}
          emptyPlaceholder={
            defaultModelId
              ? isAntigravityProvider(pickedProvider)
                ? `默认: ${defaultModelId}（当前未拉取到可选模型）`
                : `默认: ${defaultModelId}（API Key 没填、改不了）`
              : "选择模型"
          }
        />
        {pickedModel.id && defaultModelId && pickedModel.id !== defaultModelId && (
          <p className="text-xs text-warning">已切到非默认模型</p>
        )}
      </div>

      {/* MCP 开关（默认全开、折叠） */}
      {availableMcp.length > 0 && (
        <div className="rounded-md border bg-card">
          <Button
            type="button"
            variant="ghost"
            disabled={submitting}
            onClick={() => setMcpExpanded((v) => !v)}
            className="h-auto w-full justify-start rounded-none rounded-t-md px-3 py-2 text-sm font-medium text-foreground/90"
          >
            {mcpExpanded ? <ChevronUp /> : <ChevronDown />}
            <Plug />
            <span>启用的 MCP servers</span>
            <span className="text-xs text-muted-foreground">
              {/* 黑名单可能残留已删除的 server 名（设置页快照）、直接减长度会出负数——按有效交集算 */}
              （{availableMcp.filter((n) => !disabledMcp.includes(n)).length}/
              {availableMcp.length}）
            </span>
          </Button>
          {mcpExpanded && (
            <div className="border-t p-3">
              <McpToggleList
                availableServers={availableMcp}
                disabled={disabledMcp}
                onChange={setDisabledMcp}
              />
            </div>
          )}
        </div>
      )}

      {/* 测试角色不出现 worktree 概念；日常任务强制原仓并隐藏勾选 */}
      {showWorktreeOptions &&
        (forceOriginalRepo ? (
          <p className="text-xs text-muted-foreground">
            日常任务直接在原仓库当前分支运行
          </p>
        ) : (
          <CheckboxRow
            checkboxId="l-use-worktree"
            checked={!runInRepo}
            onCheckedChange={(v) => setRunInRepo(!v)}
          >
            <span className="text-sm font-normal leading-none">
              使用 worktree 隔离运行（不影响原仓库、并行任务互不干扰）
            </span>
          </CheckboxRow>
        ))}

      {/* 创建任务：创建后进入任务页由用户决定推进动作（#04d） */}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={handleLaunch} disabled={submitting || settingsPhase === "loading"} className="gap-1.5">
          <Rocket className="size-4" />
          {submitting
            ? activateEnabled
              ? "激活中…"
              : "创建中…"
            : isDailyLaunch
              ? "创建日常任务"
              : "创建任务"}
        </Button>
        <span className="text-xs text-muted-foreground">
          创建后进入任务页，由你选择下一步推进动作
        </span>
      </div>
    </Form>
  );
};
