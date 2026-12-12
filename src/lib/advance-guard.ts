/**
 * 「现在能不能推进」的单点判定。
 *
 * task 详情页有四处要回答同一个问题，以前各写一份、靠注释说「与某某同口径」：
 *   - 顶部「推进」按钮是否可点（canAdvance）；
 *   - 错误卡「重新推进」（onReadvance）：能推就打开推进弹窗，不能推就给一句原因；
 *   - 「继续上次 Action」没提交成功后要不要弹推进弹窗（只在没被别的状态顶掉时才弹）；
 *   - 收件箱「改bug」深链 `?advance=fix-bug` 落到任务页：能推就开弹窗预填，不能推就给一句原因（`planFixBugDeepLink`，在本文件下方）。
 *
 * 推进会起新 Run，所以：
 *   - 已合入 / 已放弃是只读终态——要先「恢复」；
 *   - run 在跑——推进会叠跑；
 *   - AI 在等提问答案——推进会绕开未答的 ask。
 * 判定顺序即优先级：终态 > 运行中 > 待答提问。多条同时成立时只报最根本的那一条。
 */
import type { RepoStatus, RunStatus } from "@/lib/types";

export type AdvanceBlock =
  | { kind: "terminal"; level: "error"; message: string }
  | { kind: "running"; level: "info"; message: string }
  | { kind: "pending_ask"; level: "info"; message: string };

/**
 * @param awaitingAsk 有没有未答的提问（调用方用 findPendingAskEvent(events) 算；
 *   这里不碰事件流，让「待答提问」这一条由调用方按场景决定要不要算进来）
 * @param opts.keepAliveIdle 「答完保持连接」正挂着等用户说话（调用方用 isKeepAliveWaitPending(events) 算）。
 *   这时 runStatus 也是 running，但本轮其实只卡在 wait 上、没有活要干：推进能安全接管（advance 的串行受理段
 *   会 cancel 旧轮并等它退），所以不按「运行中」拦——否则 task 页的「推进」按钮会被整块藏掉，用户只能先点停止。
 * @returns 不能推进时给出原因（kind 供分流、level + message 供 toast）；能推进返回 null
 */
export const planAdvanceBlock = (
  task: { repoStatus: RepoStatus; runStatus: RunStatus },
  awaitingAsk: boolean,
  opts?: { keepAliveIdle?: boolean },
): AdvanceBlock | null => {
  if (task.repoStatus === "merged" || task.repoStatus === "abandoned") {
    return {
      kind: "terminal",
      level: "error",
      message: "任务已终态（已合入 / 已放弃），恢复后才能推进",
    };
  }
  if (task.runStatus === "running" && opts?.keepAliveIdle !== true) {
    return { kind: "running", level: "info", message: "任务正在运行中，等它跑完再推进" };
  }
  if (awaitingAsk) {
    return {
      kind: "pending_ask",
      level: "info",
      message: "AI 在等你回答提问，先回复后再推进",
    };
  }
  return null;
};

/**
 * `?advance=fix-bug` 深链落到任务页时怎么办（收件箱「改bug」主路径）。
 *
 * 判定与顶部「推进」按钮是同一份（`planAdvanceBlock`）：深链不能绕过「叠跑推进」，也不能绕开未答的 ask。
 * 以前这里内联了一份手写判定——优先级（运行中 > 待答提问 > 终态）和 `planAdvanceBlock`（终态 > 运行中 > 待答提问）不一致，
 * 文案也自成一套。唯一多出来的是 chat 对话：它没有「推进」，深链静默放弃（页面照常清 query）。
 */
export type FixBugDeepLinkPlan =
  | { kind: "open" }
  | { kind: "ignore" }
  | { kind: "blocked"; block: AdvanceBlock };

export const planFixBugDeepLink = (
  task: { mode?: string; repoStatus: RepoStatus; runStatus: RunStatus },
  awaitingAsk: boolean,
  opts?: { keepAliveIdle?: boolean },
): FixBugDeepLinkPlan => {
  if (task.mode === "chat") return { kind: "ignore" };
  const block = planAdvanceBlock(task, awaitingAsk, opts);
  return block ? { kind: "blocked", block } : { kind: "open" };
};
