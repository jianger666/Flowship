/**
 * task 注入链的公平性：新消息不许越过已经排队的消息（与 chat-inject 的「队列非空 / drain 中 → 入队」同口径）。
 *
 * 背景（第 36 轮评审 P2-2）：chat 在直送前先看「队列里有没有人 / 队首是不是正在送」，有就排在后面
 *（chat-inject 的 `getChatQueueCount > 0 || isChatQueueDraining`）；task 的注入链只在「agent 真在跑」时才排队：
 *  - run 刚结束、1 秒一跳的 drain 还没来得及放行队首的窗口里，新消息直送起了新 run，先排的反而排在它后面；
 *  - 「等收尾」（waitingForDrain：已交卷 / 刚停止）那条等完就直送，根本不看队列。
 * 现在：不忙之后、直送之前加一道——前面有人排着（或队首正在被送）就排到队尾。
 *
 * 全走真实注入链 + 真实队列（只 mock 读盘 / 真正送达给 agent 的那一下）。每个用例独占 taskId。
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-tq-fairness-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const taskStream = await import("@/lib/server/task-stream");
const { agentSessions, runningTasks } = taskStream;
const taskFs = await import("@/lib/server/task-fs");
const taskRunner = await import("@/lib/server/task-runner");
const {
  __resetTaskTalkQueueForTest,
  __tickTalkQueueDrainForTest,
  enqueueTalkMessage,
  hasTalkQueueAhead,
  listTalkQueue,
} = await import("@/lib/server/task-talk-queue");
const { handleTaskQuestionInject } = await import("@/lib/server/task-question-inject");

let seq = 0;
const freshTaskId = (): string => `fair_task_${++seq}_${Date.now()}`;

type World = {
  runStatus: "idle" | "running";
  /** 当前 action 的状态；缺省 = 没有 action（会话没了就走一次性答疑——这里 deliver 被 mock 成 sent，走不到） */
  actionStatus?: "awaiting_ack";
  events?: unknown[];
};

const metaOf = (id: string, w: World) => ({
  id,
  title: "t",
  mode: "task" as const,
  runStatus: w.runStatus,
  repoStatus: "developing" as const,
  repoPaths: [] as string[],
  actions: w.actionStatus
    ? [
        {
          id: "act_1",
          type: "build" as const,
          status: w.actionStatus,
          n: 1,
          userInstruction: "",
          artifactPath: null,
          startedAt: Date.now(),
          endedAt: Date.now(),
        },
      ]
    : [],
  currentActionId: w.actionStatus ? "act_1" : null,
  mrs: [],
  events: w.events ?? [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

/** 读盘 mock + 「送达给 agent」成功 + user_reply 落盘成功；返回 spy 用来数真正注入了几次 */
const arrange = (world: World) => {
  vi.spyOn(taskFs, "getTaskMeta").mockImplementation((async (id: string) =>
    metaOf(id, world)) as never);
  vi.spyOn(taskFs, "getTaskWithTailEvents").mockImplementation((async (id: string) =>
    metaOf(id, world)) as never);
  const deliver = vi
    .spyOn(taskRunner, "deliverTaskQuestion")
    .mockResolvedValue("sent" as Awaited<ReturnType<typeof taskRunner.deliverTaskQuestion>>);
  const persist = vi
    .spyOn(taskStream, "writeUserEventAndPublishStrict")
    .mockResolvedValue({ id: "ev_1" } as never);
  return { deliver, persist };
};

const BOOT = { apiKey: "k", model: { id: "m" } };
const body = (text: string, clientItemId?: string) => ({
  text,
  bootArgs: BOOT,
  ...(clientItemId ? { clientItemId } : {}),
});

/** 先到的那条：已经在队里排着（与 route 入队同形：rawBody 带 clientItemId，重放时原样带回） */
const enqueueEarlier = (
  taskId: string,
  text: string,
  source: "app" | "group_other" | "group_owner" = "app",
  clientItemId = `c-${text}`,
) =>
  enqueueTalkMessage(taskId, {
    source,
    rawBody: body(text, clientItemId),
    options: {},
    clientItemId,
    ...(source === "group_other" ? { senderKey: "ou_stranger", senderName: "路人" } : {}),
  });

/** 用户在输入条按回车（与 route 同形：queueIfBusy.source=app + clientItemId） */
const sendFromInputBar = (taskId: string, text: string, clientItemId = `c-${text}`) =>
  handleTaskQuestionInject(taskId, body(text, clientItemId), {
    queueIfBusy: { source: "app", clientItemId },
  });

const deliveredTexts = (deliver: ReturnType<typeof arrange>["deliver"]): string[] =>
  deliver.mock.calls.map((c) => String(c[1]));

afterEach(() => {
  runningTasks.clear();
  agentSessions.clear();
  __resetTaskTalkQueueForTest();
  vi.restoreAllMocks();
});

describe("新消息不越过已排队的：不忙之后、直送之前先看前面有没有人", () => {
  it("run 刚结束、队首还没被 drain 放行：新消息排到队尾、不直送；之后按先后次序一条一条送达", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    enqueueEarlier(taskId, "先排的");

    const res = await sendFromInputBar(taskId, "后到的");
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true, queued: true, position: 2 });
    // 没有越过去：此刻 agent 一条都没收到
    expect(deliver).not.toHaveBeenCalled();
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["先排的", "后到的"]);

    // drain 一次放一条、先进先出
    await __tickTalkQueueDrainForTest(taskId);
    expect(deliveredTexts(deliver)).toHaveLength(1);
    expect(deliveredTexts(deliver)[0]).toContain("先排的");
    await __tickTalkQueueDrainForTest(taskId);
    expect(deliveredTexts(deliver)).toHaveLength(2);
    expect(deliveredTexts(deliver)[1]).toContain("后到的");
    expect(listTalkQueue(taskId)).toHaveLength(0);
  });

  it("已经排着的那条被用户原样重发（202 的响应丢了）：回同一个 itemId，既不直送、也不重复排——FIFO 位置不变", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    enqueueEarlier(taskId, "甲");
    const first = await sendFromInputBar(taskId, "乙");
    const firstId = ((await first.json()) as { itemId: string }).itemId;
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["甲", "乙"]);

    // 用户没收到 202、按回车重发「乙」（同 clientItemId 同正文）：以前空闲时会越过「甲」直送，现在仍是第 2 位
    const retry = await sendFromInputBar(taskId, "乙");
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ queued: true, itemId: firstId, position: 2 });
    expect(deliver).not.toHaveBeenCalled();
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["甲", "乙"]);
  });

  it("队首正在被送（已摘出队、还没送达）：队列此刻是空的，新消息也排在它后面", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    let release!: () => void;
    deliver.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve("sent" as never);
        }),
    );
    enqueueEarlier(taskId, "先排的");

    // 一次 drain：把队首摘出队、卡在「送达给 agent」这一步
    const tick = __tickTalkQueueDrainForTest(taskId);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(listTalkQueue(taskId)).toHaveLength(0);
    // 队列是空的，但前面仍有一条在路上
    expect(hasTalkQueueAhead(taskId, "app")).toBe(true);

    const res = await sendFromInputBar(taskId, "后到的");
    expect(res.status).toBe(202);
    expect(deliver).toHaveBeenCalledTimes(1); // 没有第二条直送

    release();
    await tick;
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["后到的"]);
    await __tickTalkQueueDrainForTest(taskId);
    expect(deliveredTexts(deliver)).toHaveLength(2);
    expect(deliveredTexts(deliver)[0]).toContain("先排的");
    expect(deliveredTexts(deliver)[1]).toContain("后到的");
  });

  it("等收尾那条（已交卷 / 刚停止的 run 还在收尾）：等完之后前面仍有人排着 → 照样排队，不再直送", async () => {
    const taskId = freshTaskId();
    const world: World = { runStatus: "running", actionStatus: "awaiting_ack" };
    const { deliver } = arrange(world);
    runningTasks.set(taskId, {
      instanceId: 1,
      agentId: "a",
      startedAt: Date.now(),
      startSnapshot: { title: "" },
      cancel: () => {},
    });
    enqueueEarlier(taskId, "先排的");
    // 收尾在请求等待期间结束（waitForTaskToStop 每 100ms 看一次）
    setTimeout(() => {
      runningTasks.delete(taskId);
      world.runStatus = "idle";
    }, 150);

    const res = await sendFromInputBar(taskId, "后到的");
    expect(res.status).toBe(202);
    expect(deliver).not.toHaveBeenCalled();
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["先排的", "后到的"]);
  });
});

describe("不该排的照旧", () => {
  it("队列是空的 → 照常直送（公平性判定不误伤空闲直送）", async () => {
    const taskId = freshTaskId();
    const { deliver, persist } = arrange({ runStatus: "idle" });
    const res = await sendFromInputBar(taskId, "没人排着");
    expect(res.status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(listTalkQueue(taskId)).toHaveLength(0);
  });

  it("没带 queueIfBusy（调用方不接受 202，如错误卡重试）：行为不变、照旧直送", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    enqueueEarlier(taskId, "先排的");
    const res = await handleTaskQuestionInject(taskId, body("不排队的调用方", "c-plain"));
    expect(res.status).toBe(200);
    expect(deliveredTexts(deliver)).toHaveLength(1);
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["先排的"]);
  });

  it("有待答提问：回车是「答 / 跳过」那组提问（agent 正阻塞在它上面），不排到队尾——否则 run 等答案、队列等 run，互相等死", async () => {
    const taskId = freshTaskId();
    const askEvent = {
      id: "ev_ask",
      ts: Date.now(),
      kind: "ask_user_request",
      text: "要不要?",
      meta: { askId: "ask_fair_1", token: "tk" },
    };
    const { deliver } = arrange({ runStatus: "idle", events: [askEvent] });
    // 槽上没有 curl 可写：不真等 15 秒，按「没吃到」继续走直送
    const askSkip = await import("@/lib/server/ask-skip");
    vi.spyOn(askSkip, "fulfillAskSkipViaWait").mockResolvedValue(false);
    enqueueEarlier(taskId, "先排的");

    const res = await sendFromInputBar(taskId, "我直接回答");
    expect(res.status).toBe(200);
    expect(deliveredTexts(deliver)).toHaveLength(1);
    expect(deliveredTexts(deliver)[0]).toContain("我直接回答");
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["先排的"]);
  });

  it("群里非属主（group_other）垫后：队里只有他们时，属主 / app 的新消息不必等，直送；他们的新消息要排在所有人后面", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    enqueueEarlier(taskId, "路人先排的", "group_other");

    // 属主一方：drain 本来就让 group_other 垫后，直送不算插队
    const own = await sendFromInputBar(taskId, "属主的话");
    expect(own.status).toBe(200);
    expect(deliveredTexts(deliver)).toHaveLength(1);
    expect(deliveredTexts(deliver)[0]).toContain("属主的话");
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["路人先排的"]);

    // 另一个路人的新消息（并入活会话）：前面有人排着，排队
    agentSessions.set(taskId, {} as never);
    const other = await handleTaskQuestionInject(
      taskId,
      body("路人后到的", "om_other_2"),
      {
        groupNonOwner: { name: "路人乙" },
        queueIfBusy: {
          source: "group_other",
          senderName: "路人乙",
          senderKey: "ou_other_2",
          clientItemId: "om_other_2",
        },
      },
    );
    expect(other.status).toBe(202);
    expect(deliveredTexts(deliver)).toHaveLength(1);
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["路人先排的", "路人后到的"]);
  });
});

describe("定时到点 / 浏览器交还（scheduledTrigger）也不越过排队的消息（r37）", () => {
  // 它们不带 queueIfBusy（不占用户的排队名额、也不接受 202），所以不是「排到队尾」，而是回 409 task_busy 让调度器 / 交还重试按「忙」下个 tick 再送
  //（与 chat-inject 对 scheduledTrigger 的口径一致）。没有这道时：空闲 + 队列非空的窗口里它直送起新 run，先排的反而排在它后面。
  const scheduled = (taskId: string, text: string) =>
    handleTaskQuestionInject(taskId, body(text, `sched-${text}`), { scheduledTrigger: true });

  it("空闲但前面有人排着：409 task_busy、不直送、不占排队名额；队首送完之后再来就直送", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    enqueueEarlier(taskId, "先排的");

    const res = await scheduled(taskId, "到点的消息");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "task_busy" });
    expect(deliver).not.toHaveBeenCalled();
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["先排的"]);

    await __tickTalkQueueDrainForTest(taskId);
    expect(deliveredTexts(deliver)).toHaveLength(1);
    expect(deliveredTexts(deliver)[0]).toContain("先排的");
    // 队列空了：调度器下个 tick 重试 → 直送
    const retry = await scheduled(taskId, "到点的消息");
    expect(retry.status).toBe(200);
    expect(deliveredTexts(deliver)).toHaveLength(2);
    expect(deliveredTexts(deliver)[1]).toContain("到点的消息");
  });

  it("队首正在被送（已摘出队、还没送达，队列此刻是空的）：同样 409，不抢在它前面", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange({ runStatus: "idle" });
    let release!: () => void;
    deliver.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve("sent" as never);
        }),
    );
    enqueueEarlier(taskId, "先排的");
    const tick = __tickTalkQueueDrainForTest(taskId);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(listTalkQueue(taskId)).toHaveLength(0);

    const res = await scheduled(taskId, "到点的消息");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "task_busy" });
    expect(deliver).toHaveBeenCalledTimes(1);

    release();
    await tick;
  });

  it("队列是空的 → 照常直送（不误伤）；队里只有群里非属主（group_other）垫后的 → 也不必等", async () => {
    const empty = freshTaskId();
    const a = arrange({ runStatus: "idle" });
    expect((await scheduled(empty, "没人排着")).status).toBe(200);
    expect(deliveredTexts(a.deliver)).toHaveLength(1);

    const taskId = freshTaskId();
    enqueueEarlier(taskId, "路人先排的", "group_other");
    expect((await scheduled(taskId, "到点的消息")).status).toBe(200);
    expect(deliveredTexts(a.deliver)).toHaveLength(2);
    expect(listTalkQueue(taskId).map((i) => i.preview)).toEqual(["路人先排的"]);
  });
});

describe("hasTalkQueueAhead（判定本身）", () => {
  it("空队列 → 没有人在前面", () => {
    const taskId = freshTaskId();
    for (const s of ["app", "group_owner", "group_reply", "group_other"] as const) {
      expect(hasTalkQueueAhead(taskId, s), s).toBe(false);
    }
  });

  it("队里有属主一方（app / group_owner / group_reply）的条目 → 谁来都得排在后面", () => {
    for (const earlier of ["app", "group_owner", "group_reply"] as const) {
      const taskId = freshTaskId();
      enqueueEarlier(taskId, `先排的-${earlier}`, earlier as "app" | "group_owner");
      for (const s of ["app", "group_owner", "group_reply", "group_other"] as const) {
        expect(hasTalkQueueAhead(taskId, s), `${earlier} → ${s}`).toBe(true);
      }
    }
  });

  it("队里只有 group_other → 只有新来的也是 group_other 才排在后面", () => {
    const taskId = freshTaskId();
    enqueueEarlier(taskId, "路人先排的", "group_other");
    expect(hasTalkQueueAhead(taskId, "app")).toBe(false);
    expect(hasTalkQueueAhead(taskId, "group_owner")).toBe(false);
    expect(hasTalkQueueAhead(taskId, "group_reply")).toBe(false);
    expect(hasTalkQueueAhead(taskId, "group_other")).toBe(true);
  });
});
