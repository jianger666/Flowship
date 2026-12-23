/**
 * 第 32 轮（Batch 33）回归测试：
 * - P3-1: ask-inject.ts 在 getTask 抛错、以及投递阶段抛错且会话仍存活时，归还已摘走的 pending ask
 * - P3-2: bridge-state.ts 的 rememberInboundReceivedAt 拒绝 NaN / Infinity / 非正数，不污染 bridge-state.json
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = path.join(os.tmpdir(), `round32-batch33-${Date.now()}`);
process.env.FLOWSHIP_DATA_DIR = path.join(TMP, "data");

const {
  agentSessions,
  deliverAskReply,
  deliverChatAskReply,
  getChatLifecycle,
  getTask,
  hasChatSession,
  saveImageAttachments,
  syncTaskPendingAskId,
  writeUserEventAndPublishStrict,
} = vi.hoisted(() => {
  type AnyFn = (...args: never[]) => unknown;
  return {
    agentSessions: new Map<string, unknown>(),
    deliverAskReply: vi.fn<AnyFn>(async () => "sent"),
    deliverChatAskReply: vi.fn<AnyFn>(async () => true),
    getChatLifecycle: vi.fn<AnyFn>(() => null),
    getTask: vi.fn<AnyFn>(),
    hasChatSession: vi.fn<AnyFn>(() => false),
    saveImageAttachments: vi.fn<AnyFn>(async () => []),
    syncTaskPendingAskId: vi.fn<AnyFn>(async () => undefined),
    writeUserEventAndPublishStrict: vi.fn<AnyFn>(async () => ({ id: "e1" })),
  };
});

vi.mock("@/lib/server/task-runner", () => ({ deliverAskReply }));
vi.mock("@/lib/server/chat-runner", () => ({
  getChatRunInstanceId: vi.fn(() => null),
  deliverChatAskReply,
  hasChatSession,
}));
vi.mock("@/lib/server/task-artifacts", () => ({ saveImageAttachments }));
vi.mock("@/lib/server/task-fs", () => ({ getTask, syncTaskPendingAskId }));
vi.mock("@/lib/server/task-stream", () => ({
  agentSessions,
  PERSIST_WARNING_DELIVERED: "已送达但持久化失败",
  writeUserEventAndPublishStrict,
}));
vi.mock("@/lib/server/chat-gate", () => ({ getChatLifecycle }));

const { clearPendingAsk, getPendingAsk, registerPendingAsk } = await import(
  "@/lib/server/chat-pending"
);
const { injectPendingAskText } = await import(
  "@/lib/server/feishu-bridge/ask-inject"
);
const {
  __resetBridgeStateForTest,
  getPersistedLastInboundAt,
  hasProcessedMessageId,
  markProcessedMessageId,
  rememberInboundReceivedAt,
} = await import("@/lib/server/feishu-bridge/bridge-state");

const TASK_ID = "task-r32-1";

const registerAsk = (askId: string): void => {
  registerPendingAsk(TASK_ID, {
    askId,
    questions: [{ id: "q1", question: "选哪个方案？", allowText: true }],
  });
};

describe("Batch 33 P3-1: ask-inject 异常路径归还 pending ask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentSessions.clear();
    clearPendingAsk(TASK_ID);
    getChatLifecycle.mockReturnValue(null);
    hasChatSession.mockReturnValue(false);
    deliverAskReply.mockResolvedValue("sent");
    deliverChatAskReply.mockResolvedValue(true);
    getTask.mockResolvedValue({
      id: TASK_ID,
      mode: "task",
      events: [],
    });
  });

  afterEach(() => {
    agentSessions.clear();
    clearPendingAsk(TASK_ID);
  });

  it("getTask 抛异常时归还 pending 并重抛原错误", async () => {
    registerAsk("ask-read-err");
    getTask.mockRejectedValueOnce(new Error("EIO: disk read failed"));

    await expect(injectPendingAskText(TASK_ID, "方案 A")).rejects.toThrow(
      "EIO: disk read failed",
    );
    expect(getPendingAsk(TASK_ID)?.askId).toBe("ask-read-err");
  });

  it("task 模式投递抛异常且 agentSessions 仍存活时归还 pending 并重抛", async () => {
    registerAsk("ask-task-throw");
    agentSessions.set(TASK_ID, {});
    deliverAskReply.mockRejectedValueOnce(new Error("deliver boom"));

    await expect(injectPendingAskText(TASK_ID, "方案 B")).rejects.toThrow(
      "deliver boom",
    );
    expect(getPendingAsk(TASK_ID)?.askId).toBe("ask-task-throw");
  });

  it("task 模式投递抛异常但会话已死时不归还 pending", async () => {
    registerAsk("ask-task-dead");
    deliverAskReply.mockRejectedValueOnce(new Error("session dead"));

    await expect(injectPendingAskText(TASK_ID, "方案 B")).rejects.toThrow(
      "session dead",
    );
    expect(getPendingAsk(TASK_ID)).toBeNull();
  });

  it("chat 模式投递抛异常且 hasChatSession 为 true 时归还 pending 并重抛", async () => {
    registerAsk("ask-chat-throw");
    getTask.mockResolvedValueOnce({
      id: TASK_ID,
      mode: "chat",
      events: [],
    });
    hasChatSession.mockReturnValue(true);
    deliverChatAskReply.mockRejectedValueOnce(new Error("chat deliver boom"));

    await expect(injectPendingAskText(TASK_ID, "方案 C")).rejects.toThrow(
      "chat deliver boom",
    );
    expect(getPendingAsk(TASK_ID)?.askId).toBe("ask-chat-throw");
  });
});

describe("Batch 33 P3-2: bridge-state rememberInboundReceivedAt 非法时间戳防护", () => {
  const dir = () => path.join(TMP, "data", "feishu-bridge");
  const corruptFiles = async () => {
    try {
      return (await fs.readdir(dir())).filter((n) =>
        n.startsWith("bridge-state.json.corrupt-"),
      );
    } catch {
      return [];
    }
  };

  beforeEach(async () => {
    await __resetBridgeStateForTest();
    await fs.rm(TMP, { recursive: true, force: true });
    await fs.mkdir(path.join(TMP, "data"), { recursive: true });
  });

  afterEach(async () => {
    await __resetBridgeStateForTest();
    await fs.rm(TMP, { recursive: true, force: true });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1000])(
    "忽略非法时间戳 %s，不写盘也不触发后续隔离清空",
    async (badTs) => {
      await markProcessedMessageId("om_keep");
      const validTs = 1_700_000_000_000;
      await rememberInboundReceivedAt(validTs);

      await rememberInboundReceivedAt(badTs);
      // 紧接着触发一次写盘：若上面写入了 null，readStoreForWrite 会隔离并清空历史
      await markProcessedMessageId("om_next");

      expect(await getPersistedLastInboundAt()).toBe(validTs);
      expect(await hasProcessedMessageId("om_keep")).toBe(true);
      expect(await hasProcessedMessageId("om_next")).toBe(true);
      expect(await corruptFiles()).toEqual([]);
    },
  );
});
