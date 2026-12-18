import type { ModelSelection } from "./settings";
import type { ArtifactRevision } from "./events";

// ===========================================
// V0.6 任务模型：task 容器 + action 历史
// ===========================================
//
// 设计原则（详见 docs/V0.6-REFACTOR.md、已 archived）：
// 1. task = 一个需求的完整生命周期容器（飞书 story 进来 → 合入 main / abandon）
// 2. action = task 内的单次动作（plan / build / review / ship / dev；chat 走独立 mode）
//    - 自由触发顺序（不强制 plan→build→review、靠 harness 门槛兜底质量）
//    - N 累计序号、文件名 actions/N-<type>.md（cancelled 也占 N、不释放）
// 3. agent 会话跨 run 存活（V0.11：交卷 / 提问后 run 自然结束、用户操作经 agent.send 续接同一会话）
// 4. 不写 V0.5 → V0.6 migration 脚本、V0.5 老 task 数据靠 listTasks 自动跳过（schema 不匹配的 meta.json 在 hydrate 时被 skip）

/**
 * action 类型（V0.6.0.1 起 chat 从 action 里剥离、走独立 mode=chat 通路）
 *
 * 5 个内置：
 * - `plan`     出方案
 * - `build`    改代码
 * - `review`   复核（plan/build 差异核对 + fresh peer bug 复审）
 * - `ship`     提测（push 改动 + 提 MR 到 test 分支 + 飞书 story 评论 @ 测试人员）
 * - `dev`      联调
 *
 * `custom`（自定义 action）：用户在 /actions 页把某个 skill 挂到任务链上跑的壳。
 *   一条 type=custom 的 ActionRecord 用 `customActionId` 指向 custom-actions/<id>/ACTION.md 定义。
 *   custom **不进** ACTION_TYPES（那是「内置 action 选择」清单）、但要补进所有 `Record<ActionType,X>` 兜底键。
 *   展示文案以定义里的 label 为准、表里的 "自定义" 只是没拿到定义时的兜底。
 *
 * 历史退役类型（旧沉淀 / AI 手测等）不在本枚举——磁盘上可能仍有旧 ActionRecord、展示层按原始字符串兜底。
 */
export type ActionType =
  | "plan"
  | "build"
  | "review"
  | "ship"
  | "dev"
  | "custom";

// 内置 action 类型清单（advance 准入 / UI 内置选项；custom 不在内、单独走自定义清单）
export const ACTION_TYPES = [
  "plan",
  "build",
  "review",
  "ship",
  "dev",
] as const;

/**
 * V0.x：联调（dev action）的推送方式——推进 dialog 二选一、advance 时落 ActionRecord.devPushMode。
 * - direct：本地基于 origin/dev merge feature 后直推（默认、最快触发流水线、省 MR review）
 * - mr：提 PR（feature→dev、走 submit_mr、跟 ship 同一套落详情页 MR 列表 + 冲突门禁）
 */
export type DevPushMode = "direct" | "mr";

/**
 * action 中文 label 单源（UI / server action-gates / stop-task 共用）。
 * 展示层从 task-display re-export，勿再复制一份。
 */
export const ACTION_LABEL: Record<ActionType, string> = {
  plan: "出方案",
  build: "改代码",
  review: "复核",
  ship: "提测",
  dev: "联调",
  // 兜底——custom action 实际展示用定义里的 label、拿不到定义才回退到这个
  custom: "自定义",
};

/**
 * 每个 action 推进时「是否默认强起一个全新 agent（fresh）」的默认值（V0.6.9）
 *
 * 背景：task 默认复用同一个 agent 跑完所有 action（省 Cursor 计费）。但因为每一步都落
 * artifact（md），「聊天记忆」其实不重要，所以每个 action 可以按它自己的作用，独立决定
 * 「复用上一个 agent」还是「强起 fresh agent」。
 *
 * V0.6.27 默认反转：**全部 action 默认 fresh**（原来只有 review fresh、其余复用）。理由：
 * - context 膨胀是「跑偏」的物理根源（lost in the middle）——单 Run 跑全 task 几十轮工具调用后、
 *   super prompt 开头的规则遵循率必然下降、改 prompt 措辞治不了、截断 context 才能
 * - artifact 本来就是 action 间唯一合法通信媒介、新 agent 冷启动所需上下文全量可重建
 *   （review forceNewAgent 自 V0.6.9 已验证这条路可行且效果更好）
 * - 连带收益：super prompt 不再全量注入全部 playbook、只注入当前 action 的（体积 -60%+）
 * - review = true 是铁律（「换人复审」绕开自己审自己、UI 勾「续用」也压不掉）
 *
 * 生效逻辑见 task-runner.advanceTask：`effective = !reuseAgent || ACTION_FRESH_AGENT_DEFAULT[type]`
 * ——UI「续用当前 agent」开关是例外逃生口（省 send 配额 / 需要连续上下文时手动勾）、
 * 这张表里 true 的 action 即使勾了续用也强起 fresh。
 */
export const ACTION_FRESH_AGENT_DEFAULT: Record<ActionType, boolean> = {
  plan: false,
  build: false,
  review: true,
  ship: false,
  dev: false,
  // 自定义 action 恒走内置默认 fresh（跟 V0.6.27 全员默认 fresh 一致、定义里不再有开关）
  custom: true,
};

/**
 * 自定义 action 定义（用户在 /actions 页建）
 *
 * 存储收敛（2026-07-23）：action 与 skill 只保留一份、由 skill 托管。
 * 自建 / 共享完全同构——skill 目录内 `.flowship-action.json` 为壳参数事实源，
 * 推进入口全部实时派生：
 *   - 自建：`<dataRoot>/skills/<name>/.flowship-action.json` → id=`app:<skill名>`、origin=`app-skill`
 *   - 共享：team clone `skills/<cat>/<name>/.flowship-action.json` → id=`team:<skill名>`、origin=`team`
 *
 * 壳字段：label / output / placeholder / requiresKnowledge / requiresCompanyEnv / order（+ exportedAt）。
 * skill 名 = 目录名，不写进 json。
 *
 * 旧 `custom-actions/<id>/ACTION.md`：非 legacy 启动时迁进 skill json 后删除；
 * legacy（playbook 正文）保留只读展示 + 转建。
 */
export interface CustomActionDef {
  id: string;
  label: string;
  /** 主 skill 名；旧格式（见 legacyPlaybook）时为空串 */
  skill: string;
  /** 本 action 产出要求（可选）；空 / 未填时 prompt 走系统兜底结构 */
  output?: string;
  placeholder?: string;
  /**
   * 流程默认顺序（可选、写在 .flowship-action.json）。
   * listCustomActions：有 order 的升序排前，无 order 的按 updatedAt 倒序排后。
   * 与 settings.actionLayout.order（用户手拖）无关——客户端 sortByOrder 仍是「拖过的优先」。
   */
  order?: number;
  /**
   * 本 action 依赖团队规范知识库：teamKnowledgeEnabled 关时推进面板隐藏。
   * 自建 / 共享同构（写在 .flowship-action.json）。
   */
  requiresKnowledge?: boolean;
  /**
   * 本 action 依赖公司环境配置：推进弹窗选中时若未配 companyEnv，显示轻量提示（不阻断提交）。
   * 自建 / 共享同构（写在 .flowship-action.json）。
   */
  requiresCompanyEnv?: boolean;
  /**
   * 旧格式残留（V0.9~v1.1 playbook 写在 ACTION.md 正文、无 skill 字段）：
   * 非空 = 该 action 已停用、只供能力页查看原文——不进推进列表、不注入运行。
   */
  legacyPlaybook?: string;
  /**
   * 派生来源：
   * - app-skill = 自管 skill 目录 json 实时合成（id=app:<skill名>）
   * - team = 已安装共享库 skill 实时合成（id=team:<skill名>）
   * - 缺省 = 旧 custom-actions 残留（仅 legacy）
   */
  origin?: "app-skill" | "team";
  /** 仅 origin=team：来源分组（shared:<cat> 或 knowledge 顶层目录名）、UI 显示分类 Badge */
  teamCategory?: string;
  /** 仅 origin=team：创建人（共享库 git 历史首次引入者、小字展示） */
  author?: string;
  createdAt: number;
  updatedAt: number;
}

/** 新建 / 更新自定义 action 的入参（不含 id / 时间戳 / legacy·派生标记） */
export type CustomActionInput = Omit<
  CustomActionDef,
  | "id"
  | "createdAt"
  | "updatedAt"
  | "legacyPlaybook"
  | "origin"
  | "teamCategory"
  | "author"
>;

/**
 * action 状态机
 * - running：agent 正在跑该 action
 * - awaiting_ack：跑完 artifact 已落、等用户 ack
 * - completed：用户 approve、后续 action 可基于本 action artifact 推进
 * - error：agent 报错
 * - cancelled：用户中途取消（N 不释放、避免 race）
 */
export type ActionStatus =
  | "running"
  | "awaiting_ack"
  | "completed"
  | "error"
  | "cancelled";

// ===========================================
// token 用量（SDK turn-ended 埋点落盘）
// ===========================================

/**
 * 单轮（一次 agent.send 从发出到 turn 结束）的 token 用量、字段与 SDK
 * `turn-ended` update 的 usage 一一对应、原样落盘不加工。
 *
 * ⚠️ 语义务必看清楚，别当成「上下文占用」用：
 * - `inputTokens` 是**本轮内所有模型调用的 prompt token 之和**（一轮里 agent 可能
 *   调几十次模型 + 工具），实测单轮能到 500 万——它 >> 任何模型的上下文窗口，
 *   不是「当前上下文有多满」。
 * - `cacheReadTokens` / `cacheWriteTokens` 是 inputTokens 的**子集**
 *   （实测 read + write ≈ input，差值 = 没命中缓存的增量部分）。
 * - `reasoningTokens` 是 outputTokens 的子集（思考 token）。
 */
export interface TurnTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
}

/**
 * token 用量汇总（task 级 / action 级共用一套形状）。
 * 每轮 turn 结束落一次账：`last` 覆盖、`total` 逐字段累加、`turns` +1。
 */
export interface TokenUsageRollup {
  /** 最近一轮的原始用量 */
  last: TurnTokenUsage;
  /** 累计用量（逐字段相加） */
  total: TurnTokenUsage;
  /** 已累计的轮数 */
  turns: number;
  /** 最近一次落账时间 */
  updatedAt: number;
}

/**
 * 单条 action 记录
 *
 * - id：任务内唯一（如 act_1 / act_2、生成时单调递增不复用）
 * - n：累计序号、对应文件名 actions/N-<type>.md（不释放、cancelled 也占）
 * - userInstruction：用户在推进 dialog textarea 写的指令（首次 plan 可能为空）
 * - artifactPath：相对 data/tasks/<id>/、如 "actions/1-plan.md"；action 没产物时为 null
 */
export interface ActionRecord {
  id: string;
  n: number;
  type: ActionType;
  status: ActionStatus;
  userInstruction: string;
  artifactPath: string | null;
  startedAt: number;
  endedAt: number | null;

  /**
   * V0.6.28：action 创建时的 cwd 快照（= 当时 getTaskCwd(task)；隔离=worktree、非隔离=原仓）
   * - why：task 支持中途追加仓库后、cwd 会从单仓自身变成公共父目录、
   *   artifact 里 agent 写的相对路径基准随之漂移；前端渲染 cursor:// 链接必须用
   *   「artifact 写入时」的基准而不是实时计算值、否则改仓后老 artifact 链接集体失效
   * - 老数据没这字段 → 前端回退 task.workCwd ?? getEffectiveCwd（隔离老 action 必须先走 workCwd、
   *   否则相对路径会拼到原仓而不是 worktree 工作副本）
   */
  cwd?: string;

  /**
   * artifact 文件最后一次成功写入的时间戳（V0.6.12）
   * - agent 每次 write/edit 写成功（SDK tool done = 文件已落盘）后端就刷新这个字段并推 action 帧
   * - 前端 artifact 面板 effect 依赖它 → 事件驱动重拉、不再靠固定退避猜「文件啥时候落盘」
   * - 根治「artifact 产出后页面停在『没有产物』、要切 tab / 刷新」（前 3 次靠 SSE 重连 / 退避都治标）
   */
  artifactUpdatedAt?: number;

  /**
   * 副作用记录（对外部世界的影响）
   *
   * V0.6.1：ship 改成多仓数组——同一 ship action 多仓场景产出 N 条 MR、一仓 1 条记录
   * - test: agent 起服务 / 用例结果摘要（V0.6.2 上线时再细化字段）
   */
  sideEffects?: {
    mrs?: Array<{
      repoPath: string;
      /** V0.x：MR 目标分支（提测=测试分支 / 联调=dev 分支）、区分同仓提测/联调 MR */
      targetBranch?: string;
      mrUrl: string;
      mrVersion: number;
      branch: string;
      commitHash: string;
      /** V0.6.1.1：本次 ship 该仓 MR 跟 test 是否有冲突（true 时 ship 不发飞书评论） */
      hasConflicts?: boolean;
    }>;
  };

  /**
   * V0.x：联调（dev action）本次推送方式——推进 dialog 选、advance 时后端直接存（仅 dev action 有意义）
   * - direct：本地 merge dev + 直推
   * - mr：提 PR（feature→dev、走 submit_mr）
   * 不存 = 非 dev action / 老数据（dev handler 读时兜底 direct）
   */
  devPushMode?: DevPushMode;

  /**
   * V0.9：自定义 action 指向的定义 id（仅 type="custom" 的 action 有）
   * - 指向 dataRoot()/custom-actions/<customActionId>/ACTION.md
   * - runner 据此读主 skill 正文当 action prompt、按定义里的 skill / output 跑
   * - 不存 = 非 custom action（内置 6 个走 ACTION_PROMPT_FILE 文件）
   */
  customActionId?: string;

  /**
   * V0.9：自定义 action 的展示名快照（advance 时从定义 label 固化、仅 type="custom" 有）
   * - 展示层直接用这个、不用每次回查定义文件（同 MRRecord.title 思路）
   * - 快照原因：定义后来改名 / 删了、历史 action 仍显示当时的名字、不漂移
   */
  customLabel?: string;

  /**
   * 模型选择（V0.6 推进 dialog 高级选项支持切模型）
   * - 不存 = 沿用 task.model / settings.defaultModel
   */
  agentModel?: ModelSelection;

  /**
   * 跑这个 action 时用的提供方 id（v1.9.16 起写入：advance 创建时按当时 task.provider 快照）。
   * - 用途：resolveSessionModel「最近 action 模型优先」只在同提供方下成立——切家后旧 action 的
   *   模型 id 在新家无效，必须回退 task.model（切时落盘的新家默认）。缺失 = 老数据，按旧口径直接认。
   * - 只记确定的事实：创建时 task.provider 为空不写（不猜）；切提供方时给所有无戳历史补记旧家
   *   （见 setTaskProvider 内 stampActionsProviderForSwitch，不是只补当前一条），已有的戳不覆盖。
   */
  agentProvider?: string;

  /**
   * artifact 修订快照清单（V0.5.12 沿用、V0.6 由 phase 维度改 action 维度）
   * - 用户「再聊聊」前后端先 snapshot 当前 artifact、复制到 actions/.revisions/<actionId>/<ISO>.md
   * - 每条 action 上限 10、GC 删最老
   */
  revisions?: ArtifactRevision[];

  /**
   * 本 action 期间的 token 用量（回答「这次 build 到底烧了多少」）。
   * 归属规则见 token-usage.shouldAttributeTurnToAction：running 一律记；
   * turn-ended 在 run 收尾后才到、此时 action 多半已是 awaiting_ack / error，主线 run（task-*）也记；
   * 旁路问答（question）和已 completed / cancelled 的不记。
   * 不存 = 这条 action 跑完时还没这个埋点 / 期间没收到过 turn-ended。
   */
  tokenUsage?: TokenUsageRollup;

  /**
   * 实际运行的累计毫秒：只累 status=running 的区间，不含「交卷后到再聊聊之间」的闲置。
   * 结算规则与读取口径见 lib/action-active-time（所有 status 写盘点统一走 settleActiveTime）。
   * 不存 = 老数据，读出来是「未知」，不要拿 endedAt - startedAt 冒充。
   * 老数据被「再聊聊」拉回运行后同样一直不存（第一段已无法还原，只累后一段会得到偏小的真数）。
   */
  activeMs?: number;

  /**
   * 当前 running 区间的起点；仅 status=running 且发生过「拉回 running」时才有值。
   * 缺省回退 startedAt（新建即 running 的首段）。转出 running 时结算进 activeMs 并清除。
   */
  runningSince?: number;
}

/**
 * MR 记录（ship action 跑完落、polling 状态更新留 V0.6.4+）
 *
 * V0.6.1 拍板：
 * - 多仓 task → 每仓 1 条记录、按 repoPath 区分（一个 task.mrs[] 数组可能 N 条）
 * - 同 repoPath 多次 ship → 同名 branch 累计 commit、跳过 createMR、
 *   只更新 version / lastCommitHash、`createdAt` 保持首次值
 * - title 落到字段里是为了列表 / 详情页直接展示、不用每次拉 GitLab API
 */
export interface MRRecord {
  /**
   * V0.6.1：关联到 task.repoPaths 里的某个仓、单仓 task 时 = task.repoPaths[0]
   */
  repoPath: string;
  /**
   * V0.x：MR 目标分支（提测=测试分支 / 联调=dev 分支）。
   * 同仓的提测 MR 和联调 MR 按 repoPath+targetBranch 区分（各自累计 version、各自关旧 MR、互不覆盖）。
   * 老记录缺这字段 → 读时兜底当测试分支（历史上只有提测 MR、见 mrTargetBranchOf）。
   */
  targetBranch?: string;
  /**
   * 本仓累计 push 次数（首次 createMR 时 = 1、之后每次 ship 都 ++）
   * 跟 GitLab MR ID（iid）没关系、只是 Flowship 内部计数
   */
  version: number;
  url: string;
  /**
   * V0.6.1：MR 标题（task 卡片 / 详情页直接显示、不用每次拉 GitLab API）
   */
  title: string;
  branch: string;
  status: "open" | "closed" | "merged";
  createdAt: number;
  /**
   * V0.6.1：当前最新 commit hash（每次 ship push 后更新）
   * version 是「push 次数」、lastCommitHash 是「当前最新 commit」、互补
   */
  lastCommitHash?: string;
  /**
   * V0.6.1.1：本仓 MR 跟 target(test) 是否有冲突
   * 每次 ship push 后 server poll GitLab detailed_merge_status 写入：
   * - true：feature 跟 test 冲突、待用户手动解决（AI 绝不 merge/rebase test→feature）；
   *   有冲突时 ship 不发飞书评论（不能让测试人员收到合不了的 MR）
   * - false：可干净合 / 无冲突
   * - undefined：还没检测 / GitLab 还在异步算（undetermined）
   */
  hasConflicts?: boolean;
  /**
   * V0.6.1.1：GitLab detailed_merge_status 原值（mergeable / conflict / ci_must_pass / checking ...）
   * 留作审计 + UI 展示「为什么没法合」
   */
  mergeStatus?: string;
}

/**
 * Git branch 状态（build 第一次跑前生成）
 *
 * 时机（V0.6.1 起为每仓 1 条）：
 * - plan action 不建 branch（plan 不写代码）
 * - build action 第一次跑前、runner 检测 task.gitBranches 是否覆盖所有 repoPath
 *   → prompt inject「逐仓 idempotent checkout（存在则切、不存在则建）」
 * - 多仓 task：每仓 1 条 GitBranchInfo、name 同名、base branch 各仓自探
 * - 后续 build / ship 都复用同一条 branch
 *
 * 命名规则（V0.6.7 起模板化、见 branch-template.ts）：
 *   name = 按分支模板渲染（默认 `feature/<飞书 story id>-<task.title>`、多仓共用同一 name）
 *   baseBranch 由 agent / worktree 建树时探测（origin/HEAD 等）
 */
/**
 * chat 工作目录的本地 git 分支状态（V0.8、前后端共用）
 *
 * 读自 git-branches.readGitBranchState：自由对话工作目录是 git 仓时给分支选择器用。
 * 跟 GitBranchInfo（agent 工作分支记录）无关——这只是「目录现在有哪些本地分支 + 在哪个分支上」。
 */
export interface GitBranchState {
  /** 该目录是不是 git 仓（false 时 current/branches 为空、前端隐藏分支选择器） */
  isRepo: boolean;
  /** 当前分支名；detached HEAD 时为 null */
  current: string | null;
  /** 本地分支名列表（不含 remote、按最近提交倒序） */
  branches: string[];
  /** task 隔离 worktree 尚未建好（任务未启动 / worktree 已清）——只读提示、禁止切换 */
  worktreeMissing?: boolean;
  /**
   * 被「其他工作树」占着的分支（分支名 → 占用者）；没有占用时缺省。
   * git 不允许同一分支同时在两个工作树检出，这些分支在当前目录切不过去——
   * 选择器据此置灰并说明原因。当前工作树自己的分支不算占用。
   */
  occupied?: Record<string, GitBranchOccupant>;
  /**
   * refs 超过读取上限（256MiB，几乎不可能）：目录确实是 git 仓、`current` 可信，但 `branches` 没读全（此时为空）。
   * **目前前端没有消费这个字段**——超限时选择器仍显示成空列表（但不再是「非 git 仓」，Q10-02）；
   * 以后要消费时，请提示「分支太多没读全」，别当成「这个仓没有分支」。缺省 = 读全了。
   */
  truncated?: boolean;
}

/**
 * 占着某个分支的「其他工作树」（任务隔离工作区 / 手动 `git worktree add` 的目录）。
 * 读自 `git worktree list --porcelain`、不解析任何随语言变化的报错文案。
 */
export interface GitBranchOccupant {
  /** 占用该分支的工作树目录（Windows 下已把 git 吐的正斜杠转成反斜杠） */
  path: string;
  /** 该目录已不存在（被手动删了、git 里还留着登记）——要 `git worktree prune` 才能释放分支 */
  missing: boolean;
}

/**
 * 仓库分支候选列表（v0.9.11、前后端共用）
 *
 * 读自 git-branches.listRepoBranches：本地 + 远端合并去重（远端去 origin/ 前缀）、
 * 给设置页仓库分支字段 / 测试任务「被测业务分支」的下拉候选用。
 * 跟 GitBranchState 的区别：这份含远端分支（线上 / test / develop 常常本地没 checkout 过）、不关心当前分支。
 */
export interface RepoBranchList {
  /** 该目录是不是 git 仓（false 时前端禁用分支选择） */
  isRepo: boolean;
  /** 分支名候选（本地 + 远端去重、按最近提交倒序） */
  branches: string[];
  /** git 命令本身不存在（PATH 里没有）——前端提示装 git、而不是误报「非 git 仓库」 */
  gitMissing?: boolean;
  /** 仓库路径不存在——前端提示检查路径（手填多一层目录 / 打错、跟非 git 仓分开说） */
  pathMissing?: boolean;
  /**
   * git 认它是仓库、但它自己下面没有 `.git`（monorepo 子目录）。
   * 任务快照（isGitRepoPath）判「非 git」→ 不隔离 worktree、不建分支、改动面板与 ship 跳过它，
   * 表单据此提示，别让用户以为在隔离区里干活（第三轮 D2a-03）。
   */
  notRoot?: boolean;
  /**
   * refs 超过读取上限（256MiB，几乎不可能）：目录确实是 git 仓、但 `branches` 没读全（此时为空）。
   * **目前前端没有消费这个字段**（`use-repo-branches` 与各分支选择器都没读它）——超限时下拉仍是空的（但不再是「非 git 仓」，Q10-02）；
   * 以后要消费时，请提示「分支太多没读全」，别当成「非 git 仓」或「这个仓没有分支」。缺省 = 读全了。
   */
  truncated?: boolean;
  /**
   * 服务端拒绝 / 探测失败的原因（Q4-01）：`/api/repo-branches` 回 400（UNC / 非本机路径等）时带上服务端 `error` 文案，
   * 前端展示它，而不是一律「非 git 仓库」。只有 `isRepo:false` 的失败结果会带。
   */
  reason?: string;
}

// ----------------- 任务代码改动预览（task 模式、前后端共用） -----------------

/** 一个文件相对基线的变更类型（重命名带 oldPath、未跟踪新文件按 added 算） */
export type TaskChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface TaskChangeFile {
  /** 相对仓根的路径（git 吐的正斜杠） */
  path: string;
  /** 仅 renamed：重命名前的路径 */
  oldPath?: string;
  status: TaskChangeStatus;
  /** 新增行数；二进制 / 过大未统计 = null */
  added: number | null;
  /** 删除行数；二进制 = null */
  removed: number | null;
  binary: boolean;
  /** 未跟踪的新文件（还没 git add；git diff 看不到、由服务端单独补） */
  untracked: boolean;
  /** 磁盘上的绝对路径（跳 IDE 用；deleted 文件已不在盘上、前端不要拿它跳） */
  absolutePath: string;
  /**
   * 忽略空白（`-w`）时这个文件只剩空白差异：行数统计是 0 / 0、diff 是空的。
   * git 在 `-w` 下 name-status 仍会列它、numstat 却会省略它——不单独标出来会被当成「没统计到的二进制」
   */
  whitespaceOnly?: boolean;
  /**
   * 嵌套的 git 仓库：未跟踪的目录里自带 `.git`，git 只能把它整个当成一项、看不进去。
   * `path` 已去掉尾斜杠；没有行数、没有 diff——它里面的改动要到它自己的仓库里看（前端不会为它请求 diff）。
   */
  nestedRepo?: boolean;
  /**
   * 文件级内容指纹：旧侧（基线）与新侧（工作区 / 提交）两个 blob 的标识拼成，形如 `a1b2c3d4e5f6..9f8e7d6c5b4a`
   * （各取 git blob oid 前 12 位；没有旧侧——新增 / 未跟踪——旧侧写 `-`，没有新侧——已删除——新侧写 `-`；
   * 超大 / 读不到内容的新侧退回 `m<大小>:<mtime>`）。
   * 读内容算 oid 有成本控制：每次读取里「已跟踪文件的补算 + 未跟踪文件的读盘」共用一份字节预算，超出的先退回
   * `m<大小>:<mtime>`，之后几次读取靠缓存（命中的不占预算）逐个变成 oid——极端情况下（一次改动里有几十 MB 的文件）
   * 同一个文件的指纹会变一次，它的「已查看」也会跟着失效一次。
   * 同一份内容无论在工作区 / 暂存区 / 提交里，指纹字符串都相同——`git add`、`git commit` 不会让「已查看」失效
   * （例外：配了 autocrlf 之类的清洗过滤器时，进暂存区的 blob 与工作区原文不同，会多失效一次）。
   * 前端用它判断「这个文件的 diff 还是不是我上次看的那份」：只靠「状态 + 增删行数」会把
   * 「切分支后同一文件同样 +1 −1」当成没变——单文件 diff 缓存命中旧分支的内容、「已查看」标记也沿用。
   * 缺省 = 没取到（计算失败 / 超出上限）；前端退回只用状态 + 行数。
   */
  fingerprint?: string;
}

/**
 * 改动范围（改动面板顶部的「范围」切换）：
 * - branch：相对线上分支分叉点的全部改动（已提交 + 未提交 + 未跟踪）——默认
 * - uncommitted：只看未提交的（相对 HEAD，含未跟踪）——agent 刚改的这一点
 * - commit：分支上的某一个提交（相对它的第一个父提交）；sha 必须在「线上分支..HEAD」里
 */
export type TaskChangeScope =
  | { kind: "branch" }
  | { kind: "uncommitted" }
  | { kind: "commit"; sha: string };

/**
 * 改动基线：
 * - merge-base：HEAD 与「线上分支」的分叉点——任务分支上自己的提交 + 未提交改动都算「本任务的改动」
 * - head：找不到线上分支时的降级（或「只看未提交」范围），只能看 HEAD 之后的未提交改动
 * - commit-parent：看单个提交时，基线是该提交的第一个父提交
 * - empty-tree：仓库还没有任何提交（HEAD 不存在）——拿空树当基线，已写入的文件全部算新增
 */
export interface TaskRepoChangeBase {
  kind: "merge-base" | "head" | "commit-parent" | "empty-tree";
  /** 展示用的参照名：origin/main / main / HEAD / abc1234^ */
  label: string;
  /** 基线 commit 的短 sha（展示用） */
  shortSha: string;
}

/** 该仓读不到改动的原因（可用时缺省） */
export type TaskRepoChangesUnavailable =
  | "dir_missing"
  | "not_git"
  | "no_head"
  | "git_error"
  /** 选中的提交不在当前分支上（切了分支 / 提交被改写）——前端提示并回落到「全部改动」 */
  | "scope_invalid";

export interface TaskRepoChanges {
  /** 原仓路径（task.repoPaths 里的值；接口按它定位仓） */
  repoPath: string;
  shortName: string;
  /** 实际读 git 的工作目录（隔离 task = worktree） */
  workDir: string;
  /**
   * 任务是否在隔离 worktree 里干活；
   * false = 直接在原仓：展示的是「当前分支」的整体改动，含任务开始前该分支已有的提交和未提交内容
   */
  isolated: boolean;
  unavailable?: TaskRepoChangesUnavailable;
  /** 当前分支；detached HEAD = null */
  branch: string | null;
  base: TaskRepoChangeBase | null;
  /** 当前分支就是线上分支本身（只会有未提交 / 未推送的改动） */
  onBaseBranch?: boolean;
  files: TaskChangeFile[];
  /**
   * files 里列出的全部文件的合计（files 因文件数超上限被截断时仍按全量算）。
   * 例外：`listOverflow` 为 true 时只是 git 已读到部分的合计——**下限**，不是全量。
   */
  totals: { files: number; added: number; removed: number };
  /** 文件数超过上限、files 只列了前一部分 */
  filesTruncated?: boolean;
  /**
   * git 的清单类输出（name-status / numstat）超过缓冲上限、被截断读取（海量改动：误提交 node_modules / 构建产物 / 大规模格式化）。
   * 此时 `totals` 是**下限**——前端应显示「至少 N 个文件 / ≥ N 行」，而不是「共 N 个」当精确值。
   * - name-status 被截断：同时带 `filesTruncated`，`totals.files` 与行数都是下限；
   * - 只有 numstat 被截断：文件清单是全的（`totals.files` 精确），但 `added` / `removed` 只是下限、部分文件行数为 null。
   */
  listOverflow?: boolean;
  /** 未跟踪文件清单读取失败 / 超限、新文件可能没列全 */
  untrackedSkipped?: boolean;
  /** 本次读取用的范围（原样回显，前端据此丢弃过期响应） */
  scope?: TaskChangeScope["kind"];
  /** 当前分支比线上分支多几个提交（merge-base 基线才有） */
  aheadOfBase?: number;
  /** 线上分支比分叉点多几个提交（= 当前分支落后线上分支多少；merge-base 基线才有） */
  behindBase?: number;
  /**
   * 手动指定了「对比基线」：requested = 用户选的分支名；applied = 是否生效
   * （分支不存在 / 与 HEAD 无共同祖先时回落成自动探测，前端据此提示）
   */
  baseOverride?: { requested: string; applied: boolean };
}

/** 分支上的一个提交（提交选择器用） */
export interface TaskRepoCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  /** 提交时间（秒） */
  ts: number;
  /**
   * 合并提交（多个父提交）：只有合并提交才带。看它「相对第一父」的改动可能是整条被合进来的分支，
   * 不是这次合并自己「做了什么」——UI 据此标注，免得用户以为是 bug。
   */
  isMerge?: boolean;
}

/** 一个仓「线上分支..HEAD」之间的提交（新 → 旧） */
export interface TaskRepoCommitList {
  repoPath: string;
  shortName: string;
  /** 读不到（工作区缺失 / 非 git / 没有线上分支可比）时带原因，commits 为空 */
  unavailable?: TaskRepoChangesUnavailable | "no_base";
  base: TaskRepoChangeBase | null;
  commits: TaskRepoCommit[];
  /** 提交数超过上限、只列了最近的一部分 */
  truncated?: boolean;
}

export interface TaskChangeCommits {
  repos: TaskRepoCommitList[];
}

export interface TaskChanges {
  repos: TaskRepoChanges[];
  totals: { files: number; added: number; removed: number };
}

/** 单个文件的 unified diff（按需拉取） */
export interface TaskChangeFileDiff {
  /** unified diff 文本；binary / tooLarge 时为空串 */
  diff: string;
  /** 服务端按字节上限截断过 */
  truncated: boolean;
  binary: boolean;
  /** diff 大到连读都放弃了——前端提示去 IDE 看 */
  tooLarge?: boolean;
  /** 这份 diff 带整个文件的上下文（「展开上下文」按需拉；默认只带每处改动前后 3 行） */
  fullContext?: boolean;
}

export interface GitBranchInfo {
  /**
   * V0.6.1：关联到 task.repoPaths 里的某个仓、多仓 task 时区分用
   * 单仓 task 时 = task.repoPaths[0]
   */
  repoPath: string;
  name: string;
  baseBranch: string;
  /**
   * 测试任务在 Action 启动前实际检出的提交。用于把「被测分支」和当时验证的代码版本
   * 对上；普通开发任务可不填。
   */
  headCommit?: string;
}

/**
 * task 级仓库状态机（跟 MR 生命周期对齐）
 *
 * 状态转移（用户 ack dialog 拍板）：
 *   developing → …（推进各类 action）… → merged / abandoned
 *   任何状态可转 abandoned
 */
export type RepoStatus =
  | "developing"
  | "merged"
  | "abandoned";

/**
 * task 级 runtime 状态（独立于 repoStatus）
 *
 * - idle：当前没 action 在跑、等用户推进
 * - running：有 action 在跑
 * - awaiting_user：action 跑完 artifact 已落、等 ack（或在 ask_user）
 * - error：action 报错、用户可推进重试 / abandon
 */
export type RunStatus = "idle" | "running" | "awaiting_user" | "error";

