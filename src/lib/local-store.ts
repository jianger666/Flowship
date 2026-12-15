/**
 * 配置存取层：config.json（权威）+ 内存 cache（同步读）
 *
 * - 内存缓存 cache：初值 DEFAULT_SETTINGS；initSettings() 成功后用 config.json 覆盖
 * - getSettings()：同步读 cache（签名不变、调用方零改动）
 * - saveSettings()：写 cache + 串行队列 await 落 config.json（CR-08）
 * - init 未成功前拒绝整对象 PUT，避免用默认/脏缓存覆盖磁盘有效配置
 *
 * 历史：曾从 localStorage 无感迁移到 config.json（截止 2026-06-28）；迁移链已退役。
 * 纯 UI 偏好类 localStorage（recent-workdirs / 视图记忆等）不走本文件。
 *
 * 数据 schema 看 src/lib/types.ts
 */

import { BROWSER_TAB_SAVER_DEFAULT, normalizeBrowserKeepAlive, normalizeBrowserTabSaver } from "./browser-tab-saver";
import { DEFAULT_MEEGLE_PROJECT, JUMP_IDES, USER_ROLES, CURSOR_PROVIDER_ID } from "./types";
import type {
  ActionLayoutPref,
  FeAiFlowSettings,
  UserRole,
} from "./types";
import { migrateProviderSettings } from "./agent-provider";
import { RETIRED_SETTINGS_KEYS, readDefaultModel } from "./settings-legacy";
import { sanitizeRepoShellCommand } from "./repo-shell-command";
import {
  SettingsUnreadableError,
  parseSettingsUnreadable,
  type SettingsUnreadable,
} from "./settings-unreadable";
import { canPersistSettings } from "./settings-load-state";
import {
  emptyActionLayout,
  normalizeCollapsedGroups,
  normalizeGroupOrder,
} from "./action-layout";
import {
  cloneCompanyEnv,
  emptyCompanyEnv,
  normalizeCompanyEnv,
} from "./company-env";
import {
  parseStarredModels,
  starredIdsForProvider,
  toggleStarredModelId,
} from "./starred-models";

/** 已退役的 settings localStorage key——启动时删掉防残留脏数据被误读 */
const LEGACY_SETTINGS_KEY = "fe-ai-flow:settings";
const API = "/api/settings";
// CR-01：settings 读取只有这一个口（`/api/settings` 只剩 PUT / PATCH、没有 GET，原先脱敏的默认 GET 和 maskSettingsSecrets 已随 A2 删除）：
// client 初始化灌 cache 要真值（含明文密钥）——走这个全量读取口（仅 loopback、middleware 强制）
const API_FULL = "/api/settings/full";

export const DEFAULT_SETTINGS: FeAiFlowSettings = {
  apiKey: "",
  // 默认走 Cursor SDK（历史行为不变）；自定义条目在 customProviders，不覆盖旧用户的 apiKey
  provider: CURSOR_PROVIDER_ID,
  customProviders: [],
  defaultModel: { id: "" },
  repos: [],
  jumpIde: "cursor",
  submitShortcut: "mod-enter",
  // 网页链接 / 本地 HTML：默认内置浏览器
  linkOpenMode: "builtin",
  gitToken: "",
  // 留空 = 运行时回退内置兜底（feature/{storyId}-{taskTitle}）、不再预填进设置页
  branchTemplate: "",
  disabledMcpServers: [],
  mcpServers: {},
  actionLayout: {
    order: [],
    hidden: [],
    groupOrder: ["builtin", "team", "shared", "custom"],
    collapsedGroups: [],
  },
  // 答完保持连接——默认关，用户按需手动开
  keepAliveAfterReply: false,
  // 推进时续用当前会话（同一个 AI）——默认开；关 = 回到「每个 action 新起 agent」
  advanceReuseSession: true,
  // Windows Agent shell 用 Git Bash——默认关、非 win32 UI 也不展示
  agentShellGitBash: false,
  isolateWorktreeDefault: true,
  disabledSkills: [],
  disabledRules: [],
  starredModels: {},
  // 默认悟空产研空间——看板 / 收件箱唯一作用域（历史用户零迁移）
  meegleProject: { ...DEFAULT_MEEGLE_PROJECT },
  // 飞书消息桥接：默认关（决策 #3）；插电防休眠默认开（决策 #14）
  feishuChatBridge: false,
  feishuBridgeKeepAwake: true,
  // 飞书私聊流式回复：默认开；显式 false 才关
  feishuBridgeStreaming: true,
  // 群里非属主消息的提示词约束：默认开（2026-11-04 用户拍板）
  feishuGroupNonOwnerGuard: true,
  // 机器人与真人同权：默认关（机器人始终只答疑）
  feishuGroupBotsEqualRights: false,
  // 团队规范总开关：默认开（日常注入 knowledge）；显式 false 才关
  teamKnowledgeEnabled: true,
  // 内置浏览器：开关出厂全开（2026-11-27 用户拍板，显式 false 才关）；标签上限 20
  browserEvaluateEnabled: true,
  browserRecordInputValues: true,
  // 内置浏览器增强包 E2（契约 §15）：登录态读写 / 页面权限 / 高级调试工具组 / 本机证书放行 / 网络响应体读取都默认开
  browserStorageAccess: true,
  browserPagePermissions: true,
  browserTrustLoopbackCerts: true,
  browserNetworkBodyRead: true,
  browserAdvancedTools: true,
  browserMaxTabs: 20,
  // 内置浏览器：闲置标签页回收默认「标准」；保活站点默认空
  browserTabSaver: BROWSER_TAB_SAVER_DEFAULT,
  browserTabSaverKeepAlive: [],
  // 电脑操作：总开关与「锁屏时也能用」都默认关（只认显式 true）；开机密码不在 settings 里、只进系统钥匙串
  computerUse: false,
  computerUseLockedAccess: false,
  // 公司环境：默认空（设置页「环境配置」填写；运行时同步 company-env.json）
  companyEnv: emptyCompanyEnv(),
};

/**
 * 默认设置的浅拷贝（含嵌套数组 / 对象）。
 * 失败路径若直接 `return DEFAULT_SETTINGS` / `cache = DEFAULT_SETTINGS`，
 * 调用方 mutate 会污染共享常量——必须拷贝后再交出去。
 */
const cloneDefaultSettings = (): FeAiFlowSettings => ({
  ...DEFAULT_SETTINGS,
  defaultModel: { ...DEFAULT_SETTINGS.defaultModel },
  repos: [...DEFAULT_SETTINGS.repos],
  disabledMcpServers: [...(DEFAULT_SETTINGS.disabledMcpServers ?? [])],
  mcpServers: { ...(DEFAULT_SETTINGS.mcpServers ?? {}) },
  actionLayout: {
    order: [...(DEFAULT_SETTINGS.actionLayout?.order ?? [])],
    hidden: [...(DEFAULT_SETTINGS.actionLayout?.hidden ?? [])],
    groupOrder: [
      ...(DEFAULT_SETTINGS.actionLayout?.groupOrder ?? [
        "builtin",
        "team",
        "shared",
        "custom",
      ]),
    ],
    collapsedGroups: [
      ...(DEFAULT_SETTINGS.actionLayout?.collapsedGroups ?? []),
    ],
  },
  disabledSkills: [...(DEFAULT_SETTINGS.disabledSkills ?? [])],
  disabledRules: [...(DEFAULT_SETTINGS.disabledRules ?? [])],
  browserTabSaverKeepAlive: [...(DEFAULT_SETTINGS.browserTabSaverKeepAlive ?? [])],
  starredModels: { ...(DEFAULT_SETTINGS.starredModels ?? {}) },
  meegleProject: DEFAULT_SETTINGS.meegleProject
    ? { ...DEFAULT_SETTINGS.meegleProject }
    : undefined,
  companyEnv: cloneCompanyEnv(
    DEFAULT_SETTINGS.companyEnv ?? emptyCompanyEnv(),
  ),
  customProviders: (DEFAULT_SETTINGS.customProviders ?? []).map((p) => ({
    ...p,
  })),
});

const isBrowser = (): boolean =>
  typeof window !== "undefined" && typeof window.localStorage !== "undefined";

// 推进面板布局偏好归一：order / hidden / 分组字段；坏值回退缺省
const normalizeActionLayout = (raw: unknown): ActionLayoutPref => {
  if (!raw || typeof raw !== "object") return emptyActionLayout();
  const o = raw as {
    order?: unknown;
    hidden?: unknown;
    groupOrder?: unknown;
    collapsedGroups?: unknown;
  };
  const toStrArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return {
    order: toStrArr(o.order),
    hidden: toStrArr(o.hidden),
    groupOrder: normalizeGroupOrder(toStrArr(o.groupOrder)),
    collapsedGroups: normalizeCollapsedGroups(toStrArr(o.collapsedGroups)),
  };
};

/**
 * 默认飞书空间归一：缺失 / 形状不对 / key 非字符串或空 → 回落 DEFAULT_MEEGLE_PROJECT。
 * 历史 config 无此字段时自动落默认、不写迁移脚本。
 */
const normalizeMeegleProject = (
  raw: unknown,
): NonNullable<FeAiFlowSettings["meegleProject"]> => {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_MEEGLE_PROJECT };
  const o = raw as { key?: unknown; name?: unknown; simpleName?: unknown };
  if (typeof o.key !== "string" || !o.key.trim()) {
    return { ...DEFAULT_MEEGLE_PROJECT };
  }
  if (typeof o.name !== "string" || !o.name.trim()) {
    return { ...DEFAULT_MEEGLE_PROJECT };
  }
  return {
    key: o.key,
    name: o.name,
    ...(typeof o.simpleName === "string" && o.simpleName
      ? { simpleName: o.simpleName }
      : {}),
  };
};

/**
 * schema 归一：把 config.json 读出来的原始对象填全字段 + 校验、
 * 缺省 / 坏值回退默认。
 */
export const normalizeSettings = (
  parsed: Partial<FeAiFlowSettings> | null,
): FeAiFlowSettings => {
  if (!parsed || typeof parsed !== "object") return cloneDefaultSettings();

  // 非对象项过滤掉（脏 config 里可能混进 string / null）；path 不是非空字符串的项同样过滤：
  // 手改过的 config.json 里 `{name:"x"}` / `{path:123}` 会让侧栏按路径分组时 `.split` / `.startsWith` 抛 TypeError、
  // 应用壳白屏（评审 2026-11-01）。这类项没有路径就没有任何可用语义，丢掉比让整页崩好；下次落盘从 config.json 抹掉
  const repos = (Array.isArray(parsed.repos) ? parsed.repos : [])
    .filter((r): r is NonNullable<typeof r> & object => !!r && typeof r === "object")
    .filter((r) => {
      const p = (r as { path?: unknown }).path;
      return typeof p === "string" && p.trim() !== "";
    })
    .map((r) => {
      // 只读 / 脚本仓开关：只认显式 true、其它（缺省 / 脏值）当关
      const row = { ...(r as FeAiFlowSettings["repos"][number]) };
      // setupCommand 单行 / 限长归一（previewCommand 保持原样、不动）
      const setupCommand = sanitizeRepoShellCommand(row.setupCommand);
      delete row.setupCommand;
      return {
        ...row,
        ...(setupCommand !== undefined ? { setupCommand } : {}),
        readonly: row.readonly === true ? true : undefined,
        scriptRepo: row.scriptRepo === true ? true : undefined,
      };
    });
  const merged = { ...DEFAULT_SETTINGS, ...parsed };
  // 历史残留键读取时忽略、不落进归一结果（下次落盘就把它们从 config.json 抹掉）
  // username：V0.12.x 已删；gitHost：已退役（host 按任务仓库 remote 现推）；
  // groupCollab：2026-07-28 三个群协作开关砍掉、行为固定在 bridge-config.GROUP_COLLAB_POLICY
  // 旧单槽 customProvider 迁进 customProviders 后同样从归一结果抹掉，下次落盘清掉
  // （退役键表与服务端 PATCH 归一共用 settings-legacy.RETIRED_SETTINGS_KEYS，别各写一份）
  for (const k of RETIRED_SETTINGS_KEYS) {
    delete (merged as Record<string, unknown>)[k];
  }

  const migratedProvider = migrateProviderSettings(parsed);

  return {
    ...merged,
    // 与 gitToken 对称：非 string 脏值回落空串，避免后续当 string 用炸
    apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
    provider: migratedProvider.provider,
    customProviders: migratedProvider.customProviders,
    defaultModel: readDefaultModel(parsed.defaultModel),
    repos,
    // 代码跳转 IDE：枚举外的值（旧档 / 手改坏）回退 cursor
    jumpIde: JUMP_IDES.includes(parsed.jumpIde as never)
      ? (parsed.jumpIde as FeAiFlowSettings["jumpIde"])
      : "cursor",
    // 提交快捷键：旧配置没有 / 手改坏时回退当前默认行为
    submitShortcut:
      parsed.submitShortcut === "enter" ? "enter" : "mod-enter",
    // 链接打开方式：只认显式 "system"，缺省 / 手改坏都是内置
    linkOpenMode: parsed.linkOpenMode === "system" ? "system" : "builtin",
    // V0.6.1 加：ship PAT 明文存（用户拍板可接受）；host 不进 settings
    gitToken: typeof parsed.gitToken === "string" ? parsed.gitToken : "",
    // V0.6.7：全局默认分支命名模板；V0.12.x 起留空合法（运行时回退内置兜底）
    branchTemplate:
      typeof parsed.branchTemplate === "string" ? parsed.branchTemplate : "",
    // V0.6.5：建任务默认 MCP 黑名单快照源
    disabledMcpServers: Array.isArray(parsed.disabledMcpServers)
      ? parsed.disabledMcpServers
      : [],
    mcpServers:
      parsed.mcpServers &&
      typeof parsed.mcpServers === "object" &&
      !Array.isArray(parsed.mcpServers)
        ? (parsed.mcpServers as FeAiFlowSettings["mcpServers"])
        : {},
    // V0.9：推进面板布局偏好、坏值 / 缺省回退空（= 全显示、默认顺序）
    actionLayout: normalizeActionLayout(parsed.actionLayout),
    // v1.x：答完保持连接——缺省 / 坏值回退 false（关 = 每轮正常结束）
    keepAliveAfterReply: parsed.keepAliveAfterReply === true,
    // v1.10.7：推进续用当前会话——缺省 / 坏值回退 true（只有显式 false 才新起 agent）
    advanceReuseSession: parsed.advanceReuseSession !== false,
    // Windows：Agent shell 用 Git Bash、缺省 / 坏值回退 false（不改 SHELL）
    agentShellGitBash: parsed.agentShellGitBash === true,
    // v1.1.x：新任务默认隔离工作区、缺省 / 坏值回退 true（只有显式 false 才默认直跑原仓）
    isolateWorktreeDefault: parsed.isolateWorktreeDefault !== false,
    // v1.1.x：禁用 skill / rule 名单、坏值 / 缺省回退空（= 全启用）
    disabledSkills: Array.isArray(parsed.disabledSkills)
      ? (parsed.disabledSkills as unknown[]).filter(
          (s): s is string => typeof s === "string",
        )
      : [],
    disabledRules: Array.isArray(parsed.disabledRules)
      ? (parsed.disabledRules as unknown[]).filter(
          (s): s is string => typeof s === "string",
        )
      : [],
    // 每提供方常用模型（五角星）、坏值回退空
    starredModels: parseStarredModels(parsed.starredModels),
    // 我的角色：枚举外 / 缺省 → undefined（首页就绪清单据此判定未选）
    userRole: USER_ROLES.includes(parsed.userRole as UserRole)
      ? (parsed.userRole as UserRole)
      : undefined,
    // 默认飞书空间：缺 / 坏 → 悟空产研（看板 + 收件箱唯一作用域）
    meegleProject: normalizeMeegleProject(parsed.meegleProject),
    // 消息桥接全局开关：只认显式 true（决策 #3）
    feishuChatBridge: parsed.feishuChatBridge === true,
    // 插电防休眠：缺省 / 非 false → true（决策 #14）
    feishuBridgeKeepAwake: parsed.feishuBridgeKeepAwake !== false,
    // 流式回复：缺省 / 非 false → true（显式 false 才关）
    feishuBridgeStreaming: parsed.feishuBridgeStreaming !== false,
    // 群里非属主消息的提示词约束：缺省 / 非 false → true（显式 false 才关）
    feishuGroupNonOwnerGuard: parsed.feishuGroupNonOwnerGuard !== false,
    // 机器人与真人同权：只认显式 true（缺省 / 坏值 → 关）
    feishuGroupBotsEqualRights: parsed.feishuGroupBotsEqualRights === true,
    // 团队规范总开关：缺省 / 非 false → true（显式 false 才关）
    teamKnowledgeEnabled: parsed.teamKnowledgeEnabled !== false,
    // 内置浏览器开关：缺省 / 非 false → true（显式 false 才关；与 server 的 parseBrowserSettings 同口径）
    browserEvaluateEnabled: parsed.browserEvaluateEnabled !== false,
    browserRecordInputValues: parsed.browserRecordInputValues !== false,
    browserStorageAccess: parsed.browserStorageAccess !== false,
    browserPagePermissions: parsed.browserPagePermissions !== false,
    browserTrustLoopbackCerts: parsed.browserTrustLoopbackCerts !== false,
    browserNetworkBodyRead: parsed.browserNetworkBodyRead !== false,
    browserAdvancedTools: parsed.browserAdvancedTools !== false,
    browserMaxTabs:
      typeof parsed.browserMaxTabs === "number" &&
      Number.isInteger(parsed.browserMaxTabs) &&
      parsed.browserMaxTabs >= 5 &&
      parsed.browserMaxTabs <= 60
        ? parsed.browserMaxTabs
        : 20,
    // 闲置标签页回收：档位只认枚举（缺省 / 坏值 → 标准）、保活站点规整（与 server 的 parseBrowserSettings 同一份实现）
    browserTabSaver: normalizeBrowserTabSaver(parsed.browserTabSaver),
    browserTabSaverKeepAlive: normalizeBrowserKeepAlive(parsed.browserTabSaverKeepAlive),
    // 电脑操作两个开关：只认显式 true（缺省 / 坏值 → 关）
    computerUse: parsed.computerUse === true,
    computerUseLockedAccess: parsed.computerUseLockedAccess === true,
    // 公司环境：缺 / 坏 → 空配置（不挡启动）
    companyEnv: normalizeCompanyEnv(parsed.companyEnv),
  };
};

// 内存缓存：初值默认拷贝（勿直接挂 DEFAULT_SETTINGS 引用、防调用方 mutate 污染常量）。
// getSettings 同步读它——这是「保持同步签名、调用方零改动」的关键。
let cache: FeAiFlowSettings = cloneDefaultSettings();
// initSettings 单飞：多个 hook（providers / use-settings）同时调时共享同一 promise、
// 都等到 config.json 加载完再读缓存；失败时清空、允许下次重试（SPA 不刷页、bool 标志会永久挡住重试）。
let initPromise: Promise<void> | null = null;
// 最近一次 init 是否成功灌过权威 config.json。
// 失败时 cache 保持 DEFAULT_SETTINGS——禁止用它整对象 PUT 覆盖磁盘。
let initSucceeded = false;
// 最近一次 init 是否因 config.json 不可读（GET /full 返回 500 settings_unreadable）失败，及其 reason。
// 设置页据此显示明确错误、暂停保存，而不是一份会误导人的空表单；init 成功 / 换了别的失败则清空。
// 只管读取阶段：运行中途某次 PUT 才撞上 unreadable 可能是瞬时错误，不在这里记粘性状态。
let loadUnreadable: SettingsUnreadable | null = null;

export const getSettingsUnreadable = (): SettingsUnreadable | null =>
  loadUnreadable;

/**
 * 是否已成功把磁盘上的真实 config.json 灌进缓存（最近一次 init 的结果）。
 * false 时 getSettings() 只是默认值：设置页据此显示「加载失败 + 重试加载」、拒绝一切保存（见 canPersistSettings）。
 */
export const isSettingsLoaded = (): boolean => initSucceeded;

// 同步读缓存（签名不变、prepareRunArgs 等 9 处调用方一律不用改）
export const getSettings = (): FeAiFlowSettings => cache;

/** PUT /api/settings 收到非 2xx：携带 HTTP 状态码（message 仍是服务端的 error 文案 / `HTTP <状态码>`，保持 `instanceof Error` 兼容） */
class SettingsPutError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "SettingsPutError";
    this.status = status;
  }
}

/**
 * PUT config.json（CR-08：非 2xx 一律 throw——原实现 500 也静默当成功、重启后修改凭空消失）。
 * 抛出的 SettingsPutError 带状态码，saveSettingsDetailed 据此让设置页区分「重试可能成功」与「被拒绝」。
 * 响应里的 settings 脱敏后不再需要回填 mcpServers（server 不再在 PUT 后改写该字段）。
 */
const putSettings = async (body: FeAiFlowSettings): Promise<void> => {
  const res = await fetch(API, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) message = data.error;
    } catch {
      // 错误体不是 JSON、用状态码兜底
    }
    throw new SettingsPutError(message, res.status);
  }
};

/**
 * 字段级补丁（第三轮 D1-01）：PATCH /api/settings，服务端在写锁内读盘、只替换这些键。
 * value 为 undefined 的键走 remove（JSON 序列化会吞掉 undefined，不能当 patch 值发）。
 * 错误处理与 putSettings 同口径（SettingsPutError 带状态码）。
 */
const patchSettings = async (
  next: FeAiFlowSettings,
  keys: readonly (keyof FeAiFlowSettings)[],
): Promise<void> => {
  const patch: Record<string, unknown> = {};
  const remove: string[] = [];
  for (const k of keys) {
    const v = next[k];
    if (v === undefined) remove.push(k);
    else patch[k] = v;
  }
  const res = await fetch(API, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ patch, ...(remove.length > 0 ? { remove } : {}) }),
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) message = data.error;
    } catch {
      // 错误体不是 JSON、用状态码兜底
    }
    throw new SettingsPutError(message, res.status);
  }
};

/**
 * 启动初始化（app 根组件挂载时 await 一次、initialized 去重）
 *
 * 读 config.json：文件在 → 用文件覆盖缓存（权威源）；文件不在 → 用 DEFAULT_SETTINGS
 * 写进文件起步。文件链路挂了不阻塞、cache 保持 DEFAULT、下次启动再试；
 * 闸门禁止失败态整对象 PUT。
 */
export const initSettings = (): Promise<void> => {
  if (!isBrowser()) return Promise.resolve();
  // 已在跑 / 已跑完：复用同一 promise、不重复 fetch
  if (initPromise) return initPromise;
  initPromise = (async () => {
    // 清掉已退役的 settings localStorage 残留（一行、防脏数据被误读）
    try {
      window.localStorage.removeItem(LEGACY_SETTINGS_KEY);
    } catch {
      // 忽略：隐私模式 / 配额满等、不影响权威 config 路径
    }
    try {
      // 全量口（含明文密钥、仅 loopback）——灌 cache 必须真值；`/api/settings` 本身只收写（PUT / PATCH）、不回传 settings
      const res = await fetch(API_FULL);
      // 非 2xx（含 500 settings_unreadable）必须 throw——不得用默认值整包 PUT 覆盖磁盘
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        let errBody: { error?: string } | null = null;
        try {
          errBody = (await res.json()) as { error?: string } | null;
        } catch {
          // 错误体非 JSON、用状态码兜底
        }
        // config.json 损坏 / 读不了：单独成类，catch 里据此记状态（reason 服务端保证不含文件内容）
        const unreadable = parseSettingsUnreadable(errBody);
        if (unreadable) throw new SettingsUnreadableError(unreadable.reason);
        if (errBody?.error) detail = errBody.error;
        throw new Error(`GET ${API_FULL} ${detail}`);
      }
      const data = (await res.json()) as {
        exists?: boolean;
        settings?: unknown;
      };
      if (data.exists && data.settings) {
        cache = normalizeSettings(data.settings as Partial<FeAiFlowSettings>);
      } else if (data.exists === false) {
        // 明确「文件不存在」：用当前 cache（= DEFAULT_SETTINGS）写进 config.json 起步；
        // MCP 不自动从 Cursor 搬——用户在能力页自己导入
        await putSettings(cache);
      } else {
        // exists 字段缺失 = 响应形状不对、按失败处理（防误写）
        throw new Error("GET full settings 响应形状异常（缺 exists）");
      }
      initSucceeded = true;
      loadUnreadable = null;
    } catch (err) {
      console.warn(
        "[local-store] config.json 初始化失败、暂用默认设置、下次再试",
        err,
      );
      // 失败态：cache 回到默认拷贝、拒绝后续整对象 PUT
      cache = cloneDefaultSettings();
      initSucceeded = false;
      // 只有「config.json 不可读」才记状态；网络 / 其它失败不误报成它
      loadUnreadable =
        err instanceof SettingsUnreadableError ? { reason: err.reason } : null;
      initPromise = null; // 失败清空、允许下次重试
    }
  })();
  return initPromise;
};

// CR-08：客户端写队列——连续快速保存串行落盘、后发请求不可能被先发的整对象覆盖
let writeQueue: Promise<void> = Promise.resolve();

/** 在途保存数（乐观写 cache 之后、服务端结果回来之前） */
let inFlightSaves = 0;
/**
 * 有保存失败、但回滚不了（后发的乐观改动已经叠在它之上：`cache !== next`）——内存里留着一份磁盘上没有的值。
 * 等在途保存全部结束后用磁盘真值对一次账（评审 2026-11-01：并发保存下失败回滚会让内存与磁盘分叉，重启后改动丢失）。
 *
 * 只有对账**真正落地**（磁盘真值已写进 cache）才复位：对账被后发保存作废 / GET 失败 / 磁盘无文件时标记保留，
 * 下一次保存结束（在途清零）时再对一次——不复位就不会漏（R1-17：旧实现在发 GET 之前就复位，
 * 作废 / 失败分支之后没人再重试，分叉永久留在内存里）。
 */
let needsResync = false;
/** 每次保存起算 +1：对账的 GET 期间又有新保存就放弃这次对账（别用旧快照盖掉新的乐观值） */
let saveSeq = 0;

/**
 * 用磁盘上的真实配置对账内存 cache（只在「失败回滚不了」的并发场景下调；best-effort、失败不挡）。
 * 对账期间又有新的保存发起 / 仍有在途保存 → 放弃并保留 needsResync（下一次保存结束时会再对账）。
 */
const resyncCacheFromDisk = async (): Promise<void> => {
  const seq = saveSeq;
  try {
    const res = await fetch(API_FULL);
    if (!res.ok) return;
    const data = (await res.json()) as { exists?: boolean; settings?: unknown };
    if (!data.exists || !data.settings) return;
    if (seq !== saveSeq || inFlightSaves > 0) return;
    cache = normalizeSettings(data.settings as Partial<FeAiFlowSettings>);
    needsResync = false;
  } catch {
    // 对账失败不挡、标记保留：下一次保存结束 / 重新加载会再对齐
  }
};

/**
 * 最近一次被服务端拒绝的保存带回的原因（`error` 文案；没有就是 null）。
 * 设置页的 4xx toast 用它说明「为什么被拒」，而不是只给通用「请检查输入」（第四轮 Q2-03）。
 * 成功的保存会清空它；只有服务端明确给了原因（非 `HTTP <状态码>` 兜底文案）才记。
 */
let lastRejectReason: string | null = null;
export const getLastSettingsRejectReason = (): string | null => lastRejectReason;

export interface SaveSettingsResult {
  ok: boolean;
  /**
   * 失败时服务端的 HTTP 状态码：4xx = 服务端明确拒绝（重试没有意义），5xx = 写盘失败 / 暂时不可读（可能重试成功）。
   * 网络断 / 超时 / 初始化未成功这类没有响应的失败没有它。
   */
  status?: number;
}

/**
 * 写设置（CR-08 起 async：await 权威文件 config.json 写成功才算成功），失败时带上 HTTP 状态码。
 * 设置页的自动重试要靠它区分「重试可能成功」（5xx / 网络错误）和「重试永远不会成功」（400 这类校验被拒）。
 * 内存 cache 同步更新（乐观、getSettings 立即可读），失败回滚。
 */
export const saveSettingsDetailed = async (
  next: FeAiFlowSettings,
  /**
   * 这次只改了哪些顶层字段：给了就走字段级 PATCH（服务端读盘后只替换这些键，不会把别处刚改的内容还原）；
   * 不给 = 整对象 PUT（初始化写默认配置等「就是要整份覆盖」的场景）。第三轮 D1-01。
   */
  changedKeys?: readonly (keyof FeAiFlowSettings)[],
): Promise<SaveSettingsResult> => {
  // 没成功加载过磁盘上的真实配置 → 一律拒绝（返失败、不带状态码，调用方如 use-settings 自己 toast、不抛错）。
  //
  // 为什么不是「先重试 init、成功了就写 next」（旧实现，已删）：调用方的 next 是用 getSettings() 构造的，
  // init 成功前它只是默认值——重试成功后再 PUT 这份「默认值 + 用户改的一项」，会把磁盘上的
  // apiKey / gitToken / 仓库 / 公司环境 / MCP / provider 整个覆盖成默认值（review #16）。
  // 这里仍顺手重试一次加载：本次保存照拒，但缓存换成真实配置后，用户**下一次**操作（基于真实配置构造 next）才安全。
  // 必须在乐观更新 cache 之前：拒绝时 cache 一个字都不动。
  if (isBrowser() && !canPersistSettings({ initSucceeded })) {
    await initSettings();
    console.error(
      "[local-store] saveSettings 拒绝写入：config.json 尚未成功加载、避免用默认值覆盖磁盘配置",
    );
    return { ok: false };
  }
  // 乐观更新前记下旧 cache；PUT 失败时回滚，避免内存与磁盘分叉
  const prev = cache;
  cache = next;
  if (!isBrowser()) return { ok: false };
  inFlightSaves += 1;
  saveSeq += 1;
  // 权威写：挂到串行队列尾（保序）、await 服务端结果（失败不再被静默当成功）
  const attempt = writeQueue.then(() =>
    changedKeys && changedKeys.length > 0
      ? patchSettings(next, changedKeys)
      : putSettings(next),
  );
  // 队列指针只关心「上一个写是否结束」、错误由本次调用方消费、不传染下一个
  writeQueue = attempt.then(
    () => undefined,
    () => undefined,
  );
  try {
    await attempt;
    lastRejectReason = null;
    return { ok: true };
  } catch (err) {
    console.error("[local-store] 写 config.json 失败", err);
    if (cache === next) cache = prev;
    // 回滚不了：后发的保存已经把乐观值叠在这次失败的写入之上（cache !== next）——
    // 内存里留着一份磁盘上没有的值，等在途保存都结束后用磁盘真值对账（见 resyncCacheFromDisk）
    else needsResync = true;
    lastRejectReason =
      err instanceof SettingsPutError && !/^HTTP \d+$/.test(err.message)
        ? err.message
        : null;
    return { ok: false, status: err instanceof SettingsPutError ? err.status : undefined };
  } finally {
    inFlightSaves -= 1;
    // 不在这里复位 needsResync：对账落地后才复位（见 resyncCacheFromDisk）
    if (inFlightSaves === 0 && needsResync) void resyncCacheFromDisk();
  }
};

/**
 * 写设置（CR-08 起 async：await 权威文件 config.json 写成功才算成功）
 *
 * @returns true=服务端 config.json 落盘成功；false=写失败（500 / 网络断 / 磁盘只读）。
 *          调用方据此决定是否把字段标成「已保存」+ toast。
 *          内存 cache 同步更新（乐观、getSettings 立即可读）。
 *          需要区分失败原因（要不要自动重试）的调用方用 saveSettingsDetailed。
 */
export const saveSettings = async (
  next: FeAiFlowSettings,
  changedKeys?: readonly (keyof FeAiFlowSettings)[],
): Promise<boolean> => (await saveSettingsDetailed(next, changedKeys)).ok;

// ----------------- 每提供方常用模型（下拉里点星钉住、最多 2 个） -----------------

export const getStarredModelIds = (providerId: string): string[] =>
  starredIdsForProvider(getSettings().starredModels, providerId);

/**
 * 点星钉住 / 取消。已满 2 个且点的是新 id 时不动、返回 `full`。
 * saveSettings 会乐观写 cache，星标立刻反映在下拉里。
 */
export const toggleStarredModel = (
  providerId: string,
  modelId: string,
): { starred: boolean; full: boolean } => {
  const s = getSettings();
  const result = toggleStarredModelId(s.starredModels, providerId, modelId);
  if (result.full) return { starred: false, full: true };
  void saveSettings({ ...s, starredModels: result.next }, ["starredModels"]);
  return { starred: result.starred, full: false };
};
