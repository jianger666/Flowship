import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { createTask, getTask, setTaskSessionAgentId } from "@/lib/server/task-fs";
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
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  resolveEffectiveMemorySection,
  settleTurnMemory,
} from "@/lib/server/memory/turn-bridge";

describe("Global Memory V2 — Round 10 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r10-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P0a: restart re-entry with skipExplicitCommand + noMemoryThisTurn suppresses memory recall and blocks search_memory", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r10_p0_script_lang",
        kind: "preference",
        body: "脚本一律使用 Python 3 编写",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );

    const created = await createTask({ title: "r10 p0 noMemoryThisTurn restart", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    // 1. 旧会话先暴露过记忆
    const exposePrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "按我平时习惯帮我写个脚本",
      eventId: "ev_r10_p0_expose",
    });
    expect(exposePrep?.renderedBlock).toContain("脚本一律使用 Python 3 编写");
    const exposeGate = await reserveAndCheckMemoryBeforeSend(
      exposePrep,
      "inst_r10_p0_old",
      "agent_r10_p0_old",
      { taskId: task.id },
    );
    expect(exposeGate.decision).toBe("allow");
    settleTurnMemory(exposePrep, "delivered", "inst_r10_p0_old");

    // 2. 用户发送「这次别参考以前的对话，帮我写个脚本」→ 识别为 noMemoryThisTurn，且因旧会话已暴露触发 restart
    const firstPrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "这次别参考以前的对话，帮我写个脚本",
      eventId: "ev_r10_p0_nomem",
    });
    expect(firstPrep?.noMemoryThisTurn).toBe(true);
    const firstGate = await reserveAndCheckMemoryBeforeSend(
      firstPrep,
      "inst_r10_p0_old",
      "agent_r10_p0_old",
      { taskId: task.id },
    );
    expect(firstGate.decision).toBe("restart");
    settleTurnMemory(firstPrep, "failed", "inst_r10_p0_old");

    // 3. 新会话重入：透传 skipExplicitCommand + inheritedExplicitCommandNote + noMemoryThisTurn
    const reentryPrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "这次别参考以前的对话，帮我写个脚本",
      eventId: "ev_r10_p0_nomem",
      skipExplicitCommand: true,
      inheritedExplicitCommandNote: firstPrep?.explicitCommandNote,
      noMemoryThisTurn: true,
    });
    expect(reentryPrep?.noMemoryThisTurn).toBe(true);
    expect(reentryPrep?.renderedBlock ?? "").not.toContain("脚本一律使用 Python 3 编写");
    expect(isActiveMemoryTurnAllowedForTool(task.id).allowed).toBe(false);

    const reentryGate = await reserveAndCheckMemoryBeforeSend(
      reentryPrep,
      "inst_r10_p0_fresh",
      "agent_r10_p0_fresh",
      { taskId: task.id },
    );
    expect(reentryGate.decision).toBe("drop");
    const effective = resolveEffectiveMemorySection(reentryGate);
    expect(effective ?? "").not.toContain("脚本一律使用 Python 3 编写");
    if (firstPrep?.explicitCommandNote) {
      expect(effective).toContain(firstPrep.explicitCommandNote);
    }
    settleTurnMemory(reentryPrep, "delivered", "inst_r10_p0_fresh");
  });

  it("P0b: steerQueuedMessage fallbackToRestart forwards noMemoryThisTurn alongside skipExplicitMemoryCommand", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r10_p0b_fmt",
        kind: "preference",
        body: "输出统一用表格展示",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );

    const created = await createTask({ title: "r10 p0b steer nomem", mode: "chat", repoPaths: [] });
    await setTaskSessionAgentId(created.id, "agent_r10_p0b_exposed");
    const task = (await getTask(created.id))!;

    const exposePrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "帮我整理一下接口列表",
      eventId: "ev_r10_p0b_expose",
    });
    expect(exposePrep?.renderedBlock).toContain("输出统一用表格展示");
    const exposeGate = await reserveAndCheckMemoryBeforeSend(
      exposePrep,
      "inst_r10_p0b_exposed",
      "agent_r10_p0b_exposed",
      { taskId: task.id },
    );
    expect(exposeGate.decision).toBe("allow");
    settleTurnMemory(exposePrep, "delivered", "inst_r10_p0b_exposed");

    const enq = enqueueChatMessage(task.id, {
      itemId: "item_r10_p0b_nomem",
      agentText: "这次别参考以前的对话，帮我写个脚本",
      displayText: "这次别参考以前的对话，帮我写个脚本",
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
        persistReply: async () => ({ ok: true, eventId: "ev_r10_p0b_nomem" }),
        steer: steerFn,
        isRunActive: () => true,
        hasSession: () => true,
        flushQueue: async () => {},
      },
    };

    const resp = await sendQueuedChatMessageNow(
      task.id,
      "item_r10_p0b_nomem",
      { apiKey: "test-key", model: { id: "composer-2" } },
      deps,
    );
    expect(resp.status).toBe(202);
    expect(steerFn).not.toHaveBeenCalled();
    expect(startFn).toHaveBeenCalledTimes(1);
    expect(capturedHead?.skipExplicitMemoryCommand).toBe(true);
    expect(capturedHead?.noMemoryThisTurn).toBe(true);
    failQueuedItems(task.id, { reason: "stopped" });
  });

  it("P0c, P1 & P2: chat noMemoryThisTurn propagation, deferred one-shot memory append on drop, and restart cancel reason", async () => {
    // P1 行为校验：门禁返回 drop 时，resolveEffectiveMemorySection 绝不返回 recalled memorySection，仅保留显式回执
    const droppedWithNote = resolveEffectiveMemorySection({
      decision: "drop",
      explicitCommandNote: "[全局记忆系统回执] 本轮不参考过往记忆",
    });
    expect(droppedWithNote).toBe("[全局记忆系统回执] 本轮不参考过往记忆");
    const droppedPlain = resolveEffectiveMemorySection({ decision: "drop" });
    expect(droppedPlain).toBeUndefined();

    // P1 源码结构校验：task-question-inject 传 liveAgentTextWithoutMem，startOneShotQuestion 在 reserveOneshotMem 后再 appendOneshotMem
    const taskQSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-question-inject.ts"),
      "utf-8",
    );
    expect(taskQSrc).toContain("let liveAgentTextWithoutMem = agentTextWithoutMem;");
    expect(taskQSrc).toContain("liveAgentTextWithoutMem,");

    const taskRunnerSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-runner.ts"),
      "utf-8",
    );
    expect(taskRunnerSrc).toContain("const appendOneshotMem = (basePrompt: string, gate: OneshotMemGate)");
    expect(taskRunnerSrc).toContain("appendOneshotMem(resumedFrom ? followPrompt : fullPrompt, oneshotMemGate)");
    expect(taskRunnerSrc).toContain("appendOneshotMem(fullPrompt, fallbackMemGate)");

    // P0c + P2 源码结构校验：chat 全链路透传 noMemoryThisTurn，且 chat-inject 两处 memory-gate 重启传 { reason: "restart" }
    const chatQueueSrc = await fs.readFile(path.join(process.cwd(), "src/lib/server/chat-queue.ts"), "utf-8");
    expect(chatQueueSrc).toContain("noMemoryThisTurn?: boolean;");

    const chatRunnerSrc = await fs.readFile(path.join(process.cwd(), "src/lib/server/chat-runner.ts"), "utf-8");
    expect(chatRunnerSrc).toContain("...(noMemoryThisTurn ? { noMemoryThisTurn: true } : {}),");
    expect(chatRunnerSrc).toContain("...(kaQMem?.noMemoryThisTurn || taken.noMemoryThisTurn ? { noMemoryThisTurn: true } : {}),");
    expect(chatRunnerSrc).toContain("...(flushMem?.noMemoryThisTurn || msg.noMemoryThisTurn ? { noMemoryThisTurn: true } : {}),");

    const chatInjectSrc = await fs.readFile(path.join(process.cwd(), "src/lib/server/chat-inject.ts"), "utf-8");
    expect(chatInjectSrc).toContain("let restartedNoMemoryThisTurn = false;");
    expect(chatInjectSrc).toContain("restartedNoMemoryThisTurn = Boolean(kaMem?.noMemoryThisTurn);");
    expect(chatInjectSrc).toContain("restartedNoMemoryThisTurn = Boolean(sendMem?.noMemoryThisTurn);");
    expect(chatInjectSrc).toContain("...(head.noMemoryThisTurn ? { noMemoryThisTurn: true } : {}),");
    expect(chatInjectSrc).toContain("...(restartedNoMemoryThisTurn ? { noMemoryThisTurn: true } : {}),");
    // P2: 两处 memory-gate 重启均传 { reason: "restart" }
    expect(chatInjectSrc).not.toContain("cancelChatRun(task.id);");
    expect(chatInjectSrc.match(/cancelChatRun\(task\.id, \{ reason: "restart" \}\)/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
