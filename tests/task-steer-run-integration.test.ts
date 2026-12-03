/**
 * task 的「插话」端到端：真 task-fs + 真 task-runner（consumeSessionRun）+ 真注入链，只把 SDK 的 run 换成假的。
 *
 * 钉的是单测钉不到的接线：
 * 1. consumeSessionRun 在登记 runningTasks 时挂上 `currentRun`：steer 原样转给 SDK 的 run（没有 steer 的后端就没有这个方法），
 *    `wait` 是 consume 自己的「本轮已落定」信号——run 没结束它不落定、结束（含取消）后才落定，
 *    而不是裸的 `run.wait()`（取消后它可能永不 settle，在途的 steer 会白等到总期限）；
 * 2. 注入链真的把消息 steer 进这一轮：200 steered、user_reply 气泡真落盘、agent.send 没有第二次（没起新 run、没停止当前轮）、
 *    steer 收下后 onSettled 的结果是 delivered；
 * 3. 用户在 steer 落定前停了（stop 的第一步 revokeTaskOps）→ 这条作废（cancelled），不排回；
 * 4. 流抛错 → 自动重连的退避期间：旧 record 还挂在表里（action 仍是 running），但这条 run 已死——句柄要摘掉，
 *    「立即发送」不能再往它身上 steer（界面说「已发出」、实际要等重连后的整轮结束才送出）；在途的 steer 当场落定成 followup；
 * 5. 取消后 SDK 的 `run.wait()` 挂死：逃生口到点按已取消收尾，「本轮已落定」信号随之落定、在途的 steer 不会白等到总期限；
 * 6. 「立即发送」全链路（真队列 + 真 send-now 编排 + 真注入链）：插话没被收下 → 先撤销「已送达」登记、再排回队首，
 *    之后同一条重放不被当重复吞掉、也不写第二个气泡（单测只能用假依赖钉先后顺序，这里钉真实现的接线）；
 *    队里还排着别的消息时，它们整个过程里原样放回、不被误判成「别人点了停止」丢掉，排回的那条在最前面。
 *
 * 手法同 tests/consume-cancel-keeps-awaiting-ack.test.ts：deliverAskReply 起一条挂着的 run → 登记 runningTasks。
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskMetaV06 } from "@/lib/server/task-fs-core";
import type { SteerTaskResult } from "@/lib/server/task-steer";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-task-steer-run-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const mockCreate = vi.fn();
const mockResume = vi.fn();
vi.mock("@cursor/sdk", () => ({
  Agent: {
    create: (...args: unknown[]) => mockCreate(...args),
    resume: (...args: unknown[]) => mockResume(...args),
  },
}));

// 取消后 wait() 挂死的逃生口宽限：生产是 30s，这里压到 300ms，「挂死」用例才能在测试时限里跑完（别的用例的 wait 取消后立刻返回，不受影响）
vi.mock("@/lib/server/run-wait", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/run-wait")>()),
  CANCEL_WAIT_GRACE_MS: 300,
}));

// 「run 先结束、steer 仍没落定」的宽限（STEER_SETTLE_GRACE_MS）：生产是 5s，这里压到 300ms——
// 重连 / 取消挂死两个用例里在途的 steer 要等这段宽限才会落定成 followup，不必真等 5 秒（显式传了宽限的调用方不受影响）
vi.mock("@/lib/server/steer-race", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/steer-race")>();
  return {
    ...actual,
    raceSteer: (
      run: import("@/lib/server/steer-race").SteerableRun,
      prompt: string,
      opts: import("@/lib/server/steer-race").RaceSteerOpts = {},
    ) => actual.raceSteer(run, prompt, { ...opts, settleGraceMs: opts.settleGraceMs ?? 300 }),
  };
});

vi.mock("@/lib/server/mcp-oauth", () => ({
  enrichMcpServersWithOAuth: async <T>(servers: T) => servers,
}));
vi.mock("@/lib/server/mcp-probe", () => ({
  filterHealthyMcp: async (servers: Record<string, unknown>) => ({
    servers,
    dropped: [],
  }),
  invalidateMcpProbeCache: () => {},
}));
vi.mock("@/lib/server/skills-loader", () => ({
  loadSkills: async () => [],
  loadSkillsForTask: async () => [],
  renderSkillsForPrompt: () => "",
}));
vi.mock("@/lib/server/kill-orphans", () => ({
  reapTaskOrphans: vi.fn(),
}));
vi.mock("@/lib/server/meegle-cli", () => ({
  resolveUserIdentityForPrompt: async () => "",
}));
vi.mock("@/lib/server/chat-pending", () => ({
  cleanupChatTaskState: vi.fn(),
  invalidateCallerToken: vi.fn(),
  // 发给 agent 的整条消息在这里就是原文：脚注的措辞由 tests/task-steer-inject.test.ts 用真 buildAgentMessage 钉
  buildAgentMessage: (opts: { text: string }) => opts.text,
  cancelPending: vi.fn(),
  getPendingAsk: vi.fn(),
  setChatAwaitingNotifier: vi.fn(),
  setChatTaskActionHandler: vi.fn(),
  setOneShotCallerToken: vi.fn(),
  clearOneShotCallerTokenIf: vi.fn(),
  unsetChatAwaitingNotifierIf: vi.fn(),
  unsetChatTaskActionHandlerIf: vi.fn(),
}));

const { taskDir, withTaskLock, writeMeta } = await import("@/lib/server/task-fs-core");
const taskStream = await import("@/lib/server/task-stream");
const {
  agentSessions,
  allocTaskRunInstanceId,
  clearTaskStarting,
  pendingStopRequests,
  revokeTaskOps,
  runningTasks,
} = taskStream;
const { clearChatGate, endChatLifecycle } = await import("@/lib/server/chat-gate");
const { abortStuckRunForSend, deliverAskReply } = await import("@/lib/server/task-runner");
const taskInject = await import("@/lib/server/task-question-inject");
const { handleTaskQuestionInject } = taskInject;
const { canSteerTaskRun } = await import("@/lib/server/task-steer");
const taskTalkQueue = await import("@/lib/server/task-talk-queue");
const { __resetTaskTalkQueueForTest, enqueueTalkMessage, listTalkQueue } = taskTalkQueue;
const { sendQueuedTalkMessageNow } = await import("@/lib/server/task-talk-queue-send-now");
const { getTask, listTasks } = await import("@/lib/server/task-fs");

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(`task-steer-run-integration DATA_DIR 未隔离到 TMP：${taskDir("probe")}`);
}

// 跳过 boot-recovery：它会把盘上 runStatus=running 的任务当「上次进程遗留的僵尸」标成 error，
// 而本文件的用例恰恰要以 running 起手（与 consume-cancel-keeps-awaiting-ack 同款处理）。
const RECOVERY_FLAG = "__flowshipBootRecoveryPromiseV2__";
(globalThis as unknown as Record<string, Promise<void>>)[RECOVERY_FLAG] = Promise.resolve();
await listTasks();

const CREDS = { apiKey: "k", model: { id: "m", params: [] as never[] } };
const AGENT_ID = "agent_steer_run";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const waitUntil = async (pred: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await sleep(20);
  }
  throw new Error(`waitUntil 超时 ${ms}ms`);
};

const writeServerCreds = async (): Promise<void> => {
  const dataDir = process.env.FLOWSHIP_DATA_DIR!;
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(
    path.join(dataDir, "config.json"),
    JSON.stringify({ apiKey: CREDS.apiKey, defaultModel: CREDS.model }),
  );
};

/** 一条单 action 的 running 任务：run 在跑所以 runStatus=running，action 在 running */
const seedRunningTask = async (id: string): Promise<void> => {
  await writeMeta({
    id,
    title: `steer-run ${id}`,
    mode: "task",
    repoStatus: "developing",
    runStatus: "running",
    currentActionId: "act1",
    sessionAgentId: AGENT_ID,
    actions: [
      {
        id: "act1",
        n: 1,
        type: "plan",
        status: "running",
        userInstruction: "",
        artifactPath: null,
        startedAt: Date.now(),
        endedAt: null,
      },
    ],
    mrs: [],
    repoPaths: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as TaskMetaV06);
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe("task 插话：run 句柄登记 + 端到端", () => {
  const ids: string[] = [];
  const releasers: Array<() => void> = [];
  let seq = 0;

  const alloc = (): string => {
    const id = `t_steer_run_${Date.now()}_${seq++}`;
    ids.push(id);
    return id;
  };

  /**
   * 装一个会话 + 经 deliverAskReply 起一条「挂着的 run」，等它登记进 runningTasks。
   * withSteer=false 模拟 pi 等没有 steer 的后端；steer 的回执由测试经 steerCtl 手动落定。
   * `mode.streamThrows`：流在 gate 打开（breakStream / cancel / 用例收尾）后抛网络类错误，而不是正常结束——模拟断线；
   * `mode.hangWait`：`run.wait()` 永不返回（SDK 取消后 wait 挂死的真实故障形态），流仍照常随 gate 结束。
   */
  const startHangingRun = async (
    id: string,
    withSteer: boolean,
    mode: { streamThrows?: boolean; hangWait?: boolean } = {},
  ) => {
    const gate = deferred<void>();
    releasers.push(() => gate.resolve());
    const steerCtl = deferred<string>();
    const run: Record<string, unknown> & {
      cancel: ReturnType<typeof vi.fn>;
      steer?: ReturnType<typeof vi.fn>;
    } = {
      id: `run_${id}`,
      stream: async function* (): AsyncGenerator<unknown> {
        await gate.promise;
        // 「fetch failed」命中自动重连的可重试判定（isRetryableRunError）
        if (mode.streamThrows) throw new Error("fetch failed");
      },
      wait: vi.fn(async () => {
        if (mode.hangWait) return new Promise<never>(() => {});
        await gate.promise;
        return { status: "cancelled" as const };
      }),
      cancel: vi.fn(async () => {
        gate.resolve();
      }),
      ...(withSteer ? { steer: vi.fn(() => steerCtl.promise) } : {}),
    };
    const agent = {
      agentId: AGENT_ID,
      close: vi.fn(),
      send: vi.fn().mockResolvedValue(run),
    };
    agentSessions.set(id, {
      instanceId: allocTaskRunInstanceId(),
      agent: agent as never,
      agentId: agent.agentId,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      startSnapshot: { title: `steer-run ${id}` },
      repoPaths: [],
    });
    const sent = await deliverAskReply(
      (await getTask(id))!,
      "触发这一轮",
      undefined,
      "act1",
      { apiKey: CREDS.apiKey, model: CREDS.model },
    );
    expect(sent).toBe("sent");
    await waitUntil(() => runningTasks.has(id));
    return { run, agent, steerCtl, breakStream: () => gate.resolve() };
  };

  beforeEach(() => {
    mockCreate.mockReset();
    mockResume.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    // 先清排队（用例排回队首的条目不能在下面 run 收尾后被 drain 重放成真起会话），
    // 再取消还挂在表里的 record（用例失败 / 提前返回时 run 还在等 gate、wait 可能挂死），最后放行 gate、等它们收尾
    __resetTaskTalkQueueForTest();
    for (const id of ids) runningTasks.get(id)?.cancel();
    for (const release of releasers.splice(0)) release();
    for (const id of ids) {
      await waitUntil(() => !runningTasks.has(id), 5_000).catch(() => {});
    }
    for (const id of ids) {
      pendingStopRequests.delete(id);
      clearTaskStarting(id);
      runningTasks.delete(id);
      agentSessions.delete(id);
      clearChatGate(id);
      endChatLifecycle(id);
    }
    for (const id of ids) await withTaskLock(id, async () => undefined);
    for (const id of ids) {
      await fs.rm(taskDir(id), { recursive: true, force: true }).catch(() => {});
    }
    ids.length = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await fs.rm(TMP_ROOT, { recursive: true, force: true }).catch(() => {});
  });

  it(
    "登记：带 steer 的 SDK run 在跑时，runningTasks 上有 currentRun——steer 原样转给 SDK；wait 在 run 结束前悬着、结束（取消）后才落定",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { run } = await startHangingRun(id, true);

      const rec = runningTasks.get(id)!;
      expect(canSteerTaskRun(id)).toBe(true);
      expect(typeof rec.currentRun?.steer).toBe("function");

      void rec.currentRun!.steer!("插一句");
      expect(run.steer).toHaveBeenCalledTimes(1);
      expect(run.steer).toHaveBeenCalledWith("插一句");

      let ended: { status: string } | undefined;
      void rec.currentRun!.wait().then((r) => {
        ended = r;
      });
      await sleep(60);
      expect(ended).toBeUndefined();

      // 取消这一轮（假死恢复同款入口）：consume 走 cancelled 分支，「本轮已落定」信号随之落定
      await abortStuckRunForSend(id);
      await waitUntil(() => ended !== undefined);
      expect(ended!.status).toBe("cancelled");
    },
    60_000,
  );

  it(
    "SDK 的 run 没有 steer（pi 等后端）：currentRun 的 steer 缺省、canSteerTaskRun 为假——注入链据此不插话",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      await startHangingRun(id, false);

      const rec = runningTasks.get(id)!;
      expect(rec.currentRun).toBeDefined();
      expect(rec.currentRun!.steer).toBeUndefined();
      expect(canSteerTaskRun(id)).toBe(false);

      // 带着插话意愿也只是原样回 busy（由调用方决定停不停）
      const box: { calls: number } = { calls: 0 };
      const res = await handleTaskQuestionInject(
        id,
        { text: "x", bootArgs: { apiKey: CREDS.apiKey, model: CREDS.model } },
        { steerIfBusy: { onSettled: () => (box.calls += 1) } },
      );
      expect(res.status).toBe(409);
      expect(box.calls).toBe(0);
    },
    60_000,
  );

  it(
    "端到端：steer 进了正在跑的这一轮——200 steered、气泡真落盘、没起新 run、没停止当前轮；收下后 settled = delivered",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { run, agent, steerCtl } = await startHangingRun(id, true);
      expect(agent.send).toHaveBeenCalledTimes(1);
      const box: { settled?: Promise<SteerTaskResult> } = {};

      const res = await handleTaskQuestionInject(
        id,
        { text: "顺手把 README 也改了", clientItemId: "tq_e2e_1" },
        { steerIfBusy: { onSettled: (p) => (box.settled = p) } },
      );

      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, steered: true });
      // 把消息塞进了这一轮：steer 被调用、原文在里面
      expect(run.steer).toHaveBeenCalledTimes(1);
      expect(String(run.steer!.mock.calls[0]![0])).toContain("顺手把 README 也改了");
      // 没停止、没起新 run
      expect(run.cancel).not.toHaveBeenCalled();
      expect(agent.send).toHaveBeenCalledTimes(1);
      expect(runningTasks.has(id)).toBe(true);
      // 气泡真落盘（用户原文、挂在当前 action）
      const after = await getTask(id);
      const bubble = after!.events.find(
        (e) => e.kind === "user_reply" && e.text === "顺手把 README 也改了",
      );
      expect(bubble).toBeDefined();
      expect(bubble!.actionId).toBe("act1");

      steerCtl.resolve("complete_delivered");
      await expect(box.settled!).resolves.toBe("delivered");
    },
    60_000,
  );

  it(
    "用户在 steer 落定前停了（stop 的第一步 revokeTaskOps）：SDK 说没收下 → 作废（cancelled），不排回",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { steerCtl } = await startHangingRun(id, true);
      const box: { settled?: Promise<SteerTaskResult> } = {};

      const res = await handleTaskQuestionInject(
        id,
        { text: "马上又后悔了的插话", clientItemId: "tq_e2e_2" },
        { steerIfBusy: { onSettled: (p) => (box.settled = p) } },
      );
      expect(res.status).toBe(200);

      revokeTaskOps(id);
      steerCtl.resolve("revert_to_followup");
      await expect(box.settled!).resolves.toBe("cancelled");
    },
    60_000,
  );

  it(
    "同一轮没收下、用户没停（SDK 要求当后续消息）：settled = followup（调用方据此排回队首）",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { steerCtl } = await startHangingRun(id, true);
      const box: { settled?: Promise<SteerTaskResult> } = {};

      const res = await handleTaskQuestionInject(
        id,
        { text: "没被收下的插话", clientItemId: "tq_e2e_3" },
        { steerIfBusy: { onSettled: (p) => (box.settled = p) } },
      );
      expect(res.status).toBe(200);

      steerCtl.resolve("revert_to_followup");
      await expect(box.settled!).resolves.toBe("followup");
    },
    60_000,
  );

  it(
    "「立即发送」全链路（真队列 + 真 send-now 编排 + 真注入链）：插话没被收下 → 先撤销「已送达」登记、再排回队首；同一条重放不被当重复吞掉、不写第二个气泡",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { run, steerCtl } = await startHangingRun(id, true);

      // 记「撤销登记」与「排回队首」的先后（调用穿透到真实现）：必须先撤销——排回的同时 drain 就可能重放，
      // 重放带同一个 clientItemId，登记还在就会被当重复挡掉、这条用户收到过 200 的消息就悄悄丢了
      const order: string[] = [];
      const realForget = taskInject.forgetTaskQuestionDelivered;
      vi.spyOn(taskInject, "forgetTaskQuestionDelivered").mockImplementation((taskId, rawBody) => {
        order.push("forget");
        realForget(taskId, rawBody);
      });
      const realRequeue = taskTalkQueue.requeueSteeredTalkItem;
      vi.spyOn(taskTalkQueue, "requeueSteeredTalkItem").mockImplementation((taskId, item, opts) => {
        order.push("requeue");
        return realRequeue(taskId, item, opts);
      });

      // 队里还排着别的 app 消息（rest 非空）：整个「立即发送 → 插话没送达排回」过程里，它们不能被收尾的「别人点了停止」判据
      // 误判而丢掉（第 44 轮评审：此前这条用例的队列里只有目标一条，误判看不出来），也不能乱序
      const enq = (text: string, clientItemId?: string) => {
        const r = enqueueTalkMessage(id, {
          source: "app",
          rawBody: { text, ...(clientItemId ? { clientItemId } : {}) },
          options: {},
          ...(clientItemId ? { clientItemId } : {}),
        });
        if (!r.ok) throw new Error("应入队");
        return r;
      };
      enq("其余排队 1");
      const body = { text: "没被收下的插话", clientItemId: "tq_e2e_forget_1" };
      const queued = enq(body.text, body.clientItemId);
      enq("其余排队 2");

      const res = await sendQueuedTalkMessageNow(id, queued.itemId);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, itemId: queued.itemId, steered: true });
      expect(run.steer).toHaveBeenCalledTimes(1);
      // 目标条出了队；其余两条原样放回（没被当成「别人点了停止」丢掉）
      expect(listTalkQueue(id).map((i) => i.preview)).toEqual(["其余排队 1", "其余排队 2"]);

      // SDK 要求当后续消息发（没收下）：后台收尾 → 先撤销登记、再排回队首
      steerCtl.resolve("revert_to_followup");
      await waitUntil(() => listTalkQueue(id).length === 3);
      expect(order).toEqual(["forget", "requeue"]);
      // 排回的是队首，其余两条紧随其后、次序不变
      expect(listTalkQueue(id).map((i) => i.preview)).toEqual([
        "没被收下的插话",
        "其余排队 1",
        "其余排队 2",
      ]);

      // 登记真的撤销了：同一条（同 clientItemId、同正文）重放不被当重复吞掉，且（skipPersistUserReply）不写第二个气泡
      const replay = await handleTaskQuestionInject(id, body, {
        skipPersistUserReply: true,
        steerIfBusy: { onSettled: () => {} },
      });
      expect(replay.status).toBe(200);
      const replayBody = (await replay.json()) as { steered?: boolean; deduped?: boolean };
      expect(replayBody.deduped).toBeUndefined();
      expect(replayBody.steered).toBe(true);
      expect(run.steer).toHaveBeenCalledTimes(2);
      const bubbles = (await getTask(id))!.events.filter(
        (e) => e.kind === "user_reply" && e.text === body.text,
      );
      expect(bubbles).toHaveLength(1);
    },
    60_000,
  );

  it(
    "流抛错 → 自动重连的退避期间：旧 record 还挂在表里、但这条 run 已死——句柄摘掉，「立即发送」不再往它身上 steer（回 busy）；在途的 steer 当场落定成 followup",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { run, breakStream } = await startHangingRun(id, true, { streamThrows: true });
      const rec = runningTasks.get(id)!;
      expect(canSteerTaskRun(id)).toBe(true);

      // 断线之前先有一条插话在途（run 没收下、也没结束）
      const inflight: { settled?: Promise<SteerTaskResult> } = {};
      const first = await handleTaskQuestionInject(
        id,
        { text: "断线前发出的插话", clientItemId: "tq_e2e_reconnect_1" },
        { steerIfBusy: { onSettled: (p) => (inflight.settled = p) } },
      );
      expect(first.status).toBe(200);
      expect(run.steer).toHaveBeenCalledTimes(1);

      // 流断了（网络类错误）：consume 的 catch 摘句柄、落定在途的 steer，然后进入重连退避
      breakStream();
      await waitUntil(() => rec.currentRun === undefined, 5_000);
      // 重连退避期间旧 record 仍在表里（action 还是 running）——这正是「句柄不摘就会 steer 给死 run」的那个窗口
      expect(runningTasks.get(id)).toBe(rec);
      expect(canSteerTaskRun(id)).toBe(false);

      // 此刻再「立即发送」：不能 steer（run 已死），照旧回 busy 由调用方决定停不停
      const second: { calls: number } = { calls: 0 };
      const res = await handleTaskQuestionInject(
        id,
        {
          text: "断线后才发的插话",
          clientItemId: "tq_e2e_reconnect_2",
          bootArgs: { apiKey: CREDS.apiKey, model: CREDS.model },
        },
        { steerIfBusy: { onSettled: () => (second.calls += 1) } },
      );
      expect(res.status).toBe(409);
      expect(second.calls).toBe(0);
      expect(run.steer).toHaveBeenCalledTimes(1);

      // 在途的那条：run 死了、用户没停 → 没送达、该排回队首（不是白等重连后整轮结束、也不是作废）
      await expect(inflight.settled!).resolves.toBe("followup");

      // 收尾：用户在重连期间点停止——退避按 1s 分片检查，随即放弃重连、放掉占位
      rec.cancel();
      await waitUntil(() => !runningTasks.has(id), 10_000);
    },
    60_000,
  );

  it(
    "取消后 SDK 的 wait() 挂死：逃生口到点按已取消收尾，本轮「已落定」信号随之落定——在途的 steer 不会白等到总期限",
    async () => {
      const id = alloc();
      await writeServerCreds();
      await seedRunningTask(id);
      const { run } = await startHangingRun(id, true, { hangWait: true });
      const rec = runningTasks.get(id)!;

      const inflight: { settled?: Promise<SteerTaskResult> } = {};
      const res = await handleTaskQuestionInject(
        id,
        { text: "取消前发出的插话", clientItemId: "tq_e2e_hang_1" },
        { steerIfBusy: { onSettled: (p) => (inflight.settled = p) } },
      );
      expect(res.status).toBe(200);

      let ended: { status: string } | undefined;
      void rec.currentRun!.wait().then((r) => {
        ended = r;
      });

      // 取消：流随即结束，但 run.wait() 永不返回。裸 wait 的话 consume 一直卡着、信号永不落定（下面 waitUntil 会超时）
      const cancelledAt = Date.now();
      rec.cancel();
      expect(run.cancel).toHaveBeenCalledTimes(1);
      await waitUntil(() => ended !== undefined, 5_000);
      // 到点才走逃生口（宽限被压成 300ms：不会比取消更早——下界留 50ms 余量防计时器抖动；也不会拖到总期限）。
      // 不在宽限内断言「还没落定」：那要靠 sleep 与宽限比快慢，负载高时会误报
      expect(Date.now() - cancelledAt).toBeGreaterThanOrEqual(250);
      expect(ended!.status).toBe("cancelled");

      // 在途的 steer 随之落定（没收下 + 用户没 revoke → followup），而不是挂到 30 分钟总期限
      await expect(inflight.settled!).resolves.toBe("followup");
      await waitUntil(() => !runningTasks.has(id), 10_000);
    },
    60_000,
  );
});
