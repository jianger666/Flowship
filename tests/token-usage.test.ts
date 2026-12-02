/**
 * token 用量纯函数：归一（脏值 / 缺省）、逐字段累加、缩写格式化。
 * 锁住「脏 usage 不落假账」「累计不丢字段」「格式化不出 1.0k 这种」。
 */
import { describe, expect, it } from "vitest";

import { accumulateTokenUsage, addTurnUsage, EMPTY_TURN_USAGE, normalizeTurnUsage, shouldAttributeTurnToAction } from "@/lib/token-usage";
import type { TurnTokenUsage } from "@/lib/types";

const turn = (over: Partial<TurnTokenUsage> = {}): TurnTokenUsage => ({
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 800,
  cacheWriteTokens: 150,
  ...over,
});

describe("normalizeTurnUsage", () => {
  it("正常 SDK payload 原样收下、reasoning 有值才写出", () => {
    expect(normalizeTurnUsage(turn())).toEqual(turn());
    expect(normalizeTurnUsage(turn({ reasoningTokens: 42 }))).toEqual(
      turn({ reasoningTokens: 42 }),
    );
    // reasoning=0 视同没有、不写进对象（避免 UI 出「思考 0」这种噪音行）
    expect(
      normalizeTurnUsage(turn({ reasoningTokens: 0 })),
    ).not.toHaveProperty("reasoningTokens");
  });

  it("脏值归 0：NaN / Infinity / 负数 / 字符串 / 小数", () => {
    const got = normalizeTurnUsage({
      inputTokens: Number.NaN,
      outputTokens: Number.POSITIVE_INFINITY,
      cacheReadTokens: -5,
      cacheWriteTokens: "800",
      reasoningTokens: 12.6,
    });
    // 四个主字段全被打成 0 → 整条不落账
    expect(got).toBeNull();

    const partial = normalizeTurnUsage({
      inputTokens: 10.4,
      outputTokens: Number.NaN,
      cacheReadTokens: -1,
      cacheWriteTokens: null,
    });
    expect(partial).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("非对象 / 空 / 全 0 → null（不写一条全零的假记录）", () => {
    expect(normalizeTurnUsage(undefined)).toBeNull();
    expect(normalizeTurnUsage(null)).toBeNull();
    expect(normalizeTurnUsage("nope")).toBeNull();
    expect(normalizeTurnUsage({})).toBeNull();
    expect(
      normalizeTurnUsage({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBeNull();
  });
});

describe("addTurnUsage", () => {
  it("逐字段相加", () => {
    expect(addTurnUsage(turn(), turn())).toEqual({
      inputTokens: 2000,
      outputTokens: 200,
      cacheReadTokens: 1600,
      cacheWriteTokens: 300,
    });
  });

  it("reasoning 单边有值也累计上", () => {
    const sum = addTurnUsage(turn(), turn({ reasoningTokens: 7 }));
    expect(sum.reasoningTokens).toBe(7);
    expect(
      addTurnUsage(
        turn({ reasoningTokens: 3 }),
        turn({ reasoningTokens: 7 }),
      ).reasoningTokens,
    ).toBe(10);
  });

  it("零基线相加 = 原值", () => {
    expect(addTurnUsage(EMPTY_TURN_USAGE, turn())).toEqual(turn());
  });
});

describe("accumulateTokenUsage", () => {
  it("首轮：last = total = 本轮、turns=1", () => {
    const got = accumulateTokenUsage(undefined, turn(), 1000);
    expect(got.last).toEqual(turn());
    expect(got.total).toEqual(turn());
    expect(got.turns).toBe(1);
    expect(got.updatedAt).toBe(1000);
  });

  it("第二轮：last 覆盖、total 累加、turns+1", () => {
    const first = accumulateTokenUsage(undefined, turn(), 1000);
    const second = accumulateTokenUsage(
      first,
      turn({ inputTokens: 500, outputTokens: 50 }),
      2000,
    );
    expect(second.last.inputTokens).toBe(500);
    expect(second.total.inputTokens).toBe(1500);
    expect(second.total.outputTokens).toBe(150);
    expect(second.turns).toBe(2);
    expect(second.updatedAt).toBe(2000);
  });

  it("prev 脏（缺 total / turns 非法）时从零重建、不抛", () => {
    const got = accumulateTokenUsage(
      { turns: -3 } as never,
      turn(),
      1000,
    );
    expect(got.total).toEqual(turn());
    expect(got.turns).toBe(1);
  });
});

describe("shouldAttributeTurnToAction（turn 用量归属到 action 的规则）", () => {
  it("running：一律记（含旁路问答、含没传 runKind，沿用旧行为）", () => {
    expect(shouldAttributeTurnToAction("running")).toBe(true);
    expect(shouldAttributeTurnToAction("running", "task-first")).toBe(true);
    expect(shouldAttributeTurnToAction("running", "question")).toBe(true);
  });

  it("awaiting_ack / error：只有主线 run（task- 开头的 runKind）才记", () => {
    for (const status of ["awaiting_ack", "error"] as const) {
      for (const kind of [
        "task-first",
        "task-reconnect",
        "task-submit-followup",
        "task-ask-reply",
        "task-followup",
      ]) {
        expect(shouldAttributeTurnToAction(status, kind)).toBe(true);
      }
      // 旁路问答 / chat 链 / 没传 runKind：不记
      expect(shouldAttributeTurnToAction(status, "question")).toBe(false);
      expect(shouldAttributeTurnToAction(status, "chat-first")).toBe(false);
      expect(shouldAttributeTurnToAction(status)).toBe(false);
    }
  });

  it("completed / cancelled：不论 runKind 都不记（已收口的 action 不被迟到事件污染）", () => {
    for (const status of ["completed", "cancelled"] as const) {
      expect(shouldAttributeTurnToAction(status, "task-first")).toBe(false);
      expect(shouldAttributeTurnToAction(status)).toBe(false);
    }
  });
});
