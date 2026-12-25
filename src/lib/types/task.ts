import type { AgentProviderId, ModelSelection, UserRole } from "./settings";
import type {
  ActionRecord,
  ActionStatus,
  ActionType,
  GitBranchInfo,
  MRRecord,
  RepoStatus,
  RunStatus,
  TokenUsageRollup,
} from "./task-models";
import type { TaskContextDoc, TaskEvent } from "./events";

// ===========================================
// V0.6 Task：核心
// ===========================================

/**
 * V0.6.0.1：task 模式（重新引入 V0.5 概念、用户拍板「自由模式跟以前一样」）
 *
 * - `task`：默认、走完整 V0.6 task 容器流（plan / build / review / ship / dev）
 *   UI = ActionTimeline + ArtifactPanel + EventStream 三栏布局
 * - `chat`：自由对话、不走 action 体系、跑独立 chat-runner + chat-reply 通路
 *   UI = ChatView 单栏（事件流 + 输入框）、用户消息立刻显示、会话跨 run 存活（send 续接）
 *
 * 两套通路的 runner / prompt / 推进 API 各自独立、避免 chat 场景被 V0.6 task 容器协议夹胀；
 * 但「对话层」（事件流、输入区、排队 / 立即发送 / 停止、实时态、用户消息文本拼装）是同一套共享代码，
 * 两边的差异只能在能力登记表（lib/conversation-capabilities）里有理由地登记，见 docs/conversation-core.md。
 */
export type TaskMode = "task" | "chat";

/** 最近一次 chat 回退的记录（见 {@link Task.lastRewind}） */
export interface LastRewind {
  /** 被回退到的事件 id（该事件及之后全部被服务端删除） */
  fromEventId: string;
  /** 回退后服务端保留的事件条数；未知为 null */
  keptCount: number | null;
  /** 回退标记 info 事件的 id；标记事件写失败为 null */
  markerEventId: string | null;
  /** 回退发生的时刻（服务端时钟）；只用来比较「哪次回退更新」，不当绝对时间展示 */
  ts: number;
}

export interface Task {
  id: string;
  title: string;

  /**
   * chat 首轮后 SDK auto 生成标题的挂起标记。
   * - 仅 chat 创建时置 true；用户手动改名 / 自动生成成功或超时放弃时清掉
   * - task 模式不设；undefined / false = 不再自动覆盖标题
   */
  titleAutoPending?: boolean;

  /**
   * V0.6.0.1：task 模式（"task" / "chat"）
   * 默认 "task"、决定 runner / API / 详情页 UI 走哪套。详见 TaskMode 定义。
   */
  mode?: TaskMode;

  /**
   * 创建任务时的工作角色快照。测试任务的分支 / worktree 语义必须跟任务走，不能因为
   * 用户之后在全局设置里切换角色而改变。旧任务缺省时沿用普通任务行为。
   */
  workRole?: UserRole;

  /**
   * V0.6：任务级仓库状态机（跟 MR 生命周期对齐）
   */
  repoStatus: RepoStatus;

  /**
   * V0.6：runtime 状态（独立于 repoStatus）
   */
  runStatus: RunStatus;

  /**
   * V0.6：当前正在跑 / 等 ack 的 action id（null = idle）
   */
  currentActionId: string | null;

  /**
   * V0.6：action 历史（按时间正序、N 单调递增）
   */
  actions: ActionRecord[];

  /**
   * V0.6：MR 列表（V0.6.1 ship action 上线后才会有内容）
   */
  mrs: MRRecord[];

  /**
   * V0.6.1：每仓 1 条 GitBranchInfo、build 第一次跑前由 runner 按仓数生成
   * 多仓 task 各仓 name 同名、base branch 不同；单仓 task 数组长度 1
   * （V0.6.0 单数字段 `gitBranch` 在 V0.6.1 改为数组）
   */
  gitBranches?: GitBranchInfo[];

  /**
   * V0.6.1：飞书 story 测试人员 user_key 列表（纯数字、飞书项目体系的用户标识）
   * - 首次 ship 时 agent 自动探测（get_workitem_brief 的 role_members[].key 就是 user_key）
   * - 探不到时 ask_user 让用户填、search_user_info 转 user_key 后记忆到这里
   * - 同 task 后续 ship 直接复用、不再探测 / 不再问用户
   * - 2026-06-12 起从 lark_user_id 切到 user_key：官方 MCP add_comment 改按 user_key
   *   校验 mention/notify、lark_user_id 直接报 cross tenant（详见 action-ship.md §4）
   */
  feishuTesterUserKeys?: string[];

  // ===== 仓库 / 上下文 =====

  repoPaths: string[];
  /**
   * 非 git 目录清单（建 / 编辑任务改 repoPaths 时 existsSync(.git) 快照落库）。
   * worktree 映射、cwd 聚合、客户端「在 IDE 打开」拼路径、prompt 文案共用这份——
   * 运行时不再 existsSync 分流（原仓被移走 / 偶发 IO 会漂）。
   * undefined = 全 git（V0.10 前老任务不迁移、按全 git 处理）。
   */
  nonGitRepoPaths?: string[];
  /**
   * 只读仓清单（建 / 编辑任务改 repoPaths 时从 settings.repos[].readonly 快照落库）。
   * 只读仓不进隔离 worktree（原地使用）、prompt 标注、submit_mr 闸共用这份——
   * 运行时不回头查设置（设置页中途改开关不影响已建任务）。
   * undefined = 无只读仓（老任务不迁移）。
   */
  readonlyRepoPaths?: string[];
  /**
   * 脚本仓清单（建 / 编辑任务改 repoPaths 时从 settings.repos[].scriptRepo 快照落库）。
   * 纯提示性标注：prompt 标 📜 + 一行「先看仓内约定」指引、不影响 worktree / 门禁 / 检测。
   * undefined = 无脚本仓（老任务不迁移）。
   */
  scriptRepoPaths?: string[];
  /**
   * V0.6.3：每个仓的「线上分支」= feature 拉取基线（per-repo、key=repoPath、value=分支名）
   * - 来源：建 task 时从 settings.repos[].onlineBranch 快照固化（settings 在 localStorage、
   *   server 端读不到、所以建 task 时 client 快照进 task、之后 build 用这份）
   * - why：feature 必须从「线上分支」拉、否则把 test/dev 未上线 commit 带进 feature 污染线上；
   *   后端默认分支常是 develop（探 origin/HEAD 会误拿）、故让用户在设置页按仓配
   * - 某仓没配（key 不存在 / 空）→ build 时该仓回退 agent 探 origin/HEAD（前端 master 场景够用）
   */
  repoBaseBranches?: Record<string, string>;
  /**
   * V0.6.3：每个仓的「被测业务分支」（per-repo、key=repoPath、value=分支名、选填、仅 QA 测试任务）
   * - 场景：测试任务验证开发分支 → QA 建 task 时填或后补；开发侧不再使用此字段覆盖 build 分支名
   * - 来源：建 task / 编辑弹窗 per-repo 现填（可后补）
   * - 没填 → 测试链路按 testing-task-branches 规则处理（不自动建 feature 分支）
   */
  repoFeatureBranches?: Record<string, string>;
  /**
   * V0.6.7：per-repo 测试分支快照（key=repoPath、建 task 时从 settings.repos[].testBranch 固化）
   * - ship 提测 MR 的目标分支取这份；某仓没配 → ship 回退默认 `test`
   * - 快照原因同 repoBaseBranches：settings 在 localStorage、server 读不到
   */
  repoTestBranches?: Record<string, string>;
  /**
   * V0.6.7：per-repo dev 分支快照（key=repoPath、建 task 时从 settings.repos[].devBranch 固化）
   * — dev action 准入 / prompt / submit-mr-guard 在用
   */
  repoDevBranches?: Record<string, string>;
  /**
   * V0.6.7：per-repo「有效」feature 命名模板快照（key=repoPath）
   * = repos[].branchTemplate ?? settings.branchTemplate ?? 内置默认、建 task 时算好固化
   * build 时按这份渲染分支名（占位符见 branch-template.ts）
   */
  repoBranchTemplates?: Record<string, string>;
  feishuStoryUrl?: string;
  /**
   * 本任务关联的飞书群（任务本地关联、只归这个任务）。
   * - 有值 = 分享/播报/群回流全走这个群，飞书项目工作项的绑定碰都不碰（只读做默认）。
   * - 空 = 回落读工作项 `group_type` 的项目群（只读、从不写）。
   * - 用户在需求群弹窗里“自动创建/绑定已有群”写入，“取消关联”清空。
   */
  feishuGroupChatId?: string;
  /** 本任务关联群的群名快照（展示用，真名以读群接口为准） */
  feishuGroupChatName?: string;
  /**
   * 本任务群答疑回复要不要流式（需求群弹窗里的开关）。
   * - `true` / `false` = 这个任务自己的选择，盖过设置页的全局「流式回复」。
   * - 缺省 = 跟随全局。
   * 只管群里的回复；飞书私聊（单聊）的流式只看全局开关。
   */
  feishuGroupStreaming?: boolean;
  /** 全局记忆：私密窗口标记（默认不参与全局记忆读取、不回填，且禁止向飞书外发/群回流） */
  memoryPrivate?: boolean;
  /** 全局记忆：排除记忆标记（历史与新增消息均不参与全局记忆索引与召回） */
  memoryExcluded?: boolean;
  /** 全局记忆：临时无记忆窗口标记（本窗口不读取也不写入全局记忆） */
  memoryTemporary?: boolean;
  /**
   * 团队 wk-harness 规范的需求编号（**只认用户手填、系统不派生**、见 `req-id.ts`）。
   * - 新建表单 / 详情页编辑弹窗都能填、两处输入框都默认留空
   * - 空 / 未填 → 这个 task 就是没有 REQ-ID：wk 门禁跳过、prompt 不注入这一行
   * - wk 门禁用它拼 `requirements/<REQ-ID>`；填错了门禁会「WK 产出目录里没这个目录」跳过、不炸
   */
  reqId?: string;
  contextDocs?: TaskContextDoc[];
  disabledMcpServers?: string[];
  /**
   * V0.10：任务隔离工作区（git worktree）开关。
   * - true（新建 task 默认）→ runner 起 agent 前在 dataRoot/worktrees/<taskId>/ 逐仓
   *   `git worktree add` 并确定性检出任务分支、agent cwd 走 worktree、
   *   并行任务不再互踩同一个仓的工作区
   * - false（新建弹窗的逃生口「直接在原仓库运行」）/ undefined（V0.10 前的老 task）
   *   → 直接在原仓库目录运行、分支靠 build checkout hint 引导 agent 自己切（旧行为）
   * - chat 模式恒不隔离（自由对话不建分支、直接用所选目录）
   */
  isolateWorktree?: boolean;
  /**
   * V0.11.1：最近一次 agent 会话的 agentId（会话持久化）。
   * - 会话创建（Agent.create / 每次换新 agent）时写入；停止 / 终结 / 会话报错时清空
   * - 服务重启后内存会话丢了、但这个 id 还在 → 用户再聊聊 / 答弹窗 / 续用推进时
   *   `Agent.resume(agentId)` 无缝接回原会话（上下文不丢）；resume 失败自动清空、退回 fresh agent
   * - 空闲回收（会话闲置自动 close 省内存）**不清**这个 id——下次操作 resume 回来
   */
  sessionAgentId?: string;
  /** A4：当前持久化 sessionAgentId 最后一次成功投递的 contextDocs 签名（排除 owner note），恢复会话时据此判断是否漏发新资料 */
  deliveredContextDocsSig?: string;
  /**
   * V0.10.1：agent 实际工作目录（**计算字段、不落盘**——hydrateTask 时由 getTaskCwd 算出）。
   * - 隔离 task → worktree cwd（单仓 = worktree 自身、多仓 = worktrees/<taskId> 公共父目录）
   * - 非隔离 → 原仓库 effective cwd
   * client 的「在 IDE 打开工作区」「复制路径」「预览」按钮用（dataRoot 只有 server 知道、client 拼不出）
   */
  workCwd?: string;
  /**
   * 任务数据目录绝对路径（**计算字段、不落盘**——hydrateTask 时由 taskDir(id) 算出）。
   * = data/tasks/<id>/（下有 actions/ artifact、workspace/ 产出、events.jsonl 等）。
   * client 的「打开任务文件夹」按钮用（dataRoot 只有 server 知道、client 拼不出）。
   */
  taskDirPath?: string;
  /**
   * V0.6.14：ship 提测建 MR 时「合并后是否删源分支」。
   * - 缺省 / undefined → 保留源分支（用户拍板默认保留：合并后常要看 / 续推、删了得去 GitLab 重推很麻烦）
   * - true → 合并后删源分支（GitLab remove_source_branch）
   * - 推进 dialog 选「提测」时可改、走 advance 落盘；submit_mr handler 读这字段传给 createMR
   * - 注意：`<feature>__conflict` 一次性解冲突分支由 handler 强制删（不受本字段影响、否则留垃圾分支）
   */
  removeSourceBranchOnMerge?: boolean;
  /** V0.8 侧栏：用户手动置顶（排到任务列表最上）。缺省 / undefined = 未置顶。 */
  pinned?: boolean;
  /** 会话管理：归档后默认在侧栏隐藏，到会话管理页找回/恢复。缺省 / undefined = 未归档。 */
  archived?: boolean;
  /**
   * 当前未答 ask_user 的 askId（落盘、app 重启不丢）。
   * - 有值 = 真在等用户答题（侧栏「待回答」/ 详情答题卡权威源之一）
   * - null / undefined = 无 pending ask（含「awaiting_user + action running」的断掉态）
   * 内存 Map（chat-pending）仍是运行时校验用；本字段专供重启后列表 / 侧栏判定。
   */
  pendingAskId?: string | null;
  createdAt: number;
  updatedAt: number;
  /**
   * 本任务的 token 用量（每轮 turn 结束落一次账、见 TokenUsageRollup）。
   * 不存 = 这个任务还没跑过 / 埋点上线前的老数据。
   */
  tokenUsage?: TokenUsageRollup;
  /**
   * 保命轮换水位（2026-09-03 OOM 根治）：当前 SDK 会话累计 input token。
   * meta 落盘字段的 hydrate 透传（ counting 口径见 task-fs-core TaskMetaV06）；
   * 缺 = 老任务，按 0 处理。
   */
  sessionInputTokens?: number;
  model?: ModelSelection;
  /**
   * 用户在任务/对话中显式切过模型（setTaskModel 置 true；新 action 追加、写回 agentModel 或切提供方时清除）。
   * 为 true 时 resolveSessionModel / planResumeModel 优先认 task.model，不被历史 action.agentModel 盖回旧模型。
   */
  modelPinned?: boolean;
  /**
   * 本窗口绑定的 agent 提供方（`cursor` 或 customProviders.id）。
   * 新建时从 settings.provider 拷一份；之后只跟本窗口走，设置页改默认不影响已有窗口。
   * 老任务没这个字段：有 pi-sessions 锚点 → 迁后的那条自定义，否则 cursor。
   */
  provider?: AgentProviderId;
  uiLayout?: { artifactPanelSize?: number };
  /**
   * 最近一次 chat 回退（rewind）的记录，落 meta、随 task 快照（含 SSE bootstrap 的 task 帧）下发。
   * 回退标记事件只是事件日志里普通的一条，回退后再产生 300+ 条事件它就被挤出尾部窗口，断线重连的
   * 另一个窗口拿不到标记、被删的事件会留在界面上（第三轮 review D9-04）——这个字段不随窗口滑走。
   * 客户端据此判断「本地窗口是否早于这次回退」（task-store.lastRewindNeedsResync）。没回退过 = 缺省。
   */
  lastRewind?: LastRewind;
  events: TaskEvent[];
  /**
   * v1.0.x 事件懒加载：本 Task object 的 events 是「尾部切片」（不是全量）——
   * 服务端 GET ?tail=N / watch-task bootstrap 切片时置 true、客户端据此启用「上拉加载更早」。
   * 运行时字段、不落盘（meta.json 没有它）。
   */
  eventsTruncated?: boolean;
  /**
   * Q9-08：读 events.jsonl 时被跳过的「坏行」数（崩溃半行 / 断电后的全 0 填充 / 磁盘问题留下的、非空但解析不了的行）。
   * 只在有坏行时带；只数这次读到的范围（尾部切片不会去数更早没读到的）。运行时字段、不落盘。
   * 前端据此提示「有 N 条记录读不出来」，而不是让它们悄悄消失。
   */
  eventsSkipped?: number;
}

/**
 * 新建任务表单的入参
 *
 * V0.6.0.1 重新加 mode（task / chat、对应 dialog 顶部 tab 切换）
 */
export type NewTaskInput = Pick<
  Task,
  | "title"
  | "repoPaths"
  | "feishuStoryUrl"
  | "reqId"
  | "disabledMcpServers"
  | "model"
  | "provider"
  | "repoBaseBranches"
  | "repoFeatureBranches"
  | "repoTestBranches"
  | "repoDevBranches"
  | "repoBranchTemplates"
  | "isolateWorktree"
  | "workRole"
  | "memoryPrivate"
  | "memoryExcluded"
  | "memoryTemporary"
> & {
  mode?: TaskMode;
};

/**
 * 加上下文文档 input
 *
 * V0.6.0.1 加 images：用户可以贴图（粘贴 / 拖拽 / 选文件）、
 * 每张图作为独立的 type=image doc 落到清单、agent 用 read 工具按需读、SDK 自动转 vision。
 *
 * 至少一个非空：要么 title+content（主文本 doc）、要么 images（一张或多张图）、要么都有。
 */
export interface AddContextDocInput {
  title?: string;
  content?: string;
  images?: Array<{
    data: string;
    mimeType: string;
    filename?: string;
  }>;
}

/**
 * 任务摘要：列表场景专用（V0.5.3 引入、V0.6 调整字段）
 *
 * 跟 Task 比少 events（events.jsonl 可能几千行、parse 开销大）+ actions 详细内容
 * 仍保留 actionCount 让 UI 卡片显示「N 个 action」徽章
 */
export type TaskSummary = Omit<Task, "events" | "actions" | "pendingAskId"> & {
  actionCount: number;
  // V0.6：列表卡片需要展示「最近一个 action」简略信息
  lastActionType?: ActionType;
  lastActionStatus?: ActionStatus;
  /**
   * meta.pendingAskId 非空——侧栏「待回答」判定用（不暴露具体 askId）。
   * 老任务无该字段 = undefined → 当无 ask。
   */
  hasPendingAsk?: boolean;
  /**
   * 此刻在后台跑的子代理数（纯内存读数、不落盘；只有 `GET /api/tasks` 列表接口会带，且 > 0 才带）。
   *
   * 主 AI 说完一轮后 `runStatus` 回 awaiting_user / idle，但后台子代理可能还在干活——
   * 侧栏 / 会话管理页只看 runStatus 会画成「空闲」（与事件流里「子代理卡片打勾但其实还在跑」
   * 同一类问题）。列表据此补一个「后台还在跑」的转圈。
   * 缺省 / 0 = 没有（含服务端重启后：会话没了、子代理随之取消）。
   */
  backgroundSubagentCount?: number;
  /**
   * 「答完保持连接」正挂着等你说话（v1.10.8；纯内存读数、只有 `GET /api/tasks` 列表接口会带）。
   * 此刻 `runStatus` 仍是 running，但本轮就卡在一条等消息的等待上、没在干活——
   * 侧栏不该转圈写「运行中」（那会说「AI 在干活」），得画成「会话保持中」的非 loading 形态。
   * 缺省 / false = 没有。
   */
  keepAliveIdle?: boolean;
  /**
   * 该会话还有「会触发」的定时（active，或 paused 但有待投递）——纯内存索引读数、不落盘；
   * 只有 `GET /api/tasks` 列表接口会带，且为 true 才带。
   *
   * 为什么要：到点的定时会在服务端把空闲会话唤醒并跑完，而列表轮询原先只在「有任务在跑」时开，
   * 会话空闲 + 窗口失焦时客户端既不转圈也发不出通知。列表据此在没有别的轮询理由时低频兜底刷新
   * （策略见 lib/task-list-poll）。缺省 = 没有。
   */
  hasLiveSchedule?: boolean;
};

// ---- MCP 连通性健康（V0.6.11） ----

/**
 * MCP server 连通性状态（起 agent 前探测 + 设置页 / 任务面板展示共用）
 *
 * V0.6.13 起只分两态（用户拍板「不需要连不上 / 本地什么的」、降低噪音）：
 * - ok   探测 2xx 可用 / 或本地 stdio（没 url 没法 HTTP 探、由 SDK 启动时拉起、乐观当可用）
 * - fail 探测失败：连不上 / 超时 / 401 未授权 / 非 2xx——具体原因落在 detail、失败可点开看日志
 */
export type McpHealthStatus = "ok" | "fail";

export interface McpHealth {
  name: string;
  status: McpHealthStatus;
  // HTTP 状态码（探测到响应时有）
  httpCode?: number;
  // 状态详情（失败原因 / 说明、给 tooltip + 失败日志弹窗展示）
  detail?: string;
}

/** MCP 健康状态中文标签（前后端共享、单一源） */
export const MCP_HEALTH_LABEL: Record<McpHealthStatus, string> = {
  ok: "正常",
  fail: "失败",
};
