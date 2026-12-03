/**
 * task-steer：task 侧的「插话」映射（run 句柄从 RunningTaskRecord.currentRun 取；没送达时分清「用户停了」与「系统换了 run」）
 *
 * 竞速内核（steer-race）的每一条腿见 tests/steer-race.test.ts；这里只钉 task 这一侧的几个口径：
 * - 能不能插话的判据（canSteerTaskRun）：只有登记了带 steer 的 run 句柄才算（pi 没有 steer、问一问 run 不登记句柄）；
 * - 收下 → delivered；没收下 → 按「用户有没有停」二选一：停了 = cancelled（作废）、没停 = followup（排回队首，至少一次）；
 * - 总期限内没落定 → timeout（不重发，由调用方说明）；用户停了则仍是 cancelled；
 * - 起手前已作废 / run 句柄没了，不往已作废的意图里发消息。
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SteerableRun } from "@/lib/server/steer-race";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-task-steer-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const { runningTasks } = await import("@/lib/server/task-stream");
const { canSteerTaskRun, steerTaskRun } = await import("@/lib/server/task-steer");
const { STEER_OUTCOME_DELIVERED, STEER_OUTCOME_FOLLOWUP } = await import(
  "@/lib/server/steer-race"
);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const TASK = "task_steer_unit";

const mkRun = () => {
  const steer = deferred<string>();
  const wait = deferred<{ status: string }>();
  const steerFn = vi.fn<(text: string) => Promise<string>>(() => steer.promise);
  const run: SteerableRun = { steer: steerFn, wait: vi.fn(() => wait.promise) };
  return { run, steer, wait, steerFn };
};

const register = (currentRun?: SteerableRun): void => {
  runningTasks.set(TASK, {
    instanceId: 1,
    agentId: "a",
    startedAt: Date.now(),
    startSnapshot: { title: "" },
    cancel: () => {},
    ...(currentRun ? { currentRun } : {}),
  });
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  runningTasks.clear();
  vi.restoreAllMocks();
});

describe("canSteerTaskRun：此刻有没有一条能插话的主线 run", () => {
  it("没有这个任务 / 没登记句柄（预登记、问一问 run）/ 句柄没有 steer（pi 等后端）→ 不能", () => {
    expect(canSteerTaskRun(TASK)).toBe(false);
    register();
    expect(canSteerTaskRun(TASK)).toBe(false);
    register({ wait: async () => ({ status: "finished" }) });
    expect(canSteerTaskRun(TASK)).toBe(false);
  });

  it("登记了带 steer 的句柄（Cursor 本地 run）→ 能", () => {
    register(mkRun().run);
    expect(canSteerTaskRun(TASK)).toBe(true);
  });
});

describe("steerTaskRun：起手", () => {
  it("入场时意图已作废（用户已停）→ cancelled，一个字都不往 run 里发", async () => {
    const { run, steerFn } = mkRun();
    register(run);
    await expect(steerTaskRun(TASK, "x", { isStale: () => true })).resolves.toBe("cancelled");
    expect(steerFn).not.toHaveBeenCalled();
  });

  it("受理到起手之间 run 没了 / 句柄没有 steer → followup（没送出去，排回队首）", async () => {
    await expect(steerTaskRun(TASK, "x", { isStale: () => false })).resolves.toBe("followup");
    register({ wait: async () => ({ status: "finished" }) });
    await expect(steerTaskRun(TASK, "x", { isStale: () => false })).resolves.toBe("followup");
  });
});

describe("steerTaskRun：落定的映射", () => {
  it("这一轮收下 → delivered（把原文交给 run.steer）", async () => {
    const { run, steer, steerFn } = mkRun();
    register(run);
    const p = steerTaskRun(TASK, "插一句", { isStale: () => false });
    expect(steerFn).toHaveBeenCalledWith("插一句");
    steer.resolve(STEER_OUTCOME_DELIVERED);
    await expect(p).resolves.toBe("delivered");
  });

  it("收下之后用户才停：以收下为准，仍是 delivered（消息确实送到了）", async () => {
    const { run, steer } = mkRun();
    register(run);
    let stale = false;
    const p = steerTaskRun(TASK, "x", { isStale: () => stale });
    stale = true;
    steer.resolve(STEER_OUTCOME_DELIVERED);
    await expect(p).resolves.toBe("delivered");
  });

  it("SDK 说没收下、要当普通后续消息（revert_to_followup）：没停 → followup；停了 → cancelled", async () => {
    const a = mkRun();
    register(a.run);
    const pa = steerTaskRun(TASK, "x", { isStale: () => false });
    a.steer.resolve(STEER_OUTCOME_FOLLOWUP);
    await expect(pa).resolves.toBe("followup");

    const b = mkRun();
    register(b.run);
    let stale = false;
    const pb = steerTaskRun(TASK, "x", { isStale: () => stale });
    stale = true;
    b.steer.resolve(STEER_OUTCOME_FOLLOWUP);
    await expect(pb).resolves.toBe("cancelled");
  });

  it("steer 被拒绝 → followup（宁可偶尔重复也不丢）并记 warn；用户停了 → cancelled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = mkRun();
    register(a.run);
    const pa = steerTaskRun(TASK, "x", { isStale: () => false });
    a.steer.reject(new Error("steer 被拒"));
    await expect(pa).resolves.toBe("followup");
    expect(warn).toHaveBeenCalled();

    const b = mkRun();
    register(b.run);
    let stale = false;
    const pb = steerTaskRun(TASK, "x", { isStale: () => stale });
    stale = true;
    b.steer.reject(new Error("steer 被拒"));
    await expect(pb).resolves.toBe("cancelled");
  });

  it("run.steer 同步抛错 → followup（降级成普通后续消息）", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    register({
      steer: () => {
        throw new Error("同步炸了");
      },
      wait: () => new Promise(() => {}),
    });
    await expect(steerTaskRun(TASK, "x", { isStale: () => false })).resolves.toBe("followup");
  });

  it("run 自然结束、steer 迟迟没落定（宽限后）：没停 → followup；用户停了（run 被取消）→ cancelled", async () => {
    const a = mkRun();
    register(a.run);
    const pa = steerTaskRun(TASK, "x", { isStale: () => false, settleGraceMs: 100 });
    a.wait.resolve({ status: "finished" });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pa).resolves.toBe("followup");

    const b = mkRun();
    register(b.run);
    let stale = false;
    const pb = steerTaskRun(TASK, "x", { isStale: () => stale, settleGraceMs: 100 });
    stale = true;
    b.wait.resolve({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pb).resolves.toBe("cancelled");
  });

  it("系统换了 run（重连 / 压缩续接，opGen 不变）：没停 → followup，不是 cancelled", async () => {
    // 「换 run」在 task 侧表现为旧 run 的 wait 以 error / finished 落定而 opGen 没动：isStale 恒假
    const a = mkRun();
    register(a.run);
    const p = steerTaskRun(TASK, "x", { isStale: () => false, settleGraceMs: 10 });
    a.wait.resolve({ status: "error" });
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toBe("followup");
  });

  it("总期限内没落定 → timeout（不重发：稍后仍可能被收下）；用户停了则是 cancelled", async () => {
    const a = mkRun();
    register(a.run);
    const pa = steerTaskRun(TASK, "x", { isStale: () => false, totalTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pa).resolves.toBe("timeout");

    const b = mkRun();
    register(b.run);
    let stale = false;
    const pb = steerTaskRun(TASK, "x", { isStale: () => stale, totalTimeoutMs: 1000 });
    stale = true;
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pb).resolves.toBe("cancelled");
  });
});
