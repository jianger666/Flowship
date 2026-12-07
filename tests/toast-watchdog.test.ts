/**
 * toast 看门狗（src/lib/toast-watchdog.ts）：sonner 的自动消失被卡住时的兜底。
 * 用户 2026-12-03：「已归档的这个消息就一直卡在这儿了」。库内部的状态机（悬停 / 按下才暂停、靠 mouseleave / pointerup 复位）
 * 在 node 里没有 DOM 测不了，所以这里测看门狗自己的判断与轮询；
 * Toaster 的接线（行为测试）见 tests/toast-watchdog-wiring.test.ts，看门狗对 sonner 行为的假设（真 sonner）见 tests/toast-sonner-contract.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  TOAST_DEFAULT_DURATION_MS,
  TOAST_WATCHDOG_GRACE_MS,
  TOAST_WATCHDOG_HARD_EXTRA_MS,
  TOAST_WATCHDOG_POLL_MS,
  TOAST_WATCHDOG_SUSPEND_GAP_FACTOR,
  createToastWatchdog,
  startToastWatchdog,
  type ToastWatchdogSignals,
  type WatchedToast,
} from "@/lib/toast-watchdog";

/** 默认 duration 的软限 / 硬限（4s + 3s / 4s + 8s） */
const SOFT = TOAST_DEFAULT_DURATION_MS + TOAST_WATCHDOG_GRACE_MS;
const HARD = TOAST_DEFAULT_DURATION_MS + TOAST_WATCHDOG_HARD_EXTRA_MS;

const CALM: ToastWatchdogSignals = { hidden: false, hovered: false };
const HOVER: ToastWatchdogSignals = { hidden: false, hovered: true };
const HIDDEN: ToastWatchdogSignals = { hidden: true, hovered: false };

const toastOf = (id: string | number, extra: Partial<WatchedToast> = {}): WatchedToast => ({ id, type: "success", ...extra });

describe("createToastWatchdog.tick", () => {
  it("默认值：sonner 的 4s；软限 7s、硬限 12s", () => {
    expect(TOAST_DEFAULT_DURATION_MS).toBe(4_000);
    expect(SOFT).toBe(7_000);
    expect(HARD).toBe(12_000);
  });

  it("软限：鼠标不在 toast 上、页面可见，活过 duration + 宽限就报；到点之前不动", () => {
    const dog = createToastWatchdog();
    const t = toastOf("a");
    expect(dog.tick([t], 0, CALM)).toEqual([]); // 第一次看到：开始计时
    expect(dog.tick([t], SOFT - 1, CALM)).toEqual([]);
    expect(dog.tick([t], SOFT, CALM)).toEqual(["a"]);
  });

  it("悬停期间软限不计、已累计的清零；松开后重数", () => {
    const dog = createToastWatchdog();
    const t = toastOf("a");
    dog.tick([t], 0, CALM);
    dog.tick([t], 5_000, HOVER); // 5s 时鼠标悬停上来：sonner 也在暂停，累计清零
    expect(dog.tick([t], 6_000, CALM)).toEqual([]); // 松开：从 5s 重数，6s 才过 1s
    expect(dog.tick([t], 5_000 + SOFT - 1, CALM)).toEqual([]);
    expect(dog.tick([t], 5_000 + SOFT, CALM)).toEqual(["a"]); // 12s：软限先到的同时也到了硬限
  });

  it("硬限：连悬停也算——浏览器以为一直在悬停（假悬停）也不会让 toast 超过 duration + 额外", () => {
    const dog = createToastWatchdog();
    const t = toastOf("a");
    dog.tick([t], 0, HOVER);
    // 一直「悬停」：软限永远不到，硬限到点才报
    for (let now = 1_000; now < HARD; now += 1_000) expect(dog.tick([t], now, HOVER)).toEqual([]);
    expect(dog.tick([t], HARD, HOVER)).toEqual(["a"]);
  });

  it("页面不可见的时间两道限都不算（清零重数）", () => {
    const dog = createToastWatchdog();
    const t = toastOf("a");
    dog.tick([t], 0, CALM);
    // 最小化 / 被遮住 10 分钟：sonner 也在暂停
    expect(dog.tick([t], 10 * 60_000, HIDDEN)).toEqual([]);
    expect(dog.tick([t], 10 * 60_000 + SOFT - 1, CALM)).toEqual([]);
    expect(dog.tick([t], 10 * 60_000 + SOFT, CALM)).toEqual(["a"]);
  });

  it("同 id 就地更新（sonner 换了新对象，如 loading → success）：两道限都从更新那一刻重新计时", () => {
    const dog = createToastWatchdog();
    const first = toastOf("archive-t1");
    dog.tick([first], 0, CALM);
    const updated = toastOf("archive-t1"); // 同 id、新对象
    expect(dog.tick([updated], 6_000, CALM)).toEqual([]);
    expect(dog.tick([updated], 6_000 + SOFT - 1, CALM)).toEqual([]);
    expect(dog.tick([updated], 6_000 + SOFT, CALM)).toEqual(["archive-t1"]);
  });

  it("loading 一直不管（归档清工作区可能几十秒）；变成 success 后才开始计时", () => {
    const dog = createToastWatchdog();
    const loading = toastOf("archive-t1", { type: "loading" });
    expect(dog.tick([loading], 0, CALM)).toEqual([]);
    expect(dog.tick([loading], 10 * 60_000, CALM)).toEqual([]);
    const done = toastOf("archive-t1");
    expect(dog.tick([done], 10 * 60_000, CALM)).toEqual([]);
    expect(dog.tick([done], 10 * 60_000 + SOFT, CALM)).toEqual(["archive-t1"]);
  });

  it("duration: Infinity 是要用户点掉的常驻提示，不管（悬停也不管）", () => {
    const dog = createToastWatchdog();
    const sticky = toastOf("sticky", { duration: Infinity });
    dog.tick([sticky], 0, HOVER);
    expect(dog.tick([sticky], 24 * 3600_000, HOVER)).toEqual([]);
  });

  it("单条 toast 自带 duration：软限 / 硬限都以它自己的 duration 为底", () => {
    const dog = createToastWatchdog();
    const long = toastOf("long", { duration: 10_000 });
    dog.tick([long], 0, CALM);
    expect(dog.tick([long], 10_000 + TOAST_WATCHDOG_GRACE_MS - 1, CALM)).toEqual([]);
    expect(dog.tick([long], 10_000 + TOAST_WATCHDOG_GRACE_MS, CALM)).toEqual(["long"]);

    const dog2 = createToastWatchdog();
    const hovered = toastOf("hovered", { duration: 10_000 });
    dog2.tick([hovered], 0, HOVER);
    expect(dog2.tick([hovered], 10_000 + TOAST_WATCHDOG_HARD_EXTRA_MS - 1, HOVER)).toEqual([]);
    expect(dog2.tick([hovered], 10_000 + TOAST_WATCHDOG_HARD_EXTRA_MS, HOVER)).toEqual(["hovered"]);
  });

  it("没给 duration / 给 0：落到 Toaster 层的默认值（与库里 `toast.duration || durationFromToaster` 同口径）", () => {
    const dog = createToastWatchdog({ defaultDurationMs: 8_000 });
    const noDuration = toastOf("a");
    const zero = toastOf("b", { duration: 0 });
    dog.tick([noDuration, zero], 0, CALM);
    const soft = 8_000 + TOAST_WATCHDOG_GRACE_MS;
    expect(dog.tick([noDuration, zero], soft - 1, CALM)).toEqual([]);
    expect(dog.tick([noDuration, zero], soft, CALM).sort()).toEqual(["a", "b"]);
  });

  it("多条各算各的：只报到点的那条", () => {
    const dog = createToastWatchdog();
    const a = toastOf("a");
    const b = toastOf(2); // 数字 id（sonner 自动编号）也认
    dog.tick([a], 0, CALM);
    dog.tick([a, b], 5_000, CALM);
    expect(dog.tick([a, b], SOFT, CALM)).toEqual(["a"]);
    expect(dog.tick([b], 5_000 + SOFT, CALM)).toEqual([2]);
  });

  it("已经不在列表里的记录会清掉：同 id 再出现算新的一条，不会带着旧计时被立刻报", () => {
    const dog = createToastWatchdog();
    const t = toastOf("a");
    dog.tick([t], 0, CALM);
    dog.tick([], 1_000, CALM); // 自己消失了
    expect(dog.tick([t], SOFT + 500, CALM)).toEqual([]); // 重新出现：从这里重新数
    expect(dog.tick([t], SOFT + 500 + SOFT, CALM)).toEqual(["a"]);
  });

  it("报过一次之后，库没来得及把它摘掉也不会每轮重复报：重新数一轮", () => {
    const dog = createToastWatchdog();
    const t = toastOf("a");
    dog.tick([t], 0, CALM);
    expect(dog.tick([t], SOFT, CALM)).toEqual(["a"]);
    expect(dog.tick([t], SOFT + 1_000, CALM)).toEqual([]);
    expect(dog.tick([t], SOFT + 1_000 + SOFT, CALM)).toEqual(["a"]);
  });

  it("`dismiss` 标记不是 toast 本体，不计", () => {
    const dog = createToastWatchdog();
    const marker = { id: "gone", dismiss: true } as WatchedToast;
    dog.tick([marker], 0, CALM);
    expect(dog.tick([marker], 24 * 3600_000, CALM)).toEqual([]);
  });
});

describe("startToastWatchdog（轮询）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 第一次轮询（1s）开始计时，所以到限的那一轮是 POLL + 限 */
  const reach = (limit: number) => TOAST_WATCHDOG_POLL_MS + limit;

  it("被卡住的 toast 在软限后被 dismiss，之前不动", () => {
    const stuck = toastOf("archive-t1");
    const dismiss = vi.fn();
    const stop = startToastWatchdog({ getToasts: () => [stuck], dismiss, isHidden: () => false, isHovered: () => false });
    vi.advanceTimersByTime(reach(SOFT) - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledWith("archive-t1");
    stop();
  });

  it("一直「悬停」（含浏览器的假悬停）：软限不到，硬限到点才关", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    const stop = startToastWatchdog({ getToasts: () => [t], dismiss, isHidden: () => false, isHovered: () => true });
    vi.advanceTimersByTime(reach(HARD) - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("悬停一阵再松开：松开后才开始数软限", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    let hovered = true;
    const stop = startToastWatchdog({ getToasts: () => [t], dismiss, isHidden: () => false, isHovered: () => hovered });
    vi.advanceTimersByTime(6_000);
    hovered = false;
    // 6s 时松开：软限从最后一次「悬停」的那一轮（6s）重数，硬限从首轮（1s）数，都是 13s 那一轮到——
    // 悬停那 6s 没有让软限提前，也没有被硬限抹掉
    vi.advanceTimersByTime(reach(HARD) - 6_000 - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("页面不可见期间一直不关，也不去问 isHovered；恢复可见后才开始数", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    const isHovered = vi.fn(() => false);
    let hidden = true;
    const stop = startToastWatchdog({ getToasts: () => [t], dismiss, isHidden: () => hidden, isHovered });
    vi.advanceTimersByTime(10 * 60_000);
    expect(dismiss).not.toHaveBeenCalled();
    expect(isHovered).not.toHaveBeenCalled();
    hidden = false;
    vi.advanceTimersByTime(SOFT - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2 * TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("两次轮询隔得远超间隔（电脑睡眠唤醒 / 后台降频）：这段时间不算，醒来重数——不会一醒来就把刚才还在显示的 toast 关掉", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    const stop = startToastWatchdog({ getToasts: () => [t], dismiss, isHidden: () => false, isHovered: () => false });
    vi.advanceTimersByTime(2_000); // 它已经显示了 2 秒
    // 电脑睡了 10 分钟：墙钟往前走了，定时器没触发（setSystemTime 不会补触发、只平移后面的定时器）
    vi.setSystemTime(Date.now() + 10 * 60_000);
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS); // 醒来后的第一轮：与上一轮隔了 10 分钟
    expect(dismiss).not.toHaveBeenCalled();
    // 从醒来这一轮重数：软限之前不关，到点才关（兜底没丢）
    vi.advanceTimersByTime(SOFT - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("墙钟被回拨（这一轮的时刻比上一轮还早：校时 / 手动改时间）：按挂起处理、从这一轮重数——计时起点不会落到「未来」、也不用等时钟追平（评审 r46 P3-3）", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    const stop = startToastWatchdog({ getToasts: () => [t], dismiss, isHidden: () => false, isHovered: () => false });
    vi.advanceTimersByTime(2_000); // 它已经显示了 2 秒
    // 系统时钟往回拨了 1 小时：定时器照常触发，但这一轮的 now 比上一轮还小
    vi.setSystemTime(Date.now() - 60 * 60_000);
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).not.toHaveBeenCalled();
    // 从回拨后的这一轮重数：软限之前不关、到点才关（没有这条判据时，起点在 1 小时后的「未来」，这里永远等不到）
    vi.advanceTimersByTime(SOFT - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("挂起判据：隔了 pollMs × 倍数之内（主线程只是短暂卡了一下）不当挂起，照常累计", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    const stop = startToastWatchdog({ getToasts: () => [t], dismiss, isHidden: () => false, isHovered: () => false });
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS); // 第一轮（墙钟 1s）：开始计时
    // 主线程卡了 2 秒：下一轮（墙钟 4s）与上一轮隔 3 秒，正好等于上限（严格大于才算挂起）
    vi.setSystemTime(Date.now() + (TOAST_WATCHDOG_SUSPEND_GAP_FACTOR - 1) * TOAST_WATCHDOG_POLL_MS);
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).not.toHaveBeenCalled();
    // 没被清零：软限从第一轮起算，墙钟 8s 那一轮到；此刻是 4s（第二轮时距第一轮 3s），还差 SOFT - 3s
    const sinceFirstSight = TOAST_WATCHDOG_SUSPEND_GAP_FACTOR * TOAST_WATCHDOG_POLL_MS;
    vi.advanceTimersByTime(SOFT - sinceFirstSight - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("没有 toast 时既不问 isHidden 也不问 isHovered（不碰 DOM）", () => {
    const isHidden = vi.fn(() => false);
    const isHovered = vi.fn(() => false);
    const stop = startToastWatchdog({ getToasts: () => [], dismiss: vi.fn(), isHidden, isHovered });
    vi.advanceTimersByTime(30_000);
    expect(isHidden).not.toHaveBeenCalled();
    expect(isHovered).not.toHaveBeenCalled();
    stop();
  });

  it("Toaster 层配了更长的默认 duration：按它算", () => {
    const t = toastOf("a");
    const dismiss = vi.fn();
    const stop = startToastWatchdog({
      getToasts: () => [t],
      dismiss,
      isHidden: () => false,
      isHovered: () => false,
      defaultDurationMs: 10_000,
    });
    vi.advanceTimersByTime(reach(10_000 + TOAST_WATCHDOG_GRACE_MS) - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TOAST_WATCHDOG_POLL_MS);
    expect(dismiss).toHaveBeenCalledWith("a");
    stop();
  });

  it("停止函数清掉轮询：之后不再取 toast、不再 dismiss", () => {
    const getToasts = vi.fn(() => [toastOf("a")]);
    const dismiss = vi.fn();
    const stop = startToastWatchdog({ getToasts, dismiss, isHidden: () => false, isHovered: () => false });
    vi.advanceTimersByTime(3_000);
    const calls = getToasts.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(getToasts.mock.calls.length).toBe(calls);
    expect(dismiss).not.toHaveBeenCalled();
  });
});