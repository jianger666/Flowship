/**
 * 对话能力登记表（lib/conversation-capabilities）：
 * chat / task「功能有没有」只认这一张表。类型层（tsc）已强制每项必须表态；这里管运行期的几条底线：
 * 形状、理由、两边都解析得出、不可被改动，以及已登记能力的具体取值。
 */
import { describe, expect, it } from "vitest";

import {
  CAPABILITY_SPECS,
  capabilitiesOf,
  listCapabilityDiffs,
  type CapabilitySpec,
} from "@/lib/conversation-capabilities";

const specs = Object.entries(CAPABILITY_SPECS) as Array<
  [string, CapabilitySpec<unknown>]
>;

describe("对话能力登记表：形状", () => {
  it("每一项要么 { both }，要么 { chat, task, why }——不允许半截", () => {
    for (const [key, spec] of specs) {
      const keys = Object.keys(spec).sort();
      const isBoth = keys.length === 1 && keys[0] === "both";
      const isDiff =
        keys.length === 3 &&
        keys[0] === "chat" &&
        keys[1] === "task" &&
        keys[2] === "why";
      expect(isBoth || isDiff, `能力 ${key} 的登记形状不合法：${keys.join(",")}`).toBe(
        true,
      );
    }
  });

  it("有差异的项必须带像样的理由（不是占位）", () => {
    for (const d of listCapabilityDiffs()) {
      expect(
        d.why.trim().length,
        `能力 ${d.key} 有差异却没写理由（或理由太短）`,
      ).toBeGreaterThanOrEqual(10);
    }
  });

  it("有差异的项两边取值确实不同——相同就该写成 { both }", () => {
    for (const d of listCapabilityDiffs()) {
      expect(
        Object.is(d.chat, d.task),
        `能力 ${d.key} 两边取值相同，请改成 { both }`,
      ).toBe(false);
    }
  });
});

describe("对话能力登记表：解析", () => {
  it("两种形态都解析出全部能力、且没有 undefined", () => {
    const keys = specs.map(([k]) => k).sort();
    for (const kind of ["chat", "task"] as const) {
      const caps = capabilitiesOf(kind);
      expect(Object.keys(caps).sort()).toEqual(keys);
      for (const k of keys) {
        expect((caps as Record<string, unknown>)[k]).not.toBeUndefined();
      }
    }
  });

  it("返回的是冻结的模块级常量（引用稳定，可进 memo 依赖；谁也改不了）", () => {
    expect(capabilitiesOf("chat")).toBe(capabilitiesOf("chat"));
    expect(Object.isFrozen(capabilitiesOf("task"))).toBe(true);
    expect(() => {
      (capabilitiesOf("task") as Record<string, unknown>).thinkingLive = false;
    }).toThrow();
  });
});

describe("对话能力登记表：已登记的能力", () => {
  it("thinkingLive：两边都开（task 不再缺思考实时态）", () => {
    expect(capabilitiesOf("chat").thinkingLive).toBe(true);
    expect(capabilitiesOf("task").thinkingLive).toBe(true);
  });

  it("rewind：chat 独有（回退靠 chat 的文件检查点与 /rewind 路由）", () => {
    expect(capabilitiesOf("chat").rewind).toBe(true);
    expect(capabilitiesOf("task").rewind).toBe(false);
  });

  it("sendNowSteer：chat 能插话，task 只有打断重发（task-runner 没有 steer 基础设施）", () => {
    expect(capabilitiesOf("chat").sendNowSteer).toBe(true);
    expect(capabilitiesOf("task").sendNowSteer).toBe(false);
  });
});

/**
 * 差异清单的「棘轮」：chat / task 之间**有意为之**的差异全在这里，新增一项必须来改这个数组——
 * 也就是必须在代码评审里被看见、并且已经在登记表里写好了 why。
 * 「某个对话功能只有一边有」不改这里就过不了测试；「忘了接」不是理由，是要补的洞（见登记表文件头）。
 * 要删一项（把差异补齐成 { both }）同理：同步改这里。
 */
describe("对话能力登记表：差异清单的棘轮", () => {
  it("有差异的能力恰好是这几项", () => {
    expect(
      listCapabilityDiffs()
        .map((d) => d.key)
        .sort(),
    ).toEqual(["rewind", "sendNowSteer"]);
  });
});
