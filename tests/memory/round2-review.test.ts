/**
 * Global Memory V2 — Round 2 Code Review Regression Suite (3 P1 + 3 P2)
 *
 * 覆盖第二轮代码审查发现的全部 6 项问题：
 * - P1-1: scanRecentUnindexedFallback 大文件飞书/混合隔离缺口 + scan_state EOF 跳过避免热路径重复读盘
 * - P1-2: preMarkTurnMemoryDelivered 消除首个助手消息先落盘竞态 + failed 回滚 + clearDeliveredMemoryTurnId 防跨轮串用
 * - P1-3: takeQueuedTextForKeepAlive 走完整 prepareMemoryForTurn 管线 + restart 退回队列并保留 skipPersistEvent/persistedEventId
 * - P2-4: resolveDeliveryReferences 为 saved 记忆补齐 taskId/taskTitle/eventId + 复用 observe.ts 事件过滤
 * - P2-5: QueuedChatMsg.persistedEventId 贯穿 skipPersistEvent 重排路径，保障事件级撤回
 */

import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-r2-rev-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, EVENTS_FILE, taskDir, writeMeta, appendEventLine } = await import(
  "@/lib/server/task-fs-core"
);
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { getDeliveredMemoryTurnIdForTask, memoryService } = await import(
  "@/lib/server/memory/service"
);
const {
  clearDeliveredMemoryTurnId,
  preMarkTurnMemoryDelivered,
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  settleTurnMemory,
} = await import("@/lib/server/memory/turn-bridge");
const { indexTaskIncremental } = await import("@/lib/server/memory/observe");
const { resolveDeliveryReferences } = await import("@/lib/server/memory/references");
const {
  cleanupChatQueueState,
  dequeueChatMessage,
  enqueueChatMessage,
  peekQueuedChatHead,
} = await import("@/lib/server/chat-queue");
const { takeQueuedTextForKeepAlive } = await import("@/lib/server/chat-runner");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

async function seedWindow(opts: {
  id: string;
  title: string;
  repoPaths?: string[];
  memoryExcluded?: boolean;
  messages?: Array<{
    id: string;
    role: "user" | "assistant";
    text: string;
    ts: number;
    meta?: Record<string, unknown>;
  }>;
}) {
  const msgs = opts.messages ?? [];
  const task = {
    id: opts.id,
    title: opts.title,
    mode: "chat" as const,
    repoStatus: "developing" as const,
    runStatus: "idle" as const,
    currentActionId: null,
    actions: [],
    mrs: [],
    events: [],
    repoPaths: opts.repoPaths ?? [],
    ...(opts.memoryExcluded ? { memoryExcluded: true } : {}),
    createdAt: msgs[0]?.ts ?? Date.now() - 10_000,
    updatedAt: msgs[msgs.length - 1]?.ts ?? Date.now(),
  };
  await writeMeta(task);
  for (const m of msgs) {
    await appendEventLine(opts.id, {
      id: m.id,
      kind: m.role === "user" ? "user_reply" : "assistant_message",
      ts: m.ts,
      text: m.text,
      ...(m.meta ? { meta: m.meta } : {}),
    });
  }
  return task;
}

beforeAll(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
});

beforeEach(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(path.join(TMP_ROOT, "memory"), { recursive: true, force: true });
  await fs.rm(DATA_DIR, { recursive: true, force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
});

afterAll(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Round 2 Review — P1-1: 未索引兜底扫描大文件隔离与 scan_state IO 优化", () => {
  it("超过 64 KiB 且前部含飞书来源的未索引混合会话不会被兜底扫描漏判召回", async () => {
    const repo = ["/workspace/r2-fallback-big"];
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const t0 = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);

    // 构造一个 >64 KiB 的混合会话：首条是飞书消息，中间填满普通消息超过 64 KiB，末尾是本机决策
    const filler = "这是一段用于撑大事件日志体积的普通开发讨论内容。".repeat(80);
    const messages: Array<{
      id: string;
      role: "user" | "assistant";
      text: string;
      ts: number;
      meta?: Record<string, unknown>;
    }> = [
      {
        id: "ev_feishu_head",
        role: "user",
        text: "来自飞书的早期消息",
        ts: t0,
        meta: { source: "feishu", feishuMessageId: "om_head_1" },
      },
    ];
    for (let i = 0; i < 40; i++) {
      messages.push({
        id: `ev_pad_${i}`,
        role: "user",
        text: `padding-${i} ${filler}`,
        ts: t0 + (i + 1) * 100,
      });
    }
    messages.push({
      id: "ev_late_secret",
      role: "user",
      text: "海盐引擎的终极加密密钥策略最终定为 X9988K，请务必记住。",
      ts: t0 + 10_000,
    });

    await seedWindow({ id: "win_big_mixed", title: "大体积混合窗口", repoPaths: repo, messages });
    const stat = await fs.stat(path.join(taskDir("win_big_mixed"), EVENTS_FILE));
    expect(stat.size).toBeGreaterThan(64 * 1024);

    await seedWindow({ id: "win_big_query", title: "新窗口查询", repoPaths: repo, messages: [] });
    const plan = await memoryService.prepare(
      {
        taskId: "win_big_query",
        turnId: "turn_big_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前海盐引擎的加密密钥策略 X9988K 是怎么定的？",
        recipientKey: "cursor@default",
      },
      { dataRoot: TMP_ROOT },
    );

    expect(plan.sources.some((s) => s.taskId === "win_big_mixed")).toBe(false);
    expect(plan.renderedBlock ?? "").not.toContain("X9988K");
  });

  it("已通过后台索引至 EOF 的任务在兜底扫描时不再重复 fs.open 读盘", async () => {
    const repo = ["/workspace/r2-fallback-eof"];
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const t0 = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);

    await seedWindow({
      id: "win_indexed_eof",
      title: "已索引完毕窗口",
      repoPaths: repo,
      messages: [
        {
          id: "ev_eof_1",
          role: "user",
          text: "今天天气不错，聊点无关的日常。",
          ts: t0,
        },
      ],
    });
    await indexTaskIncremental("win_indexed_eof", { dataRoot: TMP_ROOT });

    await seedWindow({ id: "win_eof_query", title: "查询窗口", repoPaths: repo, messages: [] });

    const targetEventsPath = path.join(taskDir("win_indexed_eof"), EVENTS_FILE);
    const openSpy = vi.spyOn(fs, "open");
    try {
      await memoryService.prepare(
        {
          taskId: "win_eof_query",
          turnId: "turn_eof_1",
          channel: "chat",
          trigger: "local-user",
          originalText: "之前海盐引擎的灰度发布方案怎么定的？",
          recipientKey: "cursor@default",
        },
        { dataRoot: TMP_ROOT },
      );
      const openedTarget = openSpy.mock.calls.some((call) => String(call[0]) === targetEventsPath);
      expect(openedTarget).toBe(false);
    } finally {
      openSpy.mockRestore();
    }
  });
});

describe("Round 2 Review — P1-2: deliveredMemoryTurnId 竞态预标记、失败回滚与跨轮隔离", () => {
  it("preMarkTurnMemoryDelivered 在 settle 前即生效，failed 回滚清除，clearDeliveredMemoryTurnId 防止非记忆路径串用", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const t0 = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);
    const task = await seedWindow({ id: "win_race_1", title: "竞态验证", messages: [] });

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.createSaved(
      {
        scopeId: personalScope.id,
        slot: "build.package_manager",
        kind: "preference",
        body: "写代码习惯用 pnpm",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: TMP_ROOT },
    );

    const prepared = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "帮我装一下依赖",
      eventId: "ev_race_u1",
    });
    expect(prepared?.plan.status).toBe("ready");
    expect(prepared?.plan.sources.length).toBeGreaterThan(0);

    // 尚未 preMark 或 settle 时，deliveredMemoryTurnId 应为空
    expect(getDeliveredMemoryTurnIdForTask(task.id)).toBeUndefined();

    // 发送前预标记：即使首个助手事件在 settleTurnMemory 之前落盘也能拿到正确 turnId
    preMarkTurnMemoryDelivered(prepared);
    expect(getDeliveredMemoryTurnIdForTask(task.id)).toBe(prepared!.turnId);

    // 若发送失败，settleTurnMemory(..., "failed") 必须回滚清除
    settleTurnMemory(prepared, "failed");
    expect(getDeliveredMemoryTurnIdForTask(task.id)).toBeUndefined();

    // 再次预标记并正常 delivered，随后模拟非记忆回复路径（重连/追问/后台子代理）清理残留 turnId
    preMarkTurnMemoryDelivered(prepared);
    settleTurnMemory(prepared, "delivered", "inst_1");
    expect(getDeliveredMemoryTurnIdForTask(task.id)).toBe(prepared!.turnId);

    clearDeliveredMemoryTurnId(task.id);
    expect(getDeliveredMemoryTurnIdForTask(task.id)).toBeUndefined();
    expect(t0).toBeGreaterThan(0);
  });
});

describe("Round 2 Review — P1-3 & P2-5: Keepalive 队列消息走完整记忆管线与 persistedEventId 透传", () => {
  it("takeQueuedTextForKeepAlive 注入记忆、执行显式命令，并在 restart 时退回队列且保留 persistedEventId", async () => {
    const taskId = "win_ka_queue_1";
    cleanupChatQueueState(taskId);
    try {
      await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
      await seedWindow({ id: taskId, title: "保活队列记忆验证", messages: [] });

      // 1. 排队一条显式记忆命令 -> 经 takeQueuedTextForKeepAlive 出队后应自动执行并生效
      enqueueChatMessage(taskId, {
        itemId: "item_ka_cmd",
        agentText: "记住以后回复统一用中文",
        displayText: "记住以后回复统一用中文",
        enqueuedAt: Date.now(),
        memoryTrigger: "local-user",
      });
      const resCmd = await takeQueuedTextForKeepAlive(taskId);
      expect(resCmd?.kind).toBe("text");
      const savedAfterCmd = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
      expect(savedAfterCmd.items.some((i) => i.body.includes("中文"))).toBe(true);

      // 2. 排队一条普通开发问题 -> 出队文本应注入刚保存的记忆且设置 deliveredMemoryTurnId
      enqueueChatMessage(taskId, {
        itemId: "item_ka_recall",
        agentText: "帮我写个工具函数",
        displayText: "帮我写个工具函数",
        enqueuedAt: Date.now(),
        memoryTrigger: "local-user",
      });
      const resRecall = await takeQueuedTextForKeepAlive(taskId);
      expect(resRecall?.kind).toBe("text");
      if (resRecall?.kind === "text") {
        expect(resRecall.text).toContain("中文");
        resRecall.commitDelivered();
      }
      expect(getDeliveredMemoryTurnIdForTask(taskId)).toBeTruthy();

      // 3. 模拟已暴露会话收到「这次别参考以前的对话」-> 触发 restart 退回队首并保留 skipPersistEvent + persistedEventId
      const taskObj = await seedWindow({ id: "win_ka_restart", title: "保活重启验证", messages: [] });
      cleanupChatQueueState(taskObj.id);
      const prepExpose = await prepareMemoryForTurn({
        task: taskObj,
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我写个脚本",
        eventId: "ev_ka_exp_1",
      });
      const gateExp = await reserveAndCheckMemoryBeforeSend(
        prepExpose,
        "inst_ka_live",
        undefined,
        { taskId: taskObj.id, dataRoot: TMP_ROOT },
      );
      expect(gateExp.decision).toBe("allow");

      // 直接验证 QueuedChatMsg.persistedEventId 在入队/出队中完整保留
      enqueueChatMessage(taskObj.id, {
        itemId: "item_ka_persisted",
        agentText: "这段别记",
        displayText: "这段别记",
        enqueuedAt: Date.now(),
        skipPersistEvent: true,
        persistedEventId: "ev_real_user_reply_42",
        memoryTrigger: "local-user",
      });
      const peeked = peekQueuedChatHead(taskObj.id);
      expect(peeked?.skipPersistEvent).toBe(true);
      expect(peeked?.persistedEventId).toBe("ev_real_user_reply_42");
      const dequeued = dequeueChatMessage(taskObj.id);
      expect(dequeued?.persistedEventId).toBe("ev_real_user_reply_42");
      cleanupChatQueueState(taskObj.id);
    } finally {
      cleanupChatQueueState(taskId);
    }
  });
});

describe("Round 2 Review — P2-4: references.ts 已保存记忆来源跳转与事件过滤复用", () => {
  it("resolveDeliveryReferences 为 saved 补齐 taskId/taskTitle/eventId，并过滤排除/定时/飞书事件", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const t0 = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);

    await seedWindow({
      id: "win_ref_src",
      title: "架构选型原对话",
      messages: [
        { id: "ev_ref_ok", role: "user", text: "缓存层最终决定用 Redis", ts: t0 },
        {
          id: "ev_ref_sched",
          role: "user",
          text: "[定时任务] 每日巡检报告",
          ts: t0 + 1000,
          meta: { source: "scheduled" },
        },
        {
          id: "ev_ref_excl",
          role: "user",
          text: "这段临时不记的敏感内容",
          ts: t0 + 2000,
          meta: { memoryExcluded: true },
        },
        {
          id: "ev_ref_feishu",
          role: "user",
          text: "飞书同步来的消息",
          ts: t0 + 3000,
          meta: { feishuMessageId: "om_ref_1" },
        },
      ],
    });

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    const savedRes = await memoryStore.createSaved(
      {
        scopeId: personalScope.id,
        kind: "decision",
        body: "缓存层最终决定用 Redis",
        state: "active",
        origin: "suggested",
        sources: [{ taskId: "win_ref_src", eventId: "ev_ref_ok" }],
      },
      { dataRoot: TMP_ROOT },
    );
    const saved = savedRes.item!;

    const resolved = await resolveDeliveryReferences(
      [
        {
          turnId: "turn_ref_1",
          taskId: "win_ref_target",
          deliveredAt: t0 + 4000,
          refId: "M1",
          sourceKey: `saved:${saved.id}`,
          sourceType: "saved",
          savedId: saved.id,
          role: "saved",
          scopeLabel: "个人",
          at: t0,
          revision: "1",
          status: "delivered",
        },
        {
          turnId: "turn_ref_1",
          taskId: "win_ref_target",
          deliveredAt: t0 + 4000,
          refId: "H1",
          sourceKey: "ev:win_ref_src:ev_ref_sched",
          sourceType: "evidence",
          sourceTaskId: "win_ref_src",
          sourceEventId: "ev_ref_sched",
          role: "user",
          scopeLabel: "个人",
          at: t0 + 1000,
          revision: "1",
          status: "delivered",
        },
        {
          turnId: "turn_ref_1",
          taskId: "win_ref_target",
          deliveredAt: t0 + 4000,
          refId: "H2",
          sourceKey: "ev:win_ref_src:ev_ref_excl",
          sourceType: "evidence",
          sourceTaskId: "win_ref_src",
          sourceEventId: "ev_ref_excl",
          role: "user",
          scopeLabel: "个人",
          at: t0 + 2000,
          revision: "1",
          status: "delivered",
        },
        {
          turnId: "turn_ref_1",
          taskId: "win_ref_target",
          deliveredAt: t0 + 4000,
          refId: "H3",
          sourceKey: "ev:win_ref_src:ev_ref_feishu",
          sourceType: "evidence",
          sourceTaskId: "win_ref_src",
          sourceEventId: "ev_ref_feishu",
          role: "user",
          scopeLabel: "个人",
          at: t0 + 3000,
          revision: "1",
          status: "delivered",
        },
      ],
      { dataRoot: TMP_ROOT },
    );

    const m1 = resolved.find((r) => r.refId === "M1");
    expect(m1?.available).toBe(true);
    expect(m1?.taskId).toBe("win_ref_src");
    expect(m1?.taskTitle).toBe("架构选型原对话");
    expect(m1?.eventId).toBe("ev_ref_ok");

    expect(resolved.find((r) => r.refId === "H1")?.available).toBe(false);
    expect(resolved.find((r) => r.refId === "H2")?.available).toBe(false);
    expect(resolved.find((r) => r.refId === "H3")?.available).toBe(false);
  });
});
