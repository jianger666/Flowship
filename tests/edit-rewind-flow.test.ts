/**
 * runEditRewind：「编辑已发送的消息」回退那一半的编排（确认 → 停 → 回退 → 应用结果）。
 *
 * 之前这段住在 ChatView 的 useCallback 里，只能靠读源码断言「顺序大概对」；现在副作用全经 deps 注入，
 * 顺序（确认先于停止、停止先于回退）、409 短重试的边界、单飞锁被抢时的退出、结果应用顺序都能直接验证。
 */
import { describe, expect, it, vi } from "vitest";

import {
  EDIT_REWIND_CONFLICT_DELAY_MS,
  EDIT_REWIND_CONFLICT_RETRIES,
  runEditRewind,
  type EditRewindFlowDeps,
} from "@/lib/edit-rewind-flow";
import type { Task, TaskEvent } from "@/lib/types";

let n = 0;
const ev = (kind: TaskEvent["kind"], text: string, meta?: Record<string, unknown>): TaskEvent =>
  ({ id: `e${++n}`, ts: n, kind, text, ...(meta ? { meta } : {}) }) as TaskEvent;

const taskOf = (events: TaskEvent[], over: Partial<Task> = {}): Task =>
  ({ id: "c1", events, runStatus: "idle", repoPaths: [], ...over }) as unknown as Task;

class Conflict extends Error {
  status = 409;
  code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

/** 两轮对话：u1 → a1 → u2 → a2；改 u2（最后一句、之后只有 AI 回复）不丢别的轮次，改 u1 要丢 u2 那一轮 */
const twoTurns = () => {
  const u1 = ev("user_reply", "第一句");
  const a1 = ev("assistant_message", "答一");
  const u2 = ev("user_reply", "第二句");
  const a2 = ev("assistant_message", "答二");
  return { u1, a1, u2, a2, events: [u1, a1, u2, a2] };
};

const makeDeps = (
  task: Task,
  over: Partial<EditRewindFlowDeps> = {},
): EditRewindFlowDeps & { calls: string[] } => {
  const calls: string[] = [];
  const deps: EditRewindFlowDeps = {
    getTask: () => task,
    getTaskId: () => task.id,
    isRunActive: () => false,
    lockHeld: () => false,
    runExclusive: async (_id, fn) => ({ ran: true, value: await fn() }),
    confirm: vi.fn(async () => {
      calls.push("confirm");
      return true;
    }),
    stopNow: vi.fn(async () => {
      calls.push("stop");
      return true;
    }),
    rewind: vi.fn(async () => {
      calls.push("rewind");
      return { task: taskOf([], { title: "回退后" } as Partial<Task>) };
    }),
    isConflict: (err) => (err as { status?: number }).status === 409,
    sleep: vi.fn(async () => {}),
    onRewound: vi.fn(() => {
      calls.push("onRewound");
    }),
    onTaskUpdate: vi.fn(() => {
      calls.push("onTaskUpdate");
    }),
    notify: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
    ...over,
  };
  return Object.assign(deps, { calls });
};

describe("runEditRewind：入口守门", () => {
  it("别的回退还在进行：只提示、不确认、不停、不发 POST", async () => {
    const { u2, events } = twoTurns();
    const deps = makeDeps(taskOf(events), { lockHeld: () => true });
    expect(await runEditRewind(u2, deps)).toBe("failed");
    expect(deps.notify.info).toHaveBeenCalledWith("正在回退，请稍候");
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.stopNow).not.toHaveBeenCalled();
    expect(deps.rewind).not.toHaveBeenCalled();
  });

  it("找不到这条消息 / 目标不是用户消息：报错、什么都不动", async () => {
    const { a1, events } = twoTurns();
    for (const target of [ev("user_reply", "不在窗口里"), a1]) {
      const deps = makeDeps(taskOf(events));
      expect(await runEditRewind(target, deps)).toBe("failed");
      expect(deps.notify.error).toHaveBeenCalledWith("找不到这条消息，无法编辑");
      expect(deps.rewind).not.toHaveBeenCalled();
    }
  });
});

describe("runEditRewind：确认 / 停止 / 回退的顺序", () => {
  it("改刚发的最后一句、没检查点、没在跑：不弹确认、不停，直接以 mode:edit 回退并应用新 task", async () => {
    const { u2, events } = twoTurns();
    const task = taskOf(events);
    const deps = makeDeps(task);
    expect(await runEditRewind(u2, deps)).toBe("ok");
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.stopNow).not.toHaveBeenCalled();
    expect(deps.rewind).toHaveBeenCalledWith("c1", u2.id, { mode: "edit" });
    expect(deps.onTaskUpdate).toHaveBeenCalledTimes(1);
    expect(deps.notify.success).not.toHaveBeenCalled();
  });

  it("改更早的一句（会丢后面的轮次）：先确认（destructive，绑了仓会补一句文件不还原）；取消就什么都不做", async () => {
    const { u1, events } = twoTurns();
    const deps = makeDeps(taskOf(events, { repoPaths: ["/repo"] }), {
      confirm: vi.fn(async () => false),
    });
    expect(await runEditRewind(u1, deps)).toBe("cancelled");
    const opts = vi.mocked(deps.confirm).mock.calls[0]![0];
    expect(opts.destructive).toBe(true);
    expect(opts.confirmLabel).toBe("编辑并重发");
    expect(opts.description).toContain("1 轮对话会被删除");
    expect(opts.description).toContain("文件不会被还原");
    expect(deps.stopNow).not.toHaveBeenCalled();
    expect(deps.rewind).not.toHaveBeenCalled();
  });

  it("正在跑：确认之前不能先把当前回复停了；顺序 确认 → 停 → 回退 → 应用", async () => {
    const { u1, events } = twoTurns();
    const deps = makeDeps(taskOf(events), { isRunActive: () => true });
    expect(await runEditRewind(u1, deps)).toBe("ok");
    expect(deps.calls).toEqual(["confirm", "stop", "rewind", "onTaskUpdate"]);
  });

  it("task.runStatus 是 running 也算在跑（runActive 只是本地 run 的镜像）", async () => {
    const { u2, events } = twoTurns();
    const deps = makeDeps(taskOf(events, { runStatus: "running" }));
    expect(await runEditRewind(u2, deps)).toBe("ok");
    expect(deps.calls).toEqual(["stop", "rewind", "onTaskUpdate"]);
  });

  it("停止没成功：不回退（已有提示，编辑态保持）", async () => {
    const { u2, events } = twoTurns();
    const deps = makeDeps(taskOf(events), {
      isRunActive: () => true,
      stopNow: vi.fn(async () => false),
    });
    expect(await runEditRewind(u2, deps)).toBe("failed");
    expect(deps.rewind).not.toHaveBeenCalled();
  });

  it("确认 / 停止期间别处抢先起了回退（单飞锁被占）：提示、什么都没删", async () => {
    const { u2, events } = twoTurns();
    const deps = makeDeps(taskOf(events), { runExclusive: async () => ({ ran: false }) });
    expect(await runEditRewind(u2, deps)).toBe("failed");
    expect(deps.notify.info).toHaveBeenCalledWith("正在回退，请稍候");
    expect(deps.rewind).not.toHaveBeenCalled();
  });
});

describe("runEditRewind：409 短重试（刚停下的 run 收尾还差一拍）", () => {
  it("停过 run 才重试：撞 409 → 隔一会儿再发，成功就算成功", async () => {
    const { u2, events } = twoTurns();
    let attempts = 0;
    const deps = makeDeps(taskOf(events), {
      isRunActive: () => true,
      rewind: vi.fn(async () => {
        attempts += 1;
        if (attempts <= 2) throw new Conflict("回退失败：正在收尾");
        return { task: taskOf([]) };
      }),
    });
    expect(await runEditRewind(u2, deps)).toBe("ok");
    expect(attempts).toBe(3);
    expect(deps.sleep).toHaveBeenCalledTimes(2);
    expect(deps.sleep).toHaveBeenCalledWith(EDIT_REWIND_CONFLICT_DELAY_MS);
    expect(deps.notify.error).not.toHaveBeenCalled();
  });

  it("一直 409：重试到上限（首发 + 3 次重发）就放弃，按编辑失败报错", async () => {
    const { u2, events } = twoTurns();
    const rewind = vi.fn(async () => {
      throw new Conflict("仍在收尾");
    });
    const deps = makeDeps(taskOf(events), { isRunActive: () => true, rewind });
    expect(await runEditRewind(u2, deps)).toBe("failed");
    expect(rewind).toHaveBeenCalledTimes(1 + EDIT_REWIND_CONFLICT_RETRIES);
    expect(deps.notify.error).toHaveBeenCalledWith(expect.stringContaining("编辑失败"));
    expect(deps.onTaskUpdate).not.toHaveBeenCalled();
  });

  it("没停过 run 的 409 是真冲突：不重试，直接报错", async () => {
    const { u2, events } = twoTurns();
    const rewind = vi.fn(async () => {
      throw new Conflict("已有回退在进行");
    });
    const deps = makeDeps(taskOf(events), { rewind });
    expect(await runEditRewind(u2, deps)).toBe("failed");
    expect(rewind).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it("非 409 的错误不重试，原因带「编辑失败」前缀给用户看", async () => {
    const { u2, events } = twoTurns();
    const rewind = vi.fn(async () => {
      throw new Error("网络断了");
    });
    const deps = makeDeps(taskOf(events), { isRunActive: () => true, rewind });
    expect(await runEditRewind(u2, deps)).toBe("failed");
    expect(rewind).toHaveBeenCalledTimes(1);
    expect(deps.notify.error).toHaveBeenCalledWith("编辑失败：网络断了");
  });
});

describe("runEditRewind：应用回退结果", () => {
  it("响应体里的回退标记先于 task 快照应用", async () => {
    const { u2, events } = twoTurns();
    const rewound = { fromEventId: u2.id, keptCount: 2, markerEventId: null, ts: 1 };
    const deps = makeDeps(taskOf(events), {
      rewind: vi.fn(async () => ({ task: taskOf([]), rewound })),
    });
    expect(await runEditRewind(u2, deps)).toBe("ok");
    expect(deps.onRewound).toHaveBeenCalledWith(rewound);
    expect(deps.calls.filter((c) => c.startsWith("on"))).toEqual(["onRewound", "onTaskUpdate"]);
  });

  it("回退已提交但服务端没读回 task / 要求刷新：提示刷新、不拿 null 去覆盖本地 task，仍算成功（该发新消息了）", async () => {
    const { u2, events } = twoTurns();
    for (const result of [{ task: null }, { task: taskOf([]), refreshRequired: true }]) {
      const deps = makeDeps(taskOf(events), { rewind: vi.fn(async () => result) });
      expect(await runEditRewind(u2, deps)).toBe("ok");
      expect(deps.notify.success).toHaveBeenCalledWith("已回退，请刷新查看最新状态");
      expect(deps.onTaskUpdate).not.toHaveBeenCalled();
    }
  });
});
