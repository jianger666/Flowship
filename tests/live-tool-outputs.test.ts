/**
 * V4-04：shell 直播输出（ephemeral tool_output_delta）的收集逻辑。
 *
 * 之前只有 chat-view 在收、task 页直接 `return` 丢掉，几分钟的 `pnpm build/test`
 * 在 task 页只有转圈 + 「等待输出…」。现在收集逻辑抽成纯函数（reduceLiveToolOutputs）
 * + 薄 hook（useLiveToolOutputs），住在 SmoothEventStream 里，chat / task 两种会话形态共用。
 *
 * UI 行为在 node 环境跑不起来（见 vitest.config.ts），所以：
 *   - 收集 / 清理语义：纯函数测试；
 *   - 「两种形态真的接上了」：帧 → 缓冲的接线已收进 lib/conversation-live（absorb ephemeral 帧 / done 释放 latch 时清 /
 *     切任务清），行为见 tests/conversation-live.test.ts、tests/use-conversation-live.test.ts。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  affectsLiveToolOutputs,
  reduceLiveToolOutputs,
} from "../src/lib/live-tool-outputs";
import type { TaskEvent } from "../src/lib/types";

/** 与 shell-output-bridge 真实发出的 ephemeral 帧同形 */
const delta = (callId: string, chunk: string): TaskEvent => ({
  id: `ephemeral_tod_${callId}_1`,
  ts: 1,
  kind: "tool_output_delta",
  text: "",
  meta: { callId, chunk },
});

const toolResult = (callId: string): TaskEvent => ({
  id: `res_${callId}`,
  ts: 2,
  kind: "tool_result",
  text: "工具完成 shell",
  meta: { callId, name: "shell", status: "success", output: "done" },
});

describe("reduceLiveToolOutputs", () => {
  it("delta 按 callId 累积；不同 callId 互不串", () => {
    let s = reduceLiveToolOutputs({}, delta("a", "line1\n"));
    s = reduceLiveToolOutputs(s, delta("b", "other\n"));
    s = reduceLiveToolOutputs(s, delta("a", "line2\n"));
    expect(s).toEqual({ a: "line1\nline2\n", b: "other\n" });
  });

  it("只留尾部 20 行（长时间 build 不让内存 / DOM 无限涨）", () => {
    const many = Array.from({ length: 50 }, (_, i) => `row ${i}`).join("\n");
    const s = reduceLiveToolOutputs({}, delta("a", many));
    const lines = s.a!.split("\n");
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("row 30");
    expect(lines[19]).toBe("row 49");
  });

  it("tool_result 到达 → 清掉该 callId 的直播缓冲，其它 callId 保留", () => {
    const s = reduceLiveToolOutputs(
      { a: "x", b: "y" },
      toolResult("a"),
    );
    expect(s).toEqual({ b: "y" });
  });

  it("没有对应缓冲的 tool_result / 无关事件 → 原引用返回（React 不重渲染）", () => {
    const prev = { a: "x" };
    expect(reduceLiveToolOutputs(prev, toolResult("zzz"))).toBe(prev);
    const assistant: TaskEvent = {
      id: "m1",
      ts: 3,
      kind: "assistant_message",
      text: "hi",
    };
    expect(reduceLiveToolOutputs(prev, assistant)).toBe(prev);
    // 没有 callId / chunk 的残缺 ephemeral 帧：不污染缓冲
    expect(
      reduceLiveToolOutputs(prev, {
        id: "ephemeral_tod_x_1",
        ts: 1,
        kind: "tool_output_delta",
        text: "",
        meta: {},
      }),
    ).toBe(prev);
  });

  it("不改入参（React state 不可变）", () => {
    const prev = Object.freeze({ a: "x" });
    expect(() => reduceLiveToolOutputs(prev, delta("a", "y"))).not.toThrow();
    expect(() => reduceLiveToolOutputs(prev, toolResult("a"))).not.toThrow();
    expect(prev).toEqual({ a: "x" });
  });
});

describe("affectsLiveToolOutputs", () => {
  it("只有 ephemeral delta 与 tool_result 会动直播缓冲，其它事件不必白调 setState", () => {
    expect(affectsLiveToolOutputs(delta("a", "x"))).toBe(true);
    expect(affectsLiveToolOutputs(toolResult("a"))).toBe(true);
    expect(
      affectsLiveToolOutputs({ id: "m", ts: 1, kind: "assistant_message", text: "" }),
    ).toBe(false);
    expect(
      affectsLiveToolOutputs({ id: "c", ts: 1, kind: "tool_call", text: "调用 shell" }),
    ).toBe(false);
  });
});

/** 源码契约：hook 本身（稳定回调 / 复用纯函数） */
describe("useLiveToolOutputs hook（源码契约）", () => {
  const srcDir = path.resolve(import.meta.dirname, "..", "src");
  const read = (...segments: string[]): string =>
    readFileSync(path.join(srcDir, ...segments), "utf-8");
  const stripComments = (source: string): string =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("hook 本身：稳定回调（切任务 effect 依赖它不能每帧重跑）、复用纯函数", () => {
    const hook = stripComments(read("hooks", "use-live-tool-outputs.ts"));
    expect(hook).toContain("reduceLiveToolOutputs");
    expect(hook).toContain("affectsLiveToolOutputs");
    expect(hook.match(/useCallback\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  // 「liveToolOutputs 不进 activeStatus 的 memo / statusEvents 的依赖」原由 tests/event-stream-scroll-contract.test.ts 钉着
  // （2026-11-30 随文本钉子测试删除，现在没有测试守）；改 event-stream.tsx 时注意别把它放进那两处依赖。
});
