import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { getDeliveredMemoryTurnIdForTask } from "@/lib/server/memory/service";
import { createTask, getTask } from "@/lib/server/task-fs";
import {
  enqueueChatMessage,
  failQueuedItems,
  peekQueuedChatMessage,
  takeQueuedChatMessage,
  type QueuedChatMsg,
} from "@/lib/server/chat-queue";
import { sendQueuedChatMessageNow, type SendNowDeps } from "@/lib/server/chat-queue-send-now";
import {
  isActiveMemoryTurnAllowedForTool,
  markActiveTurnNoMemory,
  prepareMemoryForTurn,
  settleTurnMemory,
} from "@/lib/server/memory/turn-bridge";

describe("Global Memory V2 — Round 8 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r8-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1a: steerQueuedMessage consumes task-level excludeNext, suppresses persistedEventId, and falls back to interrupt-and-resend", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const created = await createTask({ title: "steer excludeNext test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    // 上一轮用户声明「下条消息不要记」（任务级 excludeNext = true）
    const cmdPrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "下条消息不要记",
      eventId: "ev_r8_cmd_exclude_next",
    });
    expect(cmdPrep?.explicitCommandNote).toContain("下一条消息不会记入记忆");

    // 队列项本身不带 excludeMemoryThisTurn，点「立即发送」先进入 steerQueuedMessage
    const enq = enqueueChatMessage(task.id, {
      itemId: "item_r8_steer_exclude_next",
      agentText: "这是一段敏感密文 TOKEN_R8_SECRET",
      displayText: "这是一段敏感密文 TOKEN_R8_SECRET",
      enqueuedAt: Date.now(),
    });
    expect(enq.ok).toBe(true);

    const steerFn = vi.fn(async () => "delivered" as const);
    let capturedHead: QueuedChatMsg | undefined;
    const startFn: SendNowDeps["start"] = vi.fn(async (_taskId, head) => {
      capturedHead = head;
      return new Response(JSON.stringify({ ok: true, sentNow: true }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    });

    const deps: SendNowDeps = {
      take: takeQueuedChatMessage,
      peek: peekQueuedChatMessage,
      getTask: async () => task,
      stop: async () => {},
      start: startFn,
      steer: {
        canSteer: () => true,
        flushAssistant: async () => {},
        persistReply: async () => ({ ok: true, eventId: "ev_r8_secret_steer" }),
        steer: steerFn,
        isRunActive: () => true,
        hasSession: () => true,
        flushQueue: async () => {},
      },
    };

    const resp = await sendQueuedChatMessageNow(
      task.id,
      "item_r8_steer_exclude_next",
      { apiKey: "test-key", model: { id: "composer-2" } },
      deps,
    );
    expect(resp.status).toBe(202);
    // 命中任务级 excludeNext → 放弃 steer、转打断重发，且携带 skipPersistEvent + persistedEventId + excludeMemoryThisTurn
    expect(steerFn).not.toHaveBeenCalled();
    expect(startFn).toHaveBeenCalledTimes(1);
    expect(capturedHead?.skipPersistEvent).toBe(true);
    expect(capturedHead?.persistedEventId).toBe("ev_r8_secret_steer");
    expect(capturedHead?.excludeMemoryThisTurn).toBe(true);

    // 对应事件已被抑制
    const sup = await memoryStore.isSuppressed("event", `${task.id}:ev_r8_secret_steer`, {
      dataRoot: tmpRoot,
    });
    expect(sup.suppressed).toBe(true);
    failQueuedItems(task.id, { reason: "stopped" });
  });

  it("P1-1b: steerQueuedMessage injects recalled memory into steer prompt and settles delivered", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r8_comment_lang",
        kind: "preference",
        body: "代码注释统一使用中文",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );

    const created = await createTask({ title: "steer memory inject test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    const enq = enqueueChatMessage(task.id, {
      itemId: "item_r8_steer_inject",
      agentText: "按我平时习惯帮我写一个工具函数",
      displayText: "按我平时习惯帮我写一个工具函数",
      enqueuedAt: Date.now(),
    });
    expect(enq.ok).toBe(true);

    let capturedPrompt = "";
    const steerFn = vi.fn(async (_taskId: string, prompt: string) => {
      capturedPrompt = prompt;
      return "delivered" as const;
    });

    const deps: SendNowDeps = {
      take: takeQueuedChatMessage,
      peek: peekQueuedChatMessage,
      getTask: async () => task,
      stop: async () => {},
      start: async () => new Response("unexpected", { status: 500 }),
      steer: {
        canSteer: () => true,
        flushAssistant: async () => {},
        persistReply: async () => ({ ok: true, eventId: "ev_r8_steer_normal" }),
        steer: steerFn,
        isRunActive: () => true,
        hasSession: () => true,
        flushQueue: async () => {},
      },
    };

    const resp = await sendQueuedChatMessageNow(
      task.id,
      "item_r8_steer_inject",
      { apiKey: "test-key", model: { id: "composer-2" } },
      deps,
    );
    expect(resp.status).toBe(202);
    await new Promise((r) => setTimeout(r, 40));

    expect(steerFn).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain("代码注释统一使用中文");
    expect(getDeliveredMemoryTurnIdForTask(task.id)).toBeTruthy();
    failQueuedItems(task.id, { reason: "stopped" });
  });

  it("P1-2 & P1-3: source invariants and noMemoryThisTurn restart behavior", async () => {
    const sendNowSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/chat-queue-send-now.ts"),
      "utf-8",
    );
    // P1-2: requeueIfSameGen 保留已落盘与不记本轮状态；resumeMem 带 try/finally 异常结算
    expect(sendNowSrc).toContain("...(replyEventPersisted");
    expect(sendNowSrc).toContain("...(effectiveExcludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),");
    expect(sendNowSrc).toContain('settleResumeMem("failed");');

    const taskQSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-question-inject.ts"),
      "utf-8",
    );
    // P1-3: restart 后先结算旧计划为 failed 并清空旧 taskInstanceKey，再按 noMemoryThisTurn 分流
    expect(taskQSrc).toContain('settleTurnMemory(taskMemPrepared, "failed", taskInstanceKey || undefined);');
    expect(taskQSrc).toContain('taskInstanceKey = "";');
    expect(taskQSrc).toContain("markActiveTurnNoMemory(task.id, taskMemTrigger);");
    expect(taskQSrc).toContain("...(prevHadExcludeNext ? { excludeThisTurn: true } : {}),");

    // 行为校验：显式「这次别参考以前的对话」返回 noMemoryThisTurn=true，且 markActiveTurnNoMemory 在旧计划 failed 结算后仍拦截 search_memory
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const created = await createTask({ title: "noMemoryThisTurn test", mode: "task", repoPaths: [] });
    const task = (await getTask(created.id))!;

    const prep = await prepareMemoryForTurn({
      task,
      channel: "task-question",
      trigger: "local-user",
      originalText: "这次别参考以前的对话，直接回答 1+1",
      eventId: "ev_r8_nomem_1",
    });
    expect(prep?.noMemoryThisTurn).toBe(true);
    settleTurnMemory(prep, "failed", "old_inst_1");
    markActiveTurnNoMemory(task.id, "local-user");
    expect(isActiveMemoryTurnAllowedForTool(task.id).allowed).toBe(false);
  });
});
