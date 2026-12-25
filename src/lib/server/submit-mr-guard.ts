/**
 * submit_mr server 端范围校验（harness、V0.6.27 从 task-runner 拆出）
 *
 * 背景：submit_mr 的 repo_path / project_path / source / target 都由 agent 传入、
 *   早期 handler 直接拿去 createMR()。agent 幻觉 / prompt 被污染 / remote 解析出错时、
 *   可能用 server 端 PAT 给任意有权限的 GitLab project 创建 MR。
 * 解法：server 端按 task 权威数据 + 该仓真实 git remote 校验 agent 上报、越权直接拒。
 *
 * 拆出理由：这是安全关键纯逻辑（除 git remote 读取外零 IO）、单测要直接 import 它、
 *   不能把 2400 行的 task-runner 拖进测试运行时（它 import SDK / MCP / SSE 一大串）。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { ChatTaskAction } from "./chat-pending";
import { gitEnv } from "./git-exec";
import type { Task } from "../types";
import { parseHostFromRemoteUrl, parseProjectPathFromRemoteUrl } from "../git-remote";
import { mrTargetBranchOf } from "../task-display";
import {
  taskUsesWkPrimaryFlow,
  validateWkSubmitSourceBranch,
} from "./wk-source-branch";

export { parseProjectPathFromRemoteUrl };

const execFileAsync = promisify(execFile);

/**
 * 常见保护分支：无 gitBranches 记录时禁止作 MR source（保守收紧、防幻觉从 master 开 MR）。
 * 精确名不区分大小写；`release/*` 前缀匹配。
 */
const isProtectedSourceBranch = (branch: string): boolean => {
  const b = branch.trim();
  if (!b) return false;
  const lower = b.toLowerCase();
  const exact = new Set([
    "master",
    "main",
    "develop",
    "development",
    "test",
    "dev",
    "staging",
    "production",
    "release",
  ]);
  if (exact.has(lower)) return true;
  if (lower.startsWith("release/")) return true;
  return false;
};

// 从仓库本地 git remote 反解 GitLab project path（如 wkid/crm-web）、跟 agent 上报对账。
// 解析规则跟 action-ship.md 里 agent 用的 sed 对齐（git@host:group/proj.git / https://host/group/proj.git）。
// 拿不到（非 git 仓 / 无 origin / 命令失败）返 null——调用方必须 fail-closed 拒绝（审查发现：
//   旧 fail-open 可被弄坏 remote 绕过「防越权提 MR」闸门）。
export const deriveProjectPathFromRepo = async (
  repoPath: string,
): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["config", "--get", "remote.origin.url"],
      { cwd: repoPath, timeout: 10_000, env: gitEnv() },
    );
    const url = stdout.trim();
    if (!url) return null;
    return parseProjectPathFromRemoteUrl(url);
  } catch {
    return null;
  }
};

// 从仓库 origin remote 推导 GitLab host（ship / submit_mr 唯一来源、不读 settings）
export const deriveHostFromRepo = async (
  repoPath: string,
): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["config", "--get", "remote.origin.url"],
      { cwd: repoPath, timeout: 10_000, env: gitEnv() },
    );
    const url = stdout.trim();
    if (!url) return null;
    return parseHostFromRemoteUrl(url);
  } catch {
    return null;
  }
};

/**
 * 撞 409 复用「同分支已有 open MR」时，该不该用本次的 title / description **整段覆盖**它（审查 R22-02）。
 *
 * 只有「Flowship 自己已经记录过这条 MR」才算真正的再次提测 / 再次联调：task.mrs 里有
 * 同仓 + 同目标分支 + 同源分支的记录。没有记录 = 本任务首次提这条 MR，或这条 MR 不是 Flowship 建的
 * （人手建的、别的任务建的）——这时只复用、不动它的标题 / 描述，免得把别人写的文字冲掉。
 *
 * 用「目标分支」而不是只看仓：同仓的提测 MR（→测试分支）和联调 MR（→dev 分支）各记各的，互不影响。
 * 没有 dev / custom 例外：它们同样只在「已有自己的记录」时才覆盖。
 */
export const shouldUpdateExistingMrOnReuse = (
  task: Pick<Task, "mrs" | "repoTestBranches">,
  a: { repoPath: string; sourceBranch: string; targetBranch: string },
): boolean =>
  (task.mrs ?? []).some(
    (m) =>
      m.repoPath === a.repoPath &&
      mrTargetBranchOf(m, task.repoTestBranches) === a.targetBranch &&
      m.branch === a.sourceBranch,
  );

// 校验 agent 上报的 submit_mr 参数是否在本 task 的授权范围内。
// 不通过 = 越权 / agent 上报错、handler 直接拒、不调 GitLab。
export const validateSubmitMr = async (
  task: Task,
  a: Extract<ChatTaskAction, { kind: "submit_mr" }>,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  // 1) repo_path 必须属于本 task（核心：agent 不能对 task 范围外的仓提 MR）
  if (!task.repoPaths.includes(a.repoPath)) {
    return {
      ok: false,
      error: `repo_path ${a.repoPath} 不属于本 task（合法仓：${task.repoPaths.join(", ") || "无"}）`,
    };
  }
  // 1b) 只读仓禁止提 MR（设置页只读开关快照）
  if ((task.readonlyRepoPaths ?? []).includes(a.repoPath)) {
    return {
      ok: false,
      error: `仓库 ${a.repoPath} 为只读仓、不允许提 MR`,
    };
  }
  if ((task.nonGitRepoPaths ?? []).includes(a.repoPath)) {
    return {
      ok: false,
      error: `目录 ${a.repoPath} 为非 git 目录、不允许提 MR`,
    };
  }
  // 2) action_id 必须是本 task 的 ship / dev / custom action（防把 MR 挂到错 action / 非提交阶段）
  //    ship = 提测（→测试分支）、dev = 联调提 PR（→dev 分支）、custom = 任意自定义 action（→target 不限、由 playbook 决定）、
  //    三者共用 submit_mr 同一通道（custom 对所有自定义 action 一视同仁、详见下方 target 校验）
  const action = task.actions.find((x) => x.id === a.actionId);
  if (
    !action ||
    (action.type !== "ship" &&
      action.type !== "dev" &&
      action.type !== "custom")
  ) {
    return {
      ok: false,
      error: `action_id ${a.actionId} 不是本 task 的 ship / dev / custom action`,
    };
  }
  // 2b) action lease——session caller 只认证 agent，action 权限单独验：
  //     必须仍是 currentActionId 且 running。同一跨 action session 长期复用 caller token、
  //     历史 action A 的迟到/重试 submit_mr 在当前已切到 B 时全部拒绝。
  if (task.currentActionId !== a.actionId || action.status !== "running") {
    return {
      ok: false,
      error: `该 action 已结束（不是当前 running action）、不能再提 MR：${a.actionId}`,
    };
  }
  // 3) target_branch 校验：ship / dev 写死「该仓对应那一个分支」、custom 完全放开（任意分支）。
  //    - 提测（ship）→ 该仓测试分支（默认 test）
  //    - 联调（dev）→ 该仓 dev 分支（必须显式配）
  //    - 自定义（custom）→ 不校验 target、提到哪个分支由该 action 的 playbook + agent 决定
  //      ⚠️ custom 是用户自定义 action、目标分支该由用户 playbook 说了算、这道闸对它放开。
  //         越权安全由闸 1（仓范围）/ 闸 4（source 必须 feature）/ 闸 5（project 对账）守着——
  //         target 提到的是「本仓内」分支（test / 线上 / dev / release 等都行）、不构成越权；
  //         ship / dev 仍写死目标分支、原安全语义完全不变（仍禁提 master）。
  if (action.type !== "custom") {
    const expectedTarget =
      action.type === "dev"
        ? task.repoDevBranches?.[a.repoPath]?.trim()
        : task.repoTestBranches?.[a.repoPath]?.trim() || "test";
    if (!expectedTarget) {
      // 走到这里只可能是 dev（ship 有 "test" 兜底、永远有值）
      return {
        ok: false,
        error: `该仓没配 dev 分支、无法提 MR（请去设置页给该仓配 dev 分支）：${a.repoPath}`,
      };
    }
    if (a.targetBranch !== expectedTarget) {
      const branchKind = action.type === "dev" ? " dev 分支" : "测试分支";
      return {
        ok: false,
        error: `target_branch 必须是该仓${branchKind}「${expectedTarget}」、收到「${a.targetBranch}」（不许提到其它分支）`,
      };
    }
  }
  // 4) source_branch 必须是该仓 feature 分支、或一次性 <feature>__conflict 解冲突分支
  const wkFlow = taskUsesWkPrimaryFlow(task);
  const known = task.gitBranches?.find((b) => b.repoPath === a.repoPath)?.name;
  if (wkFlow) {
    const validWkSource = await validateWkSubmitSourceBranch(
      task,
      a.repoPath,
      a.sourceBranch,
    );
    if (!validWkSource.ok) return validWkSource;
  } else if (known) {
    if (a.sourceBranch !== known && a.sourceBranch !== `${known}__conflict`) {
      return {
        ok: false,
        error: `source_branch 必须是「${known}」或「${known}__conflict」、收到「${a.sourceBranch}」`,
      };
    }
  } else if (!a.sourceBranch.trim() || a.sourceBranch === a.targetBranch) {
    // gitBranches 没记这仓（如没 feishuStoryUrl 没建 branch）→ 退化兜底：至少非空且不等于目标分支
    return {
      ok: false,
      error: `source_branch 非法（空 / 等于目标分支）：「${a.sourceBranch}」`,
    };
  } else if (isProtectedSourceBranch(a.sourceBranch)) {
    // 无 gitBranches 时禁止常见保护分支作 source（防 agent 幻觉从 master/main 开 MR）
    return {
      ok: false,
      error: `source_branch 不能是保护分支「${a.sourceBranch}」（无 gitBranches 记录时禁止 master/main/develop/release/* /test/dev 等）`,
    };
  }
  // 5) project_path 必须 == server 从该仓真实 git remote 反解出的（防越权提到任意 project）
  //    derived 为 null 也拒绝——读不到 remote 时放行 = 闸门可被绕过（审查发现）
  const derived = await deriveProjectPathFromRepo(a.repoPath);
  if (!derived) {
    return {
      ok: false,
      error: `读不到该仓 remote、无法核对 project_path、拒绝（${a.repoPath}）`,
    };
  }
  if (a.projectPath !== derived) {
    return {
      ok: false,
      error: `project_path「${a.projectPath}」跟该仓真实 remote 反解「${derived}」不一致、拒绝（防越权提到其它 GitLab project）`,
    };
  }
  return { ok: true };
};

/**
 * 任务未推进 / 无进行中 action（startOneShotQuestion）专用的 submit_mr 授权校验：
 * 不要求 running action_id，但保留任务模式终态拦截（merged / abandoned）、仓范围、只读/非 git 仓、
 * wk 主流程与 task.gitBranches 源分支白名单、远端 project_path 一致性硬校验（fail-closed）。
 */
export const validateOneShotTaskSubmitMr = async (
  task: Task,
  a: Extract<ChatTaskAction, { kind: "submit_mr" }>,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (task.repoStatus === "merged" || task.repoStatus === "abandoned") {
    return {
      ok: false,
      error: `任务已${task.repoStatus === "merged" ? "合入" : "放弃"}，不允许提交 MR`,
    };
  }
  if (!task.repoPaths.includes(a.repoPath)) {
    return {
      ok: false,
      error: `repo_path ${a.repoPath} 不属于本任务（合法仓：${task.repoPaths.join(", ") || "无"}）`,
    };
  }
  if ((task.readonlyRepoPaths ?? []).includes(a.repoPath)) {
    return {
      ok: false,
      error: `仓库 ${a.repoPath} 为只读仓、不允许提 MR`,
    };
  }
  if ((task.nonGitRepoPaths ?? []).includes(a.repoPath)) {
    return {
      ok: false,
      error: `目录 ${a.repoPath} 为非 git 目录、不支持提 MR`,
    };
  }
  if (!a.targetBranch.trim()) {
    return { ok: false, error: "target_branch 不能为空" };
  }
  const wkFlow = taskUsesWkPrimaryFlow(task);
  const known = task.gitBranches?.find((b) => b.repoPath === a.repoPath)?.name;
  if (wkFlow) {
    const validWkSource = await validateWkSubmitSourceBranch(
      task,
      a.repoPath,
      a.sourceBranch,
    );
    if (!validWkSource.ok) return validWkSource;
  } else if (known) {
    if (a.sourceBranch !== known && a.sourceBranch !== `${known}__conflict`) {
      return {
        ok: false,
        error: `source_branch 必须是「${known}」或「${known}__conflict」、收到「${a.sourceBranch}」`,
      };
    }
  } else if (!a.sourceBranch.trim()) {
    return {
      ok: false,
      error: `source_branch 非法（不能为空）：「${a.sourceBranch}」`,
    };
  } else if (isProtectedSourceBranch(a.sourceBranch)) {
    return {
      ok: false,
      error: `source_branch 不能是保护分支「${a.sourceBranch}」（禁止 master/main/develop/release/* /test/dev 等）`,
    };
  }
  if (a.sourceBranch === a.targetBranch) {
    return {
      ok: false,
      error: `source_branch 不能与 target_branch 相同：「${a.sourceBranch}」`,
    };
  }
  const derived = await deriveProjectPathFromRepo(a.repoPath);
  if (!derived) {
    return {
      ok: false,
      error: `读不到该仓 remote、无法核对 project_path、拒绝（${a.repoPath}）`,
    };
  }
  if (a.projectPath !== derived) {
    return {
      ok: false,
      error: `project_path「${a.projectPath}」跟该仓真实 remote 反解「${derived}」不一致、拒绝（防越权提到其它 GitLab project）`,
    };
  }
  return { ok: true };
};

/**
 * A8: Chat 模式专用的 submit_mr 授权校验（不要求 running action_id，但保留全部仓范围、只读仓、
 * 源分支非保护分支、远端 project_path 一致性硬校验，fail-closed）。
 */
export const validateChatSubmitMr = async (
  task: Task,
  a: Extract<ChatTaskAction, { kind: "submit_mr" }>,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (!task.repoPaths.includes(a.repoPath)) {
    return {
      ok: false,
      error: `repo_path ${a.repoPath} 不属于本对话（合法仓：${task.repoPaths.join(", ") || "无"}）`,
    };
  }
  if ((task.readonlyRepoPaths ?? []).includes(a.repoPath)) {
    return {
      ok: false,
      error: `仓库 ${a.repoPath} 为只读仓、不允许提 MR`,
    };
  }
  if ((task.nonGitRepoPaths ?? []).includes(a.repoPath)) {
    return {
      ok: false,
      error: `目录 ${a.repoPath} 为非 git 目录、不允许提 MR`,
    };
  }
  if (!a.sourceBranch.trim() || !a.targetBranch.trim() || a.sourceBranch === a.targetBranch) {
    return {
      ok: false,
      error: `source_branch / target_branch 非法或相同：「${a.sourceBranch}」→「${a.targetBranch}」`,
    };
  }
  if (isProtectedSourceBranch(a.sourceBranch)) {
    return {
      ok: false,
      error: `source_branch 不能是保护分支「${a.sourceBranch}」（禁止从 master/main/develop/release/* /test/dev 等开 MR）`,
    };
  }
  const derived = await deriveProjectPathFromRepo(a.repoPath);
  if (!derived) {
    return {
      ok: false,
      error: `读不到该仓 remote、无法核对 project_path、拒绝（${a.repoPath}）`,
    };
  }
  if (a.projectPath !== derived) {
    return {
      ok: false,
      error: `project_path「${a.projectPath}」跟该仓真实 remote 反解「${derived}」不一致、拒绝（防越权提到其它 GitLab project）`,
    };
  }
  return { ok: true };
};
