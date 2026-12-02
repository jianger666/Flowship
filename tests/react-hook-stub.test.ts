/**
 * hook 桩自己的行为（第三十六轮 review P2-5「hook 测试桩有盲区」）。
 *
 * 24 个测试文件靠这个桩在 node 里真跑 hook。它不是真 React——桩和真 React 在哪里不一样，就是这批测试在哪里「看起来对、其实没测到」。
 * 评审点名了三处，这里把桩补到与真 React 一致并钉住：
 *  1. effect 次序：一次 commit 里**先全拆（所有要重跑的 cleanup）后全装（setup）**。逐个交错的老桩会让「后一个 effect 的 cleanup
 *     抹掉前一个 effect 的 setup」这类 bug 隐形（它在真 React 里不会发生；反过来，真 React 里会发生的次序 bug 它也复现不出）；
 *  2. useMemo / useCallback 记忆：`memoCallbacks: true` 时按 deps 记忆，才测得出「依赖抖动」（deps 里放了每次 render 都变的东西）；
 *  3. StrictMode：开发期的「装 → 拆 → 再装」——订阅 / 认领 / 定时器类 effect 必须扛得住。
 */
// 依赖数组本身就是被测对象：下面的 effect / useMemo 故意写成「依赖不全 / 复杂表达式」来观察桩怎么按 deps 重跑，不是笔误
/* eslint-disable react-hooks/exhaustive-deps */
import { describe, expect, it, vi } from "vitest";

import React from "react";

import { createHookHarness } from "./helpers/react-hook-stub";

describe("effect 次序：先全拆后全装（与真 React 的被动 effect 阶段一致）", () => {
  it("同一个 hook 里两个 effect 同时重跑：cleanup 全部先于 setup", () => {
    const log: string[] = [];
    const h = createHookHarness();
    const useTwo = (key: string) => {
      React.useEffect(() => {
        log.push(`A-setup:${key}`);
        return () => {
          log.push(`A-cleanup:${key}`);
        };
      }, [key]);
      React.useEffect(() => {
        log.push(`B-setup:${key}`);
        return () => {
          log.push(`B-cleanup:${key}`);
        };
      }, [key]);
    };

    h.render(() => useTwo("1"));
    h.flushEffects();
    log.length = 0;

    h.render(() => useTwo("2"));
    h.flushEffects();
    // 老桩是 A-cleanup, A-setup, B-cleanup, B-setup（交错）——B 的 cleanup 会发生在 A 的 setup 之后
    expect(log).toEqual(["A-cleanup:1", "B-cleanup:1", "A-setup:2", "B-setup:2"]);
  });

  it("后声明的 effect 的 cleanup 不能抹掉先声明的 effect 刚做的事（use-task-channel 切任务 + 认领的次序）", () => {
    const h = createHookHarness();
    const useClaimThenReset = (taskId: string, state: { submitting: boolean }) => {
      // 认领：新任务有在飞发送 → submitting = true
      React.useEffect(() => {
        if (taskId === "B") state.submitting = true;
      }, [taskId]);
      // 切任务：上一个任务的提交态归零（在 cleanup 里做）
      React.useEffect(() => {
        return () => {
          state.submitting = false;
        };
      }, [taskId]);
    };
    const state = { submitting: false };
    h.render(() => useClaimThenReset("A", state));
    h.flushEffects();
    h.render(() => useClaimThenReset("B", state));
    h.flushEffects();
    // 真 React：先拆（submitting=false）再装（认领 → true）。交错的老桩会得到 false
    expect(state.submitting).toBe(true);
  });

  it("没变的 effect 不重跑、也不跑它的 cleanup", () => {
    const setup = vi.fn();
    const cleanup = vi.fn();
    const h = createHookHarness();
    const use = (dep: number, other: number) => {
      React.useEffect(() => {
        setup(dep);
        return cleanup;
      }, [dep]);
      void other;
    };
    h.render(() => use(1, 1));
    h.flushEffects();
    h.render(() => use(1, 2));
    h.flushEffects();
    expect(setup).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
    h.unmount();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe("memoCallbacks：useCallback / useMemo 按 deps 记忆", () => {
  it("默认不记忆（老用例的语义）；开了之后 deps 不变返回同一个、变了才重算", () => {
    const compute = vi.fn((n: number) => ({ n }));
    const useIt = (n: number) => {
      const cb = React.useCallback(() => n, [n]);
      const memo = React.useMemo(() => compute(n), [n]);
      return { cb, memo };
    };

    const plain = createHookHarness();
    const p1 = plain.render(() => useIt(1));
    const p2 = plain.render(() => useIt(1));
    expect(p2.cb).not.toBe(p1.cb);
    expect(p2.memo).not.toBe(p1.memo);

    compute.mockClear();
    const memoed = createHookHarness({ memoCallbacks: true });
    const m1 = memoed.render(() => useIt(1));
    const m2 = memoed.render(() => useIt(1));
    expect(m2.cb).toBe(m1.cb);
    expect(m2.memo).toBe(m1.memo);
    expect(compute).toHaveBeenCalledTimes(1);
    const m3 = memoed.render(() => useIt(2));
    expect(m3.cb).not.toBe(m1.cb);
    expect(m3.memo).toEqual({ n: 2 });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("依赖抖动：effect 依赖一个每次都新建的 useMemo 结果 → 每次 render 都重跑（记忆开了才暴露）", () => {
    const setup = vi.fn();
    const useBad = () => {
      // 没给 deps 的 useMemo 每次重算（真 React 也是）；有 deps 但里面放了每次新建的对象同理
      const obj = React.useMemo(() => ({}), [{}]);
      React.useEffect(() => {
        setup();
      }, [obj]);
    };
    const h = createHookHarness({ memoCallbacks: true });
    h.render(() => useBad());
    h.flushEffects();
    h.render(() => useBad());
    h.flushEffects();
    expect(setup).toHaveBeenCalledTimes(2);
  });
});

describe("strictRemount：开发期 StrictMode 的「装 → 拆 → 再装」", () => {
  it("全部 cleanup 先跑、再把全部 setup 再跑一遍；state / ref 保留", () => {
    const log: string[] = [];
    const h = createHookHarness();
    const use = () => {
      const [n] = React.useState(7);
      const ref = React.useRef("kept");
      React.useEffect(() => {
        log.push(`A-setup:${n}:${ref.current}`);
        return () => {
          log.push("A-cleanup");
        };
      }, []);
      React.useEffect(() => {
        log.push("B-setup");
        return () => {
          log.push("B-cleanup");
        };
      }, []);
    };
    h.render(use);
    h.flushEffects();
    expect(log).toEqual(["A-setup:7:kept", "B-setup"]);
    log.length = 0;
    h.strictRemount();
    expect(log).toEqual(["A-cleanup", "B-cleanup", "A-setup:7:kept", "B-setup"]);
    // 之后真卸载只拆最近一次装的
    log.length = 0;
    h.unmount();
    expect(log).toEqual(["A-cleanup", "B-cleanup"]);
  });

  it("订阅类 effect 经得起双挂载：重装之后恰好一个活订阅", () => {
    let live = 0;
    const h = createHookHarness();
    const useSub = () => {
      React.useEffect(() => {
        live += 1;
        return () => {
          live -= 1;
        };
      }, []);
    };
    h.render(useSub);
    h.flushEffects();
    h.strictRemount();
    expect(live).toBe(1);
    h.unmount();
    expect(live).toBe(0);
  });
});
