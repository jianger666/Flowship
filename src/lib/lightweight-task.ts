/**
 * 日常轻量态（无飞书需求链接）——client / server 共用判定与文案。
 * 不加 schema 字段：只看 feishuStoryUrl 是否为空。
 */

/** 无飞书链接 = 日常轻量态 */
export const isLightweightDailyTask = (t: {
  feishuStoryUrl?: string;
}): boolean => !(t.feishuStoryUrl ?? "").trim();

/**
 * 这个会话有没有「需求群」入口——决定 AI 回复上要不要出「分享到需求群」。
 *
 * - task：任务头恒有「需求群」入口（日常任务也能在那里建群），所以恒可分享；
 * - chat：页面上没有建群入口，只有绑了飞书链接才有群。无链接的日常 chat 不放开——放开就是每条 AI 回复
 *   都多一个按钮，点一下按对话标题真建出一个看不见也取消不了的飞书群（第 19 轮 M1）。
 *
 * 以前这条规则靠事件流行里的 `variant === "log"` 近似（log 版式 ≈ task），换成按会话形态判，版式只管长相。
 */
export const hasRequirementGroupEntry = (t: {
  mode?: string;
  feishuStoryUrl?: string;
}): boolean => t.mode !== "chat" || !isLightweightDailyTask(t);

/**
 * 注入任务上下文的完整声明（所有 action 共用一份、勿在 playbook 末尾再叠一句）。
 * 要点：原仓当前分支 / 改文件可直接做 / git 副作用先问用户 / 飞书步骤跳过并写产物。
 */
export const LIGHTWEIGHT_DAILY_PROMPT_DIRECTIVE =
  "本任务是日常任务（无关联飞书需求）：未建独立分支、直接工作在原仓当前分支。修改文件可以直接做；但 commit / push / 建分支等 git 副作用操作必须先询问用户确认。流程中需要飞书需求链接 / 状态机的步骤一律跳过并在产物中说明。";

/**
 * 已隔离工作区时不要再注入「原仓当前分支」——两条会打架。
 * 判定与服务端 isWorktreeTask（task-worktrees.ts）同口径，不 import 那边（有 server 专用依赖）。
 * 改规则时两边一起改：服务端 isWorktreeTask ↔ 这里 isWorktreeTaskLike。
 */
export const isWorktreeTaskLike = (t: {
  mode?: string;
  isolateWorktree?: boolean;
  repoPaths?: string[];
}): boolean =>
  t.mode !== "chat" &&
  t.isolateWorktree === true &&
  (t.repoPaths?.length ?? 0) > 0;

const isIsolatedWorktreeLike = isWorktreeTaskLike;

/** super prompt 段：轻量态才非空；正式任务 / 已隔离工作区返空串 */
export const renderLightweightDailySection = (t: {
  feishuStoryUrl?: string;
  mode?: string;
  isolateWorktree?: boolean;
  repoPaths?: string[];
}): string => {
  if (!isLightweightDailyTask(t)) return "";
  if (isIsolatedWorktreeLike(t)) return "";
  return `> ${LIGHTWEIGHT_DAILY_PROMPT_DIRECTIVE}`;
};

/**
 * 推进弹窗：日常任务只保留「自定义」组（隐藏通用 / 团队 wk / 共享）。
 * 正式任务原样返回。
 */
export const filterAdvanceGroupsForDailyTask = <T extends { key: string }>(
  groups: readonly T[],
  task: { feishuStoryUrl?: string },
): T[] =>
  isLightweightDailyTask(task)
    ? groups.filter((g) => g.key === "custom")
    : [...groups];
