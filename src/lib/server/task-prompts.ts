/**
 * Task prompt 拼装（V0.9.x 从 task-runner.ts 拆出、纯搬家零逻辑变更）
 *
 * 职责（全部是纯函数 / 只读文件、不碰运行时状态）：
 *   - prompt 模板渲染（fillTemplate / renderSuperPromptTemplate / loadActionPrompt）
 *   - super-prompt 拼装（buildSuperPromptWithBudget + 各 render 段）
 *   - [NEXT_ACTION] directive 构造（buildNextActionDirective + dev 指令段）
 *   - task 字段热更快照 / diff（captureTaskFieldsSnapshot / buildTaskUpdateHint）
 *
 * 依赖方向（保证无环）：只依赖 task-fs / 各 prompt 片段模块 / types、不 import task-runner / task-stream。
 */

import { promises as fs, statSync } from "node:fs";
import path from "node:path";

import {
  getActionArtifactPath,
  getActionsDir,
  getEventsLogPath,
  getTaskWorkspaceDir,
  taskDir,
} from "./task-fs-core";
import { renderContextDocsSection } from "./context-docs-prompt";
import { buildWindowsToolDisciplineDirective } from "./windows-tool-discipline";
import { mediaDisplayPromptSection } from "./media-display-prompt";
import { browserPromptSection } from "./browser/prompt";
import { getComputerUseEnabledSync } from "./computer/settings";
import { type AgentShellKind } from "./agent-shell";
import { formatRepoSectionForPrompt, repoTail } from "@/lib/path-utils";
import { resolveFlowLock } from "@/lib/flow-mutex";
import { resolveReqId } from "@/lib/req-id";
import {
  getTaskCwd,
  getTaskWorkRepoPaths,
  isTaskNonGitRepo,
  isTaskReadonlyRepo,
  isTaskScriptRepo,
  isWorktreeTask,
  taskHasGitRepo,
} from "./task-worktrees";
import { renderLightweightDailySection } from "@/lib/lightweight-task";
import {
  attachActionsToSkills,
  readSkillBodyByName,
  renderAppSkillsDirHint,
  renderSkillActionLine,
  renderSkillsForPrompt,
  renderSkillsGrouped,
  SKILL_ACTION_LEGEND,
  type SkillEntry,
} from "./skills-loader";
import { formatCustomActionRosterItems } from "./advance-chain";
import { readAppRulesSnapshot, type AppRulesSnapshot } from "./cursor-config";
import {
  buildActionGitBoundaryBlock,
  buildCompanyEnvSafetyFallback,
  buildGitlabAccessDirectiveFromState,
  buildGitlabSafetyFallback,
  COMPUTER_USE_SAFETY_SECTION,
  inferGitlabAccessStateFromSection,
  normalizeGitlabAccessState,
  resolveBackendContextKind,
  resolveShipConflictPlaybookPath,
  resolveShipPushScriptPath,
  type BackendContextKind,
  type GitlabAccessState,
} from "./prompts/context-blocks";
import {
  applyPromptBudget,
  PROMPT_BUDGET_BYTES,
  promptBytesOf,
  type PromptSection,
} from "./prompt-budget";
import { getCustomAction } from "./custom-action-fs";
import type { AskUserQuestion } from "@/lib/types";
import type {
  ActionRecord,
  ActionType,
  Task,
} from "@/lib/types";
import { mrKindOf, mrTargetBranchOf } from "@/lib/task-display";
import { buildNextActionHead } from "@/lib/protocol-signals";
import {
  isTestingRequirementTask,
  testingTaskMissingBranchRepoPaths,
} from "@/lib/testing-task";

// ----------------- 配置 -----------------

const PROMPTS_DIR = path.join(process.cwd(), "prompts");
const SUPER_PROMPT_FILE = "_super.md";
const SHARED_PROMPT_FILE = "_shared.md";

// 每种内置 action 对应的 prompt 文件、_super.md 占位符注入用
// custom 不在此表（playbook 来自用户定义、见 loadCustomActionPlaybook）
const ACTION_PROMPT_FILE: Record<Exclude<ActionType, "custom">, string> = {
  plan: "action-plan.md",
  build: "action-build.md",
  review: "action-review.md",
  ship: "action-ship.md",
  dev: "action-dev.md",
};

// 「再次提测」精简版 ship playbook（只在 shouldUseShipUpdatePlaybook 判定为真时替换 action-ship.md）
const SHIP_UPDATE_PROMPT_FILE = "action-ship-update.md";

const NULL_PLACEHOLDER = "（未提供）";

/**
 * 运行时注入「GitLab 访问」说明（settings 配了 gitToken 才注入）。
 * host 空时用「（host 见仓库 origin）」兜底；顺带钉死内置飞书 CLI 路径。
 * lark-cli 身份缺失规则见 buildLarkCliAuthMissingRule（task/chat 常驻注入、不绑 gitToken）。
 *
 * token 走环境变量 `FLOWSHIP_GITLAB_TOKEN`（server 在会话启动前写进 process.env、agent shell 继承，
 * 见 git-token-env.ts）：agent 命令里只引用变量、不再 `jq` 去读 config.json——这样 token 值
 * 不出现在命令文本里，也不用让 agent 打开含 apiKey / 公司环境密码的 config.json。
 * 用法写在第一条 bullet（prompt 预算压缩只保留标题 + 前两行，见 compressToTwoLines）。
 *
 * @param opts.untrustedOriginHost 仓库 origin 指向的 host 与可信 host 不一致时传入（见
 *   trusted-git-host.resolveGitHostForPrompt）：此时 gitHost 应是可信 host，文案加警告、禁止向 origin 地址发 token。
 * @param opts.shellKind agent shell 种类（缺省探测当前平台）；PowerShell 补 `$env:` 写法。
 */
export const buildGitlabAccessDirective = (
  gitHost: string | null | undefined,
  dataRootPath: string,
  opts: {
    untrustedOriginHost?: string;
    shellKind?: AgentShellKind;
    status?: GitlabAccessState["status"];
  } = {},
): string => {
  const state = normalizeGitlabAccessState({
    status: opts.status,
    host: gitHost,
    untrustedOriginHost: opts.untrustedOriginHost,
  });
  return buildGitlabAccessDirectiveFromState(state, dataRootPath, {
    shellKind: opts.shellKind,
  });
};

import { LARK_CLI_AUTH_MISSING_SECTION } from "./prompts/lark-cli-rules";

/**
 * lark-cli 遇身份缺失时的产品规则（精炼、不写教程；split-flow 细节见注入的 lark-shared skill）。
 * task / chat 常驻注入——不依赖 gitToken。
 */
export const buildLarkCliAuthMissingRule = (): string => LARK_CLI_AUTH_MISSING_SECTION;

// ----------------- prompt 预算裁剪（B2 分级版） -----------------
// 分级（删除 vs 压缩二分）：L0 永不碰（不压缩不删除）；L1 永不整段删、
// 只允许 rulesSection 压缩为标题列表（sharedRules 连压缩都不做）；
// L2 先压缩、还超才删；L3 先砍。顺序 L3 → L2 → 停，超了 fail-open。
export type SuperPromptBudgetInfo = {
  prompt: string;
  dropped: { name: string; savedBytes: number; wasCompressed: boolean }[];
  compressed: string[];
  perSectionBytes: Record<string, number>;
  totalBytes: number;
  overBudget: boolean;
  budget: number;
};

/**
 * skills 压缩版：结构不变、desc 截 100 字（首版不做按 action 过滤）。
 * action 行与段首说明**不压缩**：它是 AI 能不能推进自定义 action 的唯一线索，只占一行。
 */
export const renderSkillsCompressed = (skills: SkillEntry[]): string => {
  if (skills.length === 0) return renderSkillsForPrompt(skills);
  // P1-4: 超过 20 个技能时必须复用分组渲染且比 fullSkills 更紧（maxDescChars:24 / nameOnlyAfter:12），
  // 防止压缩体积反超 fullSkills 导致 applyPromptBudget 跳过压缩直接整段裁剪
  if (skills.length > 20) {
    return renderSkillsGrouped(skills, { maxDescChars: 24, nameOnlyAfter: 12 });
  }
  const lines: string[] = [
    "相对路径解析：SKILL.md 正文里的 `templates/` `references/` `scripts/` 等相对路径都在该 skill `path` 所在目录下、用 `read` 读；`kbRoot` 只用来解析 `knowledge-base/…` 这类库内路径。",
    renderAppSkillsDirHint(),
    ...(skills.some((s) => s.action) ? [SKILL_ACTION_LEGEND] : []),
    "（以下 desc 已因 prompt 预算压缩为 100 字，需要完整版用 read 读对应 SKILL.md）",
    "",
  ];
  for (const s of skills) {
    const flat = s.description.replace(/\n/g, " ");
    const short = flat.length > 100 ? `${flat.slice(0, 100)}…` : flat;
    lines.push(`- **${s.name}**`);
    lines.push(`  desc: ${short}`);
    lines.push(`  path: ${s.absPath}`);
    if (s.action) lines.push(renderSkillActionLine(s.action));
    if (s.kbRoot) lines.push(`  kbRoot: ${s.kbRoot}`);
  }
  return lines.join("\n");
};

/**
 * 任务会话的 skill 索引：给「挂成了推进 action」的 skill 标上 action（label + custom_action_id）。
 *
 * 为什么：AI 只知道用户嘴里的「上线审查」，不知道它是推进面板里的一个 action、更不知道 id，`advance_next` 就不敢调
 * （2026-11-23 实例：AI 已读到 `.flowship-action.json`，仍说「没有清单、调了是猜」）。
 * 清单与推进面板同源（listVisibleCustomActions）：被关闭的 skill / 旧格式 / 团队规范关时的 knowledge action 不会出现。
 *
 * 只在**任务会话**用（聊天没有 advance_next，调用方不要给 chat-runner 套这个）。
 * fail-open：读不到清单就原样返回，标注失败不能拖垮会话启动。空索引直接返回，不去读盘。
 */
export const annotateSkillsWithActions = async (
  skills: SkillEntry[],
): Promise<SkillEntry[]> => {
  if (skills.length === 0) return skills;
  try {
    const { listVisibleCustomActions } = await import("./advance-options");
    return attachActionsToSkills(skills, await listVisibleCustomActions());
  } catch (err) {
    console.warn("[task-prompts] skill 索引标注 action 失败（按未标注处理）：", err);
    return skills;
  }
};

/**
 * one-shot（飞书私聊）提示词里「当前可推进的自定义 action」一行；空清单 / 读不出来 → 空串（调用方整行不加）。
 * one-shot 每轮重建提示词，这里是当轮现读的，不会过期；任务会话的索引在会话创建时固化，走 {@link annotateSkillsWithActions}。
 */
export const renderCustomActionRosterLine = async (): Promise<string> => {
  try {
    const { listVisibleCustomActions } = await import("./advance-options");
    const defs = await listVisibleCustomActions();
    if (defs.length === 0) return "";
    return `- 当前可推进的自定义 action（用户点名要跑哪个，\`custom_action_id\` 直接填括号里的 id）：${formatCustomActionRosterItems(defs)}`;
  } catch (err) {
    console.warn("[task-prompts] 读自定义 action 清单失败（提示词里不列）：", err);
    return "";
  }
};

/** rules 压缩版：严格派生自同一份已过滤快照（绝不另调 listAppRules，防止禁用规则复活） */
const renderRulesCompressed = (snapshot: AppRulesSnapshot): string => {
  if (snapshot.entries.length === 0) return snapshot.fullText;
  return [
    "（自管规则全文已因 prompt 预算压缩为标题列表，需要哪条用 read 读对应 .mdc 全文）",
    "",
    ...snapshot.entries.map(
      (r) => `- ${r.name}：${r.bodyPreview || "（空预览）"}（\`${r.absPath}\`）`,
    ),
  ].join("\n");
};

/** contextDocs 压缩版：保留 id / 标题 / 类型 / 安全定位（path / url / image），防止裁剪后找不回原文 */
const renderContextDocsCompact = (task: Task): string => {
  const docs = task.contextDocs ?? [];
  if (docs.length === 0) return "";
  const items = docs.map((doc, i) => {
    const raw = doc.content.trim();
    if (doc.type === "text") {
      return `${i + 1}. **【${doc.title}】**（id=\`${doc.id}\`，text，${raw.length} 字；全文未内联，按任务资料向用户索取或查对应文档）`;
    }
    if (doc.type === "image") {
      return `${i + 1}. **【${doc.title}】**（id=\`${doc.id}\`，image）：\`${raw}\`（用 \`read\` 查看）`;
    }
    if (doc.type === "path") {
      return `${i + 1}. **【${doc.title}】**（id=\`${doc.id}\`，path）：\`${raw}\`（用 \`read\` 查看）`;
    }
    return `${i + 1}. **【${doc.title}】**（id=\`${doc.id}\`，${doc.type}）：${raw}`;
  });
  return [
    `## 用户提供的上下文文档（${docs.length} 份，正文已因预算压缩、保留索引与定位）`,
    "",
    ...items,
    "",
    "→ 截断或冲突处理见 skill `context-docs-handler`。",
  ].join("\n");
};

/** actionHistory 压缩版：只留 id/type/status/artifact 索引、用户指令略去（当前 action 不重复） */
const renderActionHistoryCompact = (task: Task, currentActionId?: string): string => {
  const past = currentActionId
    ? task.actions.filter((a) => a.id !== currentActionId)
    : task.actions;
  if (past.length === 0) return "（这是 task 的第一个 action、无历史）";
  const lines: string[] = [
    "以下是已完成 / 进行中的历史 action（已因预算压缩、只留索引，用户指令已略去）：",
  ];
  for (const a of past) {
    const artifactBit = a.artifactPath ? ` artifact=\`${a.artifactPath}\`` : "";
    lines.push(`  - \`${a.id}\` n=${a.n} type=${a.type} status=${a.status}${artifactBit}`);
  }
  lines.push("", artifactReadHint(task));
  return lines.join("\n");
};

/**
 * 历史 action 段的「怎么读 artifact」说明（完整版 / 压缩版共用）。
 * 只写一次 task 根的绝对路径：行内 `artifact=` 已是相对 task 根的路径，agent 自己拼即可——
 * 不再逐条列绝对路径表（那张表随 action 数线性增长、且与 artifact= 同义）。
 */
const artifactReadHint = (task: Task): string =>
  `需要参考时用 SDK 内置 \`read\` 工具读 artifact：绝对路径 = \`${taskDir(task.id)}\` + 上面 \`artifact=\` 的相对路径（agent cwd 是仓库、不能直接 cd 到 task 根、别用相对路径）。`;

/** 通用 2 行压缩（gitlab/lark/companyEnv）：空段/超短段返回 undefined 表示不压缩 */
const compressToTwoLines = (
  full: string,
  hint: string,
): string | undefined => {
  if (full.trim().length === 0) return undefined;
  const lines = full.split("\n");
  if (lines.length <= 3) return undefined;
  return [...lines.slice(0, 2), `（…已因 prompt 预算压缩为2行，${hint}）`].join("\n");
};

// ----------------- prompt 模板渲染 -----------------

// V0.5 沿用：缺失 / 空白都替换成「（未提供）」、防漏 business 字段
const fillTemplate = (
  template: string,
  vars: Record<string, string | undefined>,
): string =>
  template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const v = vars[key];
    return v && v.trim().length > 0 ? v.trim() : NULL_PLACEHOLDER;
  });

// V0.5.11 沿用：super-prompt 专用、空字符串保留字面（如不 fork 时占位段 = ""）
const renderSuperPromptTemplate = (
  template: string,
  vars: Record<string, string | undefined>,
): string =>
  template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const v = vars[key];
    if (v === undefined || v === null) return NULL_PLACEHOLDER;
    return v;
  });

// 仅替换模板显式声明的变量（custom skill 正文专用：未知 {{CUSTOM_FIELD}} 原样保留，不误改代码/模板示例）
export const fillKnownTemplateVars = (
  template: string,
  vars: Record<string, string | undefined>,
): string =>
  template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
    if (!(key in vars)) return match;
    const v = vars[key];
    return v && v.trim().length > 0 ? v.trim() : NULL_PLACEHOLDER;
  });

const loadFileRequired = async (rel: string): Promise<string> => {
  const fpath = path.join(PROMPTS_DIR, rel);
  try {
    return await fs.readFile(fpath, "utf-8");
  } catch (err) {
    throw new Error(
      `必需的 prompt 模板文件缺失或不可读：${rel}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
};

const loadSharedPrompt = async (task: Task): Promise<string> => {
  const tpl = await loadFileRequired(SHARED_PROMPT_FILE);
  const filled = fillTemplate(tpl, {
    // V0.10：隔离 task 的 repoPath 占位符 = worktree cwd（agent 实际干活的地方）
    repoPath: getTaskCwd(task),
    taskId: task.id,
  });
  // 本地文件展示写法（展示 / 交付给用户的本机文件，不止音视频）：单一源在 media-display-prompt.ts（chat 的 buildInitialPrompt 用同一段），
  // 纯 md 的 _shared.md 引不了 TS helper，所以在这里追加到 sharedRules 末尾。
  // 追加发生在预算计算之前（buildSuperPromptWithBudget 里 sharedRules 的 bytes 由本函数的返回值算），
  // 所以字节计入 L1、永不被裁。_shared.md §3 第 5 条的「不要写绝对路径」对展示 / 交付给用户的文件有一句例外指向它。
  // 内置浏览器一节同理（单一源在 browser/prompt.ts；chat 侧同一段）：无桌面壳时返回空串、不占 token
  const browserSection = browserPromptSection();
  const computerSection = getComputerUseEnabledSync() ? COMPUTER_USE_SAFETY_SECTION : "";
  return `${filled.replace(/\s+$/, "")}\n\n${mediaDisplayPromptSection()}${browserSection ? `\n\n${browserSection}` : ""}${computerSection ? `\n\n${computerSection}` : ""}\n`;
};

// ----------------- ship「再次提测」精简版选择 -----------------

// 用户指令里明确要求「重新走完整流程」之类的措辞 → 回落全量版。
// 宁可多命中（误回落只是多读几 KB）、也不能漏（误精简会少步骤）；
// 「重新提测 / 再次提测」本身是正常说法、不在其中。
const FULL_FLOW_REQUEST_RE =
  /完整(版|流程|提测|playbook)|全流程|全量(版|流程)|整(套|个)流程|重新(走|探测|跑一遍|来过|开始)|重走|重头|从头|按首次|full\s*(flow|process|playbook)|from\s+scratch/i;

/**
 * 是否「精简版可直接复用的既有提测 MR」——保守、以下全部满足才算：
 * - 不是本 action 内创建的：task.mrs 每仓每目标分支只留一条「当前最新」、首次提测中途续接（重启继续）时
 *   本轮刚建的 v1 也在里面——不排除就会让同一 action 前后两次 loadActionPrompt 选到不同 playbook。
 *   createdAt 是首次创建时间（upsert 保留）、`createdAt < action.startedAt` ⇔ 本 action 开始前就已存在；
 *   写成「不满足 < 就排除」、NaN / 缺字段也落到排除（= 回落全量版）
 * - 仍是 open：closed / merged 的旧 MR 不会被 submit_mr 复用（会新建）、不符合精简版「同一条 MR 再推一版」的前提
 * - 是提测 MR（mrKindOf = ship、不是联调 dev MR）、且目标分支就是该仓配置的测试分支
 *   （配了才比；没配无从比、按老口径兜底）。复用 task-display 的 helper、不另写一份判定
 */
const isReusableShipMr = (
  task: Pick<Task, "repoTestBranches" | "repoDevBranches">,
  action: Pick<ActionRecord, "startedAt">,
  mr: Task["mrs"][number],
): boolean => {
  if (!(mr.createdAt < action.startedAt)) return false;
  if (mr.status !== "open") return false;
  if (mrKindOf(mr, task.repoTestBranches, task.repoDevBranches) !== "ship") {
    return false;
  }
  const configured = task.repoTestBranches?.[mr.repoPath]?.trim();
  return (
    !configured || mrTargetBranchOf(mr, task.repoTestBranches) === configured
  );
};

/**
 * 本次 ship 是否用「再次提测」精简版 playbook（action-ship-update.md）。纯函数、可单测。
 *
 * 判定保守——拿不准一律回落全量版 action-ship.md（首次提测行为不变）：
 * 1. action.type 必须是 ship；
 * 2. 用户指令没要求「重新走完整流程」之类（FULL_FLOW_REQUEST_RE）；
 * 3. task 没填 REQ-ID（填了 = 团队 wk-harness 流程、源分支要按 WK 规则定、规则只在全量版里）；
 * 4. task.mrs 里至少有一条「可复用的既有提测 MR」（见 isReusableShipMr）。
 *    多仓只有部分仓有既有 MR 也算——精简版自己对「该仓没有既有 MR」有兜底（转全量版）。
 *
 * 选择只改 playbook 文件名：playbook 在 super prompt 预算里是 L0（永不裁）、
 * 换文件不引入新的裁剪路径；两处调用点（首包 / 续接载荷）走同一个 loadActionPrompt、判定一致。
 */
export const shouldUseShipUpdatePlaybook = (
  task: Pick<
    Task,
    "mrs" | "reqId" | "repoTestBranches" | "repoDevBranches"
  >,
  action: Pick<ActionRecord, "type" | "userInstruction" | "startedAt">,
): boolean => {
  if (action.type !== "ship") return false;
  if (FULL_FLOW_REQUEST_RE.test(action.userInstruction ?? "")) return false;
  if (resolveReqId(task)) return false;
  return (task.mrs ?? []).some((mr) => isReusableShipMr(task, action, mr));
};

// ----------------- playbook 条件块 -----------------

/**
 * playbook 里的条件块：`<!--@name-->` … `<!--@/name-->`（开 / 闭标记各占一行、放在代码围栏外、块之间不嵌套）。
 * name 在 active 里 → 只去掉两行标记、内容原样保留；不在 → 整块（含标记行）删掉。
 *
 * 用途：同一份 playbook 里「本次任务只会用到其中一部分」的块——dev 的「直推 / 提 PR」两套流程
 * （本次走哪套由 action.devPushMode 钉死）、ship / dev 的「WK 源分支」段（只对走 wk 主流程的 task 有意义）。
 * 没被选中的块不进 agent 上下文、省 token；原文件里这些标记只是 HTML 注释，
 * 所以直接读原文件的测试、以及 ship-update 读全量 ship 原文都不受影响。
 */
export const applyPlaybookConditionals = (
  tpl: string,
  active: ReadonlySet<string>,
): string =>
  tpl.replace(
    // \r?\n：Windows 检出（autocrlf）的 CRLF 文件也要认得出标记行
    /^<!--@(\w+)-->\r?\n([\s\S]*?)^<!--@\/\1-->(?:\r?\n)?/gm,
    (_m, name: string, body: string) => (active.has(name) ? body : ""),
  );

/**
 * dev action 这次走哪种推送方式：只有明确是 `"mr"` 才算提 PR，其它（缺省 / 老数据里的脏值）一律直推。
 * playbook 条件块（playbookConditionFlags）与 `[DEV_PUSH_MODE]` 指令（buildDevDirective）都从这一处取，
 * 两边各判各的会在脏值上悄悄分叉（playbook 带直推流程、指令却说提 PR）。
 */
export const resolveDevPushMode = (
  action: Pick<ActionRecord, "devPushMode">,
): "direct" | "mr" => (action.devPushMode === "mr" ? "mr" : "direct");

/**
 * 本次 action 的 playbook 条件块开关（纯函数、可单测）。
 *
 * - `direct` / `mr`：仅 dev action，取自 resolveDevPushMode（与 buildDevDirective 同一处、缺省直推）；
 * - `wk`：task 填了 REQ-ID，或主流程已锁定到 wk（resolveFlowLock、与 submit_mr 的 WK 源分支校验同一判定）。
 *   取 OR 是保守口径：宁可多带这一段、也不让走 WK 的任务读不到源分支规则。
 */
export const playbookConditionFlags = (
  task: Pick<Task, "actions" | "reqId"> &
    Partial<
      Pick<
        Task,
        | "feishuStoryUrl"
        | "feishuTesterUserKeys"
        | "repoPaths"
        | "isolateWorktree"
        | "nonGitRepoPaths"
      >
    >,
  action: Pick<ActionRecord, "type" | "devPushMode"> & Partial<Pick<ActionRecord, "id">>,
): Set<string> => {
  const flags = new Set<string>();
  const actions = task.actions ?? [];
  const hasFeishu = !!(task.feishuStoryUrl && task.feishuStoryUrl.trim().length > 0);
  if (action.type === "dev") {
    flags.add(resolveDevPushMode(action));
  }
  if (resolveReqId(task) || resolveFlowLock(actions) === "wk") {
    flags.add("wk");
  }
  if (hasFeishu) flags.add("hasFeishu");
  if ((task.repoPaths?.length ?? 0) > 1) flags.add("hasMultiRepo");
  if (action.type === "ship") {
    const testersPending = task.feishuTesterUserKeys === undefined;
    if (testersPending) {
      flags.add("testersPending");
      if (hasFeishu) flags.add("testersAutoProbe");
    }
  }
  if (action.type === "build" || action.type === "review") {
    if (actions.some((a) => a.type === "plan" && a.status !== "cancelled" && a.status !== "error")) {
      flags.add("hasPlan");
    }
    if (actions.some((a) => a.type === "build" && a.id !== action.id && a.status !== "cancelled" && a.status !== "error")) {
      flags.add("hasPrevBuild");
    }
  }
  if (action.type === "build") {
    if (actions.some((a) => a.type === "review" && a.status !== "cancelled" && a.status !== "error")) {
      flags.add("hasReview");
    }
    if (isWorktreeTask(task as Task)) flags.add("isWorktree");
    else flags.add("isDirectRun");
  }
  return flags;
};

// 加载某个 action 的 prompt、填模板变量
// V0.6 模板可用占位符：
//   {{taskId}} / {{taskTitle}} / {{repoPath}}（effective cwd）
//   {{actionArtifactsDir}}（绝对路径、给 agent write 用）
//   {{eventsLogPath}}（事件日志绝对路径）
//   {{shipFullPlaybookPath}}（ship 全量版 playbook 的绝对路径、精简版兜底时让 agent read）
// ⚠️ 加占位符记得同步 tests/protocol-signals.test.ts 的供值表对账
export const loadActionPrompt = async (
  action: ActionRecord,
  task: Task,
): Promise<string> => {
  const shipPushScriptPath = resolveShipPushScriptPath();
  const vars = {
    taskId: task.id,
    taskTitle: task.title,
    repoPath: getTaskCwd(task),
    actionArtifactsDir: getActionsDir(task.id),
    eventsLogPath: getEventsLogPath(task.id),
    shipFullPlaybookPath: path.join(PROMPTS_DIR, ACTION_PROMPT_FILE.ship),
    shipConflictPlaybookPath: resolveShipConflictPlaybookPath(),
    shipPushScriptCmd: shipPushScriptPath ? `"${shipPushScriptPath}"` : "",
  };
  const gitBoundary = buildActionGitBoundaryBlock(task, action);
  // 自定义 action：主 skill 正文当 playbook（ACTION.md 只是挂载壳）、不走 prompts/action-*.md
  if (action.type === "custom") {
    return loadCustomActionPlaybook(action, vars);
  }
  const file = shouldUseShipUpdatePlaybook(task, action)
    ? SHIP_UPDATE_PROMPT_FILE
    : ACTION_PROMPT_FILE[action.type];
  const flags = playbookConditionFlags(task, action);
  if (action.type === "ship") {
    if (shipPushScriptPath) flags.add("hasShipScript");
    else flags.add("noShipScript");
  }
  const tpl = applyPlaybookConditionals(
    await loadFileRequired(file),
    flags,
  );
  const rendered = fillTemplate(tpl, vars);
  return gitBoundary ? `${rendered.trimEnd()}\n\n${gitBoundary}` : rendered;
};

// 自定义 action 的 playbook 渲染：主 skill 的 SKILL.md 正文（填模板变量）+ 产出要求 + git 边界。
// 全量 skill 已在 super prompt 的可用 skills 段；主 skill 全文注入（内容就在那）。
const loadCustomActionPlaybook = async (
  action: ActionRecord,
  vars: Record<string, string | undefined>,
): Promise<string> => {
  const def = action.customActionId
    ? await getCustomAction(action.customActionId)
    : null;
  if (!def) {
    return `（自定义 action 定义未找到${
      action.customActionId ? `：${action.customActionId}` : "（缺 id）"
    }、可能已在 /actions 页删除。仍需产出 artifact——按用户指令尽力执行、并在 artifact 说明定义缺失。）`;
  }
  // 旧格式（playbook 写正文、无挂载 skill）已停用——推进列表已滤掉、这里只兜
  // 历史 action 记录重启等撞到的情况：跟「定义缺失」同款文案、引导重建
  if (def.legacyPlaybook) {
    return `（自定义 action「${def.label}」是旧格式、已停用——请在能力页把原内容建成 skill 后重新新建挂载。仍需产出 artifact——按用户指令尽力执行、并在 artifact 说明该 action 已停用。）`;
  }
  // 主 skill 正文 = 真正的 playbook；找不到就跟「定义缺失」同风格兜底、说清缺哪个 skill
  const skill = await readSkillBodyByName(def.skill);
  if (!skill) {
    return `（自定义 action「${def.label}」挂载的主 skill「${def.skill}」未找到、可能已删或未导入。仍需产出 artifact——按用户指令尽力执行、并在 artifact 说明 skill 缺失。）`;
  }
  // B5: 自定义技能正文仅替换平台显式声明的占位符，保留 {{CUSTOM_FIELD}} 等字面量
  const parts = [fillKnownTemplateVars(skill.body, vars)];
  // 正文是「贴」进来的、agent 不知道它出自哪个文件——而正文里的 templates/ references/
  // scripts/ 都是相对 skill 目录的。不给这行绝对路径、agent 读不到团队模板只能自己编
  //（2026-07-28 实测：wk 系 action 章节全自拟、团队文档门禁全红）。
  parts.push(
    "",
    `> 本 skill 目录：\`${skill.skillDir}\`——正文里 \`templates/\` \`references/\` \`scripts/\` 等相对路径都在这个目录下、用 \`read\` 读。` +
      (skill.kbRoot
        ? `\`knowledge-base/…\` 这类库内路径以知识库根 \`${skill.kbRoot}\` 为根。`
        : ""),
  );
  // 产出要求属壳参数（不进 skill）：有则注入用户文案，无则系统兜底结构——skill 可拆卸复用
  if (def.output?.trim()) {
    parts.push(
      "",
      "## 本 action 的产出要求",
      def.output.trim(),
      "（把以上产出写进 artifact、完成后 submit_work 交卷）",
    );
  } else {
    parts.push(
      "",
      "## 本 action 的产出要求",
      "产出要求未指定——把 背景/做了什么/结果/遗留 写进 artifact、完成后 submit_work 交卷",
    );
  }
  // v1.1.x（同事「版本回滚 action 切不了分支」实测踩过）：自定义 action 的 git 边界说明——
  // 内置 action 有严格 git 分工（build 不碰 git / ship 才推送）、自定义的以主 skill 正文为准；
  // 隔离工作区（git worktree）下「已被其它工作区检出的分支」不能直接 checkout（git 硬限制）、
  // 必须教 agent 用「新建分支」绕、否则报 already checked out 就卡死
  parts.push(
    [
      "",
      "## git 操作边界（自定义 action 通用）",
      "- 内置 action 对 git 有严格分工、但**本自定义 action 以上面的 playbook 为准**：playbook 明确要求的 git 操作（切分支 / 建分支 / revert / commit / push）可以执行。",
      "- 硬红线仍然生效、绝不允许执行：force push、`reset --hard`、`rebase`、`clean -f`。",
      "- 若当前在隔离工作区（git worktree）：**已被原仓库或其它任务检出的分支不能直接 `git checkout`**（git 会报 already checked out）——需要基于某分支 / tag / commit 工作时、用 `git checkout -b <新分支名> <起点>`（例：`git checkout -b revert/v1.2.3 origin/master`）新建分支再操作。",
      "- 动 git 前先 `git status` 确认工作区状态；有未提交改动且 playbook 没说怎么处理时、用 ask_user 问用户、不要自作主张丢弃。",
    ].join("\n"),
  );
  return parts.join("\n");
};

// ----------------- super-prompt 拼装 -----------------

/**
 * V0.6.27：只注入**当前 action** 的 playbook（原 V0.6 全量注入 6 种、已废）。
 *
 * 改单注入的原因：
 *   - V0.6.27 起每 action 默认新 agent（见 ACTION_FRESH_AGENT_DEFAULT 注释）、
 *     一个 Run 大概率只跑一种 action、其余 5 个 playbook 是纯指令稀释
 *   - 全量注入还有「串台」风险——plan agent 看得见 ship 的 git push 指令
 *   - 例外路径（用户勾「续用当前 agent」）收到 [NEXT_ACTION] 时、载荷里会附带
 *     新 action 的完整 playbook（见 buildNextActionDirective）、指令不会缺
 *
 * @param firstNextAction 首次启动时、把第一个 [NEXT_ACTION ...] 指令也拼到 prompt 末尾
 *                        让 agent 起 Run 第一动作就是执行用户选的 action
 */
export type BuildSuperPromptInput = {
  action: ActionRecord;
  userInstruction: string;
  /** v1.1.x：推进弹窗 `/` 引用的 skill 指引段（buildSkillDirective 产出、空串=没引用） */
  skillDirective?: string;
  attachedImagePaths?: string[];
  attachedFilePaths?: string[];
  branchCheckoutHint?: string;
};

/** B2：带预算裁剪的组装（L0/L1 永不整段删、L3→L2 顺序裁、超了 fail-open） */
export const buildSuperPromptWithBudget = async (
  task: Task,
  skills: SkillEntry[],
  firstNextAction: BuildSuperPromptInput,
  /**
   * 飞书 / 设置推导的「用户身份」行（调用方 await resolveUserIdentityForPrompt 后传入）。
   * 有则插入「任务基本信息」；空串整行不注入。
   * 已含 `- 发起人：…` 前缀；空串 = 未登录 / 查不到、整行不注入（不塞「（未提供）」）。
   * 故意不在本函数里打 meegle——保持纯拼装、网络失败不堵模板渲染。
   */
  userIdentityLine = "",
  /**
   * GitLab 访问段（调用方：settings 有 gitToken 时用 buildGitlabAccessDirective 产出；否则空串）。
   * 空串 = 整段不注入（renderSuperPromptTemplate 保留字面空）。
   */
  gitlabAccessSection = "",
  /**
   * lark-cli 身份缺失登录兜底（常驻；调用方用 buildLarkCliAuthMissingRule）。
   */
  larkCliAuthSection = "",
  /**
   * 公司环境常驻声明（有 servers/PG 实质配置时非空；调用方用 loadCompanyEnvBriefSection）。
   */
  companyEnvBriefSection = "",
  budget: number = PROMPT_BUDGET_BYTES,
  /**
   * 是否 Cursor 后端（调用方用 isCursorProvider(providerId)）。默认 true = 保持旧行为。
   * Cursor：带「Cursor 账号级 User Rules 忽略声明」+ 补「项目规则（必读）」（Cursor 链路不会自动加载任何 AGENTS.md，有几个列几个）；
   * pi / 自定义后端：不带账号级声明（它们没有账号级规则注入）；「项目规则」只补 resource-loader 够不着的——
   * 它只从 cwd 往上找，所以单仓（cwd = 仓库根）不补，多仓（各仓根都在公共父目录下面）照样要列（审代码 r28 P2-3）。
   */
  isCursorBackend = true,
  extraOpts?: {
    backendKind?: BackendContextKind;
    gitlabState?: GitlabAccessState;
  },
): Promise<SuperPromptBudgetInfo> => {
  const backendKind = resolveBackendContextKind(extraOpts?.backendKind, isCursorBackend);
  const template = await loadFileRequired(SUPER_PROMPT_FILE);
  const sharedRules = await loadSharedPrompt(task);
  // app 自管 rules（一次扫描，同时驱动全文注入与压缩索引，杜绝禁用规则复活）
  const rulesSnapshot = await readAppRulesSnapshot();
  const rulesSection = rulesSnapshot.fullText;

  // 只加载当前 action 的 playbook（后续 action 的指令随 [NEXT_ACTION] 载荷下发）
  const currentAction = firstNextAction.action;
  const currentType = currentAction.type;
  const currentActionPlaybook = [
    `### Action: ${currentType}`,
    "",
    await loadActionPrompt(currentAction, task),
  ].join("\n");

  // 当前已存在的 action history（排除当前 action 指令重复，只留过往或状态索引）
  const actionHistorySection = renderActionHistorySection(task, currentAction.id);

  // 第一个 [NEXT_ACTION ...] 指令（含用户指令、附件、branch checkout hint）
  const firstActionDirective = buildNextActionDirective(firstNextAction);

  const fullSkills = renderSkillsForPrompt(skills);
  const compressedSkills = renderSkillsCompressed(skills);
  const fullContextDocs = renderContextDocsSection(task);
  const compactContextDocs = renderContextDocsCompact(task);
  const compactActionHistory = renderActionHistoryCompact(task, currentAction.id);
  const repoSection = renderRepoSection(task);
  const repoBranchSection = renderRepoBranchSection(task);
  const cursorAccountRulesNote = backendKind === "cursor" ? CURSOR_ACCOUNT_RULES_NOTE : "";
  const projectRulesSection = await renderProjectRulesSection(task, backendKind === "cursor", backendKind);
  const docCount = task.contextDocs?.length ?? 0;
  // P1-4: 整段裁剪占位优先保留全部挂成 action 的技能名，再补其余技能名
  const orderedSkillNames = [
    ...skills.filter((s) => Boolean(s.action)).map((s) => s.name),
    ...skills.filter((s) => !s.action).map((s) => s.name),
  ];

  const tinyFixed = [
    task.id,
    task.title,
    renderReqIdLine(task),
    userIdentityLine,
    renderLightweightDailySection(task),
    getTaskCwd(task),
    getEventsLogPath(task.id),
    getActionsDir(task.id),
    getTaskWorkspaceDir(task.id),
    buildWindowsToolDisciplineDirective(),
  ].join("\n");

  // A1: 从结构化状态生成 GitLab 安全回退，绝不退回「host 见仓库 origin」
  const inferredGitlabState: GitlabAccessState =
    extraOpts?.gitlabState ?? inferGitlabAccessStateFromSection(gitlabAccessSection);
  const gitlabFallback = gitlabAccessSection.trim()
    ? buildGitlabSafetyFallback(inferredGitlabState, { dropped: true })
    : "";
  const companyFallback = companyEnvBriefSection.trim()
    ? buildCompanyEnvSafetyFallback({
        companyEnvSection: companyEnvBriefSection,
        sshExecPath: path.join(process.cwd(), "scripts", "ssh-exec.mjs"),
        pgExecPath: path.join(process.cwd(), "scripts", "pg-exec.mjs"),
      })
    : "";
  const gitlabCompressed = gitlabAccessSection.trim()
    ? buildGitlabSafetyFallback(inferredGitlabState)
    : undefined;
  const larkCompressed = compressToTwoLines(
    larkCliAuthSection,
    "需要完整版读 lark-shared skill",
  );
  const companyCompressed = companyEnvBriefSection.trim() ? companyFallback : undefined;
  const rulesCompressed = renderRulesCompressed(rulesSnapshot);

  const sections: PromptSection[] = [
    // L0：永不碰（只计字节）
    { name: "firstActionDirective", tier: 0, content: firstActionDirective, bytes: promptBytesOf(firstActionDirective) },
    { name: "currentActionPlaybook", tier: 0, content: currentActionPlaybook, bytes: promptBytesOf(currentActionPlaybook) },
    { name: "repoSection", tier: 0, content: repoSection, bytes: promptBytesOf(repoSection) },
    { name: "projectRulesSection", tier: 0, content: projectRulesSection, bytes: promptBytesOf(projectRulesSection) },
    { name: "cursorAccountRulesNote", tier: 0, content: cursorAccountRulesNote, bytes: promptBytesOf(cursorAccountRulesNote) },
    { name: "repoBranchSection", tier: 0, content: repoBranchSection, bytes: promptBytesOf(repoBranchSection) },
    { name: "taskMetaSmall", tier: 0, content: tinyFixed, bytes: promptBytesOf(tinyFixed) },
    { name: "templateStatic", tier: 0, content: "", bytes: promptBytesOf(template) },
    // L1：永不整段删（rules 允许压缩，shared 连压缩都不做）
    { name: "sharedRules", tier: 1, content: sharedRules, bytes: promptBytesOf(sharedRules) },
    {
      name: "rulesSection", tier: 1, content: rulesSection, bytes: promptBytesOf(rulesSection),
      ...(rulesCompressed !== rulesSection
        ? { compressedContent: rulesCompressed, compressedBytes: promptBytesOf(rulesCompressed) }
        : {}),
    },
    // L2：先压缩、还超才删
    {
      name: "skillsSection", tier: 2, content: fullSkills, bytes: promptBytesOf(fullSkills),
      compressedContent: compressedSkills, compressedBytes: promptBytesOf(compressedSkills),
      droppedPlaceholder: `（可用 skill 共 ${skills.length} 个，已因 prompt 预算整段裁剪：${orderedSkillNames.slice(0, 60).join("、")}${orderedSkillNames.length > 60 ? ` 等共 ${orderedSkillNames.length} 个` : ""}；命中场景时用 read 读对应 SKILL.md 拿完整指令）`,
    },
    {
      name: "gitlabAccessSection", tier: 2, content: gitlabAccessSection, bytes: promptBytesOf(gitlabAccessSection),
      ...(gitlabCompressed !== undefined && promptBytesOf(gitlabCompressed) < promptBytesOf(gitlabAccessSection)
        ? { compressedContent: gitlabCompressed, compressedBytes: promptBytesOf(gitlabCompressed) }
        : {}),
      droppedPlaceholder: gitlabFallback,
    },
    {
      name: "larkCliAuthSection", tier: 2, content: larkCliAuthSection, bytes: promptBytesOf(larkCliAuthSection),
      ...(larkCompressed !== undefined
        ? { compressedContent: larkCompressed, compressedBytes: promptBytesOf(larkCompressed) }
        : {}),
      droppedPlaceholder: "（飞书 CLI 登录兜底段已因 prompt 预算裁剪，需要时读 lark-shared skill）",
    },
    {
      name: "companyEnvBriefSection", tier: 2, content: companyEnvBriefSection, bytes: promptBytesOf(companyEnvBriefSection),
      ...(companyCompressed !== undefined && promptBytesOf(companyCompressed) < promptBytesOf(companyEnvBriefSection)
        ? { compressedContent: companyCompressed, compressedBytes: promptBytesOf(companyCompressed) }
        : {}),
      droppedPlaceholder: companyFallback,
    },
    // L3：先砍
    {
      name: "contextDocsSection", tier: 3, content: fullContextDocs, bytes: promptBytesOf(fullContextDocs),
      compressedContent: compactContextDocs, compressedBytes: promptBytesOf(compactContextDocs),
      droppedPlaceholder: docCount > 0 ? compactContextDocs : "",
    },
    {
      name: "actionHistorySection", tier: 3, content: actionHistorySection, bytes: promptBytesOf(actionHistorySection),
      compressedContent: compactActionHistory, compressedBytes: promptBytesOf(compactActionHistory),
      droppedPlaceholder: `（历史 action 共 ${Math.max(0, task.actions.length - 1)} 个，已因 prompt 预算整段裁剪；需要时用 read 读 ${getActionsDir(task.id)} 下的 <n>-<type>.md）`,
    },
  ];

  const decided = applyPromptBudget(sections, budget);
  if (decided.overBudget) {
    console.error(
      `[prompt-budget] task=${task.id} overBudget total=${decided.totalBytes} budget=${budget} ` +
        `dropped=${decided.dropped.map((d) => `${d.name}(-${d.savedBytes}B)`).join(",") || "none"}`,
    );
  }
  const c = decided.contents;
  const prompt = renderSuperPromptTemplate(template, {
    taskId: task.id,
    taskTitle: task.title,
    // 需求编号行：用户没填就整行不注入（不猜、不占位、见 renderReqIdLine）
    reqIdLine: renderReqIdLine(task),
    // 空串保留字面（renderSuperPromptTemplate 不把 "" 换成「（未提供）」）
    userIdentityLine,
    repoSection: c["repoSection"],
    projectRulesSection: c["projectRulesSection"],
    cursorAccountRulesNote: c["cursorAccountRulesNote"],
    // 日常轻量态声明（无飞书链接）：全 action 共用一段、正式任务空串
    lightweightDailySection: renderLightweightDailySection(task),
    repoBranchSection: c["repoBranchSection"],
    repoPath: getTaskCwd(task),
    contextDocsSection: c["contextDocsSection"],
    gitlabAccessSection: c["gitlabAccessSection"],
    larkCliAuthSection: c["larkCliAuthSection"],
    companyEnvBriefSection: c["companyEnvBriefSection"],
    rulesSection: c["rulesSection"],
    skillsSection: c["skillsSection"],
    eventsLogPath: getEventsLogPath(task.id),
    actionArtifactsDir: getActionsDir(task.id),
    taskWorkspaceDir: getTaskWorkspaceDir(task.id),
    sharedRules: c["sharedRules"],
    actionHistorySection: c["actionHistorySection"],
    firstActionDirective: c["firstActionDirective"],
    currentActionPlaybook: c["currentActionPlaybook"],
    // 仅 win32 非空；mac 注入空串、占位保留字面（同 gitlabAccessSection）
    windowsToolDiscipline: buildWindowsToolDisciplineDirective(),
  });
  return {
    prompt,
    dropped: decided.dropped,
    compressed: decided.compressed,
    perSectionBytes: decided.perSectionBytes,
    totalBytes: decided.totalBytes,
    overBudget: decided.overBudget,
    budget,
  };
};

// 起 Run 时把已有 action history 一并 inject、agent 知道之前做过啥
// 首次启动 task（actions 只有刚 append 的那一条）时返回「无历史」段
const renderActionHistorySection = (task: Task, currentActionId?: string): string => {
  const past = currentActionId
    ? task.actions.filter((a) => a.id !== currentActionId)
    : task.actions;
  if (past.length === 0) {
    return "（这是 task 的第一个 action、无历史）";
  }
  const lines: string[] = ["以下是已完成 / 进行中的历史 action（按时间正序）："];
  for (const a of past) {
    const artifactBit = a.artifactPath ? ` artifact=\`${a.artifactPath}\`` : "";
    lines.push(`  - \`${a.id}\` n=${a.n} type=${a.type} status=${a.status}${artifactBit}`);
    if (a.userInstruction && a.userInstruction.trim().length > 0) {
      lines.push(`    用户指令：${a.userInstruction.slice(0, 200)}`);
    }
  }
  lines.push("", artifactReadHint(task));
  return lines.join("\n");
};

/**
 * 「任务基本信息」里的 REQ-ID 行——**只有用户填了才注入**、没填整行不出现。
 *
 * 不给默认值也不写「（未提供）」：团队 wk-harness 规范要求「没有 REQ-ID 必须先要求
 * 用户补充、不要猜测」，agent 拿到 wk skill 后自己会照做；我们塞个占位反而是替它猜。
 */
const renderReqIdLine = (task: Task): string => {
  const reqId = resolveReqId(task);
  if (!reqId) return "";
  return `- REQ-ID：\`${reqId}\`（团队 wk-harness 规范流程的需求编号；执行 wk:* 以及承接 WK 分支的联调/提测时使用，用户在需求描述中另行指定了 REQ-ID 则以用户的为准；普通流程忽略本行）`;
};

// 渲染「任务基本信息」的仓库段：非隔离 = 原样列原仓库路径；隔离 task 额外拼一段
// worktree 语境说明（分支已由系统检出、禁自己 checkout、依赖要自装）
export const renderRepoSection = (task: Task): string => {
  const workPaths = getTaskWorkRepoPaths(task);
  const base = formatRepoSectionForPrompt(workPaths, {
    // 混合场景必须用新 cwd 语义、否则 workPaths 聚合会漂到 $HOME
    agentCwd: getTaskCwd(task),
    nonGitRepoPaths: task.nonGitRepoPaths,
    originalRepoPaths: task.repoPaths,
  });
  if (!isWorktreeTask(task)) return base;

  // 混合隔离：至少一个 git 仓真的映射到了 worktree 才拼隔离说明；
  // 全是非 git（脚本目录）时隔离说明会误导
  if (!taskHasGitRepo(task)) return base;

  // 逐仓列：git 仓写已检出分支；非 git 仓标明原地使用（读快照、不 existsSync）
  const branchLines = task.repoPaths.map((p, i) => {
    const tail = repoTail(p);
    if (isTaskNonGitRepo(task, p)) {
      return `  - \`${tail}\`：非 git 目录、原地使用（\`${workPaths[i]}\`）`;
    }
    const branch = task.gitBranches?.find((b) => b.repoPath === p)?.name;
    return `  - \`${tail}\`：分支 \`${branch ?? "（未记录）"}\`（原仓库 \`${p}\`）`;
  });
  return [
    base,
    "",
    "**⚠️ 任务隔离工作区（git worktree）**：以上路径是系统为本 task 专门检出的 worktree、不是原仓库目录：",
    ...branchLines,
    "  - 任务分支已由系统检出好——**禁止自己 checkout / 切换分支**、也不要 cd 到原仓库目录去改代码",
    "  - git 命令（diff / add / commit / push / fetch）在 worktree 里照常用、跟原仓库共享同一 git 数据库",
    "  - 依赖：系统后台克隆原仓库的依赖目录；克隆失败 / 其它生态（如 Python venv）才自行装；有末尾「依赖准备状态」提示则以它为准",
  ].join("\n");
};

/**
 * Cursor 账号级 User Rules 的忽略声明（task / chat 共用，单一源）。
 * Cursor 服务端会按 API key 归属账号把「账号级 User Rules」注入 SDK agent 上下文（实测 settingSources:[] 关不掉）——
 * 那些规则是给 Cursor IDE 用的（如「必须调用 cursor-feedback」），在本产品里会误导 agent 去找不存在的工具，所以显式声明忽略。
 * 只有 Cursor 后端才有这个注入；pi / 自定义后端不走 Cursor 账号，这句对它们是纯噪音，调用方按 isCursorBackend 决定注不注入。
 */
export const CURSOR_ACCOUNT_RULES_NOTE =
  "> ⚠️ 如果上下文里还出现了**Cursor 账号级 User Rules**（典型如「必须调用 cursor-feedback」「多调度 subagents」）——那是宿主 Cursor 账号的 IDE 配置、随 API key 被平台注入、**不适用于 Flowship**、一律忽略（这里没有 cursor-feedback 这类工具）。本产品你要遵守的用户规则**只有「用户规则（必遵守）」那一节**。";

/**
 * 一个仓库里「项目规则文件」的候选名，顺序与 pi `loadContextFileFromDir` 里的 AGENTS 家族一致
 * （pi 每个目录只取第一个存在的：AGENTS.override.md → AGENTS.md → AGENTS.MD → CLAUDE.md → CLAUDE.MD）。
 * 口径对齐的原因：同一目录里有 override 时 pi 加载的是它、不是 AGENTS.md——只认 AGENTS.md 的话，会「自以为 pi 已经带了 AGENTS.md」（单仓）
 * 或「列了被 override 顶掉的 AGENTS.md、漏了真正生效的那份」（多仓 / Cursor）（第 38 轮评审 P3-8）。
 * **只取 AGENTS 家族、不含 CLAUDE.md / CLAUDE.MD**：它们不在 Flowship 的「项目规则」机制里——单仓 + pi 时 pi 会自己带上（cwd 就是仓库根），
 * 其余情况（Cursor、多仓）没人补。这是有意不扩的范围（要不要认 CLAUDE.md 是产品决定：会让一批只有 CLAUDE.md 的仓库突然多一段「必读」）。
 */
export const PROJECT_RULES_FILE_CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"] as const;

/** 仓库目录里生效的项目规则文件（绝对路径）；一个都没有 / 读不到 = null（fail-open，不为此挡住起 Run）。与 pi 一样跳过「名字对但不是文件」的候选 */
export const findProjectRulesFile = (dir: string): string | null => {
  for (const name of PROJECT_RULES_FILE_CANDIDATES) {
    const file = path.join(dir, name);
    try {
      if (statSync(file).isFile()) return file;
    } catch {
      // 没有 / 读不到：试下一个
    }
  }
  return null;
};

/**
 * 这个项目规则文件（`findProjectRulesFile` 挑出来的那份）会不会被 pi 的 resource-loader 自动带进上下文。
 * pi 的 `loadProjectContextFiles` 只从 **cwd 本身一路往上**找（node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js），
 * cwd 的**子目录**里的不会找：单仓 = cwd 就是仓库根 → 会带上；多仓 = cwd 是各仓的公共父目录（隔离任务是 worktrees/<taskId> 容器），
 * 各仓根的项目规则文件都在它下面 → 一个都带不上。此前整个「项目规则」按后端一刀切（pi 一律不补），多仓 pi 任务就全程看不到各仓约定（审代码 r28 P2-3）。
 * 只按目录关系判：挑文件的候选顺序与 pi 一致（见 PROJECT_RULES_FILE_CANDIDATES），所以「目录在 cwd 及其祖先」⇔「pi 带的就是我们挑的这份」。
 */
export const isAutoLoadedByPi = (agentsFile: string, cwd: string): boolean => {
  // 文件所在目录 = cwd 或 cwd 的祖先 ⇔ 从该目录走到 cwd 的相对路径不往上跳
  const rel = path.relative(path.dirname(agentsFile), cwd);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/**
 * 哪些（已确认存在的）AGENTS.md 要在 prompt 里补「必读」（task / chat 共用）：
 * - Cursor：`settingSources: []`（不加载 .cursor/ 与项目配置），一个都不会自动进上下文 → 全补；
 * - pi / 自定义后端：只补它的 resource-loader 够不着的（见 isAutoLoadedByPi），够得着的再补就重复了。
 */
export const selectProjectRulesFiles = (
  existingAgentsFiles: string[],
  cwd: string,
  isCursorBackend: boolean,
  backendKind?: BackendContextKind,
): string[] => {
  const kind = resolveBackendContextKind(backendKind, isCursorBackend);
  // 只有 pi 的 resource-loader 会从 cwd 及其祖先目录自动加载 AGENTS.md；Cursor 与 Antigravity 都要显式列出
  return kind === "pi" ? existingAgentsFiles.filter((f) => !isAutoLoadedByPi(f, cwd)) : existingAgentsFiles;
};

/**
 * 「项目规则（必读）」段的文案（task / chat 同一份；一个文件都没有 = 空串、整段不注入，同 gitlabAccessSection 的约定）。
 * 触发时机两头都写：chat 常常只是答疑、不改代码，只写「动手改前」会让它回答仓库问题时跳过约定（此前 chat 自己的文案是「回复涉及该仓库前必读」，
 * r28 并成单一源时被改成了「动手改前」，第 38 轮评审 P3-8）；task 里同样会被问到仓库相关的问题。
 */
export const formatProjectRulesSection = (files: string[]): string => {
  if (files.length === 0) return "";
  return [
    "## 项目规则（必读）",
    "",
    "仓库里的 `AGENTS.md`（或同目录的 `AGENTS.override.md`）是项目级约定、不会自动进入你的上下文。回答涉及某个仓库的问题、或动手改它的代码 / 文档前，必须先用 read 工具读一次它并遵守其约定：",
    "",
    ...files.map((f) => `- \`${f}\``),
  ].join("\n");
};

/**
 * task 的「项目规则（必读）」段。
 * 只列实际存在 AGENTS.md 的工作路径（getTaskWorkRepoPaths：隔离任务是 worktree 路径 = agent 实际干活的目录）；
 * 哪些要补按后端区分（selectProjectRulesFiles），cwd 用 getTaskCwd——和 Agent.create 起的 cwd 同一个口径。
 * chat 侧用同样的 selectProjectRulesFiles / formatProjectRulesSection（chat-runner 的 buildInitialPrompt）。
 * 默认 isCursorBackend = true：保持旧行为（旧调用方没传 = 按 Cursor 列全部）。
 */
export const renderProjectRulesSection = async (
  task: Task,
  isCursorBackend = true,
  backendKind?: BackendContextKind,
): Promise<string> => {
  const found: string[] = [];
  for (const repoPath of getTaskWorkRepoPaths(task)) {
    const file = findProjectRulesFile(repoPath); // 没有 / 读不到 = null：不列（fail-open，不为此挡住起 Run）
    if (file) found.push(file);
  }
  return formatProjectRulesSection(
    selectProjectRulesFiles(found, getTaskCwd(task), isCursorBackend, backendKind),
  );
};

/**
 * 只读仓约定一行（task / chat 共用文案）。
 * 有只读仓才返非空；拼在仓库分支段尾或 chat cwd 段后。
 */
export const renderReadonlyRepoDirective = (task: Task): string => {
  if ((task.readonlyRepoPaths ?? []).length === 0) return "";
  if (isTestingRequirementTask(task)) {
    return "只读仓：不改内容 / 不建分支 / 不 commit / 不 push / 不提 MR；仅使用本任务明确配置的被测业务分支做验证。";
  }
  return "只读仓：不改内容 / 不建分支 / 不 commit / 不 push / 不提 MR；允许 `git pull` 与切到该仓测试分支拉最新做验证。";
};

/**
 * 脚本仓约定一行（task / chat 共用文案、与只读约定独立注入——两层解耦）。
 * 纯性质说明：告诉 agent 这类仓是干嘛的 + 写入前先看仓内约定；不含权限语义（权限看只读标注）。
 */
export const renderScriptRepoDirective = (task: Task): string => {
  if ((task.scriptRepoPaths ?? []).length === 0) return "";
  return "脚本仓：专门存放脚本类产出（测试脚本 / 工具脚本等）的仓库。往里新建文件前先看该仓的 README / AGENTS.md 是否有目录组织约定——有就照约定放、没有就按任务语义自行合理组织（如按任务 / 模块建子目录）、不要把文件散在仓库根目录。";
};

// V0.6.7：渲染「仓库分支配置」段注入 super prompt——ship 读测试分支、各 action 兜底参考
// 每仓列：线上分支（feature 拉取基线）/ 测试分支（ship 提测 MR 目标）/ dev 分支
// 非 git 目录：无分支概念、只标「直接在该目录使用」；只读仓行尾标 🔒 只读、脚本仓标 📜 脚本仓
export const renderRepoBranchSection = (task: Task): string => {
  const repoPaths = task.repoPaths ?? [];
  if (repoPaths.length === 0) return "（无绑定仓库）";
  // V0.10：隔离 task 括号里展示 worktree 路径（agent 实际干活的目录、别引它 cd 回原仓库）
  // 判断 git / 只读 / 脚本仓读快照（不 existsSync）
  const workPaths = getTaskWorkRepoPaths(task);
  const lines: string[] = [
    isTestingRequirementTask(task)
      ? "测试任务的仓库分支配置（被测业务分支由用户指定、不会自动创建）："
      : "每个仓的分支配置（建 task 时从设置页快照固化、ship 提测目标分支以此为准）：",
    "",
  ];
  let hasReadonly = false;
  let hasScript = false;
  for (let i = 0; i < repoPaths.length; i++) {
    const p = repoPaths[i];
    const tail = repoTail(p);
    const readonly = isTaskReadonlyRepo(task, p);
    if (readonly) hasReadonly = true;
    const script = isTaskScriptRepo(task, p);
    if (script) hasScript = true;
    const flagTag = `${readonly ? " 🔒 只读" : ""}${script ? " 📜 脚本仓" : ""}`;
    if (isTaskNonGitRepo(task, p)) {
      lines.push(
        `- \`${tail}\`（${workPaths[i]}）：非 git 目录、无分支概念、直接在该目录使用${flagTag}`,
      );
      continue;
    }
    const online = task.repoBaseBranches?.[p]?.trim();
    const test = task.repoTestBranches?.[p]?.trim();
    const dev = task.repoDevBranches?.[p]?.trim();
    if (isTestingRequirementTask(task)) {
      const business = task.repoFeatureBranches?.[p]?.trim();
      const recorded = task.gitBranches?.find((b) => b.repoPath === p);
      lines.push(
        `- \`${tail}\`（${workPaths[i]}）：被测业务分支=${business || "（未就绪）"}` +
          (recorded?.headCommit
            ? `、当前记录提交=${recorded.headCommit.slice(0, 12)}`
            : "") +
          flagTag,
      );
    } else {
      lines.push(
        `- \`${tail}\`（${workPaths[i]}）：线上分支=${online || "（未配、自动探测）"}、` +
          `测试分支=${test || "test（默认）"}、dev 分支=${dev || "（未配）"}${flagTag}`,
      );
    }
  }
  if (isTestingRequirementTask(task)) {
    const missing = testingTaskMissingBranchRepoPaths(task);
    lines.push("");
    lines.push(
      "测试任务规则：禁止创建 feature 分支、禁止自行切到 test / dev 分支替代被测业务分支。",
    );
    if (missing.length > 0) {
      const names = missing.map((p) => `\`${repoTail(p)}\``);
      lines.push(
        `以下仓库的被测业务分支尚未就绪：${names.join("、")}。可以读取需求、现有目录结构和历史代码来设计测试用例 / 测试方案；但当前 checkout **不代表本需求实现**，不得据此执行需求验收、宣称测试通过或提交针对本需求实现的代码修改。需要验证实现时，先请用户在任务编辑中补充分支。`,
      );
    } else {
      lines.push(
        "系统已在 Action 启动前检出上面指定的被测业务分支；围绕这些分支进行测试，不要自行切换到其它分支。",
      );
    }
  }
  // 只读 / 脚本仓约定各自独立一行（解耦：只读讲权限、脚本仓讲性质；组合场景 agent 自行推导）
  if (hasReadonly || hasScript) lines.push("");
  if (hasReadonly) lines.push(renderReadonlyRepoDirective(task));
  if (hasScript) lines.push(renderScriptRepoDirective(task));
  return lines.join("\n");
};

// ----------------- task 字段热更（快照 + diff） -----------------

// V0.6.6 热更：agent 长生期间用户可能在详情页编辑 title / feishuStoryUrl、
// 用 agent 启动时的快照 diff 出「变了哪几项」、reused 推进时注入告知。
// 注：model 是 SDK Run 启动时绑定的硬约束、改了只能换新 agent、不在热更之列。
import { signedContextDocs } from "@/lib/context-docs-signature";

export interface TaskFieldsSnapshot {
  title: string;
  feishuStoryUrl?: string;
  reqId?: string;
  repoFlagsKey?: string;
  /** A4：启动/上次成功投递时的上下文文档快照（排除 owner note） */
  contextDocs?: Array<{ id: string; title: string; type: string; content: string }>;
}

const repoFlagsKeyOf = (task: Task): string =>
  JSON.stringify([
    [...(task.readonlyRepoPaths ?? [])].sort(),
    [...(task.scriptRepoPaths ?? [])].sort(),
    [...(task.nonGitRepoPaths ?? [])].sort(),
  ]);

export const captureTaskFieldsSnapshot = (task: Task): TaskFieldsSnapshot => ({
  title: task.title,
  feishuStoryUrl: task.feishuStoryUrl,
  reqId: task.reqId ?? "",
  repoFlagsKey: repoFlagsKeyOf(task),
  contextDocs: signedContextDocs(task.contextDocs).map((d) => ({
    id: d.id,
    title: d.title,
    type: d.type,
    content: d.content,
  })),
});

// diff 当前 task vs 启动快照、只把变了的字段拼成一段 [TASK_UPDATED]；无变化返 undefined（不注入）
export const buildTaskUpdateHint = (
  task: Task,
  snapshot: TaskFieldsSnapshot,
): string | undefined => {
  const lines: string[] = [];
  if (task.title !== snapshot.title) {
    lines.push(`- 任务标题已更新为「${task.title}」`);
  }
  const oldUrl = snapshot.feishuStoryUrl ?? "";
  const newUrl = task.feishuStoryUrl ?? "";
  if (oldUrl !== newUrl) {
    lines.push(newUrl ? `- 飞书链接已更新为 ${newUrl}` : "- 飞书链接已清空");
  }
  if (snapshot.reqId !== undefined && (task.reqId ?? "") !== snapshot.reqId) {
    lines.push(
      task.reqId?.trim()
        ? `- REQ-ID 已更新为 \`${task.reqId.trim()}\``
        : "- REQ-ID 已清空",
    );
  }
  if (snapshot.repoFlagsKey !== undefined && repoFlagsKeyOf(task) !== snapshot.repoFlagsKey) {
    lines.push("- 仓库角色属性（只读 / 脚本仓 / 非 git 目录）已更新，请以最新配置为准");
  }
  if (snapshot.contextDocs !== undefined) {
    const prevById = new Map(snapshot.contextDocs.map((d) => [d.id, d]));
    const nextDocs = signedContextDocs(task.contextDocs);
    const nextIds = new Set(nextDocs.map((d) => d.id));
    for (const d of nextDocs) {
      const old = prevById.get(d.id);
      if (!old) {
        const loc = d.type === "text" ? `（text，${d.content.trim().length} 字）` : `（${d.type}：${d.content.trim()}）`;
        lines.push(`- 新增上下文文档【${d.title}】${loc}`);
      } else if (old.title !== d.title || old.type !== d.type || old.content !== d.content) {
        const loc = d.type === "text" ? `（text，${d.content.trim().length} 字）` : `（${d.type}：${d.content.trim()}）`;
        lines.push(`- 更新上下文文档【${d.title}】${loc}（请以最新版本为准）`);
      }
    }
    for (const old of snapshot.contextDocs) {
      if (!nextIds.has(old.id)) {
        lines.push(`- 移除上下文文档【${old.title}】（请勿再将其作为依据）`);
      }
    }
  }
  if (lines.length === 0) return undefined;
  return [
    "[TASK_UPDATED] 用户在详情页编辑了任务字段、以下为最新值：",
    ...lines,
  ].join("\n");
};

// ----------------- directive 构造（dev 推送） -----------------

// V0.x：联调（dev action）推送方式指令——根据 action.devPushMode 钉「直推 / 提 PR」；playbook（action-dev.md）里
//   也只带这一套流程（applyPlaybookConditionals 按同一个 devPushMode 取舍）。
//   仅 dev action 有值（其它 action 返 undefined）。复用 buildNextActionDirective 通道注入（它已持 action、
//   不必再走 buildSuperPromptWithBudget / internalStartAgent 那一长串传参）。
const buildDevDirective = (action: ActionRecord): string | undefined => {
  if (action.type !== "dev") return undefined;
  if (resolveDevPushMode(action) === "mr") {
    return [
      "[DEV_PUSH_MODE] 本次联调走「提 PR」：",
      "- push feature 到 origin、调 submit_mr（target = 该仓 dev 分支、见上方「仓库分支配置」段）建 feature→dev 的 MR；有冲突按 playbook「冲突处理」里提 PR 的那条走（先 `ask_user`：AI 智能解还是用户自己解；AI 解走 `__conflict` 一次性分支）。",
      "- 不要走直推（不在本地 merge dev、不 push dev 分支）。",
    ].join("\n");
  }
  return [
    "[DEV_PUSH_MODE] 本次联调走「直推」：",
    // 不能再写「切本地 dev」：任务工作区与主仓共享分支 refs，checkout -B dev 会把用户主仓同名本地 dev 一并重置（review #10）
    "- 基于 origin/dev 切 detached HEAD（git checkout --detach origin/<dev>、不创建 / 不重置任何本地 dev 分支）、把 feature merge 进来、git push origin HEAD:refs/heads/<dev> 直推（feature 分支全程不动）；有冲突按 playbook「冲突处理」里直推的那条走（先 `ask_user`：AI 智能解还是用户自己解；AI 解在 detached HEAD 上解）。",
    "- 不要走提 PR（不调 submit_mr）。",
  ].join("\n");
};

// 构造一个 [NEXT_ACTION ...] 头部 + 任务字段热更 + 用户指令 + 附件段 + branch checkout hint
// V0.6.27：续接路径（用户勾「续用当前 agent」）可传 actionPlaybook——super prompt 只注入了启动时
// 那个 action 的 playbook、续接的新 action 指令必须随载荷下发（同类型也附、利用新近性强化遵循）
/**
 * action 轮不保持连接。
 *
 * 设置页的「答完保持连接」只管**对话轮**（用户在输入条 / 飞书上跟它说话）。action 轮（advance 起的 plan/build/…）
 * 必须做到交完卷就结束——挂住 `wait(until_message=true)` 会让这一轮永不收尾、后续推进 / 审阅全部卡住。
 * 钉在 action 指令里，是因为模型上下文里可能还留着上一轮对话的「答完挂着」要求。
 */
export const ACTION_TURN_NO_KEEPALIVE_LINE =
  "- 本轮是 **action 执行轮**：做完就按流程交卷、结束本轮，**不要**调 `wait(until_message=true)`——保持连接只用于对话轮。";

/**
 * 构造 `[NEXT_ACTION]` 的正文部分（不含外层 `[NEXT_ACTION ...]` 头与附件段）。
 * 复用推进路径用它配合 `buildAgentMessage({ kind: "next_action", ... })` 作为唯一信封，彻底消除双头/双附件（B1）。
 */
export const buildNextActionBody = (input: {
  action: ActionRecord;
  userInstruction: string;
  skillDirective?: string;
  branchCheckoutHint?: string;
  taskUpdateHint?: string;
  actionPlaybook?: string;
}): string => {
  const {
    action,
    userInstruction,
    skillDirective,
    branchCheckoutHint,
    taskUpdateHint,
    actionPlaybook,
  } = input;
  const lines: string[] = [];
  if (taskUpdateHint && taskUpdateHint.trim().length > 0) {
    lines.push(taskUpdateHint.trim(), "");
  }
  if (skillDirective && skillDirective.trim().length > 0) {
    lines.push(skillDirective.trim(), "");
  }
  if (userInstruction.trim().length > 0) {
    lines.push(userInstruction.trim(), "");
  } else {
    lines.push("（用户没填具体指令、按本 action 标准流程执行）", "");
  }
  const devDirective = buildDevDirective(action);
  if (devDirective) {
    lines.push(devDirective, "");
  }
  if (branchCheckoutHint && branchCheckoutHint.trim().length > 0) {
    lines.push("---", "", branchCheckoutHint.trim(), "");
  }
  if (actionPlaybook && actionPlaybook.trim().length > 0) {
    lines.push(
      "---",
      "",
      `## 本 action（${action.type}）的执行指令（以这份为准、覆盖你 context 里其它 action 的指令段）`,
      "",
      actionPlaybook.trim(),
      "",
    );
  }
  if (!userInstruction.includes(ACTION_TURN_NO_KEEPALIVE_LINE)) {
    lines.push(ACTION_TURN_NO_KEEPALIVE_LINE, "");
  }
  return lines.join("\n");
};

export const buildNextActionDirective = (input: {
  action: ActionRecord;
  userInstruction: string;
  /**
   * v1.1.x：推进弹窗 `/` 引用的 skill 指引段（buildSkillDirective 产出）。
   * 放在用户指令**前**——跟 chat / question 通道同位置（先读 skill 再看指令）。
   */
  skillDirective?: string;
  attachedImagePaths?: string[];
  attachedFilePaths?: string[];
  branchCheckoutHint?: string;
  taskUpdateHint?: string;
  actionPlaybook?: string;
}): string => {
  const {
    action,
    userInstruction,
    skillDirective,
    attachedImagePaths,
    attachedFilePaths,
    branchCheckoutHint,
    taskUpdateHint,
    actionPlaybook,
  } = input;
  const head = buildNextActionHead({
    actionId: action.id,
    actionType: action.type,
    n: action.n,
    artifactPath: action.artifactPath ?? undefined,
  });
  const lines: string[] = [head, ""];
  if (taskUpdateHint && taskUpdateHint.trim().length > 0) {
    lines.push(taskUpdateHint.trim(), "");
  }
  if (skillDirective && skillDirective.trim().length > 0) {
    lines.push(skillDirective.trim(), "");
  }
  if (userInstruction.trim().length > 0) {
    lines.push(userInstruction.trim(), "");
  } else {
    lines.push("（用户没填具体指令、按本 action 标准流程执行）", "");
  }
  const devDirective = buildDevDirective(action);
  if (devDirective) {
    lines.push(devDirective, "");
  }
  if (attachedImagePaths && attachedImagePaths.length > 0) {
    lines.push(
      "[ATTACHED_IMAGES] 用户附了以下图片、请用 `read` 工具逐一读取：",
      ...attachedImagePaths.map((p, i) => `  ${i + 1}. ${p}`),
      "",
    );
  }
  if (attachedFilePaths && attachedFilePaths.length > 0) {
    lines.push(
      "[ATTACHED_PATHS] 用户附了以下文件 / 目录、按需用 `read` / `grep` / `glob` 读取：",
      ...attachedFilePaths.map((p, i) => `  ${i + 1}. ${p}`),
      "",
    );
  }
  if (branchCheckoutHint && branchCheckoutHint.trim().length > 0) {
    lines.push("---", "", branchCheckoutHint.trim(), "");
  }
  if (actionPlaybook && actionPlaybook.trim().length > 0) {
    lines.push(
      "---",
      "",
      `## 本 action（${action.type}）的执行指令（以这份为准、覆盖你 context 里其它 action 的指令段）`,
      "",
      actionPlaybook.trim(),
      "",
    );
  }
  if (!userInstruction.includes(ACTION_TURN_NO_KEEPALIVE_LINE)) {
    lines.push(ACTION_TURN_NO_KEEPALIVE_LINE, "");
  }
  return lines.join("\n");
};

export type ResumeActionWakeReason = "review" | "interrupted" | "rotate";

/**
 * 「输入条唤醒当前 action」指令（V0.11.9）。
 * A3：严格区分 `review`（待审阅产出追问/修改，绝不伪装成中断重跑，复用〈产出审阅中〉+ 对外副作用提示）
 * 与 `interrupted` / `rotate`（半路断开续做）。
 */
export const buildResumeActionInstruction = (
  task: Task,
  action: ActionRecord,
  pendingQuestions: AskUserQuestion[],
  userMessage: string,
  imagePaths?: string[],
  attachmentPaths?: string[],
  opts?: {
    wakeReason?: ResumeActionWakeReason;
    /** 被外层 buildNextActionDirective 嵌入时不再重复追加不保活行 */
    omitNoKeepAliveLine?: boolean;
  },
): string => {
  const wakeReason: ResumeActionWakeReason = opts?.wakeReason ?? "interrupted";
  const lines: string[] = [];

  if (wakeReason === "review") {
    const externalNote =
      action.type === "ship" || action.type === "dev"
        ? `\n${action.type === "ship" ? "提测" : "联调"}外部动作限制：push / MR / 评论 / 群通知上一轮已经做完，这里的「重新交卷」只是刷新记录，**不等于要再${action.type === "ship" ? "提测" : "联调"}一遍**。纯疑问只查清后答复；只改代码就只改本地工作区并写明「仅本地改动、未推送」；只有用户明确要求再${action.type === "ship" ? "提测 / 更新 MR / 通知" : "联调"}时，才先重新交卷拿到 \`[SUBMITTED]\`，再用 \`advance_next\` 登记新 action${action.type === "dev" ? "（须显式传 dev_push_mode，未指明先 ask_user）" : ""}。`
        : "";
    lines.push(
      "[RESUME_ACTION]",
      `〈产出审阅中〉本 action（action_id=${action.id}、type=${action.type}${action.artifactPath ? `、artifact=${action.artifactPath}` : ""}）此前已交卷、正等用户审阅；现在因会话重建 / 切换模型由你接手处理用户的新意见。**不要追加新 action，不要把本轮当作中断重做。**`,
      "",
      "1. **优先处理用户这条最新意见**：",
      "",
      `> ${userMessage.split("\n").join("\n> ")}`,
      "",
      "   - 纯疑问 → 只读查代码 / artifact 后答复，不改代码、不产生外部动作；",
      "   - 修改要求 → 仅按要求做最小修改（明确的小改直接改并留痕，其余先 `ask_user` 复述确认）；",
      "   - 无论问还是改：做完后先调 `submit_work`（同 action_id）重新交卷刷新记录，拿到 `[SUBMITTED]` 后再给结论并结束本轮。",
      externalNote ? externalNote.trim() : "",
      action.artifactPath
        ? `2. 当前产出路径：\`${getActionArtifactPath(task.id, action.n, action.type)}\`（按需 \`read\`，改动在同一路径更新）。`
        : "",
      `3. 需要核对历史上下文时按需读事件日志：\`${getEventsLogPath(task.id)}\`。`,
    );
  } else {
    lines.push(
      "[RESUME_ACTION]",
      wakeReason === "rotate"
        ? "会话已轮换，现在由新模型接手继续同一个 action。不要追加新 action、不要从零重做。"
        : "当前 action 之前中断了（agent 断开 / 报错 / 被停止）、现在被用户唤醒。不要追加新 action、不要从零重做，继续完成同一个 action。",
      "你可能是被换上来接手的新模型——先把下面的上下文完整读一遍、确认理解了断点和已有产物，再动手。",
      "",
      "严格按顺序执行：",
      `1. 先读取事件日志，确认断点和用户最近反馈：\`${getEventsLogPath(task.id)}\``,
      "2. 再检查相关仓库当前工作区，摸清已有的半成品。",
    );

    let step = 3;
    if (action.artifactPath) {
      lines.push(
        `${step}. 如果已有 artifact，先读取它：\`${getActionArtifactPath(task.id, action.n, action.type)}\`（后续在同一路径覆盖更新）。`,
      );
      step += 1;
    }

    lines.push(
      `${step}. **用户唤醒本阶段时说了这条消息（最新指示、优先处理）**：`,
      "",
      `> ${userMessage.split("\n").join("\n> ")}`,
      "",
      "   - 纯提问 → 先直接回复答疑、再继续完成本 action",
      "   - 改动 / 继续类指令 → 按它执行",
    );
    step += 1;
    if (pendingQuestions.length > 0) {
      const questionsJson = JSON.stringify(
        pendingQuestions.map((q) => ({
          id: q.id,
          question: q.question,
          ...(q.options && q.options.length > 0 ? { options: q.options } : {}),
          allow_text: q.allowText ?? true,
        })),
      );
      lines.push(
        `${step}. **断点续传**：中断前你正等用户回答下面这组问题、用户还没答完。若上面那条用户消息没有回答它们、读完上下文后调一次 \`ask_user\` 原样重问（已被回答的题跳过）：`,
        `   - task_id="${task.id}"、action_id="${action.id}"`,
        `   - questions=${questionsJson}`,
        "   - ⛔ 不要替用户作答、不要按 default 跳过。",
      );
    }
  }

  if (imagePaths && imagePaths.length > 0) {
    lines.push(
      "   - 用户随消息附了图、先用 \`read\` 逐一读：",
      ...imagePaths.map((p, i) => `     ${i + 1}. ${p}`),
    );
  }
  if (attachmentPaths && attachmentPaths.length > 0) {
    lines.push(
      "   - 用户随消息附了文件 / 目录路径、按需用 \`read\` / \`grep\` / \`glob\` 读取：",
      ...attachmentPaths.map((p, i) => `     ${i + 1}. ${p}`),
    );
  }

  if (action.userInstruction.trim().length > 0) {
    lines.push(
      "",
      wakeReason === "review"
        ? "本 action 的原始用户指令（仅供历史参考，不作为本轮重做要求）："
        : "本 action 的原始用户指令：",
      action.userInstruction.trim(),
    );
  }
  lines.push(
    "",
    wakeReason === "review"
      ? "处理完后调用 `submit_work({ task_id, action_id, artifact_path })` 刷新本 action 记录，拿到 `[SUBMITTED]` 后回复并结束本轮。"
      : "完成后调用 `submit_work({ task_id, action_id, artifact_path })` 对这个同一个 action 交卷、然后结束本轮回复。",
  );
  if (!opts?.omitNoKeepAliveLine) {
    lines.push(ACTION_TURN_NO_KEEPALIVE_LINE);
  }
  return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
};
