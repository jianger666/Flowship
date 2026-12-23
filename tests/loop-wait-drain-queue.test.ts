/**
 * 保活（答完保持连接）刚挂上等待时，把「模型还在回答 / 两次心跳之间」按忙入队的队首消息取出来交给等待。
 *
 * 背景：保活期间 run 一直是 running，普通投递只有在「有人正挂在等待上」时才走 keepalive 直送；
 * 消息若在模型思考 / 心跳间隙到达会走「忙 → 入队（202）」，而队列只在本轮收尾后才 drain——
 * 保活下本轮不会自己收尾，这条就永远到不了模型面前（飞书群 / 输入条都可能是这个症状）。
 *
 * 这里真调 loop-wait 路由 + 真 session-wait 注册表；队列侧按模式分别验：
 * - chat：takeQueuedTextForKeepAlive 取到正文 → 等待以 message 收尾、输出 [LOOP_MESSAGES]；
 * - task：pumpTalkQueueForKeepAlive 真实现（真 task-talk-queue，只 mock 掉注入链）——
 *   可进等待的队首被摘出并交给 handleTaskQuestionInject（保活队首重放标记）；别人的内容 / 外来内容
 *   返回 defer_to_flush → 结束保活、输出 [LOOP_END]，条目留在队里交常规 drain。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { takeChatMock, pumpState } = vi.hoisted(() => ({
  takeChatMock: vi.fn(async (taskId: string) => {
    void taskId;
    return null as
      | { kind: "text"; text: string }
      | { kind: "defer_to_flush" }
      | null;
  }),
  pumpState: { inject: vi.fn() },
}));

const TASK_CHAT = "t_loop_drain_chat";
const TASK_TASK = "t_loop_drain_task";

vi.mock("@/lib/server/task-fs", () => ({
  getTask: async (id: string) =>
    id === TASK_CHAT
      ? { id, mode: "chat" }
      : id === TASK_TASK
        ? { id, mode: "task" }
        : null,
}));
vi.mock("@/lib/server/keep-alive", () => ({
  keepAliveSettingNow: () => null,
  keepAliveEnabledNow: () => false,
}));
vi.mock("@/lib/server/chat-runner", () => ({
  getChatRunInstanceId: vi.fn(() => null),
  takeQueuedTextForKeepAlive: takeChatMock,
}));
vi.mock("@/lib/server/task-question-inject", () => ({
  handleTaskQuestionInject: pumpState.inject,
}));
// task-talk-queue 内部只做队列快照 / 通知，测试里不需要
vi.mock("@/lib/server/task-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/task-stream")>();
  return {
    ...actual,
    publishTaskStreamEvent: vi.fn(),
    writeEventAndPublish: vi.fn(async () => null),
  };
});

const { GET } = await import("@/app/api/tasks/[id]/loop-wait/route");
const loopWait = await import("@/lib/server/loop-wait");
const sessionWait = await import("@/lib/server/session-wait");
const talkQueue = await import("@/lib/server/task-talk-queue");

const ctxOf = (id: string) => ({ params: Promise.resolve({ id }) });

const drain = async (body: ReadableStream<Uint8Array> | null): Promise<string> => {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  return out;
};

const openRequest = (id: string) => {
  const { token } = loopWait.openLoopWait(id);
  const url = new URL(`http://127.0.0.1/api/tasks/${id}/loop-wait`);
  url.searchParams.set("token", token);
  return new Request(url);
};

beforeEach(() => {
  vi.clearAllMocks();
  loopWait.__resetLoopWaitForTest();
  talkQueue.__resetTaskTalkQueueForTest();
});

describe("loop-wait 刚挂上等待 → 取队首消息", () => {
  it("chat：队列里有待送达消息 → 直接回 [LOOP_MESSAGES] + 正文（不再干等到心跳超时）", async () => {
    takeChatMock.mockResolvedValue({ kind: "text", text: "队列里的话" });
    const res = await GET(openRequest(TASK_CHAT), ctxOf(TASK_CHAT));
    expect(res.status).toBe(200);
    const out = await drain(res.body);
    expect(takeChatMock).toHaveBeenCalledWith(TASK_CHAT);
    expect(out).toContain("[LOOP_MESSAGES]");
    expect(out).toContain("队列里的话");
    expect(sessionWait.hasMessageWaiter(TASK_CHAT)).toBe(false);
  });

  it("chat：队首是别人的内容（defer_to_flush）→ [LOOP_END] 结束保活，交给本轮收尾后的常规 flush", async () => {
    takeChatMock.mockResolvedValue({ kind: "defer_to_flush" });
    const res = await GET(openRequest(TASK_CHAT), ctxOf(TASK_CHAT));
    const out = await drain(res.body);
    expect(out).toContain("[LOOP_END]");
  });

  it("task：队首是可进保活的属主消息 → pump 摘出并重放（带保活队首标记），队列清空", async () => {
    pumpState.inject.mockImplementation(async (taskId: string) => {
      sessionWait.interruptWaits(taskId, "steer", { message: "任务队列里的话" });
      return new Response(JSON.stringify({ ok: true, delivered: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const enq = talkQueue.enqueueTalkMessage(TASK_TASK, {
      source: "group_owner",
      rawBody: { text: "任务队列里的话" },
      options: { userReplyMetaExtra: { source: "feishu_group" } },
      senderName: "陈禄江",
    });
    expect(enq.ok).toBe(true);

    const res = await GET(openRequest(TASK_TASK), ctxOf(TASK_TASK));
    const out = await drain(res.body);

    expect(out).toContain("[LOOP_MESSAGES]");
    expect(out).toContain("任务队列里的话");
    expect(pumpState.inject).toHaveBeenCalledTimes(1);
    const [taskId, rawBody, options] = pumpState.inject.mock.calls[0] as unknown as [
      string,
      { text?: string },
      { keepAliveHeadReplay?: boolean; queueIfBusy?: unknown },
    ];
    expect(taskId).toBe(TASK_TASK);
    expect(rawBody.text).toBe("任务队列里的话");
    expect(options.keepAliveHeadReplay).toBe(true);
    expect(options.queueIfBusy).toBeUndefined();
    expect(talkQueue.listTalkQueue(TASK_TASK)).toHaveLength(0);
  });

  it("task：队首是群非属主消息（不能直送等待）→ [LOOP_END] 结束保活，条目留在队里交常规 drain", async () => {
    const enq = talkQueue.enqueueTalkMessage(TASK_TASK, {
      source: "group_other",
      rawBody: { text: "同事问的问题" },
      options: { groupNonOwner: { name: "同事" } },
      senderName: "同事",
      senderKey: "ou_x",
    });
    expect(enq.ok).toBe(true);
    const res = await GET(openRequest(TASK_TASK), ctxOf(TASK_TASK));
    const out = await drain(res.body);
    expect(out).toContain("[LOOP_END]");
    expect(pumpState.inject).not.toHaveBeenCalled();
    expect(talkQueue.listTalkQueue(TASK_TASK)).toHaveLength(1);
  });

  it("task：队首是可进保活的消息、但等待已被取消（注入回 busy）→ 条目放回队首，不丢", async () => {
    pumpState.inject.mockImplementation(async () => {
      return new Response(JSON.stringify({ ok: false, error: "busy" }), { status: 409 });
    });
    talkQueue.enqueueTalkMessage(TASK_TASK, {
      source: "app",
      rawBody: { text: "输入条的话" },
      options: {},
    });
    const res = await GET(openRequest(TASK_TASK), ctxOf(TASK_TASK));
    // 注入没送出去：等待仍在（不会卡死也没有消息）——这里不等流结束，直接取消连接收尾
    for (let i = 0; i < 100 && pumpState.inject.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(pumpState.inject).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (talkQueue.listTalkQueue(TASK_TASK).length === 1) break;
    }
    expect(talkQueue.listTalkQueue(TASK_TASK)).toHaveLength(1);
    await res.body?.cancel();
  });
});
