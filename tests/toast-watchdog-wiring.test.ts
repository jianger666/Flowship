/**
 * Toaster 的看门狗接线（src/components/ui/sonner.tsx）：行为测试，不读源码文本。
 *
 * 仓库的 vitest 是 node 环境、没有 DOM / React 渲染器，所以直接调组件函数：`useEffect` 换成可捕获的假实现、
 * `next-themes` / `sonner` / `startToastWatchdog` 换成假的，再手动跑组件登记的那个 effect，看真实的接线结果——
 * 传给看门狗的数据从哪来、环境信号怎么读、默认 duration 怎么算、卸载时清不清。
 * 纯格式化重构（换行 / 改名局部变量）不会误伤它；接线真的断了（换了数据源、漏了清理）会红。
 * 看门狗自己的判断见 tests/toast-watchdog.test.ts，它对 sonner 行为的假设（真 sonner）见 tests/toast-sonner-contract.test.ts。
 */
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Toaster } from "@/components/ui/sonner";
import { startToastWatchdog } from "@/lib/toast-watchdog";

// vi.mock / vi.hoisted 会被 vitest 提到所有 import 之前执行
const hooks = vi.hoisted(() => ({
  effects: [] as Array<{ effect: () => unknown; deps: readonly unknown[] | undefined }>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    // 只捕获：不真的执行，由测试手动跑（组件函数是在 React 渲染器之外直接调用的）
    useEffect: (effect: () => unknown, deps?: readonly unknown[]) => {
      hooks.effects.push({ effect, deps });
    },
  };
});
vi.mock("next-themes", () => ({ useTheme: () => ({ theme: "light" }) }));
vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: { getToasts: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/lib/toast-watchdog", () => ({ startToastWatchdog: vi.fn() }));

const stop = vi.fn();
let doc: { hidden: boolean; querySelector: ReturnType<typeof vi.fn> };

beforeEach(() => {
  hooks.effects.length = 0;
  stop.mockReset();
  vi.mocked(startToastWatchdog).mockReset().mockReturnValue(stop);
  vi.mocked(toast.getToasts).mockReset();
  vi.mocked(toast.dismiss).mockReset();
  doc = { hidden: false, querySelector: vi.fn(() => null) };
  vi.stubGlobal("document", doc);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** 「渲染」一次 Toaster 并跑它登记的 effect；返回 effect 的返回值（清理函数）、依赖数组、传给看门狗的参数 */
const mount = (props: Parameters<typeof Toaster>[0] = {}) => {
  hooks.effects.length = 0;
  vi.mocked(startToastWatchdog).mockClear();
  Toaster(props);
  expect(hooks.effects).toHaveLength(1);
  const { effect, deps } = hooks.effects[0]!;
  const cleanup = effect();
  expect(startToastWatchdog).toHaveBeenCalledTimes(1);
  const started = vi.mocked(startToastWatchdog).mock.calls[0]![0];
  return { cleanup, deps, started };
};

describe("Toaster 接线：起看门狗", () => {
  it("挂载时起一个看门狗；effect 的清理函数就是看门狗的停止函数（卸载时清轮询）", () => {
    const { cleanup } = mount();
    expect(cleanup).toBe(stop);
  });

  it("数据来自 sonner 的公开 API：getToasts / dismiss 原样转给 toast", () => {
    const { started } = mount();
    const list = [{ id: "archive-t1", type: "success" }];
    vi.mocked(toast.getToasts).mockReturnValue(list as never);
    expect(started.getToasts()).toBe(list);
    started.dismiss("archive-t1");
    expect(toast.dismiss).toHaveBeenCalledTimes(1);
    expect(toast.dismiss).toHaveBeenCalledWith("archive-t1");
  });

  it("环境信号读真实的页面可见性（document.hidden）", () => {
    const { started } = mount();
    expect(started.isHidden()).toBe(false);
    doc.hidden = true;
    expect(started.isHidden()).toBe(true);
  });

  it("悬停读浏览器真实的 :hover（落在某条 toast 上）、不读 sonner 的 expanded（会卡住的正是它）", () => {
    const { started } = mount();
    expect(started.isHovered()).toBe(false);
    expect(doc.querySelector).toHaveBeenLastCalledWith("[data-sonner-toast]:hover");
    doc.querySelector.mockReturnValue({}); // 命中了某个元素
    expect(started.isHovered()).toBe(true);
  });
});

describe("Toaster 接线：默认 duration 与库里同口径（toastOptions.duration ?? duration）", () => {
  it("都没给：不传（看门狗自己落到 sonner 的 4 秒）", () => {
    const { started, deps } = mount({});
    expect(started.defaultDurationMs).toBeUndefined();
    expect(deps).toEqual([undefined]);
  });

  it("只给了 Toaster 的 duration", () => {
    const { started, deps } = mount({ duration: 6_000 });
    expect(started.defaultDurationMs).toBe(6_000);
    expect(deps).toEqual([6_000]);
  });

  it("toastOptions.duration 优先于 duration（库里单条 toast 的默认就是先看 toastOptions）", () => {
    const { started, deps } = mount({ duration: 6_000, toastOptions: { duration: 9_000 } });
    expect(started.defaultDurationMs).toBe(9_000);
    expect(deps).toEqual([9_000]);
  });

  it("effect 只依赖默认 duration：它变了才重起看门狗（主题等别的 props 变化不重起）", () => {
    const a = mount({ duration: 6_000 });
    const b = mount({ duration: 6_000, closeButton: true });
    expect(a.deps).toEqual(b.deps);
    const c = mount({ duration: 7_000 });
    expect(c.deps).not.toEqual(a.deps);
  });
});
