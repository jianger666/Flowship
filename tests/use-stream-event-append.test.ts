/**
 * useStreamEventAppend：SSE 落盘事件 → 本地 events 的追加回调（chat / task 共用，第三十六轮 review P2-5）。
 *
 * 之前这段内联在 3000 行的任务页里、没人能单测，评审 N5（回放里比本地窗口更早的事件不能接到末尾）的守卫只有
 * `appendTaskEvent` 自己的纯函数测试——「任务页真的把 `meta.replay` 传给它了吗」「回退标记对不齐时真的去 resync 了吗」没人看。
 * 这里用槽位桩真跑 hook，**接真实的 appendTaskEvent / rewindNeedsResync**（不 mock），只替换 setTask / resyncEvents 两个出口。
 *
 * 钉的是接线：
 *  - 实时事件：追加；同 id 去重（SSE 重连回放会重发已有事件）；
 *  - `meta.replay === true`：比本地窗口首条还早的丢弃，不接到末尾乱序（N5）；实时事件（无 replay）不受影响；
 *  - ephemeral 直播帧：不进 setTask、也不触发 resync；
 *  - 回退标记本地对不齐：触发 resyncEvents，且这条标记**不追加**（拉回的快照自带它）；对得齐就地截断、不 resync；
 *  - 本地 task 还没加载（null）：不抛、setTask 的更新函数原样返回 null；
 *  - 回调身份稳定（它被当 SSE sink 传下去，随每条事件重建会让订阅层反复重绑）。
 */
import { describe, expect, it, vi } from "vitest";

import { useStreamEventAppend } from "@/hooks/use-stream-event-append";
import { REWIND_KEPT_META_KEY, REWIND_META_KEY } from "@/lib/rewind-marker";
import type { TaskEventMeta } from "@/lib/task-store";
import type { Task, TaskEvent } from "@/lib/types";

import { createHookHarness } from "./helpers/react-hook-stub";

const ev = (
  id: string,
  ts: number,
  kind: TaskEvent["kind"] = "assistant_message",
  meta?: Record<string, unknown>,
): TaskEvent => ({ id, ts, kind, text: id, ...(meta ? { meta } : {}) });

const taskOf = (events: TaskEvent[], over: Partial<Task> = {}): Task =>
  ({ id: "t1", mode: "task", events, ...over }) as unknown as Task;

/** 把 hook 接到一个可观察的「页面 state」上：setTask 真的按 React 语义（值 / 更新函数）改它 */
const setup = (initial: Task | null) => {
  const page = { task: initial };
  const taskRef = {
    get current() {
      return page.task;
    },
  };
  const setTask = vi.fn((next: Task | null | ((prev: Task | null) => Task | null)) => {
    page.task = typeof next === "function" ? next(page.task) : next;
  });
  const resyncEvents = vi.fn();
  const harness = createHookHarness({ memoCallbacks: true });
  const render = () =>
    harness.render(() => useStreamEventAppend({ taskRef, setTask, resyncEvents }));
  return { page, setTask, resyncEvents, render, append: render() };
};

describe("useStreamEventAppend：追加与去重", () => {
  it("实时事件追加到末尾", () => {
    const { page, append } = setup(taskOf([ev("e1", 1000)]));
    append(ev("e2", 1001));
    expect(page.task?.events.map((e) => e.id)).toEqual(["e1", "e2"]);
  });

  it("同 id 重复到达（SSE 重连回放）只留一份，且不换 task 引用", () => {
    const initial = taskOf([ev("e1", 1000), ev("e2", 1001)]);
    const { page, append } = setup(initial);
    append(ev("e2", 1001), { replay: true });
    expect(page.task).toBe(initial);
  });
});

describe("useStreamEventAppend：回放守卫（评审 N5）", () => {
  it("meta.replay=true 且比本地窗口首条还早 → 丢弃，不接到末尾乱序", () => {
    const initial = taskOf([ev("e5", 5000), ev("e6", 6000)]);
    const { page, append, resyncEvents } = setup(initial);
    append(ev("e1", 1000), { replay: true });
    expect(page.task).toBe(initial);
    expect(resyncEvents).not.toHaveBeenCalled();
  });

  it("同一条事件作为实时事件（不带 replay）到达 → 照常追加（守卫只管回放）", () => {
    const { page, append } = setup(taskOf([ev("e5", 5000)]));
    append(ev("e1", 1000));
    expect(page.task?.events.map((e) => e.id)).toEqual(["e5", "e1"]);
  });

  it("replay 里不比窗口首条早的事件（新的尾部）照常追加", () => {
    const { page, append } = setup(taskOf([ev("e5", 5000)]));
    append(ev("e7", 7000), { replay: true });
    expect(page.task?.events.map((e) => e.id)).toEqual(["e5", "e7"]);
  });

  it("replay 必须严格为 true：meta 里没带 / 带别的值都不算回放", () => {
    const { page, append } = setup(taskOf([ev("e5", 5000)]));
    // TaskEventMeta 的类型是 { replay: true }；这里故意喂类型外的形状（运行时的畸形帧）确认守卫是严格的 === true
    append(ev("e1", 1000), {} as unknown as TaskEventMeta);
    append(ev("e2", 1001), { replay: false } as unknown as TaskEventMeta);
    expect(page.task?.events.map((e) => e.id)).toEqual(["e5", "e1", "e2"]);
  });
});

describe("useStreamEventAppend：ephemeral 直播帧", () => {
  it("tool_output_delta：既不进 setTask、也不触发 resync", () => {
    const { setTask, resyncEvents, append } = setup(taskOf([ev("e1", 1000)]));
    append(ev("d1", 1001, "tool_output_delta", { callId: "c1", chunk: "x" }));
    expect(setTask).not.toHaveBeenCalled();
    expect(resyncEvents).not.toHaveBeenCalled();
  });

  it("id 带 ephemeral_tod_ 前缀的也算（kind 被改写 / 旧数据）", () => {
    const { setTask, append } = setup(taskOf([ev("e1", 1000)]));
    append(ev("ephemeral_tod_1", 1001, "info"));
    expect(setTask).not.toHaveBeenCalled();
  });
});

describe("useStreamEventAppend：回退标记", () => {
  const marker = (id: string, ts: number, fromEventId: string, kept?: number) =>
    ev(id, ts, "info", {
      [REWIND_META_KEY]: fromEventId,
      ...(kept !== undefined ? { [REWIND_KEPT_META_KEY]: kept } : {}),
    });

  it("本地窗口对不齐（被回退事件不在本地、窗口又是截断的）→ resync，且标记不追加", () => {
    const initial = taskOf([ev("e5", 5000), ev("e6", 6000)], { eventsTruncated: true });
    const { page, append, resyncEvents } = setup(initial);
    append(marker("m1", 7000, "gone"));
    expect(resyncEvents).toHaveBeenCalledTimes(1);
    // 标记留给拉回的快照带：本地不能先记下它，否则「已知」之后再也触发不了纠正
    expect(page.task).toBe(initial);
  });

  it("被回退事件在本地 → 就地截断后追加标记，不 resync", () => {
    const { page, append, resyncEvents } = setup(
      taskOf([ev("e1", 1000), ev("e2", 2000), ev("e3", 3000)]),
    );
    append(marker("m1", 4000, "e2", 1));
    expect(resyncEvents).not.toHaveBeenCalled();
    expect(page.task?.events.map((e) => e.id)).toEqual(["e1", "m1"]);
  });

  it("标记已在本地（先经别的路径追加过）→ 不重复处理、不 resync", () => {
    const m = marker("m1", 4000, "e2", 1);
    const initial = taskOf([ev("e1", 1000), m]);
    const { page, append, resyncEvents } = setup(initial);
    append(m);
    expect(resyncEvents).not.toHaveBeenCalled();
    expect(page.task).toBe(initial);
  });
});

describe("useStreamEventAppend：task 还没加载 / 回调身份", () => {
  it("task 为 null：不抛，更新函数原样返回 null，也不 resync", () => {
    const { page, setTask, resyncEvents, append } = setup(null);
    expect(() => append(ev("e1", 1000))).not.toThrow();
    expect(setTask).toHaveBeenCalledTimes(1);
    expect(page.task).toBeNull();
    expect(resyncEvents).not.toHaveBeenCalled();
  });

  it("依赖不变时回调身份稳定；resyncEvents 换了才换（闭包不会拿到旧的 resync）", () => {
    const a = setup(taskOf([ev("e1", 1000)]));
    expect(a.render()).toBe(a.append);

    // resyncEvents 随任务 id 变（页面里它是 useCallback([task id])）：换了之后回退标记对不齐要调到新的那个
    const harness = createHookHarness({ memoCallbacks: true });
    const taskRef = { current: taskOf([ev("e5", 5000)], { eventsTruncated: true }) };
    const setTask = vi.fn();
    const resyncOld = vi.fn();
    const resyncNew = vi.fn();
    const first = harness.render(() =>
      useStreamEventAppend({ taskRef, setTask, resyncEvents: resyncOld }),
    );
    const second = harness.render(() =>
      useStreamEventAppend({ taskRef, setTask, resyncEvents: resyncNew }),
    );
    expect(second).not.toBe(first);
    second(ev("m1", 6000, "info", { [REWIND_META_KEY]: "gone" }));
    expect(resyncNew).toHaveBeenCalledTimes(1);
    expect(resyncOld).not.toHaveBeenCalled();
  });
});
