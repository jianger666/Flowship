import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { createTask, getTask, setTaskSessionAgentId } from "@/lib/server/task-fs";
import {
  discardOneShotMemory,
  getOneShotMemoryEpoch,
  peekOneShotMemory,
  rememberOneShotMemory,
} from "@/lib/server/oneshot-session-memory";
import {
  enqueueChatMessage,
  failQueuedItems,
  peekQueuedChatMessage,
  takeQueuedChatMessage,
  type QueuedChatMsg,
} from "@/lib/server/chat-queue";
import { sendQueuedChatMessageNow, type SendNowDeps } from "@/lib/server/chat-queue-send-now";
import {
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  resolveEffectiveMemorySection,
  settleTurnMemory,
} from "@/lib/server/memory/turn-bridge";

describe("Global Memory V2 — Round 9 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r9-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P0: task-question-inject restart clears persisted sessionAgentId & one-shot memory and skips deliverTaskQuestion", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    const savedRes = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r9_p0_pkg",
        kind: "preference",
        body: "优先使用 pnpm 构建项目",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );
    const savedId = savedRes.item!.id;

    const created = await createTask({ title: "r9 p0 restart anchor test", mode: "task", repoPaths: [] });
    await setTaskSessionAgentId(created.id, "agent_dirty_persisted");
    rememberOneShotMemory(
      created.id,
      {
        agentId: "agent_dirty_oneshot",
        providerId: "cursor",
        modelKey: "composer-2",
        cwd: tmpRoot,
        turns: 1,
        boundChatId: null,
        scheduled: false,
        customActionRosterSig: "",
        contextDocsSig: "",
        hasBrowser: false,
        savedAt: Date.now(),
      },
      getOneShotMemoryEpoch(created.id),
    );
    const task = (await getTask(created.id))!;
    expect(task.sessionAgentId).toBe("agent_dirty_persisted");
    expect(peekOneShotMemory(task.id)?.agentId).toBe("agent_dirty_oneshot");

    // 让持久化会话真实暴露该记忆并结算 delivered，随后遗忘记忆触发 needs_rebuild
    const exposePrep = await prepareMemoryForTurn({
      task,
      channel: "task-question",
      trigger: "local-user",
      originalText: "按我平时构建偏好检查一下脚本",
      eventId: "ev_r9_p0_expose",
    });
    expect(exposePrep?.renderedBlock).toContain("优先使用 pnpm 构建项目");
    const exposeGate = await reserveAndCheckMemoryBeforeSend(
      exposePrep,
      "inst_r9_p0_old",
      "agent_dirty_persisted",
      { taskId: task.id },
    );
    expect(exposeGate.decision).toBe("allow");
    settleTurnMemory(exposePrep, "delivered", "inst_r9_p0_old");

    const preview = await memoryStore.previewForget({ mode: "saved", savedId }, { dataRoot: tmpRoot });
    await memoryStore.commitForget({ confirmToken: preview.confirmToken }, { dataRoot: tmpRoot });

    // 即使内存中无 liveTaskSess（instanceKey=""），仅凭持久化 task.sessionAgentId 也能检出 restart
    const prep = await prepareMemoryForTurn({
      task,
      channel: "task-question",
      trigger: "local-user",
      originalText: "继续看一下构建脚本",
      eventId: "ev_r9_p0_followup",
    });
    const gate = await reserveAndCheckMemoryBeforeSend(prep, "", task.sessionAgentId ?? undefined, {
      taskId: task.id,
    });
    expect(gate.decision).toBe("restart");

    // 清理锚点与 one-shot 记忆后，盘上和内存都不再指向脏会话
    await setTaskSessionAgentId(task.id, undefined);
    discardOneShotMemory(task.id);
    const afterClear = (await getTask(task.id))!;
    expect(afterClear.sessionAgentId).toBeUndefined();
    expect(peekOneShotMemory(task.id)).toBeNull();

    // 源码结构不变量：task-question-inject 命中 restart 时必清 sessionAgentId + oneShotMemory 并跳过 deliverTaskQuestion
    const taskQSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-question-inject.ts"),
      "utf-8",
    );
    expect(taskQSrc).toContain("forceFreshAfterMemRestart = true;");
    expect(taskQSrc).toContain("await setTaskSessionAgentId(task.id, undefined).catch(() => {});");
    expect(taskQSrc).toContain("task.sessionAgentId = undefined;");
    expect(taskQSrc).toContain("discardOneShotMemory(task.id);");
    expect(taskQSrc).toContain("viaWait || forceModel || questionOnly || forceFreshAfterMemRestart");
  });

  it("P1: restart re-entry skips handleExplicitCommand and preserves the original success receipt instead of overwriting with not_found", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r9_p1_pkg",
        kind: "preference",
        body: "前端包管理器使用 pnpm",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );

    const created = await createTask({ title: "r9 p1 forget restart test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    // 模拟旧会话真实暴露该记忆并结算 delivered
    const exposePrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "按我的前端习惯初始化依赖",
      eventId: "ev_r9_p1_expose",
    });
    expect(exposePrep?.renderedBlock).toContain("前端包管理器使用 pnpm");
    const exposeGate = await reserveAndCheckMemoryBeforeSend(
      exposePrep,
      "inst_r9_p1_exposed",
      "agent_r9_p1_exposed",
      { taskId: task.id },
    );
    expect(exposeGate.decision).toBe("allow");
    settleTurnMemory(exposePrep, "delivered", "inst_r9_p1_exposed");

    // 第一次进入：执行显式「忘掉 pnpm」→ 真实删除成功并生成成功回执，随后门禁因旧会话曾暴露该记忆返回 restart
    const firstPrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "忘掉 pnpm",
      eventId: "ev_r9_p1_forget",
    });
    expect(firstPrep?.explicitCommandNote).toBeTruthy();
    expect(firstPrep?.explicitCommandNote).not.toContain("没有找到");
    expect(firstPrep?.explicitCommandNote).not.toContain("未找到");

    const firstGate = await reserveAndCheckMemoryBeforeSend(
      firstPrep,
      "inst_r9_p1_exposed",
      "agent_r9_p1_exposed",
      { taskId: task.id },
    );
    expect(firstGate.decision).toBe("restart");
    settleTurnMemory(firstPrep, "failed", "inst_r9_p1_exposed");

    // 第二次重入（新干净会话）：传 skipExplicitCommand + inheritedExplicitCommandNote，不得重跑 handleExplicitCommand 覆写成 not_found
    const reentryPrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "忘掉 pnpm",
      eventId: "ev_r9_p1_forget",
      skipExplicitCommand: true,
      inheritedExplicitCommandNote: firstPrep?.explicitCommandNote,
    });
    expect(reentryPrep?.explicitCommandNote).toBe(firstPrep?.explicitCommandNote);

    const reentryGate = await reserveAndCheckMemoryBeforeSend(
      reentryPrep,
      "inst_r9_p1_fresh",
      "agent_r9_p1_fresh",
      { taskId: task.id },
    );
    expect(reentryGate.decision).toBe("allow");
    const effectiveSection = resolveEffectiveMemorySection(reentryGate);
    expect(effectiveSection).toBe(firstPrep!.explicitCommandNote!);
    settleTurnMemory(reentryPrep, "delivered", "inst_r9_p1_fresh");
  });

  it("P1b: steerQueuedMessage fallbackToRestart forwards skipExplicitMemoryCommand and inheritedExplicitCommandNote", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r9_p1b_lang",
        kind: "preference",
        body: "回复统一用 Rust 示例",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );

    const created = await createTask({ title: "r9 p1b steer forget test", mode: "chat", repoPaths: [] });
    await setTaskSessionAgentId(created.id, "agent_r9_p1b_exposed");
    const task = (await getTask(created.id))!;

    // 先让该会话真实暴露 Rust 偏好记忆
    const exposePrep = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "给我写一段并发队列示例",
      eventId: "ev_r9_p1b_expose",
    });
    expect(exposePrep?.renderedBlock).toContain("回复统一用 Rust 示例");
    const exposeGate = await reserveAndCheckMemoryBeforeSend(
      exposePrep,
      "inst_r9_p1b_exposed",
      "agent_r9_p1b_exposed",
      { taskId: task.id },
    );
    expect(exposeGate.decision).toBe("allow");
    settleTurnMemory(exposePrep, "delivered", "inst_r9_p1b_exposed");

    const enq = enqueueChatMessage(task.id, {
      itemId: "item_r9_p1b_forget",
      agentText: "忘掉 Rust",
      displayText: "忘掉 Rust",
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
        persistReply: async () => ({ ok: true, eventId: "ev_r9_p1b_forget" }),
        steer: steerFn,
        isRunActive: () => true,
        hasSession: () => true,
        flushQueue: async () => {},
      },
    };

    const resp = await sendQueuedChatMessageNow(
      task.id,
      "item_r9_p1b_forget",
      { apiKey: "test-key", model: { id: "composer-2" } },
      deps,
    );
    expect(resp.status).toBe(202);
    expect(steerFn).not.toHaveBeenCalled();
    expect(startFn).toHaveBeenCalledTimes(1);
    expect(capturedHead?.skipExplicitMemoryCommand).toBe(true);
    expect(capturedHead?.inheritedExplicitCommandNote).toBeTruthy();
    expect(capturedHead?.inheritedExplicitCommandNote).not.toContain("没有找到");
    failQueuedItems(task.id, { reason: "stopped" });
  });

  it("P2: one-shot exposure reservation records real agentId and canResume hands off memory cleanly without double injection", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    const savedRes = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r9_p2_editor",
        kind: "preference",
        body: "使用 Neovim 编辑代码",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );
    const savedId = savedRes.item!.id;
    const created = await createTask({ title: "r9 p2 oneshot exposure test", mode: "task", repoPaths: [] });
    const task = (await getTask(created.id))!;

    const prep = await prepareMemoryForTurn({
      task,
      channel: "task-question",
      trigger: "local-user",
      originalText: "按我习惯推荐一个快捷键配置",
      eventId: "ev_r9_p2_oneshot",
    });
    expect(prep?.renderedBlock).toContain("使用 Neovim 编辑代码");

    // 模拟 startOneShotQuestion 在真实 one-shot agent 创建后执行 reserveExposure + settle
    const oneshotInstanceKey = "oneshot:9001";
    const oneshotAgentId = "agent_oneshot_fresh_9001";
    const gate = await reserveAndCheckMemoryBeforeSend(prep, oneshotInstanceKey, oneshotAgentId, {
      taskId: task.id,
    });
    expect(gate.decision).toBe("allow");
    settleTurnMemory(prep, "delivered", oneshotInstanceKey);

    const exp = await memoryStore.getExposure(
      { taskId: task.id, agentAnchor: oneshotAgentId },
      { dataRoot: tmpRoot },
    );
    expect(exp?.state).toBe("delivered");
    expect(exp?.instance_key).toBe(oneshotInstanceKey);

    // 随后遗忘该记忆，新 one-shot 会话暴露记录应被精确标为 needs_rebuild
    const preview = await memoryStore.previewForget({ mode: "saved", savedId }, { dataRoot: tmpRoot });
    await memoryStore.commitForget({ confirmToken: preview.confirmToken }, { dataRoot: tmpRoot });
    const expAfterForget = await memoryStore.getExposure(
      { taskId: task.id, instanceKey: oneshotInstanceKey },
      { dataRoot: tmpRoot },
    );
    expect(expAfterForget?.state).toBe("needs_rebuild");

    // 源码结构不变量：canResume 走 memoryHandoff + agentTextWithoutMem，useOneShot 走 oneshotMemHandoff
    const taskQSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-question-inject.ts"),
      "utf-8",
    );
    expect(taskQSrc).toContain("userMessage: agentTextWithoutMem,");
    expect(taskQSrc).toContain("memoryHandoff: {");
    expect(taskQSrc).toContain("oneshotMemHandoff,");

    const taskRunnerSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/task-runner.ts"),
      "utf-8",
    );
    expect(taskRunnerSrc).toContain("memoryHandoff?: TaskMemoryHandoff;");
    expect(taskRunnerSrc).toContain("memoryHandoff?: OneShotMemoryHandoff,");
    expect(taskRunnerSrc).toContain("preMarkTurnMemoryDelivered(actionMem);");
    expect(taskRunnerSrc).toContain("const reserveOneshotMem = async");
    expect(taskRunnerSrc).toContain('settleOneshotMem("delivered");');
    expect(taskRunnerSrc).toContain('if (!oneshotMemSettled) settleOneshotMem("failed");');
  });
});
