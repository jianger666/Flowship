/**
 * Action 准入门槛 + ship 预检 + build 分支规划（V0.9.x 从 task-runner.ts 拆出、纯搬家零逻辑变更）
 *
 * 职责（推进前的「能不能推」判定、全是纯函数 / 只读 git）：
 *   - checkActionPrerequisites：action 类型准入（门槛 1、技术必需类校验）
 *   - getShipPrecheck：ship 前流程提醒（v0.9.13 CheckRun 门禁删除后只剩 reviewMissing、非阻断）
 *   - planBranchesForBuild：build 首动作的分支规划 + idempotent checkout hint
 *
 * 依赖方向（保证无环）：只依赖 branch-template / task-worktrees（isTaskNonGitRepo 读快照）/
 * types、不 import task-runner。
 */

import {
  DEFAULT_BRANCH_TEMPLATE,
  extractFeishuStoryId,
  isSafeBranchName,
  renderBranchName,
  sanitizeBranchName,
} from "@/lib/branch-template";
import {
  isTaskNonGitRepo,
  isTaskReadonlyRepo,
  taskAllReposReadonly,
} from "./task-worktrees";
import type {
  ActionType,
  GitBranchInfo,
  Task,
} from "@/lib/types";
import { ACTION_LABEL } from "@/lib/types";
import { isTestingRequirementTask } from "@/lib/testing-task";

/** bash 单引号包裹：内部 `'` → `'\''`，防分支名里的 `;` `$()` 反引号等注入 */
const shellQuoteSingle = (s: string): string =>
  `'${s.replace(/'/g, `'\\''`)}'`;

/** 分支名清洗 + 白名单：非法则 sanitize；仍不安全则拒（返 null） */
const safeBranchForHint = (raw: string): string | null => {
  const cleaned = isSafeBranchName(raw) ? raw : sanitizeBranchName(raw);
  return isSafeBranchName(cleaned) ? cleaned : null;
};

// 已实装的 action 类型（advanceTask 准入门槛 1）
const AVAILABLE_ACTIONS: ReadonlySet<ActionType> = new Set([
  "plan",
  "build",
  "review",
  "ship",
  "dev",
  // 自定义 action：定义存在性在 advance API 校验、这里放行
  "custom",
]);

// ----------------- 准入门槛 1：action 类型 + 上游 action 依赖 -----------------

export interface PrerequisiteContext {
  gitHost?: string;
  gitToken?: string;
}

/** 全仓只读拒 build / ship / dev 的统一文案（服务端准入 + 推进弹窗灰卡共用口径） */
export const ALL_READONLY_REPOS_BLOCK_REASON =
  "任务所有仓库均为只读、AI 不能改动——如需开发请在设置页取消只读";

export const checkActionPrerequisites = (
  task: Task,
  actionType: ActionType,
  ctx: PrerequisiteContext = {},
): { ok: true } | { ok: false; reason: string } => {
  if (!AVAILABLE_ACTIONS.has(actionType)) {
    return {
      ok: false,
      reason: `action 类型「${ACTION_LABEL[actionType] ?? actionType}」尚未实现、当前支持 plan / build / review / ship / dev（联调）。`,
    };
  }

  switch (actionType) {
    case "plan":
      return { ok: true }; // 永远可
    case "build":
      // 全仓只读 → 拒（部分只读放行：可写仓照常改、只读仓靠 prompt + submit_mr 闸守）
      if (taskAllReposReadonly(task)) {
        return { ok: false, reason: ALL_READONLY_REPOS_BLOCK_REASON };
      }
      // V0.6.17：放开「build 必须先 plan」——小改 / 修 bug 直接 build、plan 是过度流程。
      // 有 plan 时按 plan 工单走、无 plan 时按用户指令直接改（范围以指令为准、靠 review 兜底）。
      return { ok: true };
    case "review":
      // V0.x：去掉「review 必须先有 build」流程限制——允许直接 review 现状代码找 bug、
      //   不强求先 build（agent 无改动可复核时会在 artifact 自己说明、不报错）。
      return { ok: true };
    case "ship": {
      if (taskAllReposReadonly(task)) {
        return { ok: false, reason: ALL_READONLY_REPOS_BLOCK_REASON };
      }
      // V0.x：去掉「ship 必须先有 build」流程限制（没改动直接 ship、agent 会发现工作区干净自己报）。
      //   保留 GitLab host/token 校验——技术必需（没配真调不了 GitLab API、提不了 MR）、不是流程限制。
      if (!ctx.gitHost || ctx.gitHost.trim().length === 0) {
        // Host 无输入框、由 resolveEffectiveGitHost 从仓库 origin 现推——
        // 走到这说明推导失败（仓库没配 origin remote / 不是 git 仓库）
        return {
          ok: false,
          reason: "未能从仓库 remote 推导 GitLab 地址、检查任务仓库是否配了 origin。",
        };
      }
      if (!ctx.gitToken || ctx.gitToken.trim().length === 0) {
        return {
          ok: false,
          reason: "ship 需要配 GitLab Personal Access Token、请去「设置 → 连接」填上（需要 api scope）。",
        };
      }
      return { ok: true };
    }
    case "dev": {
      if (taskAllReposReadonly(task)) {
        return { ok: false, reason: ALL_READONLY_REPOS_BLOCK_REASON };
      }
      // V0.x：联调技术准入——至少一个仓配了 dev 分支（dev 分支名没法猜默认、必须设置页显式配）。
      //   没配 dev 分支的仓 agent 会跳过、全没配则这里拦 + 提示去设置页配（同 ship host/token 性质：技术必需、非流程限制）。
      const anyDev = task.repoPaths.some(
        (p) => (task.repoDevBranches?.[p]?.trim() ?? "").length > 0,
      );
      if (!anyDev) {
        return {
          ok: false,
          reason:
            "联调需要先给仓库配 dev 分支（设置 → 仓库列表 → dev 分支）、否则不知道推到哪。",
        };
      }
      return { ok: true };
    }
    case "custom":
      // 自定义 action：技术准入无额外要求（定义存在性 + customActionId 在 advance API 校验）。
      return { ok: true };
    default: {
      const _: never = actionType;
      return { ok: false, reason: `未知 action 类型：${_}` };
    }
  }
};

// ship 前置预检（reviewMissing 黄条）历史（V0.11.7 用户拍板整链删除）：
// v0.9.13 CheckRun 门禁删除后只剩「最新 build 后没 completed review」提醒——但判定只认
// status=completed（用户点过「通过」）、刚交卷 awaiting_ack 的 review 也被当「没复核」误报
//（实测：review #20 刚跑完没 ack、提测弹窗仍黄条）；用户拍板「文案可以去掉」、整链
//（route / getShipPrecheck / ShipPrecheck 类型 / dialog 黄条）删除、不留提醒。

// ----------------- branch checkout 挂接（build action 第一次跑前）-----------------

/**
 * V0.6.1：build action 第一动作前、拼每仓 GitBranchInfo + 引导 agent 逐仓 idempotent checkout
 *
 * branch 命名规则（V0.6 拍板、多仓共用同一 name）：
 *   按分支模板渲染（默认 `feature/<飞书 story id>-<task.title 转换后>`）
 *   - 飞书 story id 从 task.feishuStoryUrl 抠 URL 末段数字（如 detail/6956910305）
 *   - task.title 转换：保留中文、空白/特殊字符替换为 -
 *
 * base branch 探测交给 agent：每仓自探（不同仓可能 master / main / develop）
 *
 * V0.6.1 简化：**每次 build 都 inject hint、agent 跑 idempotent shell**
 *   （branch 存在 → checkout、不存在 → 基于探到的主分支建）。
 *   gitBranches 数组只在首次建条目时落库、之后保留 baseBranch 历史值。
 *
 * 返回 null：缺 feishuStoryUrl / repoPaths 为空、不建 branch
 */
export const planBranchesForBuild = (
  task: Task,
): { infos: GitBranchInfo[]; promptHint: string } | null => {
  // 测试任务只使用用户明确填写的被测业务分支，runner 会在每个 Action 前硬校验并检出；
  // 绝不能沿用开发任务的「留空自动创建 feature 分支」。
  if (isTestingRequirementTask(task)) return null;
  // storyId 必需（默认 + 各模板都含 {storyId}）、feishuStoryUrl 空则不建分支
  if (!task.feishuStoryUrl || task.feishuStoryUrl.trim().length === 0) {
    return null;
  }
  // 只对可写 git 仓拼 checkout hint——非 git / 只读跑 git checkout 无意义或违规；全跳过 → 不注入
  // 读快照（禁止运行时 existsSync）
  const repoPaths = (task.repoPaths ?? []).filter(
    (p) => !isTaskNonGitRepo(task, p) && !isTaskReadonlyRepo(task, p),
  );
  if (repoPaths.length === 0) {
    return null;
  }

  // 飞书 story id：URL 里 detail/<digits> 这段、最长一段连续数字兜底（V0.10 抽到 branch-template 共用）
  const storyId = extractFeishuStoryId(task.feishuStoryUrl);
  if (!storyId) {
    return null;
  }

  // V0.6.7：分支名按 per-repo 有效模板渲染（task.repoBranchTemplates 建 task 时固化、缺省回退内置默认）。
  //   占位符 {storyId}/{taskTitle}/{date:fmt}、值各自 branch-safe 化、详见 branch-template.ts
  const renderForRepo = (repoPath: string): string =>
    renderBranchName(
      task.repoBranchTemplates?.[repoPath] || DEFAULT_BRANCH_TEMPLATE,
      { storyId, taskTitle: task.title },
    );

  // 每仓 1 条 GitBranchInfo（已存在的保留历史记录、不覆盖 baseBranch）；否则按模板渲染。
  //   name 落库到 gitBranches[].name、ship 提测的 MR 源分支也取这个。
  const existing = task.gitBranches ?? [];
  const infos: GitBranchInfo[] = [];
  for (const repoPath of repoPaths) {
    const old = existing.find((b) => b.repoPath === repoPath);
    if (old) {
      const safe = safeBranchForHint(old.name);
      if (!safe) continue;
      infos.push(safe === old.name ? old : { ...old, name: safe });
      continue;
    }
    const rawName = renderForRepo(repoPath);
    const name = safeBranchForHint(rawName);
    if (!name) continue;
    infos.push({ repoPath, name, baseBranch: "" });
  }
  if (infos.length === 0) return null;

  // 多仓 hint：逐仓 idempotent checkout（branch 存在则 checkout、不存在则建）
  const hintRepos = infos.map((i) => i.repoPath);
  const isMultiRepo = hintRepos.length > 1;
  // V0.6.3：每仓实际分支名取自 infos（模板渲染或历史 gitBranches 记录）
  const uniqueNames = [...new Set(infos.map((i) => i.name))];
  const lines: string[] = [];
  lines.push("## 准入：build 第一动作、逐仓 idempotent checkout 分支");
  lines.push("");
  if (isMultiRepo) {
    if (uniqueNames.length === 1) {
      lines.push(
        `本 task 涉及 ${hintRepos.length} 个仓、共用同一 branch name：\`${uniqueNames[0]}\``,
      );
    } else {
      lines.push(
        `本 task 涉及 ${hintRepos.length} 个仓、各仓 branch name 见下（部分仓指定了已有分支）`,
      );
    }
  } else {
    lines.push(`本 task 的 branch name：\`${infos[0]?.name ?? ""}\``);
  }
  lines.push("");
  lines.push(
    "**第一动作**：调 `shell` 工具、对每个仓跑下面 idempotent 命令（branch 存在则 checkout、不存在则基于主分支建）：",
  );
  lines.push("");

  for (const info of infos) {
    const repoPath = info.repoPath;
    const name = info.name;
    const qName = shellQuoteSingle(name);
    if (isMultiRepo) {
      lines.push(`### 仓 \`${repoPath}\``);
      lines.push("");
    }
    lines.push("```bash");
    if (isMultiRepo) {
      lines.push(`cd ${shellQuoteSingle(repoPath)}`);
    }
    // V0.6.3：该仓的线上分支（建 task 时从 settings 快照、per-repo）。配了就用、没配回退探测
    const repoBase = task.repoBaseBranches?.[repoPath]?.trim();
    if (repoBase) {
      const safeBase = safeBranchForHint(repoBase);
      if (!safeBase) {
        lines.push(
          'echo "[error] 设置页线上分支名非法、放弃 checkout"',
        );
        lines.push("exit 1");
        lines.push("```");
        lines.push("");
        continue;
      }
      // 用户在设置页给这个仓配了线上分支 → 直接用、不探测（后端 develop 默认分支会误判）
      lines.push("# 线上分支由用户在设置页指定（per-repo）、不探测");
      lines.push(`BASE=${shellQuoteSingle(safeBase)}`);
      lines.push("# 校验该分支在远程存在（防设置里填错名）");
      lines.push(
        'if ! git ls-remote --exit-code --heads origin "$BASE" >/dev/null 2>&1; then',
      );
      lines.push(
        '  echo "[error] 远程不存在分支 $BASE（设置页填的线上分支名、请核对）、放弃 checkout"',
      );
      lines.push("  exit 1");
      lines.push("fi");
    } else {
      lines.push("# 探主分支名（master / main / develop 都可能、用户没手填线上分支）");
      lines.push(
        "BASE=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@')",
      );
      lines.push('if [ -z "$BASE" ]; then');
      lines.push(
        "  BASE=$(git remote show origin 2>/dev/null | sed -n '/HEAD branch:/s/.*: //p')",
      );
      lines.push("fi");
      lines.push('if [ -z "$BASE" ]; then');
      lines.push('  echo "[error] 探不到主分支、放弃 checkout、稍后回报用户"');
      lines.push("  exit 1");
      lines.push("fi");
    }
    lines.push("# Idempotent：branch 已存在则 checkout、否则基于主分支建");
    // 分支名一律单引号包裹（防 ; $() 反引号 / 空格注入）
    lines.push(
      `if git show-ref --verify --quiet refs/heads/${qName}; then`,
    );
    lines.push(`  git checkout ${qName}`);
    lines.push("else");
    lines.push(
      // --no-track：feature 绝不 track 线上分支。否则 git 默认（autoSetupMerge=true、从 origin/<线上>
      //   切时自动设 upstream=origin/<线上>）会让之后的裸 git push（+ push.default=upstream/tracking）
      //   误推线上、污染线上分支。--no-track 让新建分支不设 upstream；同名 upstream（origin/feature）
      //   由 ship 首次 `git push -u origin <feature>` 自然建立（-u 会覆盖、连存量脏分支也一并修回同名）。
      //   注：build 故意不主动 unset upstream——保住用户/ship 手动设好的同名 upstream、不打扰人手动推送。
      `  git fetch origin "$BASE" && git checkout -b ${qName} --no-track "origin/$BASE"`,
    );
    lines.push("fi");
    // V0.6.20 防御：checkout 后强制 verify 当前分支 == 目标分支。
    //   防 checkout 静默失败 / 仍停在别的 task 分支上、agent 继续在错分支改代码（曾踩坑：
    //   agent 没切分支直接在别的需求 feature 分支上改、污染了那个分支）。
    lines.push("# 防御：确认确实切到目标分支（不对就停、绝不在错分支改代码）");
    // 不用 `rev-parse --abbrev-ref HEAD`：分支 foo 与标签 foo 并存时它输出 `heads/foo`，会把正确分支误判为错分支。
    // symbolic-ref 永远给全名 refs/heads/foo；detached HEAD 时为空（!= 目标，照样停）。
    lines.push('CURRENT=$(git symbolic-ref -q HEAD || true)');
    lines.push('CURRENT="${CURRENT#refs/heads/}"');
    lines.push(`if [ "$CURRENT" != ${qName} ]; then`);
    lines.push(
      `  echo "[error] 当前分支 $CURRENT != 目标分支 ${qName}、停止 build（不要在错分支改代码、调 ask_user 报告用户等处理）"`,
    );
    lines.push("  exit 1");
    lines.push("fi");
    lines.push(`echo "[ok] 已在目标分支 ${qName}"`);
    lines.push("```");
    lines.push("");
  }

  // checkout 失败后「ask_user、不要自己 force / reset」：build playbook 准入段说过，但脚本的 echo 里没有——就近再给一句，
  // 免得只看这段 hint 的 agent 在工作区脏 / 探不到主分支时自己 force / reset
  lines.push(
    "checkout 失败（工作区脏 / 探不到主分支 / 仓不是 git 仓）→ 先 ask_user 报告、不要自己 force / reset；成功后按 build 的执行指令做实施（多仓 task：所有仓都得 checkout 成功才开始改代码）。",
  );

  return { infos, promptHint: lines.join("\n") };
};
