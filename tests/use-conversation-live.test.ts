/**
 * useConversationLive 的 hook 行为（chat 与 task 共用的实时层 React 薄壳）。
 *
 * 帧 → 状态的翻译在 tests/conversation-live.test.ts（纯工厂）；这里只测「hook 在时间里的行为」——
 * run latch 的初值 / 置位 / 释放、渲染期合并 runStatus、切任务重置、回调接给 useTaskWatch：
 * 用 tests/helpers/react-hook-stub.ts 的槽位桩真跑 hook（effect 也真跑），useTaskWatch / sonner 用 mock 顶替。
 *
 * 这批用例取代了原先「读 chat-view / 任务页源码」的接线契约
 * （run-latch-first-frame / main-run-active / background-subagents / live-tool-outputs 里各有一两条）：
 * 接线只剩 hook 这一处，直接测行为比钉源码字符串稳。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UseTaskWatchCallbacks } from "@/hooks/use-task-watch";
import type { BackgroundSubagentJobView } from "@/lib/background-subagents";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import {
  NO_BACKGROUND_SUBAGENTS,
  type LiveStreamControls,
} from "@/lib/conversation-live";
import type { RunStatus, Task } from "@/lib/types";

import { createHookHarness } from "./helpers/react-hook-stub";

interface WatchCall {
  taskId: string | undefined;
  callbacks: UseTaskWatchCallbacks;
  enabled: boolean | undefined;
  reconnectKey: number | undefined;
}

const h = vi.hoisted(() => ({
  watchCalls: [] as WatchCall[],
  toastError: vi.fn(),
  toastDismiss: vi.fn(),
}));

vi.mock("@/hooks/use-task-watch", () => ({
  useTaskWatch: (
    taskId: string | undefined,
    callbacks: UseTaskWatchCallbacks,
    enabled?: boolean,
    reconnectKey?: number,
  ) => {
    h.watchCalls.push({ taskId, callbacks, enabled, reconnectKey });
  },
}));
vi.mock("sonner", () => ({
  toast: { error: h.toastError, dismiss: h.toastDismiss },
}));

import {
  useConversationLive,
  type UseConversationLiveOptions,
} from "@/hooks/use-conversation-live";

beforeEach(() => {
  h.watchCalls.length = 0;
  h.toastError.mockReset();
  h.toastDismiss.mockReset();
});

const taskOf = (over: { updatedAt?: number; runStatus?: RunStatus } = {}): Task =>
  ({ id: "t1", updatedAt: 100, runStatus: "idle", ...over }) as unknown as Task;

const job: BackgroundSubagentJobView = {
  id: "bg_1",
  description: "查日志",
  startedAt: 1,
  detached: false,
};

const makeControls = () =>
  ({
    pushDelta: vi.fn(),
    applyAssistantSnapshot: vi.fn(),
    clearStreaming: vi.fn(),
    pushThinkingDelta: vi.fn(),
    applyThinkingSnapshot: vi.fn(),
    clearThinking: vi.fn(),
    absorbToolOutputEvent: vi.fn((): boolean => false),
    applyToolOutputSnapshot: vi.fn(),
    clearToolOutputs: vi.fn(),
    clearAll: vi.fn(),
  }) satisfies LiveStreamControls;

const mount = (init: Partial<UseConversationLiveOptions> = {}) => {
  const harness = createHookHarness({ memoCallbacks: true });
  const controls = makeControls();
  const sink = {
    absorbTask: vi.fn(),
    appendEvent: vi.fn(),
    deleted: vi.fn(),
    currentUpdatedAt: vi.fn((): number | undefined => undefined),
  };
  let opts: UseConversationLiveOptions = {
    kind: "chat",
    taskId: "t1",
    runStatus: "idle",
    enabled: true,
    controlsRef: { current: controls },
    sink,
    ...init,
  };
  return {
    controls,
    sink,
    /** 改下一次 render 的入参（等价于父组件重渲时传了新 props） */
    set: (patch: Partial<UseConversationLiveOptions>) => {
      opts = { ...opts, ...patch };
    },
    /** 一次 render（不跑 effect）：返回 render 当时的快照，与真 React 一致 */
    render: () => harness.render(() => useConversationLive(opts)),
    /** commit：render → 跑 effect（setState 落槽）→ 再 render 读到 effect 之后的值 */
    commit: () => {
      harness.render(() => useConversationLive(opts));
      harness.flushEffects();
      return harness.render(() => useConversationLive(opts));
    },
    /** 最近一次交给 useTaskWatch 的回调（每次 render 都会重新产出） */
    latestCallbacks: () => h.watchCalls.at(-1)!.callbacks,
    unmount: () => harness.unmount(),
  };
};

describe.each<ConversationKind>(["chat", "task"])("useConversationLive（%s）", (kind) => {
  describe("run 进行中 latch：初值 / 置位 / 释放", () => {
    it("打开一个正在运行的会话：latch 初值就吃 runStatus（首个 commit 就是「在跑」，D9-03）", () => {
      const m = mount({ kind, runStatus: "running" });
      const live = m.render();
      expect(live.runActive).toBe(true);
      expect(live.isRunning).toBe(true);
      expect(live.mainRunActive).toBe(true);
    });

    it("空闲会话：都不在跑（旁路群答疑的 run 不并入，Q5-01）", () => {
      const m = mount({ kind, runStatus: "idle" });
      const live = m.commit();
      expect(live.runActive).toBe(false);
      expect(live.isRunning).toBe(false);
      expect(live.mainRunActive).toBe(false);
    });

    it("task 异步加载：挂载时还没有快照，加载完成那次 render 里 latch 仍是 false，但 isRunning 已吃到 runStatus（不画「已中断」）", () => {
      const m = mount({ kind, taskId: undefined, runStatus: undefined });
      expect(m.render().isRunning).toBe(false);
      m.set({ taskId: "t1", runStatus: "running" });
      const firstFrame = m.render();
      // latch 要等 effect（paint 之后）才置位——这一帧只靠渲染期合并
      expect(firstFrame.runActive).toBe(false);
      expect(firstFrame.isRunning).toBe(true);
      expect(firstFrame.mainRunActive).toBe(true);
      // effect 之后 latch 也锁上了
      expect(m.commit().runActive).toBe(true);
    });

    it("runStatus 已落到 awaiting_user、run 还在吐流式尾巴：latch 兜住；done 帧才松", () => {
      const m = mount({ kind, runStatus: "running" });
      m.commit();
      m.set({ runStatus: "awaiting_user" });
      const tail = m.commit();
      expect(tail.runActive).toBe(true);
      expect(tail.isRunning).toBe(true);

      m.latestCallbacks().onDone!(taskOf({ updatedAt: 100, runStatus: "awaiting_user" }), true);
      // done 帧释放 latch；此刻 props 里的 runStatus 也已不是 running → 真空闲
      const after = m.render();
      expect(after.runActive).toBe(false);
      expect(after.isRunning).toBe(false);
    });

    it("runActiveRef 镜像 latch 的当前值（稳定回调读它，不必把 runActive 放进依赖）", () => {
      const m = mount({ kind, runStatus: "running" });
      const live = m.commit();
      expect(live.runActiveRef.current).toBe(true);
      m.latestCallbacks().onDone!(taskOf({ runStatus: "idle" }), true);
      m.set({ runStatus: "idle" });
      const after = m.render();
      expect(after.runActive).toBe(false);
      expect(after.runActiveRef.current).toBe(false);
    });

    it("重连 bootstrap 快照校准 latch：服务端已不在跑 → 释放（断线漏了 done 帧不会一直卡「运行中」）", () => {
      const m = mount({ kind, runStatus: "running" });
      m.commit();
      m.set({ runStatus: "idle" });
      m.commit();
      m.latestCallbacks().onBootstrapSnapshot!(taskOf({ runStatus: "idle" }));
      expect(m.render().runActive).toBe(false);
    });
  });

  describe("切任务", () => {
    it("上个任务的实时态 / 红条 / 后台子代理都不串到新任务；latch 回到「新任务此刻是不是 running」", () => {
      const m = mount({ kind, taskId: "a", runStatus: "idle" });
      m.commit();
      expect(m.controls.clearAll).toHaveBeenCalledTimes(1); // 挂载时清一次

      const cbs = m.latestCallbacks();
      cbs.onStorageDegraded!({ code: "ENOSPC" });
      cbs.onBackgroundSubagents!([job]);
      const dirty = m.render();
      expect(dirty.storageDegraded).toEqual({ code: "ENOSPC" });
      expect(dirty.backgroundSubagents).toEqual([job]);

      m.set({ taskId: "b", runStatus: "idle" });
      const fresh = m.commit();
      expect(m.controls.clearAll).toHaveBeenCalledTimes(2);
      expect(fresh.storageDegraded).toBeNull();
      // 稳定的空数组引用：EventStream 是 memo，切任务不能白白换引用
      expect(fresh.backgroundSubagents).toBe(NO_BACKGROUND_SUBAGENTS);
      expect(fresh.runActive).toBe(false);
    });

    it("A、B 都在跑：切过去后 latch 仍是 true（不能无脑 false，否则 B 收尾的流式尾巴没有 latch 兜底）", () => {
      const m = mount({ kind, taskId: "a", runStatus: "running" });
      m.commit();
      m.set({ taskId: "b", runStatus: "running" });
      expect(m.commit().runActive).toBe(true);
    });

    it("A 在跑、B 空闲：切过去后 latch 释放（A 的运行态不能串到 B）", () => {
      const m = mount({ kind, taskId: "a", runStatus: "running" });
      m.commit();
      m.set({ taskId: "b", runStatus: "idle" });
      const b = m.commit();
      expect(b.runActive).toBe(false);
      expect(b.isRunning).toBe(false);
    });

    it("同一任务重渲染（runStatus / sink 引用变化）不触发重置", () => {
      const m = mount({ kind, taskId: "a", runStatus: "idle" });
      m.commit();
      m.latestCallbacks().onStorageDegraded!({ code: "ENOSPC" });
      m.set({ runStatus: "error" });
      const live = m.commit();
      expect(m.controls.clearAll).toHaveBeenCalledTimes(1);
      expect(live.storageDegraded).toEqual({ code: "ENOSPC" });
    });
  });

  describe("接给 useTaskWatch", () => {
    it("taskId / enabled / reconnectKey 原样透传（task 页在 chat 模式 / 未加载时关订阅）", () => {
      const m = mount({ kind, taskId: "t9", enabled: false, reconnectKey: 3 });
      m.render();
      const call = h.watchCalls.at(-1)!;
      expect(call.taskId).toBe("t9");
      expect(call.enabled).toBe(false);
      expect(call.reconnectKey).toBe(3);
    });

    it("容器独有帧经 extra 原样挂上；共享帧由工厂接管", () => {
      const onActionUpdate = vi.fn();
      const onQueueState = vi.fn();
      const m = mount({ kind, extra: { onActionUpdate, onQueueState } });
      m.render();
      const cbs = m.latestCallbacks();
      expect(cbs.onActionUpdate).toBe(onActionUpdate);
      expect(cbs.onQueueState).toBe(onQueueState);
      expect(typeof cbs.onDone).toBe("function");
      expect(typeof cbs.onAssistantDelta).toBe("function");
    });

    it("SSE error 帧走 sonner：runner 拼好的文案原样展示；休眠提示按任务撤销", () => {
      const m = mount({ kind, taskId: "t1" });
      m.render();
      m.latestCallbacks().onErrorMessage!("Agent 异常：额度用完");
      expect(h.toastError).toHaveBeenCalledWith("Agent 异常：额度用完");
      m.latestCallbacks().onWatchDormantEnd!("t1");
      expect(h.toastDismiss).toHaveBeenCalledWith(`watch-dormant:${kind}:t1`);
    });

    it("帧通过事件流的命令式入口落到实时态（controlsRef 现读，事件流重挂后仍指向新实例）", () => {
      const m = mount({ kind });
      m.render();
      m.latestCallbacks().onAssistantDelta!("hi");
      expect(m.controls.pushDelta).toHaveBeenCalledWith("hi");
      m.latestCallbacks().onThinkingDelta!("想", "th1");
      expect(m.controls.pushThinkingDelta).toHaveBeenCalledWith("想", "th1");
    });

    it("done 释放 latch 时清 shell 直播缓冲；后台子代理清单不受影响（条与主 run 无关）", () => {
      const m = mount({ kind, runStatus: "running" });
      m.commit();
      m.latestCallbacks().onBackgroundSubagents!([job]);
      m.latestCallbacks().onDone!(taskOf({ runStatus: "idle" }), true);
      expect(m.controls.clearToolOutputs).toHaveBeenCalledTimes(1);
      expect(m.render().backgroundSubagents).toEqual([job]);
    });
  });
});
