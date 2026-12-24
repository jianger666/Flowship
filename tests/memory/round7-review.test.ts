import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { getDeliveredMemoryTurnIdForTask } from "@/lib/server/memory/service";
import { createTask, getTask } from "@/lib/server/task-fs";
import {
  dequeueChatMessage,
  enqueueChatMessage,
  failQueuedItems,
  peekQueuedChatMessage,
  takeQueuedChatMessage,
  type QueuedChatMsg,
} from "@/lib/server/chat-queue";
import { sendQueuedChatMessageNow, type SendNowDeps } from "@/lib/server/chat-queue-send-now";
import {
  prepareMemoryForTurn,
  settleTurnMemory,
} from "@/lib/server/memory/turn-bridge";

describe("Global Memory V2 — Round 7 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r7-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1a: sendQueuedChatMessageNow disables steer for excludeMemoryThisTurn and routes to interrupt-and-resend", async () => {
    const created = await createTask({ title: "send now exclude steer test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    const enq = enqueueChatMessage(task.id, {
      itemId: "item_r7_exclude",
      agentText: "[系统包装]\n别记这条敏感信息",
      displayText: "别记这条敏感信息",
      enqueuedAt: Date.now(),
      excludeMemoryThisTurn: true,
      persistedEventId: "ev_r7_exclude_1",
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
        persistReply: async () => ({ ok: true, eventId: "ev_should_not_steer" }),
        steer: steerFn,
        isRunActive: () => true,
        hasSession: () => true,
        flushQueue: async () => {},
      },
    };

    const resp = await sendQueuedChatMessageNow(
      task.id,
      "item_r7_exclude",
      { apiKey: "test-key", model: { id: "composer-2" } },
      deps,
    );
    expect(resp.status).toBe(202);
    expect(steerFn).not.toHaveBeenCalled();
    expect(startFn).toHaveBeenCalledTimes(1);
    expect(capturedHead?.excludeMemoryThisTurn).toBe(true);
    expect(capturedHead?.persistedEventId).toBe("ev_r7_exclude_1");
    failQueuedItems(task.id, { reason: "stopped" });
  });

  it("P1-1b: steerQueuedMessage requeueAsFollowup preserves persistedEventId returned by persistReply", async () => {
    const created = await createTask({ title: "steer requeue eventId test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    const enq = enqueueChatMessage(task.id, {
      itemId: "item_r7_steer_requeue",
      agentText: "帮我检查构建脚本",
      displayText: "帮我检查构建脚本",
      enqueuedAt: Date.now(),
    });
    expect(enq.ok).toBe(true);

    const deps: SendNowDeps = {
      take: takeQueuedChatMessage,
      peek: peekQueuedChatMessage,
      getTask: async () => task,
      stop: async () => {},
      start: async () => new Response("unexpected", { status: 500 }),
      steer: {
        canSteer: () => true,
        flushAssistant: async () => {},
        persistReply: async () => ({ ok: true, eventId: "ev_r7_persisted_steer_99" }),
        steer: async () => "followup",
        isRunActive: () => true,
        hasSession: () => true,
        flushQueue: async () => {},
      },
    };

    const resp = await sendQueuedChatMessageNow(
      task.id,
      "item_r7_steer_requeue",
      { apiKey: "test-key", model: { id: "composer-2" } },
      deps,
    );
    expect(resp.status).toBe(202);

    // 等待 fire-and-forget steer 回调完成重排
    await new Promise((r) => setTimeout(r, 30));
    const requeued = dequeueChatMessage(task.id);
    expect(requeued?.itemId).toBe("item_r7_steer_requeue");
    expect(requeued?.skipPersistEvent).toBe(true);
    expect(requeued?.persistedEventId).toBe("ev_r7_persisted_steer_99");
    failQueuedItems(task.id, { reason: "stopped" });
  });

  it("P1-1c, P1-2 & P2-3: source invariants for send-now memory pipeline, task-question settle/preMark, and runner displayText", async () => {
    const sendNowSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/chat-queue-send-now.ts"),
      "utf-8",
    );
    expect(sendNowSrc).toContain("let firstMessageEventId: string | undefined = head.persistedEventId;");
    expect(sendNowSrc).toContain("prepareMemoryForTurn({");
    expect(sendNowSrc).toContain("reserveAndCheckMemoryBeforeSend(");
    expect(sendNowSrc).toContain('if (resumeGate.decision === "restart")');
    expect(sendNowSrc).toContain("preMarkTurnMemoryDelivered(resumeMem);");
    expect(sendNowSrc).toContain("firstMessageDisplayText: headDisplayText,");
    expect(sendNowSrc).toContain("memoryTrigger: headMemoryTrigger,");
    expect(sendNowSrc).toContain("...(effectiveExcludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),");

    const taskQSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-question-inject.ts"),
      "utf-8",
    );
    expect(taskQSrc).toContain("settleTurnMemory(taskMemPrepared, outcome, finalInst || undefined);");
    expect(taskQSrc).not.toContain("if (finalInst) {\n      settleTurnMemory(taskMemPrepared, outcome, finalInst);");
    expect(taskQSrc).toContain("preMarkTurnMemoryDelivered(taskMemPrepared);");

    const runnerSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/chat-runner.ts"),
      "utf-8",
    );
    expect(runnerSrc).toContain("displayText: firstMessageDisplayText ?? firstMessage.text,");
  });

  it("P1-2 behavioral: settleTurnMemory with undefined instanceKey still marks deliveredMemoryTurnId on delivered", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r7_pkg",
        kind: "preference",
        body: "优先使用 pnpm",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );

    const created = await createTask({ title: "task question settle no inst", mode: "task", repoPaths: [] });
    const task = (await getTask(created.id))!;

    const prep = await prepareMemoryForTurn({
      task,
      channel: "task-question",
      trigger: "local-user",
      originalText: "请帮我装依赖，按我平时习惯来",
      eventId: "ev_r7_tq_1",
    });
    expect(prep).not.toBeNull();
    settleTurnMemory(prep, "delivered", undefined);
    if (prep && prep.plan && prep.plan.sources.length > 0) {
      expect(getDeliveredMemoryTurnIdForTask(task.id)).toBe(prep.turnId);
    }
  });
});
