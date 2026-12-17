/**
 * task 注入链的「插话」分支（options.steerIfBusy，只有排队条的「立即发送」会带）
 *
 * 约定的适用面（用户拍板）：只在 **action 运行中**、没有未答提问、这一轮是 Cursor 本地 run（有 `run.steer`）、
 * 属主自己的消息、没显式换模型时，把消息塞进正在跑的这一轮、不停止；其余一律原样走旧路径（回 409 busy，由调用方决定停不停）。
 *
 * 守的是行为：
 * - 生效时的顺序：半截回复先落盘 → user_reply 气泡落盘 → fire-and-forget 地 steer → 立即回 200 `{ steered: true }`
 *   （HTTP 不等 steer 落定，落定结果经 onSettled 交给调用方）；不需要凭据；
 * - 发给 AI 的是「插话进了你正在做的这一阶段」的脚注，不是默认插话脚注的「处理完结束本轮」；
 * - 守卫：用户已停 / 分支守卫抛错 / 落盘失败 → 什么都不发、不落气泡、不触发 onSettled；
 * - 不满足条件的各种情形（没带意愿 / pi 没有 steer / 没登记句柄 / 等审阅 / 刚点停止 / action 已 error·cancelled·completed / 没有当前 action /
 *   显式换模型 / 定时 / 外来内容 / 回执 / 群非属主 / 只答疑）
 *   一律不 steer、回旧路径的 409（回执 / 群非属主是「只送活会话」，用例要先登记会话才到得了插话闸，否则入口就 409、白过）；
 * - steer 发出之后的读盘失败不能把请求变成 5xx（调用方会当成没发出去放回队里、重放一遍）；
 * - onSettled 还交出收尾要用的信息：注入时取走的浏览器摘要、「这次意图是否已被停止作废」；
 * - skipPersistUserReply（排回队首重放）不再写第二个气泡；
 * - 插话回 200 登记「已送达」，没送达要重放时 forgetTaskQuestionDelivered 撤销登记，同一条才不会被当重复吞掉；
 * - steerIfBusy 含函数、不是纯数据：绝不进排队条目的 options。
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SteerableRun } from "@/lib/server/steer-race";
import type { SteerSettleInfo } from "@/lib/server/task-question-inject";
import type { SteerTaskResult } from "@/lib/server/task-steer";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-task-steer-inject-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const taskStream = await import("@/lib/server/task-stream");
const taskFs = await import("@/lib/server/task-fs");
const taskRunner = await import("@/lib/server/task-runner");
const browserActivity = await import("@/lib/server/browser/activity");
const {
  __resetTaskTalkQueueForTest,
  beginTalkQueueSendNow,
  buildReplayOptions,
  endTalkQueueSendNow,
  listTalkQueue,
} = await import("@/lib/server/task-talk-queue");
const { forgetTaskQuestionDelivered, handleTaskQuestionInject, NON_OWNER_NO_SESSION_MESSAGE } =
  await import("@/lib/server/task-question-inject");
const { buildAgentMessage, MID_RUN_USER_MESSAGE_FOOTNOTE } = await import(
  "@/lib/server/chat-pending"
);
const { TASK_BRANCH_GUARD_CODE, TaskBranchGuardError } = await import(
  "@/lib/server/task-branch-guard"
);
const { STEER_OUTCOME_DELIVERED, STEER_OUTCOME_FOLLOWUP } = await import(
  "@/lib/server/steer-race"
);

const { agentSessions, runningTasks } = taskStream;
const { interruptWaits, runWait } = await import("@/lib/server/session-wait");
const { __resetLoopWaitForTest, ensureLoopWaitCurl } = await import(
  "@/lib/server/loop-wait"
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

let seq = 0;
/** 每个用例独占的 taskId：在途 / 已送达登记表按 (taskId, clientItemId, 指纹) 分，互不串 */
const freshTaskId = (): string => `steer_inject_${++seq}_${Date.now()}`;

interface ArrangeOpts {
  /** 登记在 runningTasks 上的 run 句柄；undefined = 不登记（预登记 / 问一问 run） */
  run?: SteerableRun;
  actionStatus?: "running" | "awaiting_ack" | "completed" | "error" | "cancelled";
  /** 当前没有 action（currentActionId 为空、actions 空）：此时没有「action 在跑」可言，不能插话 */
  noAction?: boolean;
  runStatus?: "running" | "idle";
  events?: unknown[];
  /**
   * 登记一个（空壳）活会话。关联回执 / 群里非属主是「只送活会话」：没有会话时入口（liveSessionOnly）就 409，
   * 根本到不了插话闸——不登记的话这两类负例是因为「没会话」才 409，插话闸写没写都一样绿
   */
  session?: boolean;
}

const metaOf = (id: string, o: ArrangeOpts = {}) => ({
  id,
  title: "t",
  mode: "task" as const,
  runStatus: o.runStatus ?? "running",
  repoStatus: "developing" as const,
  repoPaths: [] as string[],
  actions: o.noAction
    ? []
    : [
        {
          id: "act_run",
          type: "build" as const,
          status: o.actionStatus ?? "running",
          n: 1,
          userInstruction: "",
          artifactPath: null,
          startedAt: Date.now(),
          endedAt: null,
        },
      ],
  currentActionId: o.noAction ? null : "act_run",
  mrs: [],
  events: o.events ?? [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

/**
 * 本文件造出的假 run（steer / wait 的 deferred）。没被用例落定的，afterEach 统一收掉：
 * raceSteer 给每次 steer 挂了一个 30 分钟总期限的计时器，steer 一直不落定它就一直悬着（泄漏到后面的用例 / 进程退出）
 */
const liveRuns: Array<{ steer: Deferred<string>; wait: Deferred<{ status: string }> }> = [];

/** 假 run：steer / wait 由测试手动落定，steer 被调用时往 order 里记一笔 */
const mkRun = (order: string[]) => {
  const steer = deferred<string>();
  const wait = deferred<{ status: string }>();
  liveRuns.push({ steer, wait });
  const steerFn = vi.fn<(text: string) => Promise<string>>(() => {
    order.push("steer");
    return steer.promise;
  });
  const run: SteerableRun = { steer: steerFn, wait: vi.fn(() => wait.promise) };
  return { run, steer, wait, steerFn };
};

/** 把 task 摆成「action 正在跑」：meta / 尾部事件 mock + runningTasks 登记（可带 run 句柄） */
const arrange = (id: string, order: string[], o: ArrangeOpts = {}) => {
  vi.spyOn(taskFs, "getTaskMeta").mockImplementation((async (tid: string) =>
    metaOf(tid, o)) as never);
  vi.spyOn(taskFs, "getTaskWithTailEvents").mockImplementation((async (tid: string) =>
    metaOf(tid, o)) as never);
  const persist = vi
    .spyOn(taskStream, "writeUserEventAndPublishStrict")
    .mockImplementation((async () => {
      order.push("persist");
      return { id: "ev_1" };
    }) as never);
  const guard = vi
    .spyOn(taskRunner, "guardTaskBranchForUserTurn")
    .mockResolvedValue(undefined);
  runningTasks.set(id, {
    instanceId: 1,
    agentId: "a",
    startedAt: Date.now(),
    startSnapshot: { title: "" },
    cancel: () => {},
    flushPartialOutput: async () => {
      order.push("flush");
    },
    ...(o.run ? { currentRun: o.run } : {}),
  });
  if (o.session) agentSessions.set(id, {} as never);
  return { persist, guard };
};

const steerOpts = () => {
  const box: { settled?: Promise<SteerTaskResult>; info?: SteerSettleInfo; calls: number } = {
    calls: 0,
  };
  return {
    box,
    options: {
      steerIfBusy: {
        onSettled: (p: Promise<SteerTaskResult>, info?: SteerSettleInfo) => {
          box.calls += 1;
          box.settled = p;
          box.info = info;
        },
      },
    },
  };
};

const json = async (res: Response) =>
  (await res.json()) as {
    ok?: boolean;
    steered?: boolean;
    delivered?: boolean;
    deduped?: boolean;
    queued?: boolean;
    itemId?: string;
    error?: string;
    code?: string;
  };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  // 先收掉没落定的 steer / wait（已落定的再 resolve 是空操作）：raceSteer 一落定就清自己的计时器
  for (const r of liveRuns.splice(0)) {
    r.steer.resolve(STEER_OUTCOME_DELIVERED);
    r.wait.resolve({ status: "finished" });
  }
  runningTasks.clear();
  taskStream.agentSessions.clear();
  __resetTaskTalkQueueForTest();
  vi.restoreAllMocks();
});

describe("插话分支：条件满足时", () => {
  it("顺序 flush → 落气泡 → steer；HTTP 不等 steer 就回 200 steered；不需要凭据；落定结果经 onSettled 交出", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run });
    const { box, options } = steerOpts();

    // 没带 bootArgs：插话直接塞进在跑的 run、不起 agent，不需要凭据
    const res = await handleTaskQuestionInject(id, { text: "顺手把 README 也改了" }, options);

    // steer 还悬着，HTTP 已经回了
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, steered: true });
    expect(order).toEqual(["flush", "persist", "steer"]);
    expect(box.calls).toBe(1);

    // 气泡：用户原文、挂在当前 action 上
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0]![0]).toBe(id);
    expect(persist.mock.calls[0]![1]).toMatchObject({
      kind: "user_reply",
      actionId: "act_run",
      text: "顺手把 README 也改了",
    });

    // steer 收到的是带「插话进了你正在做的这一阶段」脚注的 [USER_MESSAGE]，不是默认插话脚注
    expect(steerFn).toHaveBeenCalledTimes(1);
    const sent = steerFn.mock.calls[0]![0];
    expect(sent).toBe(
      buildAgentMessage({ kind: "user_message", text: "顺手把 README 也改了", midRun: true }),
    );
    expect(sent).toContain(MID_RUN_USER_MESSAGE_FOOTNOTE);
    expect(sent).not.toContain("处理完自然结束本轮回复");

    // 这一轮收下 → settled = delivered
    steer.resolve(STEER_OUTCOME_DELIVERED);
    await expect(box.settled!).resolves.toBe("delivered");
  });

  it("没送达（SDK 要求当后续消息）→ settled = followup；用户之后停了才是 cancelled", async () => {
    const a = freshTaskId();
    const order: string[] = [];
    const ra = mkRun(order);
    arrange(a, order, { run: ra.run });
    const oa = steerOpts();
    await handleTaskQuestionInject(a, { text: "x" }, oa.options);
    ra.steer.resolve(STEER_OUTCOME_FOLLOWUP);
    await expect(oa.box.settled!).resolves.toBe("followup");

    runningTasks.clear();
    vi.restoreAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = freshTaskId();
    const rb = mkRun(order);
    arrange(b, order, { run: rb.run });
    const ob = steerOpts();
    await handleTaskQuestionInject(b, { text: "y" }, ob.options);
    // 用户停止（stop 的第一步 revokeTaskOps）之后 steer 才说没收下 → 作废、不排回
    taskStream.revokeTaskOps(b);
    rb.steer.resolve(STEER_OUTCOME_FOLLOWUP);
    await expect(ob.box.settled!).resolves.toBe("cancelled");
  });

  it("skipPersistUserReply（steer 没送达、排回队首重放）：不再落第二个气泡，其余照常 steer", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run });
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "重放这条" }, {
      ...options,
      skipPersistUserReply: true,
    });

    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ steered: true });
    expect(persist).not.toHaveBeenCalled();
    expect(steerFn).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["flush", "steer"]);
    expect(box.calls).toBe(1);
  });

  it("分支守卫的提醒附在这条消息后面一起插进去", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { guard } = arrange(id, order, { run });
    guard.mockResolvedValue("【分支提醒】仓库被切到了别的分支");
    const { options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "继续" }, options);
    expect(res.status).toBe(200);
    expect(steerFn.mock.calls[0]![0]).toContain("继续");
    expect(steerFn.mock.calls[0]![0]).toContain("【分支提醒】仓库被切到了别的分支");
  });

  it("onSettled 交出收尾要用的信息：取走的浏览器摘要（也进了这次 steer 的消息）+「这次意图是否已被停止作废」", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    arrange(id, order, { run });
    const note = "[浏览器·用户刚才的操作]\n- 点击了按钮「提交订单」";
    // 摘要取走即标记已读（真实现在这里已经推进了游标）：没送达排回重放时拿不到它了，所以要交给调用方带回去
    const pull = vi.spyOn(browserActivity, "buildBrowserActivityNote").mockResolvedValue(note);
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "看下购物车" }, options);
    expect(res.status).toBe(200);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(box.info?.browserNote).toBe(note);
    expect(steerFn.mock.calls[0]![0]).toContain("点击了按钮「提交订单」");

    // isStale：入场 opGen 仍有效 → false；用户停止（stop 的第一步 revokeTaskOps）之后 → true
    expect(box.info!.isStale()).toBe(false);
    taskStream.revokeTaskOps(id);
    expect(box.info!.isStale()).toBe(true);
  });

  it("没有新的浏览器操作：info.browserNote 是 null", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run } = mkRun(order);
    arrange(id, order, { run });
    vi.spyOn(browserActivity, "buildBrowserActivityNote").mockResolvedValue(null);
    const { box, options } = steerOpts();

    await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(box.info?.browserNote).toBeNull();
  });

  it("steer 发出、气泡落盘之后，回包里顺手读 meta 失败：仍回 200 steered（变成 5xx 的话调用方会当没发出去、放回队里，agent 却已经收到了）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    arrange(id, order, { run });
    // 入口那几次读盘正常（此时 steer 还没发）；steer 一发出去，之后的读盘就失败
    vi.mocked(taskFs.getTaskMeta).mockImplementation((async (tid: string) => {
      if (steerFn.mock.calls.length > 0) throw new Error("磁盘读失败");
      return metaOf(tid);
    }) as never);
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok?: boolean; steered?: boolean; task?: { id?: string } };
    expect(body).toMatchObject({ ok: true, steered: true });
    // 读盘失败时回包里的 task 退回入口读到的那一份，不是 null
    expect(body.task?.id).toBe(id);
    expect(steerFn).toHaveBeenCalledTimes(1);
    expect(box.calls).toBe(1);
  });
});

describe("插话分支：守卫——什么都不发、不落气泡、不触发 onSettled", () => {
  it("分支守卫切不回来（TaskBranchGuardError）→ 409 + 稳定 code，用户看得到原因", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist, guard } = arrange(id, order, { run });
    guard.mockRejectedValue(new TaskBranchGuardError("仓库在别的分支上有未提交改动、切不回来"));
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({
      code: TASK_BRANCH_GUARD_CODE,
      error: "仓库在别的分支上有未提交改动、切不回来",
    });
    expect(steerFn).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(box.calls).toBe(0);
  });

  it("守卫这段长 await 期间用户停了（opGen 作废）→ 409 stale，不落气泡、不发", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist, guard } = arrange(id, order, { run });
    guard.mockImplementation(async () => {
      taskStream.revokeTaskOps(id);
      return undefined;
    });
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(res.status).toBe(409);
    expect(steerFn).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(box.calls).toBe(0);
  });

  it("气泡落盘失败 → 500「消息保存失败、请重试」，steer 一个字没发（调用方把条目放回队首）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run });
    persist.mockRejectedValue(new Error("磁盘满了"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(res.status).toBe(500);
    expect((await json(res)).error).toBe(taskStream.PERSIST_FAIL_RETRY_MESSAGE);
    expect(steerFn).not.toHaveBeenCalled();
    expect(box.calls).toBe(0);
  });
});

describe("不满足插话条件：一律不 steer，原样走旧路径（回 409 busy）", () => {
  const expectBusyNoSteer = async (
    res: Response,
    ctx: {
      steerFn?: ReturnType<typeof vi.fn>;
      persist: ReturnType<typeof vi.fn>;
      box: { calls: number };
    },
  ) => {
    expect(res.status).toBe(409);
    expect(ctx.steerFn?.mock.calls.length ?? 0).toBe(0);
    expect(ctx.persist).not.toHaveBeenCalled();
    expect(ctx.box.calls).toBe(0);
  };

  it("没带 steerIfBusy（普通输入条 / 手动发送）：行为不变，回 busy", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run });

    const res = await handleTaskQuestionInject(id, { text: "x" });
    expect(await json(res)).toMatchObject({ code: "task_busy" });
    await expectBusyNoSteer(res, { steerFn, persist, box: { calls: 0 } });
  });

  it("这一轮没有 steer 能力（pi 等后端：句柄上无 steer）→ busy", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { persist } = arrange(id, order, { run: { wait: async () => ({ status: "finished" }) } });
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(await json(res)).toMatchObject({ code: "task_busy" });
    await expectBusyNoSteer(res, { persist, box });
  });

  it("没登记句柄（预登记 / 问一问 run）→ busy", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { persist } = arrange(id, order);
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(await json(res)).toMatchObject({ code: "task_busy" });
    await expectBusyNoSteer(res, { persist, box });
  });

  it("等审阅 / 收尾窗口（action 已交卷 awaiting_ack、旁白还在流）→ 不插话，走旧的「等收尾、排空超时」路径", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run, actionStatus: "awaiting_ack" });
    // 旧路径要等 runner 退出（最长 20 秒）：这里直接判排空超时 + 假死恢复空转，落回 busy
    vi.spyOn(taskStream, "waitForTaskToStop").mockResolvedValue(false);
    vi.spyOn(taskRunner, "abortStuckRunForSend").mockResolvedValue(undefined as never);
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    await expectBusyNoSteer(res, { steerFn, persist, box });
  });

  it("刚点停止（runStatus 已 idle、run 还没摘）→ 不插话", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run, runStatus: "idle" });
    vi.spyOn(taskStream, "waitForTaskToStop").mockResolvedValue(false);
    vi.spyOn(taskRunner, "abortStuckRunForSend").mockResolvedValue(undefined as never);
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    await expectBusyNoSteer(res, { steerFn, persist, box });
  });

  // 插话闸（`steerable`）里挡「别的 action 状态」的有两道，各管各的（第 44 轮评审：之前把它们说成「四行都咬」说大了）：
  // - `!waitingForDrain`：awaiting_ack / cancelled / error / runStatus 已 idle = 「等收尾」窗口，改走旧的「等 run 退出、排空超时」路径。
  //   下面 error / cancelled 两行钉的是「确实走了等收尾那条路」（断言 waitForTaskToStop 被调用，而不是别处的 409）；
  //   这两个状态同时也被白名单挡着，所以单独删掉任何一道闸它们都不会红——真正咬 `!waitingForDrain` 的是上面「刚点停止」那条
  //   （action 仍是 running、只有 runStatus 已 idle）；
  // - `drainStatus === "running"` 白名单：补 waitingForDrain 没覆盖的状态——completed / 没有当前 action，直接回 busy（下面一张表，删掉白名单会红）。
  it.each(["error", "cancelled"] as const)(
    "action 已是 %s（run 还没摘、收尾窗口）→ 不插话，走旧的「等收尾、排空超时」路径",
    async (actionStatus) => {
      const id = freshTaskId();
      const order: string[] = [];
      const { run, steerFn } = mkRun(order);
      const { persist } = arrange(id, order, { run, actionStatus });
      const waitSpy = vi.spyOn(taskStream, "waitForTaskToStop").mockResolvedValue(false);
      vi.spyOn(taskRunner, "abortStuckRunForSend").mockResolvedValue(undefined as never);
      const { box, options } = steerOpts();

      const res = await handleTaskQuestionInject(id, { text: "x" }, options);
      await expectBusyNoSteer(res, { steerFn, persist, box });
      // 是「等收尾」那条路回的 busy（先等 run 退出、等不到才放弃），不是别的原因
      expect(waitSpy).toHaveBeenCalledWith(id, expect.any(Number));
    },
  );

  it.each([
    ["action 已完成（completed）但 run 还没摘", { actionStatus: "completed" }],
    ["当前没有 action（currentActionId 为空）", { noAction: true }],
  ] as const)("%s → 不插话（只有 action = running 才插话），直接回 busy（不等收尾）", async (_label, over) => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run, ...over });
    // 不是「等收尾」窗口：直接回 busy、不去等 run 退出（真去等会挂 20 秒）
    const waitSpy = vi.spyOn(taskStream, "waitForTaskToStop");
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(await json(res)).toMatchObject({ code: "task_busy" });
    await expectBusyNoSteer(res, { steerFn, persist, box });
    expect(waitSpy).not.toHaveBeenCalled();
  });

  // 第 4 列 = 要不要先登记一个活会话。关联回执 / 群里非属主是「只送活会话」的路径：没有会话时入口就 409
  // 「没有可用的会话」，根本走不到插话闸——不登记，这两行就是因为「没会话」才绿，闸里的 `!correlatedAnswer` /
  // `!guarded` 删了照样绿（变异实测过）。登记之后 409 才只能来自插话闸之后的「忙」
  it.each([
    ["显式换模型（forceModel）：会话模型锁死换不了", { forceModel: { id: "other-model" } }, {}, false],
    ["定时到点（scheduledTrigger）：不是用户在说话", {}, { scheduledTrigger: true }, false],
    ["外来内容（foreignContentTurn）：别人写的内容不许混进属主这一轮", {}, { foreignContentTurn: true }, false],
    ["关联回执（correlatedAnswer）：外部数据", {}, { correlatedAnswer: true }, true],
    ["只答疑（restrictToQuestion）：群里非属主走只读旁路", {}, { restrictToQuestion: true }, false],
    [
      "群里非属主并入活会话（groupNonOwner）",
      {},
      { groupNonOwner: { name: "同事", openId: "ou_x" } },
      true,
    ],
  ] as const)("%s → 不插话", async (_label, bodyExtra, optExtra, session) => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run, session });
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(
      id,
      { text: "x", ...bodyExtra },
      { ...options, ...optExtra },
    );
    expect(res.status).toBe(409);
    // 409 的原因必须是「忙」、而不是入口的「没有活会话」——后者说明根本没测到插话闸
    expect((await json(res)).error).not.toBe(NON_OWNER_NO_SESSION_MESSAGE);
    expect(steerFn).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(box.calls).toBe(0);
  });

  it("对照：登记了活会话的普通属主消息照常插话（上面带会话的两行没插话，是闸挡的、不是会话挡的）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    arrange(id, order, { run, session: true });
    const { box, options } = steerOpts();

    const res = await handleTaskQuestionInject(id, { text: "x" }, options);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ steered: true });
    expect(steerFn).toHaveBeenCalledTimes(1);
    expect(box.calls).toBe(1);
  });

  it("有未答提问（隐式跳过那组提问）：这条话是在答 / 跳过提问，不是插话 → 不 steer", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    arrange(id, order, {
      run,
      events: [
        {
          id: "ev_ask",
          kind: "ask_user_request",
          actionId: "act_run",
          text: "要不要加测试？",
          ts: Date.now(),
          meta: { askId: "ask_1", questions: [] },
        },
      ],
    });
    // 隐式跳过会走真实的答题链送达；这里只关心「没走插话」，送达点桩成功
    vi.spyOn(taskRunner, "deliverTaskQuestion").mockResolvedValue("sent" as never);
    const { box, options } = steerOpts();

    await handleTaskQuestionInject(
      id,
      { text: "不用了", bootArgs: { apiKey: "k", model: { id: "m" } } },
      options,
    );
    expect(steerFn).not.toHaveBeenCalled();
    expect(box.calls).toBe(0);
  });
});

describe("已送达登记：插话回 200 就登记，没送达要重放时撤销", () => {
  it("同 clientItemId 同正文再来：被当重复吞掉（deduped、不再 steer）；撤销登记后才会重新 steer", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, { run });
    const body = { text: "同一句话", clientItemId: "tq_steer_1" };

    const first = await handleTaskQuestionInject(id, body, steerOpts().options);
    expect(await json(first)).toMatchObject({ steered: true });
    expect(steerFn).toHaveBeenCalledTimes(1);

    // 重放而没撤销：被已送达表当成重复回 200 deduped——这条话就悄悄丢了，所以 followup 时必须先撤销
    const dup = await handleTaskQuestionInject(id, body, steerOpts().options);
    expect(await json(dup)).toMatchObject({ ok: true, deduped: true });
    expect(steerFn).toHaveBeenCalledTimes(1);

    forgetTaskQuestionDelivered(id, body);
    const replay = await handleTaskQuestionInject(id, body, {
      ...steerOpts().options,
      skipPersistUserReply: true,
    });
    expect(await json(replay)).toMatchObject({ steered: true });
    expect(steerFn).toHaveBeenCalledTimes(2);
    // 气泡只落过第一次那一个
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("撤销一条没登记过 / 不带幂等键的消息：什么也不发生（不抛）", () => {
    expect(() => forgetTaskQuestionDelivered("nope", { text: "x" })).not.toThrow();
    expect(() => forgetTaskQuestionDelivered("nope", { text: "x", clientItemId: "c" })).not.toThrow();
    expect(() => forgetTaskQuestionDelivered("nope", null)).not.toThrow();
  });
});

describe("steerIfBusy 含函数、不是纯数据：绝不进排队条目", () => {
  it("steer 不满足条件、同时带 queueIfBusy → 照常 202 入队，条目 options 里没有 steerIfBusy", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    arrange(id, order, { run: { wait: async () => ({ status: "finished" }) } });
    const { options } = steerOpts();

    const res = await handleTaskQuestionInject(
      id,
      { text: "排着", bootArgs: { apiKey: "k", model: { id: "m" } } },
      { ...options, queueIfBusy: { source: "app", clientItemId: "c-q-1" } },
    );
    expect(res.status).toBe(202);
    const itemId = (await json(res)).itemId!;
    expect(listTalkQueue(id)).toHaveLength(1);

    const begun = beginTalkQueueSendNow(id, itemId);
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.item.options.steerIfBusy).toBeUndefined();
    expect(begun.item.options.queueIfBusy).toBeUndefined();
    endTalkQueueSendNow(id, { putBack: begun.item, rest: begun.rest });
  });

  it("buildReplayOptions 永远清掉 steerIfBusy / queueIfBusy，保留 skipPersistUserReply（纯数据）", () => {
    const opts = buildReplayOptions({
      createdAt: 123,
      options: {
        steerIfBusy: { onSettled: () => {} },
        queueIfBusy: { source: "app" },
        skipPersistUserReply: true,
      },
    });
    expect(opts.steerIfBusy).toBeUndefined();
    expect(opts.queueIfBusy).toBeUndefined();
    expect(opts.skipPersistUserReply).toBe(true);
    expect(opts.userReplyMetaExtra).toMatchObject({ fromQueue: true, queuedAt: 123 });
  });
});

describe("midRun 脚注（AgentMessage.midRun）", () => {
  it("插话进正在跑的这一轮：要它答完 / 调整完接着做完手上的阶段、照常交卷；不是默认脚注的「处理完结束本轮」", () => {
    const mid = buildAgentMessage({ kind: "user_message", text: "加个参数", midRun: true });
    expect(mid).toContain(MID_RUN_USER_MESSAGE_FOOTNOTE);
    expect(MID_RUN_USER_MESSAGE_FOOTNOTE).toContain("接着把手上这一阶段做完");
    expect(MID_RUN_USER_MESSAGE_FOOTNOTE).toContain("照常按原流程交卷");
    expect(MID_RUN_USER_MESSAGE_FOOTNOTE).not.toContain("处理完自然结束本轮回复");
    expect(mid).not.toContain("处理完自然结束本轮回复");

    const plain = buildAgentMessage({ kind: "user_message", text: "加个参数" });
    expect(plain).toContain("处理完自然结束本轮回复");
    expect(plain).not.toContain(MID_RUN_USER_MESSAGE_FOOTNOTE);
  });

  it("定时 / 等审阅 / 群非属主的脚注优先于 midRun（注入链本来也不会同时置位）", () => {
    const scheduled = buildAgentMessage({
      kind: "user_message",
      text: "x",
      scheduled: true,
      midRun: true,
    });
    expect(scheduled).not.toContain(MID_RUN_USER_MESSAGE_FOOTNOTE);
    const ack = buildAgentMessage({
      kind: "user_message",
      text: "x",
      ackContext: { actionId: "a1" },
      midRun: true,
    });
    expect(ack).not.toContain(MID_RUN_USER_MESSAGE_FOOTNOTE);
    expect(ack).toContain("〈产出审阅中〉");
  });
});

describe("答完保持连接：task 侧不点「立即发送」也能直接送进挂着的那一轮", () => {
  it("挂着 wait(until_message=true)、action 已 awaiting_ack（等收尾窗口）→ 不 409、不入队，回 200 delivered，且正文随 wait 返回、**不 steer**（只走一路，不双重回答）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer, steerFn } = mkRun(order);
    const { persist } = arrange(id, order, {
      run,
      actionStatus: "awaiting_ack",
      runStatus: "idle",
    });
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    try {
      // 没带 steerIfBusy（用户是普通发送，不是排队条的「立即发送」）
      const res = await handleTaskQuestionInject(id, { text: "接着把标题改掉" }, {});
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ ok: true, delivered: true });
      expect(order).toEqual(["flush", "persist"]);
      expect(persist).toHaveBeenCalledTimes(1);
      // 只走 wait 一路：不再 steer 一份相同正文（否则「工具结果 + 用户消息」两遍同样内容）
      expect(steerFn).not.toHaveBeenCalled();
      const outcome = await waiting;
      expect(outcome.status).toBe("message");
      expect(outcome.message).toContain("接着把标题改掉");
    } finally {
      steer.resolve(STEER_OUTCOME_DELIVERED);
    }
  });

  it("没有 keepalive 在等 → 同一现场照旧 409 busy（不误开这个口子）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run } = mkRun(order);
    arrange(id, order, { run });
    const res = await handleTaskQuestionInject(id, { text: "x" }, {});
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ code: "task_busy" });
    expect(order).toEqual([]);
  });

  it("只答疑 / 外来内容 → 不走 keepalive 直达（外来内容另有用例）", async () => {
    const a = freshTaskId();
    const order: string[] = [];
    const ra = mkRun(order);
    arrange(a, order, { run: ra.run });
    const waiting = runWait({ key: a, plannedMs: 0, untilMessage: true });
    try {
      const res = await handleTaskQuestionInject(
        a,
        { text: "x" },
        { restrictToQuestion: true },
      );
      expect(res.status).toBe(409);
      expect(await json(res)).not.toMatchObject({ delivered: true });
    } finally {
      interruptWaits(a, "cancel");
      await waiting;
    }
  });
});

describe("答完保持连接：不超车、pi 后端也能直达", () => {
  it("talk 队列里已经有人排着 → 不直达、结束保持连接（否则保活期间 drain 不跑，排队消息会熬到 TTL 过期）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer } = mkRun(order);
    const { persist } = arrange(id, order, { run, actionStatus: "awaiting_ack", runStatus: "idle" });
    // 队里先排一条（属主来源）
    const { enqueueTalkMessage } = await import("@/lib/server/task-talk-queue");
    enqueueTalkMessage(id, {
      source: "app",
      rawBody: { text: "先排着的这条" },
      options: { queueIfBusy: { source: "app" } },
    });
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    const res = await handleTaskQuestionInject(id, { text: "后到的这条" }, {});
    // 不超车：这条在队尾排着（或不排队），但绝不能被直接塞进 wait
    expect(await json(res)).not.toMatchObject({ delivered: true });
    // 保活被结束：wait 收到 skip（不是 message），本轮会收尾、队列随后 drain
    const outcome = await waiting;
    expect(outcome.status).toBe("skip");
    expect(persist).not.toHaveBeenCalled();
    steer.resolve(STEER_OUTCOME_DELIVERED);

    // 对照：把排队那条清掉后，同样的现场就能直达
    runningTasks.clear();
    taskStream.agentSessions.clear();
    __resetTaskTalkQueueForTest();
    vi.restoreAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = freshTaskId();
    const orderB: string[] = [];
    const rb = mkRun(orderB);
    arrange(b, orderB, { run: rb.run, actionStatus: "awaiting_ack", runStatus: "idle" });
    const waitingB = runWait({ key: b, plannedMs: 0, untilMessage: true });
    const resB = await handleTaskQuestionInject(b, { text: "只有这一条" }, {});
    expect(await json(resB)).toMatchObject({ ok: true, delivered: true });
    expect((await waitingB).status).toBe("message");
    rb.steer.resolve(STEER_OUTCOME_DELIVERED);
  });

  it("pi / 自定义后端（没有 run.steer）也能直达：这条路径只叫醒 wait、不 steer", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    // 不登记 currentRun（= 没有 run.steer 的后端形态）
    const { persist } = arrange(id, order, {
      actionStatus: "awaiting_ack",
      runStatus: "idle",
    });
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    const res = await handleTaskQuestionInject(id, { text: "接着干" }, {});
    expect(await json(res)).toMatchObject({ ok: true, delivered: true });
    expect(persist).toHaveBeenCalledTimes(1);
    const outcome = await waiting;
    expect(outcome.status).toBe("message");
    expect(outcome.message).toContain("接着干");
  });
});

describe("答完保持连接：保活轮次暂时没挂在等待上（模型在回答 / 心跳间隙）→ 入队，不假死强杀", () => {
  it("keepAlive 进行中、没有 waiter：属主消息带 queueIfBusy → 202 入队，不等收尾 / 不 abortStuck", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer } = mkRun(order);
    arrange(id, order, { run, actionStatus: "awaiting_ack", runStatus: "running" });
    ensureLoopWaitCurl(id); // 拼过保活 prompt = 保活轮次进行中
    const stopped = vi
      .spyOn(taskStream, "waitForTaskToStop")
      .mockResolvedValue(true);
    try {
      const res = await handleTaskQuestionInject(
        id,
        { text: "群里 / 输入条刚发的话" },
        { queueIfBusy: { source: "group_owner", senderName: "陈禄江" } },
      );
      expect(res.status).toBe(202);
      expect(await json(res)).toMatchObject({ ok: true, queued: true });
      expect(stopped).not.toHaveBeenCalled();
      expect(listTalkQueue(id)).toHaveLength(1);
    } finally {
      __resetLoopWaitForTest();
      __resetTaskTalkQueueForTest();
      steer.resolve(STEER_OUTCOME_DELIVERED);
    }
  });
});

describe("答完保持连接：进不了那个 wait 的消息要先结束保活（评审 P3：别走假死强杀）", () => {
  it("保活挂着 + forceModel → 先 interruptWaits(skip)，不落到「等收尾 20s / 假死强杀」", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer } = mkRun(order);
    arrange(id, order, { run, actionStatus: "awaiting_ack", runStatus: "idle" });
    // 模拟「wait 被 skip 后本轮正常收尾」：真实实现会轮询 runningTasks，测试里永远在表里
    const stopped = vi
      .spyOn(taskStream, "waitForTaskToStop")
      .mockResolvedValue(true);
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    // 显式换模型：这条进不了保活（要起新 agent），响应形态不是重点
    await handleTaskQuestionInject(
      id,
      { text: "换模型接着说", forceModel: { id: "gpt-5" } },
      {},
    ).catch(() => null);
    // 保活被结束（wait 收到 skip，而不是 message），本轮能正常收尾
    expect((await waiting).status).toBe("skip");
    // 走的是「等收尾」而不是「等不到 → 强杀 + 假告警」：stop 正常返回就不进 abortStuck 那条路
    expect(stopped).toHaveBeenCalled();
    steer.resolve(STEER_OUTCOME_DELIVERED);
  });

  it("保活挂着 + 外来内容 → 同样先结束保活（它不能绕过中途标记）", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer } = mkRun(order);
    arrange(id, order, { run, actionStatus: "awaiting_ack", runStatus: "idle" });
    vi.spyOn(taskStream, "waitForTaskToStop").mockResolvedValue(true);
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    await handleTaskQuestionInject(
      id,
      { text: "别人引用的话" },
      { foreignContentTurn: true },
    ).catch(() => null);
    expect((await waiting).status).toBe("skip");
    steer.resolve(STEER_OUTCOME_DELIVERED);
  });

  it("对照：普通消息（能直送）不会误结束保活", async () => {
    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer } = mkRun(order);
    arrange(id, order, { run, actionStatus: "awaiting_ack", runStatus: "idle" });
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    const res = await handleTaskQuestionInject(id, { text: "接着说" }, {});
    expect(await json(res)).toMatchObject({ ok: true, delivered: true });
    expect((await waiting).status).toBe("message");
    steer.resolve(STEER_OUTCOME_DELIVERED);
  });
});

describe("task 保活直达也带附件段（评审 P2）", () => {
  it("带附件的消息 → 交给 wait 的正文含 [ATTACHED_PATHS] 与绝对路径", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const dir = mkdtempSync(nodePath.join(os.tmpdir(), "ka-task-attach-"));
    const file = nodePath.join(dir, "log.txt");
    writeFileSync(file, "boom");

    const id = freshTaskId();
    const order: string[] = [];
    const { run, steer } = mkRun(order);
    arrange(id, order, { run, actionStatus: "awaiting_ack", runStatus: "idle" });
    const waiting = runWait({ key: id, plannedMs: 0, untilMessage: true });
    await handleTaskQuestionInject(
      id,
      { text: "这报错咋回事", attachments: [file] },
      {},
    ).catch(() => null);
    const outcome = await waiting;
    expect(outcome.status).toBe("message");
    expect(outcome.message).toContain("[ATTACHED_PATHS]");
    expect(outcome.message).toContain(file);
    steer.resolve(STEER_OUTCOME_DELIVERED);
  });
});
