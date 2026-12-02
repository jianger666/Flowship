/**
 * useStopControl：停止键的控制层（chat / task 共用）。
 *
 * 要钉的是「受理前点停止」那个时序坑：回车后服务端受理前有 1.3–6.7s 窗口，这时直接 stop 会撞
 * 「stop 把会话关了 → 随后 send 起新会话重放消息」的竞态（用户点了停止、AI 却被重新拉起来）。
 * 所以窗口里的停止只登记意图、停止键转圈，等这次提交落地再兑现。task 以前完全没有这套（窗口里没有停止键），
 * 现在两边同一个 hook——用 tests/helpers/react-hook-stub.ts 的槽位桩真跑 hook。
 */
import { describe, expect, it, vi } from "vitest";

import { useStopControl, type UseStopControlOptions } from "@/hooks/use-stop-control";

import { createHookHarness } from "./helpers/react-hook-stub";

const setup = (over: Partial<UseStopControlOptions> = {}) => {
  const h = createHookHarness({ memoCallbacks: true });
  const world = { submitting: false, runActive: false, alive: true, taskId: "t1" };
  const stopCore = vi.fn(async () => true);
  const confirmStop = vi.fn(async () => true);
  const render = () =>
    h.render(() =>
      useStopControl({
        taskId: world.taskId,
        stopCore,
        confirmStop,
        isSubmitting: () => world.submitting,
        isRunActive: () => world.runActive,
        isAlive: () => world.alive,
        ...over,
      }),
    );
  let ctl = render();
  h.flushEffects();
  return {
    world,
    stopCore,
    confirmStop,
    /** 重新 render 拿最新快照（setState 不会自动重渲，和真 React 一致） */
    get ctl() {
      ctl = render();
      h.flushEffects();
      return ctl;
    },
    h,
  };
};

describe("useStopControl：run 已在跑 / 没有提交在飞 → 现在就停", () => {
  it("先确认再停；停的过程中 stopping 为真，停完复位", async () => {
    const t = setup();
    t.world.runActive = true;
    let release!: (ok: boolean) => void;
    t.stopCore.mockImplementationOnce(
      () => new Promise<boolean>((r) => (release = r)),
    );
    const pending = t.ctl.handleStop();
    // confirm 是异步的：让它先落定、进入 stopCore
    await vi.waitFor(() => expect(t.stopCore).toHaveBeenCalledTimes(1));
    expect(t.confirmStop).toHaveBeenCalledTimes(1);
    expect(t.ctl.stopping).toBe(true);
    release(true);
    await pending;
    expect(t.ctl.stopping).toBe(false);
  });

  it("用户在确认框点取消：不停", async () => {
    const t = setup();
    t.world.runActive = true;
    t.confirmStop.mockResolvedValueOnce(false);
    await t.ctl.handleStop();
    expect(t.stopCore).not.toHaveBeenCalled();
    expect(t.ctl.stopping).toBe(false);
  });

  it("没配 confirmStop（chat）：直接停", async () => {
    const t = setup({ confirmStop: undefined });
    t.world.runActive = true;
    await t.ctl.handleStop();
    expect(t.stopCore).toHaveBeenCalledTimes(1);
  });

  it("排队发送（run 本来就在跑、提交还在飞）：run 已被取消闭包持有，直接停，不延迟", async () => {
    const t = setup();
    t.world.runActive = true;
    t.world.submitting = true;
    await t.ctl.handleStop();
    expect(t.confirmStop).toHaveBeenCalledTimes(1);
    expect(t.stopCore).toHaveBeenCalledTimes(1);
  });

  it("stopCore 失败：stopping 照样复位（失败 toast 是 stopCore 自己的事）", async () => {
    const t = setup();
    t.world.runActive = true;
    t.stopCore.mockResolvedValueOnce(false);
    await t.ctl.handleStop();
    expect(t.ctl.stopping).toBe(false);
  });
});

describe("useStopControl：提交窗口里点停止 → 登记意图、等落地再兑现", () => {
  it("窗口里（提交在飞、run 还没起来）：不确认、不停，停止键转圈", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    expect(t.confirmStop).not.toHaveBeenCalled(); // 窗口里没有 run，没什么可确认的
    expect(t.stopCore).not.toHaveBeenCalled();
    expect(t.ctl.stopping).toBe(true);
  });

  it("消息被服务端接住（accepted）：兑现这次停止", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    await t.ctl.settleAfterSend(true);
    expect(t.stopCore).toHaveBeenCalledTimes(1);
    expect(t.ctl.stopping).toBe(false);
  });

  it("消息没发出去（被拒 / 状态不明）：没有 run 可停——只收掉转圈，不落一条多余的停止", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    await t.ctl.settleAfterSend(false);
    expect(t.stopCore).not.toHaveBeenCalled();
    expect(t.ctl.stopping).toBe(false);
  });

  it("任务已经没了（被删 / 切走）：同样只收转圈，stop 只会 404 弹一条多余的错", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    t.world.alive = false;
    await t.ctl.settleAfterSend(true);
    expect(t.stopCore).not.toHaveBeenCalled();
    expect(t.ctl.stopping).toBe(false);
  });

  it("没登记过停止意图时，发送落定什么都不做", async () => {
    const t = setup();
    await t.ctl.settleAfterSend(true);
    await t.ctl.settleAfterSend(false);
    expect(t.stopCore).not.toHaveBeenCalled();
  });

  it("已经登记过再点停止：静默（同帧连点不叠加）", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    await t.ctl.handleStop();
    await t.ctl.settleAfterSend(true);
    expect(t.stopCore).toHaveBeenCalledTimes(1);
  });

  it("兑现只发生一次：落定后再来一次发送落定不会重复停", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    await t.ctl.settleAfterSend(true);
    await t.ctl.settleAfterSend(true);
    expect(t.stopCore).toHaveBeenCalledTimes(1);
  });

  it("确认框开着的这段时间状态变成了提交窗口：确认后重判，改为登记而不是硬停", async () => {
    const t = setup();
    t.world.runActive = true; // 点停止那一刻 run 在跑 → 弹确认
    let answer!: (ok: boolean) => void;
    t.confirmStop.mockImplementationOnce(() => new Promise<boolean>((r) => (answer = r)));
    const pending = t.ctl.handleStop();
    // 确认框开着：run 收尾了，用户又发了一条新消息（提交在飞、run 还没起来）
    t.world.runActive = false;
    t.world.submitting = true;
    answer(true);
    await pending;
    expect(t.stopCore).not.toHaveBeenCalled();
    expect(t.ctl.stopping).toBe(true);
    await t.ctl.settleAfterSend(true);
    expect(t.stopCore).toHaveBeenCalledTimes(1);
  });

  it("切任务：上个任务登记的意图作废，不会让新任务的第一条消息一落地就被停掉", async () => {
    const t = setup();
    t.world.submitting = true;
    await t.ctl.handleStop();
    expect(t.ctl.stopping).toBe(true);
    t.world.taskId = "t2";
    t.world.submitting = false;
    // 切任务：taskId 变 → effect 重置
    void t.ctl;
    expect(t.ctl.stopping).toBe(false);
    await t.ctl.settleAfterSend(true);
    expect(t.stopCore).not.toHaveBeenCalled();
  });
});

describe("useStopControl.stopNow：先停再做别的事的内部流程（编辑回退）", () => {
  it("不确认、不延迟，直接停；返回 stopCore 的结果", async () => {
    const t = setup();
    t.world.submitting = true; // 就算在提交窗口也不延迟（调用方自己保证语境）
    t.stopCore.mockResolvedValueOnce(false);
    expect(await t.ctl.stopNow()).toBe(false);
    expect(t.confirmStop).not.toHaveBeenCalled();
    expect(t.stopCore).toHaveBeenCalledTimes(1);
  });
});

describe("useStopControl：回调身份稳定", () => {
  it("调用方每次 render 传新闭包，handleStop / settleAfterSend / stopNow 引用不变", () => {
    const t = setup();
    const a = t.ctl;
    const b = t.ctl;
    expect(b.handleStop).toBe(a.handleStop);
    expect(b.settleAfterSend).toBe(a.settleAfterSend);
    expect(b.stopNow).toBe(a.stopNow);
  });
});
