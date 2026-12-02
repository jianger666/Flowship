/**
 * 对话实时层的帧语义（lib/conversation-live.buildLiveWatchCallbacks）。
 *
 * chat / task 两种形态跑同一套断言——「两边一致」本身就是被测对象（用户 2026-12-01：
 * 「每次 chat 加了功能结果 task 没有，我希望他们保持一致」）。此前两个容器各写一份回调、
 * 靠 ~40 个「读容器源码」的契约测试盯着，现在帧语义收在一处，直接测行为。
 *
 * 没有 jsdom：组件的 effect 跑不起来，所以帧 → 状态的翻译做成纯工厂（见该文件头）。
 */
import type { SetStateAction } from "react";
import { describe, expect, it, vi } from "vitest";

import type { BackgroundSubagentJobView } from "@/lib/background-subagents";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import {
  buildLiveWatchCallbacks,
  type ConversationLiveExtras,
  type LiveStreamControls,
} from "@/lib/conversation-live";
import type { StorageDegradedState } from "@/lib/storage-degraded";
import type { TaskEventMeta } from "@/lib/task-store";
import type { RunStatus, Task, TaskEvent } from "@/lib/types";

const KINDS: ConversationKind[] = ["chat", "task"];

const ev = (
  kind: TaskEvent["kind"],
  id: string,
  extra: Partial<TaskEvent> = {},
): TaskEvent => ({ id, ts: 1, kind, text: "", ...extra });

const taskOf = (over: { id?: string; updatedAt?: number; runStatus?: RunStatus } = {}): Task =>
  ({ id: "t1", updatedAt: 100, runStatus: "idle", ...over }) as unknown as Task;

const makeState = <T>(initial: T) => {
  let value = initial;
  return {
    get: () => value,
    set: (u: SetStateAction<T>) => {
      value = typeof u === "function" ? (u as (p: T) => T)(value) : u;
    },
  };
};

interface HarnessOpts {
  /** 事件流没挂载（controls 为 null） */
  controlsNull?: boolean;
  /** 本地快照的 updatedAt；缺省 = 还没有快照 */
  currentUpdatedAt?: number;
  runActive?: boolean;
  taskId?: string | undefined;
  /** extra 工厂：拿到共享的调用日志，方便测顺序 */
  extra?: (log: string[]) => ConversationLiveExtras;
}

const makeHarness = (kind: ConversationKind, opts: HarnessOpts = {}) => {
  const log: string[] = [];
  const controls = {
    pushDelta: vi.fn((t: string) => {
      log.push(`pushDelta:${t}`);
    }),
    applyAssistantSnapshot: vi.fn(() => {
      log.push("applyAssistantSnapshot");
    }),
    clearStreaming: vi.fn(() => {
      log.push("clearStreaming");
    }),
    pushThinkingDelta: vi.fn((t: string, id: string) => {
      log.push(`pushThinkingDelta:${id}:${t}`);
    }),
    applyThinkingSnapshot: vi.fn(() => {
      log.push("applyThinkingSnapshot");
    }),
    clearThinking: vi.fn(() => {
      log.push("clearThinking");
    }),
    absorbToolOutputEvent: vi.fn((): boolean => false),
    applyToolOutputSnapshot: vi.fn(() => {
      log.push("applyToolOutputSnapshot");
    }),
    clearToolOutputs: vi.fn(() => {
      log.push("clearToolOutputs");
    }),
    clearAll: vi.fn(() => {
      log.push("clearAll");
    }),
  } satisfies LiveStreamControls;

  const runActive = makeState(opts.runActive ?? false);
  const storage = makeState<StorageDegradedState | null>(null);
  const bgInitial: BackgroundSubagentJobView[] = [];
  const bg = makeState<BackgroundSubagentJobView[]>(bgInitial);
  const toast = { error: vi.fn(), dismiss: vi.fn() };
  const sink = {
    absorbTask: vi.fn((t: Task) => {
      log.push(`absorbTask:${t.id}`);
    }),
    appendEvent: vi.fn((e: TaskEvent, m?: TaskEventMeta) => {
      log.push(`appendEvent:${e.id}${m?.replay ? ":replay" : ""}`);
    }),
    deleted: vi.fn((id: string) => {
      log.push(`deleted:${id}`);
    }),
    currentUpdatedAt: vi.fn(() => opts.currentUpdatedAt),
  };

  const cbs = buildLiveWatchCallbacks({
    kind,
    taskId: "taskId" in opts ? opts.taskId : "t1",
    sink,
    controls: () => (opts.controlsNull ? null : controls),
    state: {
      setRunActive: runActive.set,
      setStorageDegraded: storage.set,
      setBackgroundSubagents: bg.set,
    },
    toast,
    extra: opts.extra?.(log),
  });
  return { cbs, log, controls, sink, toast, runActive, storage, bg, bgInitial };
};

describe.each(KINDS)("对话实时层帧语义（%s）", (kind) => {
  describe("落盘事件 onEvent", () => {
    it("ephemeral 直播帧被事件流吸收后到此为止：不清实时态、不进 extra、不追加", () => {
      const onEvent = vi.fn();
      const h = makeHarness(kind, { extra: () => ({ onEvent }) });
      h.controls.absorbToolOutputEvent.mockReturnValueOnce(true);
      h.cbs.onEvent!(ev("tool_output_delta", "ephemeral_tod_1"));
      expect(h.log).toEqual([]);
      expect(onEvent).not.toHaveBeenCalled();
      expect(h.sink.appendEvent).not.toHaveBeenCalled();
    });

    it("事件流没挂载时也要挡掉直播帧——不能漏进持久 rows", () => {
      const h = makeHarness(kind, { controlsNull: true });
      h.cbs.onEvent!(ev("tool_output_delta", "ephemeral_tod_1"));
      expect(h.sink.appendEvent).not.toHaveBeenCalled();
      // 普通事件照常追加
      h.cbs.onEvent!(ev("info", "e1"));
      expect(h.sink.appendEvent).toHaveBeenCalledTimes(1);
    });

    it("tool_result：吸收器只清缓冲、不拦截，事件本身继续往下走", () => {
      const h = makeHarness(kind);
      h.cbs.onEvent!(ev("tool_result", "r1"));
      expect(h.sink.appendEvent).toHaveBeenCalledTimes(1);
    });

    it("刚发生的落盘事件清思考；bootstrap 回放的历史尾部不清", () => {
      const h = makeHarness(kind);
      h.cbs.onEvent!(ev("info", "e1"));
      expect(h.controls.clearThinking).toHaveBeenCalledTimes(1);
      h.cbs.onEvent!(ev("info", "e2"), { replay: true });
      // 回放不算「刚发生」：同页重连时本地正在长的思考不能被清零（2026-10-13 用户反馈）
      expect(h.controls.clearThinking).toHaveBeenCalledTimes(1);
    });

    it("旁路群答疑 run 的落盘事件不清属主的实时思考（与清流式 / onDone 同口径），但照常追加进事件流", () => {
      const h = makeHarness(kind);
      h.cbs.onEvent!(ev("thinking", "s1", { meta: { groupRun: "grp_1" } }));
      h.cbs.onEvent!(ev("tool_call", "s2", { meta: { groupRun: "grp_1" } }));
      h.cbs.onEvent!(ev("assistant_message", "s3", { meta: { groupRun: "grp_1" } }));
      // 旁路是另一条 run：属主那段思考还在长，清了会让思考行闪一下
      expect(h.controls.clearThinking).not.toHaveBeenCalled();
      // 事件本身照常进 events（它在主流里怎么显示是 isHiddenFromEventStream 的事，不在这一层丢）
      expect(h.sink.appendEvent).toHaveBeenCalledTimes(3);
      // 属主自己的事件照常清
      h.cbs.onEvent!(ev("tool_call", "o1"));
      expect(h.controls.clearThinking).toHaveBeenCalledTimes(1);
    });

    it("属主的 assistant_message 清流式；回放 / 旁路群答疑的不清", () => {
      const h = makeHarness(kind);
      h.cbs.onEvent!(ev("assistant_message", "a1"));
      expect(h.controls.clearStreaming).toHaveBeenCalledTimes(1);
      h.cbs.onEvent!(ev("assistant_message", "a2"), { replay: true });
      h.cbs.onEvent!(ev("assistant_message", "a3", { meta: { groupRun: "grp_1" } }));
      expect(h.controls.clearStreaming).toHaveBeenCalledTimes(1);
      // 非 assistant_message 不碰流式
      h.cbs.onEvent!(ev("user_reply", "u1"));
      expect(h.controls.clearStreaming).toHaveBeenCalledTimes(1);
    });

    it("顺序：清实时态 → 容器的 onEvent 插入点 → sink.appendEvent", () => {
      const h = makeHarness(kind, {
        extra: (log) => ({
          onEvent: (e) => {
            log.push(`extra:onEvent:${e.id}`);
          },
        }),
      });
      h.cbs.onEvent!(ev("assistant_message", "a1"));
      expect(h.log).toEqual([
        "clearThinking",
        "clearStreaming",
        "extra:onEvent:a1",
        "appendEvent:a1",
      ]);
    });

    it("meta 原样透传给容器插入点与 sink（回放标记不丢）", () => {
      const seen: Array<TaskEventMeta | undefined> = [];
      const h = makeHarness(kind, {
        extra: () => ({ onEvent: (_e, m) => void seen.push(m) }),
      });
      h.cbs.onEvent!(ev("info", "e1"), { replay: true });
      expect(seen).toEqual([{ replay: true }]);
      expect(h.log).toContain("appendEvent:e1:replay");
    });
  });

  describe("正文 / 思考 / shell 直播的流式帧", () => {
    it("assistant_delta：先清「思考中」再拼字", () => {
      const h = makeHarness(kind);
      h.cbs.onAssistantDelta!("hi");
      expect(h.log).toEqual(["clearThinking", "pushDelta:hi"]);
    });

    it("thinking_delta 带着 eventId 转给事件流（task 也有思考实时态）", () => {
      const h = makeHarness(kind);
      h.cbs.onThinkingDelta!("想一想", "evt_9");
      expect(h.controls.pushThinkingDelta).toHaveBeenCalledWith("想一想", "evt_9");
    });

    it("三份 bootstrap 快照（正文 / 思考 / shell）原样转交，null 也转（= 清残留）", () => {
      const h = makeHarness(kind);
      h.cbs.onAssistantSnapshot!(null);
      h.cbs.onThinkingSnapshot!(null);
      h.cbs.onToolOutputSnapshot!([]);
      expect(h.controls.applyAssistantSnapshot).toHaveBeenCalledWith(null);
      expect(h.controls.applyThinkingSnapshot).toHaveBeenCalledWith(null);
      expect(h.controls.applyToolOutputSnapshot).toHaveBeenCalledWith([]);
    });

    it("事件流没挂载时所有流式帧静默忽略、不抛", () => {
      const h = makeHarness(kind, { controlsNull: true });
      expect(() => {
        h.cbs.onAssistantDelta!("x");
        h.cbs.onThinkingDelta!("x", "e");
        h.cbs.onAssistantSnapshot!(null);
        h.cbs.onThinkingSnapshot!(null);
        h.cbs.onToolOutputSnapshot!([]);
        h.cbs.onDone!(taskOf(), true);
        h.cbs.onTaskDeleted!("t1");
      }).not.toThrow();
    });
  });

  describe("done 帧", () => {
    it("属主收尾：清流式 / 思考 → 吸收快照 → 放 run latch、清 shell 直播缓冲", () => {
      const h = makeHarness(kind, { runActive: true, currentUpdatedAt: 100 });
      h.cbs.onDone!(taskOf({ updatedAt: 100, runStatus: "idle" }), true);
      expect(h.log).toEqual([
        "clearStreaming",
        "clearThinking",
        "absorbTask:t1",
        "clearToolOutputs",
      ]);
      expect(h.runActive.get()).toBe(false);
    });

    it("runStatus 仍是 running（服务端还在跑）：照常吸收，但不放 latch、不清直播缓冲", () => {
      const h = makeHarness(kind, { runActive: true, currentUpdatedAt: 100 });
      h.cbs.onDone!(taskOf({ updatedAt: 100, runStatus: "running" }), true);
      expect(h.sink.absorbTask).toHaveBeenCalledTimes(1);
      expect(h.runActive.get()).toBe(true);
      expect(h.controls.clearToolOutputs).not.toHaveBeenCalled();
    });

    it("过期的 done（唤醒后迟到的失败快照）：清流式，但不吸收、不放 latch——否则输入条会被错误解锁", () => {
      const h = makeHarness(kind, { runActive: true, currentUpdatedAt: 200 });
      h.cbs.onDone!(taskOf({ updatedAt: 100, runStatus: "error" }), false);
      expect(h.controls.clearStreaming).toHaveBeenCalledTimes(1);
      expect(h.sink.absorbTask).not.toHaveBeenCalled();
      expect(h.runActive.get()).toBe(true);
      expect(h.controls.clearToolOutputs).not.toHaveBeenCalled();
    });

    it("旁路群答疑 run 的 done（origin 非空）：不动属主的流式 / 思考 / latch，快照照常吸收", () => {
      const seen: boolean[] = [];
      const h = makeHarness(kind, {
        runActive: true,
        currentUpdatedAt: 100,
        extra: () => ({ onDone: (_t, _ok, plan) => void seen.push(plan.clearStreaming) }),
      });
      h.cbs.onDone!(taskOf({ updatedAt: 100, runStatus: "idle" }), true, "grp_1");
      expect(h.controls.clearStreaming).not.toHaveBeenCalled();
      expect(h.controls.clearThinking).not.toHaveBeenCalled();
      expect(h.runActive.get()).toBe(true);
      expect(h.sink.absorbTask).toHaveBeenCalledTimes(1);
      // 容器的插入点拿得到 plan，据此自己决定要不要动属主的东西（chat 的 ledger 就靠它）
      expect(seen).toEqual([false]);
    });

    it("容器插入点在吸收快照之前、清完流式 / 思考之后调用，并拿到 plan", () => {
      const h = makeHarness(kind, {
        currentUpdatedAt: 100,
        extra: (log) => ({
          onDone: (_t, _ok, plan) => {
            log.push(`extra:onDone:${plan.clearStreaming}:${plan.absorbSnapshot}:${plan.releaseRunLatch}`);
          },
        }),
      });
      h.cbs.onDone!(taskOf({ updatedAt: 100, runStatus: "idle" }), true);
      expect(h.log).toEqual([
        "clearStreaming",
        "clearThinking",
        "extra:onDone:true:true:true",
        "absorbTask:t1",
        "clearToolOutputs",
      ]);
    });

    it("本地还没有快照（currentUpdatedAt 缺省）不算过期", () => {
      const h = makeHarness(kind, { runActive: true });
      h.cbs.onDone!(taskOf({ updatedAt: 1, runStatus: "idle" }), true);
      expect(h.sink.absorbTask).toHaveBeenCalledTimes(1);
      expect(h.runActive.get()).toBe(false);
    });
  });

  describe("task 快照 / 重连校准", () => {
    it("task 快照交给 sink.absorbTask", () => {
      const h = makeHarness(kind);
      h.cbs.onTaskUpdate!(taskOf({ id: "t2" }));
      expect(h.log).toEqual(["absorbTask:t2"]);
    });

    it("重连 bootstrap 校准 run latch：服务端 running → 置位；非 running → 释放（断线漏了 done 不会一直卡「运行中」）", () => {
      const h = makeHarness(kind, { runActive: false });
      h.cbs.onBootstrapSnapshot!(taskOf({ runStatus: "running" }));
      expect(h.runActive.get()).toBe(true);
      h.cbs.onBootstrapSnapshot!(taskOf({ runStatus: "idle" }));
      expect(h.runActive.get()).toBe(false);
    });

    it("快照缺 runStatus：不动 latch", () => {
      const h = makeHarness(kind, { runActive: true });
      h.cbs.onBootstrapSnapshot!(taskOf({ runStatus: undefined }));
      expect(h.runActive.get()).toBe(true);
    });
  });

  describe("存储降级 / 后台子代理（与现值相同就不换引用，省一次整页重渲染）", () => {
    it("storage_degraded：同 code 的新对象不换引用；换 code / 恢复 null 才更新", () => {
      const h = makeHarness(kind);
      h.cbs.onStorageDegraded!({ code: "ENOSPC" });
      const first = h.storage.get();
      expect(first).toEqual({ code: "ENOSPC" });
      h.cbs.onStorageDegraded!({ code: "ENOSPC" });
      expect(h.storage.get()).toBe(first);
      h.cbs.onStorageDegraded!({ code: "EROFS" });
      expect(h.storage.get()).toEqual({ code: "EROFS" });
      h.cbs.onStorageDegraded!(null);
      expect(h.storage.get()).toBeNull();
    });

    it("background_subagents：内容相同的新数组不换引用；有变化才更新", () => {
      const h = makeHarness(kind);
      h.cbs.onBackgroundSubagents!([]);
      expect(h.bg.get()).toBe(h.bgInitial);
      const job: BackgroundSubagentJobView = {
        id: "bg_1",
        description: "查日志",
        startedAt: 1,
        detached: false,
      };
      h.cbs.onBackgroundSubagents!([job]);
      expect(h.bg.get()).toEqual([job]);
      const cur = h.bg.get();
      h.cbs.onBackgroundSubagents!([{ ...job }]);
      expect(h.bg.get()).toBe(cur);
    });
  });

  describe("错误提示", () => {
    it("SSE error 帧：runner 拼好的可读文案原样展示，不套「watch 出错」前缀（那会误导成 SSE 断了）", () => {
      const h = makeHarness(kind);
      h.cbs.onErrorMessage!("Agent 异常：额度用完");
      expect(h.toast.error).toHaveBeenCalledTimes(1);
      expect(h.toast.error).toHaveBeenCalledWith("Agent 异常：额度用完");
    });

    it("watch 自己抛的异常：统一「watch 异常：」，没休眠就不挂重连按钮", () => {
      const h = makeHarness(kind);
      h.cbs.onWatchException!(new Error("boom"));
      expect(h.toast.error).toHaveBeenCalledWith("watch 异常：boom", undefined);
    });

    it("重试预算耗尽进入休眠：挂常驻「重连」按钮，稳定 id 同一任务只原位更新", () => {
      const h = makeHarness(kind);
      const resume = vi.fn();
      h.cbs.onWatchException!(new Error("offline"), resume);
      const [msg, options] = h.toast.error.mock.calls[0]!;
      expect(msg).toBe("watch 异常：offline");
      expect(options.id).toBe(`watch-dormant:${kind}:t1`);
      expect(options.duration).toBe(Infinity);
      expect(options.action.label).toBe("重连");
      options.action.onClick();
      expect(resume).toHaveBeenCalledTimes(1);
    });

    it("休眠结束（连接恢复 / 卸载 / 切任务）撤掉对应 id 的常驻提示", () => {
      const h = makeHarness(kind);
      h.cbs.onWatchDormantEnd!("t9");
      expect(h.toast.dismiss).toHaveBeenCalledWith(`watch-dormant:${kind}:t9`);
    });

    it("task 还没加载（taskId 缺省）时休眠提示 id 不抛", () => {
      const h = makeHarness(kind, { taskId: undefined });
      h.cbs.onWatchException!(new Error("x"), () => {});
      expect(h.toast.error.mock.calls[0]![1].id).toBe(`watch-dormant:${kind}:`);
    });
  });

  describe("任务被删", () => {
    it("先清全部实时态 → 容器清自己的（chat 的 ledger）→ 再走统一 sink", () => {
      const h = makeHarness(kind, {
        extra: (log) => ({
          onTaskDeleted: (id) => {
            log.push(`extra:onTaskDeleted:${id}`);
          },
        }),
      });
      h.cbs.onTaskDeleted!("t1");
      expect(h.log).toEqual(["clearAll", "extra:onTaskDeleted:t1", "deleted:t1"]);
    });
  });

  describe("容器独有的帧原样透传", () => {
    it("action_update / talk_queue / queue_failed / message_op / queue_state / restricted_run 不经手", () => {
      const extra: ConversationLiveExtras = {
        onActionUpdate: vi.fn(),
        onTalkQueue: vi.fn(),
        onQueueFailed: vi.fn(),
        onMessageOp: vi.fn(),
        onQueueState: vi.fn(),
        onRestrictedRun: vi.fn(),
      };
      const h = makeHarness(kind, { extra: () => extra });
      expect(h.cbs.onActionUpdate).toBe(extra.onActionUpdate);
      expect(h.cbs.onTalkQueue).toBe(extra.onTalkQueue);
      expect(h.cbs.onQueueFailed).toBe(extra.onQueueFailed);
      expect(h.cbs.onMessageOp).toBe(extra.onMessageOp);
      expect(h.cbs.onQueueState).toBe(extra.onQueueState);
      expect(h.cbs.onRestrictedRun).toBe(extra.onRestrictedRun);
    });

    it("三个插入点被共享层包起来，不会被原样挂上（否则共享清理就被绕过了）", () => {
      const extra: ConversationLiveExtras = {
        onEvent: vi.fn(),
        onDone: vi.fn(),
        onTaskDeleted: vi.fn(),
      };
      const h = makeHarness(kind, { extra: () => extra });
      expect(h.cbs.onEvent).not.toBe(extra.onEvent);
      expect(h.cbs.onDone).not.toBe(extra.onDone);
      expect(h.cbs.onTaskDeleted).not.toBe(extra.onTaskDeleted);
    });
  });
});

describe("chat 与 task 的一致性", () => {
  /** 一段覆盖主要帧类型的混合序列（不含 toast：休眠提示的 id 本来就按形态区分） */
  const replay = (kind: ConversationKind) => {
    const h = makeHarness(kind, { runActive: true, currentUpdatedAt: 100 });
    const c = h.cbs;
    c.onBootstrapSnapshot!(taskOf({ runStatus: "running" }));
    c.onEvent!(ev("user_reply", "u1"));
    c.onThinkingDelta!("想", "th1");
    c.onEvent!(ev("tool_result", "r1"));
    c.onAssistantDelta!("你");
    c.onAssistantDelta!("好");
    c.onEvent!(ev("assistant_message", "a1"));
    c.onEvent!(ev("assistant_message", "a0"), { replay: true });
    c.onStorageDegraded!({ code: "ENOSPC" });
    c.onTaskUpdate!(taskOf({ updatedAt: 150, runStatus: "running" }));
    c.onDone!(taskOf({ updatedAt: 150, runStatus: "idle" }), true);
    c.onDone!(taskOf({ updatedAt: 90, runStatus: "error" }), false, "grp_1");
    c.onTaskDeleted!("t1");
    return {
      log: h.log,
      runActive: h.runActive.get(),
      storage: h.storage.get(),
      absorbed: h.sink.absorbTask.mock.calls.length,
    };
  };

  it("同一段帧序列，两种形态的处理结果完全一致——这就是「保持一致」的结构性保证", () => {
    expect(replay("chat")).toEqual(replay("task"));
  });
});

describe("共享帧只能在共享层处理（类型层强制）", () => {
  it("容器不能经 extra 覆盖共享帧——覆盖 = 两边又各写各的，漂移就是这么来的", () => {
    // @ts-expect-error onAssistantDelta 属于共享层独占处理的帧，extra 里没有它
    const bad: ConversationLiveExtras = { onAssistantDelta: () => {} };
    // @ts-expect-error toast 文案 / 休眠提示同样只能在共享层定
    const bad2: ConversationLiveExtras = { onWatchException: () => {} };
    expect(bad).toBeDefined();
    expect(bad2).toBeDefined();
  });
});
