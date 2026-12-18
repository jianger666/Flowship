// ===========================================
// 基础配置类型：仓库 / 模型 / Settings
// ===========================================

/**
 * 仓库配置（V0.5.9 多仓引入）
 *
 * V0.6.3 重新引入「线上分支」（曾在 V0.6 删过、当时叫 mainBranch 让 agent 探）：
 *   - mainBranch（默认分支）≠ 线上分支：后端默认分支常是 develop、但 feature 要从
 *     master / release（线上）拉、探 origin/HEAD 拿到的是 develop（错）、故让用户按仓手填
 *   - 前端常见 master = 默认 = 线上、留空即可、build 时 agent 探 origin/HEAD 兜底
 *   - 这份配置在 settings（localStorage）、建 task 时快照进 task.repoBaseBranches 给 server 用
 */
export interface RepoConfig {
  name: string;
  path: string;
  /** V0.6.3：feature 拉取基线 = 线上分支（如 master / release）、留空则 build 时 agent 探 origin/HEAD */
  onlineBranch?: string;
  /**
   * V0.6.7：测试分支 = ship 提测 MR 的目标分支（如 test / testing / qa）
   * - 留空则 ship 回退默认 `test`（兼容老工作流）
   * - per-repo：不同仓测试分支名可能不同（后端 ≠ 前端）
   */
  testBranch?: string;
  /**
   * V0.6.7：dev 分支（如 develop）——当前仅存配置、暂无固定用途（联调场景预留）
   */
  devBranch?: string;
  /**
   * V0.6.7：feature 分支命名模板覆盖（per-repo、留空则用 settings.branchTemplate 全局默认）
   * 占位符见 branch-template.ts：{storyId} / {taskTitle} / {date:MM-dd}
   */
  branchTemplate?: string;
  /**
   * V0.10.1：预览启动命令（如 `npm run dev`）——配了任务页才显示「预览」按钮。
   * 点预览 = 单预览位：停掉上一个任务的 dev server、在当前任务工作区起这条命令
   * （app 不理解命令语义、只负责执行；见 preview-manager.ts）
   */
  previewCommand?: string;
  /**
   * 依赖初始化命令（如 `yarn install --frozen-lockfile --prefer-offline`）。
   * worktree 新建后，若依赖目录未能从原仓库克隆（非 macOS / 克隆失败 / 原仓无依赖目录），
   * 在 worktree 目录里执行；克隆成功则不执行。权威来源为服务端 config.json（设置页保存），
   * 不信任客户端或任务快照；留空 = 不执行（回退 agent 自装依赖）。
   */
  setupCommand?: string;
  /**
   * 只读仓：AI 不允许改内容 / 建分支 / commit / push / 提 MR（允许 pull、切提测分支拉最新做验证）。
   * 建任务时快照进 task.readonlyRepoPaths；运行时读快照、不回头查设置。
   */
  readonly?: boolean;
  /**
   * 脚本仓：存放脚本类产出（测试脚本 / 工具脚本等）的仓库——纯「性质标注」、
   * 给 AI 的提示（往里写东西前先看仓内 README / AGENTS.md 约定），不是权限约束。
   * 与 readonly 正交：只读脚本仓 = 参考库（可读现成脚本、新产出去任务 workspace）。
   * 建任务时快照进 task.scriptRepoPaths；运行时读快照、不回头查设置。
   */
  scriptRepo?: boolean;
}

/**
 * 用户最终选定的模型（含参数）
 * Schema 跟 SDK ModelSelection 同步、agent 启动时直接传过去。
 */
export interface ModelSelection {
  id: string;
  params?: Array<{ id: string; value: string }>;
}

/**
 * 预览位状态（按仓多位、client / server 共用——server 端管理见 preview-manager.ts）
 * 不同仓可同时各跑一个；同一仓全局仍只有一个位、再起同仓会顶掉前一个
 */
export interface PreviewSlotStatus {
  taskId: string;
  taskTitle: string;
  repoPath: string;
  workDir: string;
  command: string;
  startedAt: number;
  /** 从 dev server 输出探到的本地地址（探不到为 null、UI 不显示「打开」） */
  url: string | null;
  /** 进程已退出（启动失败 / 被外部杀）——UI 显示失败态 + 日志 */
  exited: boolean;
  exitCode: number | null;
  /** 最近日志（启动失败排查用） */
  logTail: string[];
}

/**
 * settings：config.json 持久化的用户配置
 * V0.6.1 新增 gitToken：ship action 走 server 内置 GitLab REST API、不依赖外部 glab CLI。
 * Host 不进 settings——一律按任务仓库 origin remote 现推（单实例口径；历史 gitHost 字段已退役）。
 * V0.12.x 删 username：唯一用途是分支模板 {username} 占位符；历史 task meta
 *   残留由 server 启动迁移 prune（migrate-username-templates）。
 */
/**
 * 代码跳转目标 IDE（2026-06-12 加、用户要求支持 IDEA）
 * - cursor：`cursor://file/<path>:<line>`
 * - idea：`idea://open?file=<path>&line=<line>`（需装 JetBrains Toolbox 或 IDE 自带协议）
 */
// V0.11.8 从写死 cursor/idea 扩成动态列表（设置页按后端探测结果只列已装的）；
// V0.11.10 再扩 JetBrains 全家桶 + VS Code 系分叉（用户点名「多针对几个常用的」）
export type JumpIde =
  | "cursor"
  | "vscode"
  | "windsurf"
  | "trae"
  | "idea"
  | "webstorm"
  | "pycharm"
  | "goland"
  | "phpstorm"
  | "android-studio"
  | "xcode";

export const JUMP_IDE_LABEL: Record<JumpIde, string> = {
  cursor: "Cursor",
  vscode: "VS Code",
  windsurf: "Windsurf",
  trae: "Trae",
  idea: "IDEA",
  webstorm: "WebStorm",
  pycharm: "PyCharm",
  goland: "GoLand",
  phpstorm: "PhpStorm",
  "android-studio": "Android Studio",
  xcode: "Xcode",
};

/** 全部候选（顺序 = 设置页下拉顺序）、单一来源、别在组件 / route 里再抄一份 */
export const JUMP_IDES = Object.keys(JUMP_IDE_LABEL) as JumpIde[];

/**
 * 跳转走浏览器协议（deep link）还是后端拉起（V0.11.8）：
 * - cursor / vscode：安装器可靠注册协议、deep link 直开（零往返、体验最好）
 * - 其余（JetBrains 系 / Windsurf / Trae）：协议注册不可靠（`idea://` 只有 Toolbox 会注册、
 *   直装 IDEA 的机器点了弹「找不到应用」、同事 Windows 实测）——走 POST
 *   /api/system/open-in-ide、后端探测安装位置直接 spawn 可执行文件、不依赖协议
 */
export const JUMP_IDE_USES_PROTOCOL: Record<JumpIde, boolean> = {
  cursor: true,
  vscode: true,
  windsurf: false,
  trae: false,
  idea: false,
  webstorm: false,
  pycharm: false,
  goland: false,
  phpstorm: false,
  "android-studio": false,
  xcode: false,
};

export type SubmitShortcut = "mod-enter" | "enter";

/** 网页链接 / 本地 HTML 默认打开方式（决策与流程见 lib/builtin-open.ts） */
export type LinkOpenMode = "builtin" | "system";

/** 用户在设置页选的角色——告诉 AI 你的工作视角/身份（注入任务与对话的发起人信息） */
export type UserRole = "fe" | "be" | "qa" | "other";

export const USER_ROLES: readonly UserRole[] = ["fe", "be", "qa", "other"];

export const USER_ROLE_LABEL: Record<UserRole, string> = {
  fe: "前端",
  be: "后端",
  qa: "测试",
  other: "其它",
};

/**
 * 共享库角色分组展示名：USER_ROLE_LABEL + common=通用。
 * 未知目录名原样显示（路径推导、不写死枚举）。
 */
export const TEAM_SHARED_CATEGORY_LABEL: Record<string, string> = {
  ...USER_ROLE_LABEL,
  common: "通用",
};

/** 共享库分类 → 中文；未知目录原样返回 */
export const labelTeamSharedCategory = (cat: string): string =>
  TEAM_SHARED_CATEGORY_LABEL[cat] ?? cat;

/** teamCategory 是否为组内共享（`shared:<cat>`） */
export const isSharedTeamCategory = (teamCategory?: string): boolean =>
  typeof teamCategory === "string" && teamCategory.startsWith("shared:");

/** 从 `shared:fe` 抽出 `fe`；非 shared 前缀返空串 */
export const parseSharedCategory = (teamCategory: string): string =>
  isSharedTeamCategory(teamCategory)
    ? teamCategory.slice("shared:".length)
    : "";

/**
 * team 来源分类 → Badge / 搜索小标签文案（Action 列表与 Skill 面板共用）。
 * - shared:fe →「共享 · 前端」
 * - global →「规范 · global」
 * - 缺省 → emptyLabel（Action 派生行默认「共享」；Skill 搜索可传「规范 · unknown」）
 */
export const labelTeamCategoryBadge = (
  teamCategory: string | undefined,
  emptyLabel = "共享",
): string => {
  if (!teamCategory) return emptyLabel;
  if (isSharedTeamCategory(teamCategory)) {
    return `共享 · ${labelTeamSharedCategory(parseSharedCategory(teamCategory) || "common")}`;
  }
  return `规范 · ${teamCategory}`;
};

/**
 * 公司环境配置（设置页「环境配置」）
 * 排查类 skill / action 用：服务器 SSH、PG、日志路径、XXL-Job、Nacos、ELK、SLS。
 * 凭据只进 config.json / company-env.json，不进 prompt / 共享库。
 */
export interface CompanyEnvServer {
  /** 环境标识（dev / test / production，可自定义） */
  env: string;
  host: string;
  port: number;
  user: string;
  password: string;
}

/**
 * PG / Nacos / ELK 多实例的共同标识字段：自由 `env` 字符串。
 * 环境名 test / pre / prod 都行（不做窄联合）。
 * 留空虽被接受（旧数据 / 半填的表单不丢），但 `pg-exec` / `ssh-exec` 都按 `--env <环境名>` 选实例，
 * 所以**没有环境名的 PG 实例（以及服务器）选不中、AI 够不到它**——要用就得填。
 * Nacos / ELK 没有 exec 脚本、brief 里也只列「配了哪几类」，不存在「选不中」：这两类的环境名只是给人 / 给 AI 区分实例用，留空不影响它们出现在 brief 里。
 *
 * env 不要求唯一：同一环境名可以有多条实例（`--env test:2` 选第 2 条）。
 */
export interface CompanyEnvPg {
  env: string;
  host: string;
  port: number;
  user: string;
  password: string;
  /**
   * 只读（默认 true）：brief 声明禁止写；pg-exec 对只读实例硬挡写语句。
   * 每个实例各自一份——测试库可写、预发库只读是常态。
   */
  readonly: boolean;
}

export interface CompanyEnvXxlJob {
  env: string;
  baseUrl: string;
  username: string;
  password: string;
  /** 只读软约束（默认 true），每条各自一份 */
  readonly: boolean;
}

/** Nacos 集群：测试 / 生产通常是两套独立集群（namespaces 只是单个集群内部的隔离维度） */
export interface CompanyEnvNacos {
  env: string;
  baseUrl: string;
  username: string;
  password: string;
  namespaces: string[];
  /** 只读软约束（默认 true），每个集群各自一份 */
  readonly: boolean;
}

export interface CompanyEnvElk {
  env: string;
  baseUrl: string;
  username: string;
  password: string;
  /**
   * 旧 Kibana Data View。本仓没有查询脚本读它，表单已隐藏；
   * 读盘仍保留，避免已填的旧配置下次保存被抹掉。
   */
  dataView: string;
}

/** 阿里云 SLS：GetLogs 用 endpoint + project + AK；Logstore 查询时再 List */
export interface CompanyEnvSls {
  env: string;
  /** 公网接入点，如 us-west-1.log.aliyuncs.com（内网 endpoint 本机连不上） */
  endpoint: string;
  project: string;
  accessKeyId: string;
  accessKeySecret: string;
}

/**
 * 业务 HTTP API（排查时 AI 调业务接口验证）。
 * 认证不单独配置：需要时用户在 note 里说明登录接口，AI 自己调用并从 JSON 响应取 token。
 * note 落 company-env.json 供 AI 读文件时看到；不进 prompt 常驻声明。
 */
export interface CompanyEnvHttpApi {
  env: string;
  url: string;
  /** 给 AI 的用法提示（选填），如分页参数 / token 有效期 */
  note?: string;
}

/** Redis 实例（排查时 AI 连 Redis 查 key / 缓存） */
export interface CompanyEnvRedis {
  env: string;
  host: string;
  port: number;
  /** 逻辑库序号，如 0 */
  db: number;
  password: string;
  /** 只读软约束（默认 true） */
  readonly: boolean;
}

/** 自定义条目（自由填：路径模板 / 约定 / 任何提示 AI 的信息） */
export interface CompanyEnvCustom {
  /** 条目名，如「日志路径模板」「应用配置文件路径」 */
  name: string;
  /** 内容（可多行），`{project}` 等占位符由 AI 自行替换 */
  content: string;
}

export interface CompanyEnv {
  servers: CompanyEnvServer[];
  /** PostgreSQL 实例（测试库 / 预发库 / 不同业务库各一条） */
  pg: CompanyEnvPg[];
  /** Redis 实例（可多套，按环境 / 业务分） */
  redis: CompanyEnvRedis[];
  /** 自定义条目（路径模板 / 约定等自由内容；Kafka 等连接信息需要时可加在这里） */
  custom: CompanyEnvCustom[];
  xxljob: CompanyEnvXxlJob[];
  /** Nacos 集群（可多套） */
  nacos: CompanyEnvNacos[];
  /** ELK / Kibana 实例（可多套） */
  elk: CompanyEnvElk[];
  /** 阿里云 SLS 实例（可多套，按环境分） */
  sls: CompanyEnvSls[];
  /** 业务 HTTP API（可多条） */
  httpApis: CompanyEnvHttpApi[];
}

/**
 * Agent 后端 id：
 * - `"cursor"`：走 @cursor/sdk（固定第一项、不能删）
 * - 其它：`customProviders[].id`（用户可新增多条）
 *
 * 旧档曾把字面 `"custom"` 当唯一自定义槽，读盘时迁成 `cp_legacy`。
 */
export type AgentProviderId = string;

/** Cursor SDK 的稳定 id（设置默认 / 窗口 provider 都用这个） */
export const CURSOR_PROVIDER_ID = "cursor";

/** Google Antigravity CLI（agy）内置提供方的稳定 id */
export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/** 旧单槽 `customProvider` 迁进列表时的稳定 id（老 pi 会话可对上） */
export const LEGACY_CUSTOM_PROVIDER_ID = "cp_legacy";

export const CURSOR_PROVIDER_LABEL = "Cursor SDK";
export const ANTIGRAVITY_PROVIDER_LABEL = "Antigravity";

/**
 * 自定义 provider 的 HTTP 协议（pi 原生支持三套）：
 * - auto：按 models.dev 目录逐模型自动路由（baseURL 命中目录才生效；
 *   目录外的端点回落 openai）。新配置默认值。
 * - openai：`/v1/chat/completions` + `Authorization: Bearer <key>`（显式覆盖）
 * - anthropic：`/v1/messages` + `x-api-key: <key>`（显式覆盖）
 */
export type CustomProviderFormat = "auto" | "openai" | "anthropic";

export const CUSTOM_PROVIDER_FORMAT_LABEL: Record<CustomProviderFormat, string> = {
  auto: "自动",
  openai: "OpenAI 兼容",
  anthropic: "Anthropic 兼容",
};

/** 一条自定义 HTTP provider（设置页目录里可多条） */
export interface CustomProviderConfig {
  /** 稳定 id（`cp_…`），窗口记住的是这个、不是下标 */
  id: string;
  /** 用户起的名字；空则 UI 用 host 兜底 */
  name: string;
  /** 用户 HTTP API 的 baseUrl（不含 /v1 尾巴也行、运行时归一） */
  baseUrl: string;
  /** 用户 HTTP API 的 apiKey（本地无鉴权端点允许空） */
  apiKey: string;
  /** HTTP 协议：openai / anthropic */
  format: CustomProviderFormat;
  /** 该条自己的默认模型；未配就是空，不回退 Cursor 那份 */
  defaultModel?: ModelSelection;
}

/** 是不是 Cursor SDK（空 / 缺省也算） */
export const isCursorProvider = (id: string | undefined): boolean =>
  !id || id === CURSOR_PROVIDER_ID;

/** 是不是内置 Google Antigravity CLI 提供方 */
export const isAntigravityProvider = (id: string | undefined): boolean =>
  id === ANTIGRAVITY_PROVIDER_ID;

/**
 * 按指定 provider 取默认模型：
 * - cursor → settings.defaultModel
 * - antigravity → settings.antigravityDefaultModel（未配返空，不回退 Cursor）
 * - 自定义 id → 那一条的 defaultModel（未配返空，不回退 Cursor）
 *
 * 各套模型 id 空间不同，composer-2.5 在自定义端点或 Antigravity 上不是合法 id。
 */
export const defaultModelForProvider = (
  settings: Pick<
    FeAiFlowSettings,
    "defaultModel" | "customProviders" | "provider"
  > &
    Partial<Pick<FeAiFlowSettings, "antigravityDefaultModel">>,
  provider: AgentProviderId = settings.provider ?? CURSOR_PROVIDER_ID,
): ModelSelection => {
  if (isAntigravityProvider(provider)) {
    const picked = settings.antigravityDefaultModel;
    return picked?.id?.trim() ? picked : { id: "" };
  }
  if (!isCursorProvider(provider)) {
    const picked = settings.customProviders?.find((p) => p.id === provider)
      ?.defaultModel;
    return picked?.id?.trim() ? picked : { id: "" };
  }
  return settings.defaultModel ?? { id: "" };
};

export interface FeAiFlowSettings {
  apiKey: string;
  /** Cursor SDK 的默认模型；Antigravity 与自定义条目各记各的 defaultModel，互不回退 */
  defaultModel: ModelSelection;
  /**
   * 新建对话 / 任务用的默认提供方（`cursor`、`antigravity` 或某条 customProviders.id）。
   * 已有窗口看 `task.provider`，不跟这项走。
   */
  provider?: AgentProviderId;
  /** Antigravity（agy CLI）的默认模型；未配则空，不回退 Cursor */
  antigravityDefaultModel?: ModelSelection;
  /** 可选：手动指定 agy 可执行文件绝对路径；留空自动探测 PATH 与 ~/.local/bin/agy */
  antigravityPath?: string;
  /** 自定义 HTTP provider 目录（可多条；Cursor SDK 与 Antigravity 不在这份列表里） */
  customProviders?: CustomProviderConfig[];
  /** 代码路径点击跳转的 IDE、默认 cursor */
  jumpIde?: JumpIde;
  /** 输入框提交快捷键：默认 Cmd/Ctrl+Enter，Enter 换行 */
  submitShortcut?: SubmitShortcut;
  /**
   * 聊天 / 产物区里的网页链接与本地 HTML 默认怎么打开：`builtin`（默认）= 当前任务的内置浏览器新标签，`system` = 系统浏览器。
   * 只认显式 `"system"`，其余（缺省 / 脏值）都是内置。不在桌面端 / 没有任务上下文 / 登录授权类链接时无论怎么选都走系统浏览器。
   */
  linkOpenMode?: LinkOpenMode;
  /**
   * 我的角色（设置页偏好 / 首页就绪清单必填）。
   * 注入 prompt「发起人」行（姓名 + 角色），作为 AI 的工作视角/身份锚点。
   */
  userRole?: UserRole;
  /**
   * V0.6.1 ship：GitLab Personal Access Token（`glpat-` 开头）
   * 明文存 config.json、跟 apiKey 同安全级别——别在共用机器配。
   * Host 不存 settings、按任务仓库 remote 现推。
   */
  gitToken?: string;
  repos: RepoConfig[];
  /**
   * V0.6.7：全局默认 feature 分支命名模板（per-repo 没配 branchTemplate 时用这份）
   * 留空 = 内置兜底 `feature/{storyId}-{taskTitle}`、占位符见 branch-template.ts
   */
  branchTemplate?: string;
  /**
   * V0.6.5：设置页配的「常用 MCP」默认黑名单——建任务时取这份快照作默认禁用、
   * 省得每次新建都手动关一堆不常用的。新增 server 不在黑名单 = 默认开。
   */
  disabledMcpServers?: string[];
  /** fe 自管 MCP（可视化增删改、与 Cursor mcp.json 合并后传给 agent） */
  mcpServers?: Record<string, import("@cursor/sdk").McpServerConfig>;
  /**
   * V0.9：推进面板布局偏好（「推进」弹窗里 action 的顺序 + 显隐、个人级、落 config.json）
   */
  actionLayout?: ActionLayoutPref;
  /**
   * v1.x：设置页「答完保持连接」。开着时 AI 每轮回答完不结束本轮，而是调 `wait(until_message=true)` 挂着，
   * 用户下一条消息直接顶进同一轮（同一会话）——会话不重建、对话上下文不断。
   * 默认 false（用户按需手动开）：开着时这一轮会长期占用会话、不会自行结束。
   */
  keepAliveAfterReply?: boolean;
  /**
   * v1.10.7：推进时是否**续用当前会话**（同一个 AI）。
   * 默认 true（与「一律续用」口径一致）；关掉则每次推进都起新 agent（旧行为）。
   * 推进弹窗里可单次覆盖。
   * 代价（设置页写明了）：续用时**换模型 / 改 MCP 不会当场生效**——模型是起会话时定下的，
   * 续用发送不带 model；要生效先停一次（或下次起新会话）。
   * 仅渲染以下的强制 fresh 不受本开关影响：review（换人复审）、custom、仓库漂移、
   * 切提供方、会话水位轮换、以及**本轮选的模型与会话不一致**。
   */
  advanceReuseSession?: boolean;
  /**
   * Windows：Agent shell 改用 Git Bash（写 process.env.SHELL，绕开 SDK PowerShell 执行器挂死 bug）。
   * 仅 win32 设置页可见；默认 false / 未配 = 不改 SHELL。
   */
  agentShellGitBash?: boolean;
  /**
   * v1.1.x：新任务「隔离工作区」的默认值（默认 true）。只影响新建任务表单
   * 「直接在原仓库运行」的初始勾选（只读型用法如测试团队可默认关隔离）、可在表单临时改。
   */
  isolateWorktreeDefault?: boolean;
  /**
   * 禁用的 skill 名单（按 skill name）。**作用域仅 app 自管源**：
   * team 源走 skill-states.json（安装/卸载、单一 owner = team-library 模块）；
   * 内置 / 飞书 CLI 是必备只读、无启停。关掉的不注入 agent prompt、slash 菜单也不出。
   */
  disabledSkills?: string[];
  /**
   * v1.1.x：禁用的自管 rule 名单（按文件名不含 .mdc）。关掉的不注入 agent prompt；
   * 只作用于 app 自管 rules（Cursor 全局的去 Cursor 里管）。
   */
  disabledRules?: string[];
  /**
   * 每提供方最多 2 个常用模型 id（下拉里点五角星钉住）。
   * 和 defaultModel 分开：默认是新建/切提供方的落点，常用是快捷入口。
   */
  starredModels?: Record<string, string[]>;
  /**
   * 默认飞书项目空间（工作台看板 + 收件箱扫描唯一作用域）。
   * 缺省由 DEFAULT_MEEGLE_PROJECT 兜底（历史用户都是悟空空间、零迁移）。
   */
  meegleProject?: { key: string; name: string; simpleName?: string };
  /**
   * 飞书 chat 消息桥接全局开关（决策 #3：只做全局、不做 chat 级）。
   * 默认关——用户在设置页显式打开后才启 consumer / 出向推送。
   */
  feishuChatBridge?: boolean;
  /**
   * 插电防休眠（决策 #14）。默认开；显式 false 才关。
   * 桥接关着时此项无运行时效果（caffeinate 跟飞书长连接绑在一起）。
   */
  feishuBridgeKeepAwake?: boolean;
  /**
   * 飞书「流式回复」（CardKit 打字机，设置 → 连接 → 飞书集成，全局）。默认开；显式 false 才关。
   * 关 = 一轮里不推中间状态，AI 回复完成后一次性发整张卡。作用于 app chat → 飞书私聊卡（outbound.ts）
   * 与群答疑回复（group-outbound.ts）；群里每个任务可在需求群弹窗里单独覆盖（`Task.feishuGroupStreaming`）。
   * 每轮首次建卡时读一次，中途改设置不影响本轮。
   * 读取失败（设置文件损坏）→ 按「开」处理（保持原有行为）。
   * （2026-07-20 加、2026-08-27 v1.9.4 撤掉、2026-11-06 加回。）
   */
  feishuBridgeStreaming?: boolean;
  /**
   * 需求群里**非属主**的消息并入属主同一个活会话后的「提示词级约束」开关（设置 → 连接 → 飞书集成，全局）。
   * 默认开；显式 false 才关。开 = 该条消息尾部追加「只答疑、不改代码」约束 + 该轮 Flowship 系统工具硬拒；
   * 关 = 群成员与属主**同权**。文案与实际提示词见 `group-non-owner-prompt.ts`。
   */
  feishuGroupNonOwnerGuard?: boolean;
  /**
   * 「机器人与真人同权」（设置 → 连接 → 飞书集成，全局）。**默认关；只认显式 true 才开**。
   * 需求群里别的机器人 @ 本机机器人一律受理；关 = 机器人的消息**始终**按「只答疑、不改代码」处理（不看
   * `feishuGroupNonOwnerGuard`）；开 = 机器人和群里的真人成员一样**跟随** `feishuGroupNonOwnerGuard`
   * （那个开关关了，机器人也能让 agent 改文件）。防互 @ 成环的约束（不客套、没问实质问题就 NO_REPLY）两种口径都保留。
   * 读取失败（设置文件损坏）→ 按「关」处理（fail-closed，宁可多约束）。
   */
  feishuGroupBotsEqualRights?: boolean;
  /**
   * 团队规范总开关（Skills 区「团队规范」组头）= 一键隔离 wk 知识库那套。
   * 默认 true：日常注入 `knowledge/skills/` + loadSkillsForTask 按仓匹配；
   * 推进面板可出挂载 knowledge skill 的自定义 action。
   * 显式 false → 跳过 knowledge（含自动匹配；直读不受影响）。
   * 共享 skills/ 无总开关（市场模型、按 skill 安装/卸载）。
   */
  teamKnowledgeEnabled?: boolean;
  /**
   * 内置浏览器：允许 AI 在页面里执行 JS（`browser_evaluate`）。**默认开；显式 false 才关**（2026-11-27 起浏览器开关出厂全开）。
   * 关 = 执行脚本前先弹审批卡（本任务允许 / 永久开启 / 拒绝），主进程判定。设置页「内置浏览器」组。
   */
  browserEvaluateEnabled?: boolean;
  /**
   * 内置浏览器：用户操作记录里带上输入的**值**（关 = 只记长度与字段名）。**默认开；显式 false 才关**。
   * 密码框的值无论开关都不记。
   */
  browserRecordInputValues?: boolean;
  /**
   * 内置浏览器（契约 §15 A1）：允许 AI 读写登录态——cookie / localStorage / sessionStorage 的**明文值**、写入、删除、清空、导入导出。
   * 关 = 只能看到名字与属性（值只显示「长度 + 前 4 位」）。**默认开；显式 false 才关**。
   */
  browserStorageAccess?: boolean;
  /** 内置浏览器（契约 §15 A8）：允许 AI 授予 / 拒绝页面权限（`browser_permissions grant|deny|reset`）。**默认开；显式 false 才关** */
  browserPagePermissions?: boolean;
  /** 内置浏览器（契约 §15 A4）：自动放行真正本机（localhost / *.localhost / 127.0.0.0/8 / ::1；R6-23：不含 *.local，它走询问）的自签名证书错误。**默认开；显式 false 才关** */
  browserTrustLoopbackCerts?: boolean;
  /** 内置浏览器（契约 §15 A7）：允许 AI 读取网络请求 / 响应体（已走脱敏管线）。**默认开；显式 false 才关** */
  browserNetworkBodyRead?: boolean;
  /** 内置浏览器（契约 §15）：注册「高级调试」工具组（network_rules / perf / sources / debug）。**默认开；显式 false 才关**；关闭立即生效（每次调用实时读设置，进行中的会话也立刻拒绝这组工具），开启只对新开始的会话生效（工具表是建会话时一次性建好的） */
  browserAdvancedTools?: boolean;
  /** 内置浏览器（契约 §15 C6）：单个任务同时打开的标签页上限，5–60，缺省 20 */
  browserMaxTabs?: number;
  /**
   * 内置浏览器：闲置标签页回收（类似 Chrome 的「内存节省程序」）。`off` 不回收；`balanced`（**缺省**）后台标签闲置 15 分钟回收；`aggressive` 闲置 5 分钟回收。
   * 回收 = 结束该标签的渲染进程释放内存，下次被用到时自动重新加载（页面里没保存的状态会丢，滚动位置会尽量恢复）。
   * 前台标签、播放声音、有填了一半的表单、AI 正在操作 / 等你回答的标签永远不回收。坏值 / 缺省 → balanced。
   */
  browserTabSaver?: "off" | "balanced" | "aggressive";
  /** 内置浏览器：「始终保持活动」的站点（主机名 / host:port，含子域，如 `mail.example.com`、`localhost:3000`）——命中的标签永不回收。缺省空 */
  browserTabSaverKeepAlive?: string[];
  /**
   * 电脑操作总开关：让 AI 通过 Flowship 操作这台电脑上的任何应用（截图 / 点击 / 键入…）。
   * **默认关；只认显式 true**。关 = AI 的电脑操作一律被拒（ACCESS_DISABLED，契约见 electron-app/desktop/types.mjs）。
   * 设置页「电脑操作」卡；仅桌面端有意义。
   */
  computerUse?: boolean;
  /**
   * 电脑操作 · 「锁屏时也能用」：电脑锁屏时 AI 自动解锁 → 盖住屏幕干活 → 做完重新锁屏。**默认关；只认显式 true**。
   * 这里只是开关。**开机密码绝不进 settings**（settings 是明文 JSON、会经 /api/settings/full 回传前端缓存）：
   * 只能经 `window.__computerUse.setCredential` 写进本机系统钥匙串（见 `computer-use-bridge.ts`）。
   */
  computerUseLockedAccess?: boolean;
  /**
   * 公司环境配置（服务器 / PG / 日志 / XXL / Nacos / ELK / SLS / HTTP API）。
   * 排查类 action 用；运行时同步到 `<dataRoot>/company-env.json` 供 skill 读。
   */
  companyEnv?: CompanyEnv;
}

/**
 * 自动播报档位——action 完成（进入待确认态）后自动发需求群。
 * - off：不自动播报（只有用户点分享 / agent 按 playbook 调 share_to_group 才发）
 * - ship：仅提测类（ship）跑完播报——群里最关心的是「提测了没、MR 在哪」
 * - all：每个 action 跑完都播报
 *
 * 取值不再由用户配置、固定在 `feishu-bridge/bridge-config.GROUP_COLLAB_POLICY`。
 */
export const GROUP_AUTO_BROADCASTS = ["off", "ship", "all"] as const;
export type GroupAutoBroadcast = (typeof GROUP_AUTO_BROADCASTS)[number];

/**
 * 默认飞书项目空间（硬编码悟空产研）——历史用户 config 无此字段时回落这里、不写迁移脚本。
 */
export const DEFAULT_MEEGLE_PROJECT = {
  key: "67bd99b84b71ca10c5256428",
  name: "悟空产研需求管理空间",
  simpleName: "wk-dm",
} as const;


/**
 * 推进面板布局偏好——自定义「推进」弹窗里 action 卡片的顺序 + 显隐。
 * 内置 + 自定义混排成一个列表统一排。
 */
export interface ActionLayoutPref {
  /** action key 排序：内置用 type（"plan"）、自定义用 id（"custom_xxx"）；不在表里的排末尾 */
  order: string[];
  /** 在「推进」弹窗隐藏的 action key（v0.9.12 起直接不出现、去 /actions 页开关恢复） */
  hidden: string[];
  /**
   * 推进弹窗分组顺序（内置四组：builtin / team / shared / custom）。
   * 缺省 = ["builtin","team","shared","custom"]；能力页可上移/下移。
   * 存量三组配置读入时由 normalizeGroupOrder 在 team 后补 shared。
   */
  groupOrder?: string[];
  /**
   * 默认折叠的组 key（推进弹窗打开时初始收起；弹窗内展开/收起是临时态、不落盘）。
   * 缺省空 = 全展开。
   */
  collapsedGroups?: string[];
}

/**
 * 单个模型可调参数定义（如 "thinking"）
 * Schema 来自 SDK ModelParameterDefinition、不要随意改。
 */
export interface ModelParameter {
  id: string;
  displayName?: string;
  values: Array<{
    value: string;
    displayName?: string;
  }>;
}

/**
 * 模型预设组合（如 "Opus 4.7 thinking xhigh"）
 * SDK 直接返、用户选 variant 时可以直接拿到完整 params 数组。
 */
interface ModelVariant {
  params: Array<{ id: string; value: string }>;
  displayName: string;
  description?: string;
  isDefault?: boolean;
}

export interface ModelOption {
  id: string;
  displayName: string;
  description?: string;
  parameters?: ModelParameter[];
  variants?: ModelVariant[];
}

/**
 * API Key 归属信息（来自 SDK `Cursor.me`、设置页展示用）
 * - 团队 / service-account key 没有 userId / 邮箱 / 姓名、相应字段缺省
 * - apiKeyName / createdAt 任何 key 都有
 */
export interface ApiKeyInfo {
  apiKeyName: string;
  userId?: number;
  userEmail?: string;
  userFirstName?: string;
  userLastName?: string;
  createdAt: string;
}

