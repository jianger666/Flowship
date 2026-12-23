/**
 * chat 发消息时 run 正在跑 → 立刻入队，不先打「发送前快照」。
 *
 * 2026-11-19 实测：对话里「1 条排队中」点开却是「队列已空」。原因是服务端对「忙线」消息先打快照
 * （captureChatCheckpoint，大仓 1–10s）、才发现 sendChatMessage 回 busy、才入队——快照白打
 * （排队消息 flush 时自己会重打），还把入队推迟了一个快照：客户端本地早已显示「排队中」，服务端队列却是空的。
 * 日志里这条路径的特征：`checkpoint#send=10434ms sendChatMessage=0ms`（chat-reply-timings.log）。
 *
 * 这里钉：
 * - run 在跑（非 owner）→ 不打快照、不 sendChatMessage、直接 enqueue，回 202 queued；
 * - 对照：run 不在跑 → 照旧「先快照再 send」；
 * - resume 出来的 owner 自己认领了 runActive（isChatSendBusy 恒为真）→ 不能因此把自己排进队，仍要先发这条。
 *
 * mock 骨架抄 chat-inject-boot-progress.test.ts（chat-inject 同一张依赖图）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Task } from "@/lib/types";

let sessionAlive = false;

const {
  getTask,
  hasChatSession,
  resumeChatSession,
  runChatSession,
  sendChatMessage,
  publishTaskStreamEvent,
  captureChatCheckpoint,
  isChatSendBusy,
  isChatQueueDraining,
  isWaitingForNextMessage,
  deliverToKeepAliveWait,
  getChatQueueCount,
  enqueueChatMessage,
} = vi.hoisted(() => {
  type AnyFn = (...args: never[]) => unknown;
  return {
    // 默认：没拍到快照（ok:false）——不影响发送、只是不带 checkpointed
    captureChatCheckpoint: vi.fn<AnyFn>(async () => ({
      ok: false,
      repoSnapshots: [],
      elapsedMsByRepo: {},
      warnings: [],
    })),
    getTask: vi.fn<AnyFn>(),
    hasChatSession: vi.fn<AnyFn>(() => sessionAlive),
    // 默认：恢复成功并当上 owner（instanceId=7）
    resumeChatSession: vi.fn<AnyFn>(async () => {
      sessionAlive = true;
      return 7;
    }),
    runChatSession: vi.fn<AnyFn>(async () => {
      sessionAlive = true;
    }),
    sendChatMessage: vi.fn<AnyFn>(async () => "sent"),
    publishTaskStreamEvent: vi.fn<AnyFn>(),
    isChatSendBusy: vi.fn<AnyFn>(() => false),
    // 「答完保持连接」：本文件默认没有等待中的 keepalive，按用例再打开
    isWaitingForNextMessage: vi.fn<AnyFn>(() => false),
    deliverToKeepAliveWait: vi.fn<AnyFn>(async () => ({ delivered: false, persisted: false })),
    isChatQueueDraining: vi.fn<AnyFn>(() => false),
    getChatQueueCount: vi.fn<AnyFn>(() => 0),
    enqueueChatMessage: vi.fn<AnyFn>(() => ({ ok: true, itemId: "item-1", queuedCount: 1 })),
  };
});

vi.mock("@/lib/server/task-fs", () => ({
  getTask,
  setTaskRunStatus: vi.fn(async (id: string) => ({ id })),
  updateTaskFields: vi.fn(async () => null),
  syncTaskPendingAskId: vi.fn(async () => undefined),
}));
vi.mock("@/lib/server/task-artifacts", () => ({
  saveImageAttachments: vi.fn(async () => []),
}));
vi.mock("@/lib/server/chat-runner", () => ({
  getChatRunInstanceId: vi.fn(() => null),
  cancelChatRun: vi.fn(),
  // 保活直送要用它拼附件段（真实实现是纯字符串拼装，这里直接给一份等价的）
  composeChatPrompt: (
    text: string,
    imagePaths?: string[],
    attachmentPaths?: string[],
    keepAlive?: boolean,
  ) => {
    const lines = [text];
    if (imagePaths && imagePaths.length > 0) {
      lines.push("", "[ATTACHED_IMAGES] 用户附了以下图片、请用 `read` 工具逐一读取：", ...imagePaths);
    }
    if (attachmentPaths && attachmentPaths.length > 0) {
      lines.push("", "[ATTACHED_PATHS] 用户附了以下文件 / 目录路径、按需用 `read` / `grep` / `glob` 读取：", ...attachmentPaths);
    }
    if (keepAlive) lines.push("", "## 答完保持连接（本次已开启）");
    return lines.join("\n");
  },
  // 「答完保持连接」直达路径：默认没有等待中的 keepalive（按用例再打开）
  deliverToKeepAliveWait,
  forceClearChatRun: vi.fn(),
  // 上下文文档只在起会话时进 prompt；改了要懒重启（chat-inject 的 contextDocsUnchanged）
  getChatRunContextDocsSignature: vi.fn(() => null),
  computeCurrentActiveMcpConfigSig: vi.fn(() => null),
  getChatRunDisabledMcp: vi.fn(() => null),
  getChatRunMcpConfigSig: vi.fn(() => null),
  getChatRunModel: vi.fn(() => ({ id: "grok-4.6" })),
  getChatRunProvider: vi.fn(() => null),
  getChatRunRepoPaths: vi.fn(() => null),
  hasChatSession,
  isChatQueueDraining,
  // 起新会话 / 队列优先路径用（本文件不走）；与「忙线判定」是两个函数
  isChatRunActive: vi.fn(() => false),
  isChatSendBusy,
  isWaitingForNextMessage,
  releaseChatRunClaim: vi.fn(),
  resumeChatSession,
  runChatSession,
  sendChatMessage,
  waitForChatToStop: vi.fn(async () => true),
}));
vi.mock("@/lib/server/chat-checkpoint", () => ({
  captureChatCheckpoint,
  persistCheckpointForReply: vi.fn(async () => undefined),
  stageCheckpointForReply: vi.fn(async () => true),
  commitStagedCheckpoint: vi.fn(async () => true),
  discardStagedCheckpoint: vi.fn(async () => {}),
  filterCheckpointRepoPaths: (repoPaths: string[]) => repoPaths,
  persistReplyAndCheckpoint: vi.fn(async () => ({ id: "ev_user" })),
}));
vi.mock("@/lib/server/chat-queue", () => ({
  beginChatQueueInFlight: vi.fn(),
  claimMessageOperation: vi.fn(),
  dequeueChatMessage: vi.fn(() => null),
  enqueueChatMessage,
  enqueueChatMessageFront: vi.fn(),
  failQueuedItems: vi.fn(() => []),
  fingerprintFromMessagePayload: vi.fn(() => "fp"),
  getChatQueueCount,
  getChatQueueGeneration: vi.fn(() => 1),
  getMessageOperation: vi.fn(() => undefined),
  isMessageOperationTerminal: vi.fn(() => false),
  markMessagePersisted: vi.fn(),
  settleMessageFailed: vi.fn(),
  settleMessageHandedOff: vi.fn(),
}));
vi.mock("@/lib/server/failpoints", () => ({
  failpoint: vi.fn(async () => undefined),
}));
vi.mock("@/lib/server/chat-gate", () => ({
  getChatLifecycle: vi.fn(() => null),
  isChatRewindInProgress: vi.fn(() => false),
  isChatStartLeaseValid: vi.fn(() => true),
  releaseChatStart: vi.fn(),
  tryReserveChatStart: vi.fn(() => 1),
}));
vi.mock("@/lib/server/task-stream", () => ({
  PERSIST_FAIL_RETRY_MESSAGE: "落盘失败、请重试",
  PERSIST_WARNING_DELIVERED: "已送达但持久化失败",
  publishTaskStreamEvent,
  writeEventAndPublish: vi.fn(async () => ({ id: "ev_info" })),
  writeUserEventAndPublishStrict: vi.fn(async () => ({ id: "e1" })),
}));
vi.mock("@/lib/server/update-pending", () => ({
  checkUpdatePendingRestart: vi.fn(async () => null),
}));
vi.mock("@/lib/server/feishu-bridge/ask-card-settle", () => ({
  settleAskCards: vi.fn(async () => 1),
  ASK_CARD_SKIPPED_NOTE: "（已跳过）",
  ASK_CARD_SKIPPED_HINT: "这组提问已跳过、无需再回答",
  ASK_CARD_ANSWERED_HINT: "这组提问已回答、无需再答",
}));

const { handleChatReplyInject } = await import("@/lib/server/chat-inject");

const baseTask = {
  id: "t_busy_1",
  title: "忙线入队",
  mode: "chat",
  repoStatus: "developing",
  runStatus: "running",
  currentActionId: null,
  actions: [],
  mrs: [],
  // 绑了仓 → 会打发送前快照（不绑就根本没有快照可省）
  repoPaths: ["/tmp/busy-skip-repo"],
  provider: "cursor",
  model: { id: "grok-4.6" },
  pendingAskId: null,
  createdAt: 1,
  updatedAt: 2,
  events: [],
} as unknown as Task;

const body = {
  text: "先把小红书html给我",
  bootArgs: { apiKey: "k", model: { id: "grok-4.6" } },
};

describe("run 在跑时的发送：先入队、不白打快照", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks 不还原 mockImplementation：上一个用例把快照改成「永不返回」会串到后面
    captureChatCheckpoint.mockImplementation(async () => ({
      ok: false,
      repoSnapshots: [],
      elapsedMsByRepo: {},
      warnings: [],
    }));
    sendChatMessage.mockImplementation(async () => "sent");
    sessionAlive = true; // 热会话
    isChatSendBusy.mockImplementation(() => false);
    isChatQueueDraining.mockImplementation(() => false);
    isWaitingForNextMessage.mockImplementation(() => false);
    deliverToKeepAliveWait.mockImplementation(async () => ({ delivered: false, persisted: false }));
    getChatQueueCount.mockImplementation(() => 0);
    getTask.mockResolvedValue(baseTask);
  });

  it("run 在跑：不打快照、不 send，直接入队并回 202 queued", async () => {
    isChatSendBusy.mockImplementation(() => true);
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(await resp.json()).toMatchObject({ ok: true, queued: true });
    expect(captureChatCheckpoint).not.toHaveBeenCalled();
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
  });

  it("入队发生在任何快照之前（快照再慢也不会拖住入队）：快照挂着不返回，入队仍已完成", async () => {
    isChatSendBusy.mockImplementation(() => true);
    // 即使有人误把快照放回前面：它永远不返回，入队也必须已经发生——这里快照根本不该被调用
    captureChatCheckpoint.mockImplementation(() => new Promise(() => {}));
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
  });

  it("对照：run 不在跑、队列也空 → 照旧先快照再 send（快照在 send 之前）", async () => {
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect([200, 202]).toContain(resp.status);
    expect(captureChatCheckpoint).toHaveBeenCalledTimes(1);
    expect(sendChatMessage).toHaveBeenCalledTimes(1);
    expect(captureChatCheckpoint.mock.invocationCallOrder[0]!).toBeLessThan(
      sendChatMessage.mock.invocationCallOrder[0]!,
    );
    expect(enqueueChatMessage).not.toHaveBeenCalled();
  });

  it("run 不在跑但队里已有消息 / 正在 drain：照旧直接入队（原有行为不变）", async () => {
    getChatQueueCount.mockImplementation(() => 2);
    expect((await handleChatReplyInject(baseTask.id, body)).status).toBe(202);
    expect(captureChatCheckpoint).not.toHaveBeenCalled();
    expect(sendChatMessage).not.toHaveBeenCalled();

    vi.clearAllMocks();
    getTask.mockResolvedValue(baseTask);
    getChatQueueCount.mockImplementation(() => 0);
    isChatQueueDraining.mockImplementation(() => true);
    expect((await handleChatReplyInject(baseTask.id, body)).status).toBe(202);
    expect(captureChatCheckpoint).not.toHaveBeenCalled();
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it("探测后 run 才变忙（快照期间别的消息起了 run）：sendChatMessage 回 busy 仍兜底入队，不丢消息", async () => {
    sendChatMessage.mockImplementationOnce(async () => "busy");
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(captureChatCheckpoint).toHaveBeenCalledTimes(1);
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
  });

  it("resume 当上 owner（它自己认领了 runActive）：不因 isChatSendBusy 为真把自己排进队，照旧先发这条", async () => {
    sessionAlive = false; // 内存没会话 → 冷路径 resume
    const coldTask = { ...baseTask, sessionAgentId: "agent_cold_1" } as unknown as Task;
    getTask.mockResolvedValue(coldTask);
    // owner 认领后 runActive 恒为真（真实实现里 claimRun 同步置位）
    resumeChatSession.mockImplementationOnce(async () => {
      sessionAlive = true;
      isChatSendBusy.mockImplementation(() => true);
      return 7;
    });
    const resp = await handleChatReplyInject(coldTask.id, body);
    expect([200, 202]).toContain(resp.status);
    expect(resumeChatSession).toHaveBeenCalledTimes(1);
    expect(sendChatMessage).toHaveBeenCalledTimes(1);
    expect(enqueueChatMessage).not.toHaveBeenCalled();
  });

  // ---------- 答完保持连接：消息不走队列，直接交给挂着的那一轮 ----------

  it("keepalive 等待中：不入队、不 send，直接交给那个等待并回 200 delivered", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    deliverToKeepAliveWait.mockImplementation(async () => ({ delivered: true, persisted: true }));
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: true, autoStarted: false });
    expect(deliverToKeepAliveWait).toHaveBeenCalledTimes(1);
    // 文案原样交给模型（含附件提示 / 引用块）
    expect(deliverToKeepAliveWait.mock.calls[0]?.[1]).toMatchObject({
      text: expect.stringContaining("先把小红书html给我"),
    });
    expect(enqueueChatMessage).not.toHaveBeenCalled();
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(captureChatCheckpoint).not.toHaveBeenCalled();
  });

  it("没有 keepalive 在等（isWaitingForNextMessage=false）：run 忙时照旧入队", async () => {
    isChatSendBusy.mockImplementation(() => true);
    deliverToKeepAliveWait.mockImplementation(async () => ({ delivered: true, persisted: true }));
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
    expect(deliverToKeepAliveWait).not.toHaveBeenCalled();
  });

  it("队列非空时就算有 keepalive 在等也不劫持：仍按 FIFO 入队", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    deliverToKeepAliveWait.mockImplementation(async () => ({ delivered: true, persisted: true }));
    getChatQueueCount.mockImplementation(() => 1);
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(deliverToKeepAliveWait).not.toHaveBeenCalled();
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
  });

  it("keepalive 直达失败但气泡已落盘 → 落回入队时带 skipPersistEvent（否则用户看到自己那句话两遍）", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    // claim 之后、交付之前等待被 abort / 兜底定时器收尾：气泡已落、正文没交出去
    deliverToKeepAliveWait.mockImplementation(async () => ({
      delivered: false,
      persisted: true,
    }));
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
    expect(enqueueChatMessage.mock.calls[0]?.[1]).toMatchObject({
      skipPersistEvent: true,
    });
  });

  it("keepalive 直达失败且气泡没落成（persist 抛错）→ 入队时不带 skipPersistEvent（气泡得补一条）", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    deliverToKeepAliveWait.mockImplementation(async () => ({
      delivered: false,
      persisted: false,
    }));
    await handleChatReplyInject(baseTask.id, body);
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
    expect(enqueueChatMessage.mock.calls[0]?.[1] ?? {}).not.toMatchObject({
      skipPersistEvent: true,
    });
  });

  it("keepalive 直达没叫醒任何人（等待在这几个 await 里消失）→ 不算送达、不入 200，落回入队", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    // deliverToKeepAliveWait 内部 woken===0 就返 false（停止 / 后台结果先到 / 跳过）
    deliverToKeepAliveWait.mockImplementation(async () => ({ delivered: false, persisted: false }));
    const resp = await handleChatReplyInject(baseTask.id, body);
    expect(resp.status).toBe(202);
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
  });

  it("外来内容 + keepalive 等待中：不直送（不走无中途标记的那条路），先叫醒保持连接让本轮收尾，再入队", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    deliverToKeepAliveWait.mockImplementation(async () => ({ delivered: true, persisted: true }));
    const resp = await handleChatReplyInject(baseTask.id, body, {
      foreignContentTurn: true,
    });
    expect(resp.status).toBe(202);
    expect(deliverToKeepAliveWait).not.toHaveBeenCalled();
    expect(enqueueChatMessage).toHaveBeenCalledTimes(1);
  });
});

describe("保活直送带附件段（评审 P2）", () => {
  it("用户带图 + 带附件 → 交给 wait 的正文含两段与绝对路径（否则模型看不到图）", async () => {
    isChatSendBusy.mockImplementation(() => true);
    isWaitingForNextMessage.mockImplementation(() => true);
    deliverToKeepAliveWait.mockImplementation(async () => ({
      delivered: true,
      persisted: true,
    }));
    // 附件要走真实的路径校验（会 stat），所以建一个真文件
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const dir = mkdtempSync(nodePath.join(os.tmpdir(), "ka-attach-"));
    const file = nodePath.join(dir, "log.txt");
    writeFileSync(file, "boom");
    const withAttach = {
      text: "这报错咋回事",
      attachments: [file],
      bootArgs: { apiKey: "k", model: { id: "grok-4.6" } },
    };
    const resp = await handleChatReplyInject(baseTask.id, withAttach);
    expect(resp.status).toBe(200);
    const arg = deliverToKeepAliveWait.mock.calls[0]?.[1] as { text?: string } | undefined;
    expect(arg?.text).toContain("[ATTACHED_PATHS]");
    expect(arg?.text).toContain(file);
  });
});
