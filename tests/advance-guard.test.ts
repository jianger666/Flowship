/**
 * planAdvanceBlock：task 详情页「现在能不能推进」的单点判定。
 *
 * 顶部「推进」按钮、错误卡「重新推进」、「继续上次 Action」失败后的弹窗、收件箱「改bug」深链四处共用它——
 * 以前各写一份、靠注释说「同口径」，改一处忘另两处就会出现「按钮灰着、错误卡却能点」之类的不一致。
 */
import { describe, expect, it } from "vitest";

import { planAdvanceBlock, planFixBugDeepLink } from "@/lib/advance-guard";
import type { RepoStatus, RunStatus } from "@/lib/types";

const task = (repoStatus: RepoStatus, runStatus: RunStatus) => ({ repoStatus, runStatus });

describe("planAdvanceBlock", () => {
  it("开发中、没在跑、没有待答提问：可以推进（idle / awaiting_user / error 都行）", () => {
    for (const runStatus of ["idle", "awaiting_user", "error"] as const) {
      expect(planAdvanceBlock(task("developing", runStatus), false)).toBeNull();
    }
  });

  it("已合入 / 已放弃：终态，用 error 级提示并点明要先恢复", () => {
    for (const repoStatus of ["merged", "abandoned"] as const) {
      const block = planAdvanceBlock(task(repoStatus, "idle"), false);
      expect(block).toMatchObject({ kind: "terminal", level: "error" });
      expect(block!.message).toContain("恢复后才能推进");
    }
  });

  it("run 在跑：info 级提示，别叠跑", () => {
    const block = planAdvanceBlock(task("developing", "running"), false);
    expect(block).toMatchObject({ kind: "running", level: "info" });
    expect(block!.message).toContain("运行中");
  });

  it("AI 在等提问答案：info 级提示，先答再推（别绕开未答的 ask）", () => {
    const block = planAdvanceBlock(task("developing", "awaiting_user"), true);
    expect(block).toMatchObject({ kind: "pending_ask", level: "info" });
    expect(block!.message).toContain("回答提问");
  });

  it("多条同时成立时只报最根本的一条：终态 > 运行中 > 待答提问", () => {
    expect(planAdvanceBlock(task("merged", "running"), true)?.kind).toBe("terminal");
    expect(planAdvanceBlock(task("developing", "running"), true)?.kind).toBe("running");
  });

  it("待答提问由调用方决定算不算（「继续上次 Action」补救路径不算它）：传 false 就只看状态", () => {
    expect(planAdvanceBlock(task("developing", "awaiting_user"), false)).toBeNull();
  });

  // 评审 P1-A：保活挂住时 runStatus 仍是 running，但本轮只卡在 wait 上、没活要干。
  // 不区分的话 task 页的「推进」按钮会整块消失，用户只能先点停止——而每说一句话又把空闲上限重新计时。
  it("keepAliveIdle=true：runStatus 虽是 running，也不按「运行中」拦（推进能安全接管）", () => {
    expect(
      planAdvanceBlock(task("developing", "running"), false, { keepAliveIdle: true }),
    ).toBeNull();
    // 终态 / 待答提问仍然优先
    expect(
      planAdvanceBlock(task("merged", "running"), false, { keepAliveIdle: true })?.kind,
    ).toBe("terminal");
    expect(
      planAdvanceBlock(task("developing", "running"), true, { keepAliveIdle: true })?.kind,
    ).toBe("pending_ask");
    // 缺省（不传）= 维持旧口径
    expect(planAdvanceBlock(task("developing", "running"), false)?.kind).toBe("running");
    expect(
      planAdvanceBlock(task("developing", "running"), false, { keepAliveIdle: false })?.kind,
    ).toBe("running");
  });
});

describe("planFixBugDeepLink：收件箱「改bug」深链（?advance=fix-bug）落到任务页", () => {
  const dl = (repoStatus: RepoStatus, runStatus: RunStatus, awaitingAsk = false, mode = "task") =>
    planFixBugDeepLink({ mode, repoStatus, runStatus }, awaitingAsk);

  it("能推进：打开推进弹窗（开发中、没在跑、没待答提问）", () => {
    expect(dl("developing", "idle")).toEqual({ kind: "open" });
    expect(dl("developing", "awaiting_user")).toEqual({ kind: "open" });
  });

  it("chat 对话没有「推进」：静默放弃（不弹窗也不提示），无论状态如何", () => {
    expect(dl("developing", "idle", false, "chat")).toEqual({ kind: "ignore" });
    expect(dl("merged", "running", true, "chat")).toEqual({ kind: "ignore" });
    // 深链与按钮同一口径：保活挂着时也能开（否则收件箱「改bug」在保活期间会静默失效）
    expect(planFixBugDeepLink(task("developing", "running"), false, { keepAliveIdle: true })).toEqual({
      kind: "open",
    });
  });

  it("被拦时原样带 planAdvanceBlock 的结论（与推进按钮 / 错误卡同一份：口径、优先级、文案都不会再各写一套）", () => {
    for (const [repoStatus, runStatus, awaiting] of [
      ["merged", "idle", false],
      ["abandoned", "idle", false],
      ["developing", "running", false],
      ["developing", "awaiting_user", true],
      // 多条同时成立：优先级跟 planAdvanceBlock（终态 > 运行中 > 待答提问），不是深链自己的另一套顺序
      ["merged", "idle", true],
      ["merged", "running", true],
      ["developing", "running", true],
    ] as const) {
      const block = planAdvanceBlock({ repoStatus, runStatus }, awaiting);
      expect(block).not.toBeNull();
      expect(dl(repoStatus, runStatus, awaiting)).toEqual({ kind: "blocked", block });
    }
  });

  it("终态的任务就算还挂着待答提问，也报「终态」而不是「在等你回答提问」（旧内联判定会报后者）", () => {
    const plan = dl("merged", "idle", true);
    expect(plan).toMatchObject({ kind: "blocked", block: { kind: "terminal", level: "error" } });
  });
});
