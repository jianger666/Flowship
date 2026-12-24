/**
 * 保活（答完保持连接）的两个投递原语——**跑真实现**，不是 mock：
 *
 * - `deliverToKeepAliveWait`：同步 claim → 冲刷半截回复 → 落盘 → 交付；任何异常路径都要把正文交出去。
 * - `takeQueuedTextForKeepAlive`：保活挂住前看一眼 chat 队列（队首是别人的内容不能绕过中途标记）。
 *
 * 之前这两个函数在 tests/ 里只有 `vi.fn(...)`，关键不变量（claim 的原子性、落盘先于交付、异常也交付、
 * 外来内容不直送、handedOff 结算、不重复落盘）一条都没被真跑过。
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-keepalive-deliver-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const chatRunner = await import("@/lib/server/chat-runner");
const sessionWait = await import("@/lib/server/session-wait");
const chatQueue = await import("@/lib/server/chat-queue");
const taskStream = await import("@/lib/server/task-stream");

let seq = 0;
const freshTaskId = (): string => `ka_deliver_${++seq}_${Date.now()}`;

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.restoreAllMocks();
});

describe("deliverToKeepAliveWait（真实现）", () => {
  it("正常路径：落盘在交付之前（事件顺序「用户说 → AI 答」），返回 delivered=true", async () => {
    const taskId = freshTaskId();
    const waiting = sessionWait.runWait({ key: taskId, plannedMs: 0, untilMessage: true });
    const order: string[] = [];

    const res = await chatRunner.deliverToKeepAliveWait(taskId, {
      text: "帮我把首页改蓝",
      persist: async () => {
        order.push("persist");
      },
    });

    const outcome = await waiting;
    order.push(`delivered:${outcome.status}`);
    expect(order).toEqual(["persist", "delivered:message"]);
    expect(res).toEqual({ delivered: true, persisted: true });
    expect(outcome.message).toBe("帮我把首页改蓝");
    // 交付后表里不再挂着
    expect(sessionWait.hasMessageWaiter(taskId)).toBe(false);
  });

  it("claim 之后、交付之前等待被收尾（signal abort）→ delivered=false、persisted=true，不谎报送达", async () => {
    const taskId = freshTaskId();
    const ac = new AbortController();
    const waiting = sessionWait.runWait({
      key: taskId,
      plannedMs: 0,
      untilMessage: true,
      signal: ac.signal,
    });

    const res = await chatRunner.deliverToKeepAliveWait(taskId, {
      text: "这条送不出去了",
      // claim 已把 waiter 从表里摘走，只剩 signal 还能收尾它——模拟「用户刚点了停止」
      persist: async () => {
        ac.abort();
      },
    });

    const outcome = await waiting;
    expect(outcome.status).toBe("cancel");
    expect(res).toEqual({ delivered: false, persisted: true });
  });

  it("落盘抛错 → 仍然交付（用户的话不能丢），persisted=false 让调用方补气泡", async () => {
    const taskId = freshTaskId();
    const waiting = sessionWait.runWait({ key: taskId, plannedMs: 0, untilMessage: true });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await chatRunner.deliverToKeepAliveWait(taskId, {
      text: "落盘炸了也要送达",
      persist: async () => {
        throw new Error("EIO");
      },
    });

    const outcome = await waiting;
    expect(outcome.status).toBe("message");
    expect(outcome.message).toBe("落盘炸了也要送达");
    expect(res).toEqual({ delivered: true, persisted: false });
  });

  it("没有在等的 keepalive → 直接 false，且不落盘", async () => {
    const taskId = freshTaskId();
    const persist = vi.fn(async () => undefined);
    const res = await chatRunner.deliverToKeepAliveWait(taskId, { text: "x", persist });
    expect(res).toEqual({ delivered: false, persisted: false });
    expect(persist).not.toHaveBeenCalled();
  });
});

describe("takeQueuedTextForKeepAlive（真实现）", () => {
  const enqueue = (taskId: string, over: Partial<Record<string, unknown>> = {}) =>
    chatQueue.enqueueChatMessage(taskId, {
      agentText: "进 agent 的文本",
      displayText: "气泡原文",
      enqueuedAt: Date.now(),
      ...over,
    } as never);

  it("队首是别人的内容 → defer_to_flush（不能绕过中途标记直送），队列不动", async () => {
    const taskId = freshTaskId();
    enqueue(taskId, { foreignContentTurn: true });
    const res = await chatRunner.takeQueuedTextForKeepAlive(taskId);
    expect(res).toEqual({ kind: "defer_to_flush" });
    // 没取走：还躺在队里，等本轮收尾后由 flush 带标记送出
    expect(chatQueue.getChatQueueCount(taskId)).toBe(1);
  });

  it("普通项 → 落盘 + 返回 agentText，commitDelivered 后才 settleMessageHandedOff", async () => {
    const taskId = freshTaskId();
    const { itemId } = enqueue(taskId, { agentText: "进 agent 的文本" }) as { itemId: string };
    const wrote = vi
      .spyOn(taskStream, "writeUserEventAndPublishStrict")
      .mockImplementation((async () => ({ id: "ev_user" })) as never);
    const settled = vi.spyOn(chatQueue, "settleMessageHandedOff").mockImplementation(() => {});

    const res = await chatRunner.takeQueuedTextForKeepAlive(taskId);
    // 正文 = composeChatPrompt(agentText)（无附件时就是原文；末尾可能带媒体提醒，这里只认核心文本）
    expect(res?.kind).toBe("text");
    expect(res?.kind === "text" ? res.text : "").toContain("进 agent 的文本");
    expect(wrote).toHaveBeenCalledTimes(1);
    expect(wrote.mock.calls[0]?.[1]).toMatchObject({
      kind: "user_reply",
      text: "气泡原文",
      meta: expect.objectContaining({ queueItemId: itemId }),
    });
    expect(settled).not.toHaveBeenCalled();
    if (res?.kind === "text") res.commitDelivered();
    expect(settled).toHaveBeenCalledWith(taskId, itemId);
    expect(chatQueue.getChatQueueCount(taskId)).toBe(0);
  });

  it("skipPersistEvent 项 → 不重复落盘，commitDelivered 后 settle + 返回文本", async () => {
    const taskId = freshTaskId();
    const { itemId } = enqueue(taskId, {
      skipPersistEvent: true,
      agentText: "已经落过气泡的那条",
    }) as { itemId: string };
    const wrote = vi
      .spyOn(taskStream, "writeUserEventAndPublishStrict")
      .mockImplementation((async () => ({ id: "ev_user" })) as never);
    const settled = vi.spyOn(chatQueue, "settleMessageHandedOff").mockImplementation(() => {});

    const res = await chatRunner.takeQueuedTextForKeepAlive(taskId);
    expect(res?.kind).toBe("text");
    expect(res?.kind === "text" ? res.text : "").toContain("已经落过气泡的那条");
    expect(wrote).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    if (res?.kind === "text") res.commitDelivered();
    expect(settled).toHaveBeenCalledWith(taskId, itemId);
  });

  it("队列空 → null", async () => {
    expect(await chatRunner.takeQueuedTextForKeepAlive(freshTaskId())).toBeNull();
  });
});

describe("保活直送的正文必须带附件段（评审 P2：图是靠绝对路径 + read 交给模型的）", () => {
  it("takeQueuedTextForKeepAlive：队首带图 / 带附件 → 返回的正文含两段与绝对路径", async () => {
    const taskId = freshTaskId();
    chatQueue.enqueueChatMessage(taskId, {
      agentText: "这报错咋回事",
      displayText: "这报错咋回事",
      imageAbsPaths: ["/tmp/shot.png"],
      attachmentAbsPaths: ["/tmp/log.txt"],
      enqueuedAt: Date.now(),
    } as never);
    vi.spyOn(taskStream, "writeUserEventAndPublishStrict").mockImplementation(
      (async () => ({ id: "ev_user" })) as never,
    );
    vi.spyOn(chatQueue, "settleMessageHandedOff").mockImplementation(() => {});

    const res = await chatRunner.takeQueuedTextForKeepAlive(taskId);
    expect(res?.kind).toBe("text");
    const text = res?.kind === "text" ? res.text : "";
    expect(text).toContain("这报错咋回事");
    expect(text).toContain("[ATTACHED_IMAGES]");
    expect(text).toContain("/tmp/shot.png");
    expect(text).toContain("[ATTACHED_PATHS]");
    expect(text).toContain("/tmp/log.txt");
  });
});

describe("formatAttachmentsBlock（chat / task 共用）", () => {
  it("两样都有 → 两段按 图 → 路径 顺序；都没有 → 空串", async () => {
    const { formatAttachmentsBlock } = await import(
      "@/lib/server/attachment-block"
    );
    const block = formatAttachmentsBlock({
      imagePaths: ["/a.png"],
      attachmentPaths: ["/b.txt"],
    });
    expect(block.indexOf("[ATTACHED_IMAGES]")).toBeLessThan(
      block.indexOf("[ATTACHED_PATHS]"),
    );
    expect(block).toContain("/a.png");
    expect(block).toContain("/b.txt");
    expect(formatAttachmentsBlock({})).toBe("");
    expect(formatAttachmentsBlock({ imagePaths: [] })).toBe("");
  });
});
