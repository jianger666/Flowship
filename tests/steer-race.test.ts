/**
 * steer-race：`run.steer()` 的「发起 + 等落定」竞速内核（chat-runner / task-steer 共用）
 *
 * 守的是竞速的每一条腿——谁先到谁说了算，且竞速一结束定时器 / 外部唤醒登记都要清干净：
 * - steer 自己落定（收下 / 要求当后续消息 / 拒绝）；
 * - run 先结束：给宽限，宽限内 steer 落定以 steer 为准，超时按 run 终态收尾；
 * - 外部唤醒（chat 的自动重连摘实例）；
 * - 总期限兜底。
 * chat 一侧的映射语义由 tests/chat-steer*.test.ts 钉；task 一侧见 tests/task-steer.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  raceSteer,
  STEER_OUTCOME_DELIVERED,
  STEER_OUTCOME_FOLLOWUP,
  STEER_SETTLE_GRACE_MS,
  STEER_TOTAL_TIMEOUT_MS,
  type SteerableRun,
} from "@/lib/server/steer-race";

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

/** 假 run：steer / wait 都由测试手动落定 */
const mkRun = () => {
  const steer = deferred<string>();
  const wait = deferred<{ status: string }>();
  const steerFn = vi.fn<(text: string) => Promise<string>>(() => steer.promise);
  const run: SteerableRun = { steer: steerFn, wait: vi.fn(() => wait.promise) };
  return { run, steer, wait, steerFn };
};

/** 竞速是否已经落定（不 await 它本身，免得挂住） */
const track = <T>(p: Promise<T>): { settled: () => boolean } => {
  let done = false;
  void p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return { settled: () => done };
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("raceSteer：默认参数", () => {
  it("宽限 5 秒、总期限 30 分钟（chat / task 两边共用同一份）", () => {
    expect(STEER_SETTLE_GRACE_MS).toBe(5000);
    expect(STEER_TOTAL_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });
});

describe("raceSteer：steer 自己落定", () => {
  it("收下（complete_delivered）→ outcome；把原文交给 run.steer；定时器清干净", async () => {
    const { run, steer, steerFn } = mkRun();
    const p = raceSteer(run, "插一句");
    expect(steerFn).toHaveBeenCalledWith("插一句");
    steer.resolve(STEER_OUTCOME_DELIVERED);
    await expect(p).resolves.toEqual({ kind: "outcome", outcome: STEER_OUTCOME_DELIVERED });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("要求当普通后续消息（revert_to_followup）→ outcome 原样交给调用方映射", async () => {
    const { run, steer } = mkRun();
    const p = raceSteer(run, "x");
    steer.resolve(STEER_OUTCOME_FOLLOWUP);
    await expect(p).resolves.toEqual({ kind: "outcome", outcome: STEER_OUTCOME_FOLLOWUP });
  });

  it("steer 被拒绝（reject）→ error（带原因）；不抛", async () => {
    const { run, steer } = mkRun();
    const boom = new Error("steer 被拒");
    const p = raceSteer(run, "x");
    steer.reject(boom);
    await expect(p).resolves.toEqual({ kind: "error", err: boom });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("run.steer 同步抛错 → sync_throw（steer 没发出去，调用方降级）；不留定时器", async () => {
    const boom = new Error("同步炸了");
    const run: SteerableRun = {
      steer: () => {
        throw boom;
      },
      wait: () => new Promise(() => {}),
    };
    await expect(raceSteer(run, "x")).resolves.toEqual({ kind: "sync_throw", err: boom });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("run 上没有 steer（pi 等后端）→ unsupported，且根本没去等 run.wait", async () => {
    const wait = vi.fn(() => new Promise<{ status: string }>(() => {}));
    await expect(raceSteer({ wait }, "x")).resolves.toEqual({ kind: "unsupported" });
    expect(wait).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("raceSteer：run 先结束", () => {
  it("run 结束后 steer 仍不落定：等满宽限才按 run 终态收尾（宽限没到不提前下结论）", async () => {
    const { run, wait } = mkRun();
    const p = raceSteer(run, "x", { settleGraceMs: 1000 });
    const t = track(p);
    wait.resolve({ status: "finished" });
    await vi.advanceTimersByTimeAsync(999);
    expect(t.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toEqual({ kind: "ended", status: "finished" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("宽限内 steer 落定：以 steer 的结局为准（run 终态不抢答）", async () => {
    const { run, steer, wait } = mkRun();
    const p = raceSteer(run, "x", { settleGraceMs: 1000 });
    wait.resolve({ status: "finished" });
    await vi.advanceTimersByTimeAsync(500);
    steer.resolve(STEER_OUTCOME_DELIVERED);
    await expect(p).resolves.toEqual({ kind: "outcome", outcome: STEER_OUTCOME_DELIVERED });
    // 宽限计时器也得被清掉，不留悬挂
    expect(vi.getTimerCount()).toBe(0);
  });

  it("被停止（cancelled）的终态原样带回，调用方据此分清「用户停了」与「自然收尾」", async () => {
    const { run, wait } = mkRun();
    const p = raceSteer(run, "x", { settleGraceMs: 10 });
    wait.resolve({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toEqual({ kind: "ended", status: "cancelled" });
  });

  it("run.wait 自己拒绝（断流 / 取消后挂不住）：当 error 终态，同样走宽限", async () => {
    const { run, wait } = mkRun();
    const p = raceSteer(run, "x", { settleGraceMs: 10 });
    wait.reject(new Error("wait 炸了"));
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toEqual({ kind: "ended", status: "error" });
  });
});

describe("raceSteer：外部唤醒与总期限", () => {
  it("外部唤醒（registerReplacedWake）→ replaced；注销函数被调用一次", async () => {
    const { run } = mkRun();
    let wake: (() => void) | undefined;
    const unregister = vi.fn();
    const p = raceSteer(run, "x", {
      registerReplacedWake: (w) => {
        wake = w;
        return unregister;
      },
    });
    expect(wake).toBeTypeOf("function");
    expect(unregister).not.toHaveBeenCalled();
    wake!();
    await expect(p).resolves.toEqual({ kind: "replaced" });
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("别的腿先到时同样注销唤醒登记（不留悬挂的登记）", async () => {
    const { run, steer } = mkRun();
    const unregister = vi.fn();
    const p = raceSteer(run, "x", { registerReplacedWake: () => unregister });
    steer.resolve(STEER_OUTCOME_DELIVERED);
    await p;
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it("总期限：steer / run.wait / 外部唤醒都没落定 → timeout", async () => {
    const { run } = mkRun();
    const p = raceSteer(run, "x", { totalTimeoutMs: 5000 });
    const t = track(p);
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toEqual({ kind: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("默认总期限 30 分钟：到点之前一直悬着", async () => {
    const { run } = mkRun();
    const p = raceSteer(run, "x");
    const t = track(p);
    await vi.advanceTimersByTimeAsync(STEER_TOTAL_TIMEOUT_MS - 1);
    expect(t.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toEqual({ kind: "timeout" });
  });
});

describe("raceSteer：定时器不拖住进程退出", () => {
  it("总期限（steer 悬着时最长挂 30 分钟）与宽限两个计时器创建后都 unref，同 run-wait.ts 的宽限计时器", async () => {
    // 包一层 setTimeout：记下 raceSteer 创建的每个计时器，并在它们身上挂 unref 的 spy（调用穿透）
    const fakeSetTimeout = globalThis.setTimeout;
    const unrefSpies: Array<{ mock: { calls: unknown[][] } }> = [];
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const timer = fakeSetTimeout(...args);
      unrefSpies.push(vi.spyOn(timer, "unref"));
      return timer;
    }) as typeof setTimeout);
    try {
      const { run, wait } = mkRun();
      const p = raceSteer(run, "x", { settleGraceMs: 10, totalTimeoutMs: 1000 });
      wait.resolve({ status: "finished" });
      await vi.advanceTimersByTimeAsync(10);
      await expect(p).resolves.toEqual({ kind: "ended", status: "finished" });
      // 两个计时器：总期限（一开始就建）+ 宽限（run 结束后才建），都 unref 了
      expect(unrefSpies).toHaveLength(2);
      for (const spy of unrefSpies) expect(spy.mock.calls).toHaveLength(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
