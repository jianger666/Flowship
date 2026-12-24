/**
 * Global Memory V2 — Round 3 Code Review Regression Suite (3 P1 + 2 P2)
 *
 * 覆盖第三轮代码审查发现的全部 5 项问题：
 * - P1-1: commitForget (event / 未曝光 saved) 不全局失效其他会话；event_suppress 不无条件失效当前会话；mode=all 仍全局失效
 * - P1-2: takeQueuedTextForKeepAlive 防止 Stop/Rewind 队列复活、延迟 commitDelivered 结算，以及 abortDelivered 回滚退回
 * - P1-3: detectExplicitMemoryCommand 支持「刚才那句别记」「上条别记」，且 exclude_current 使用 readEventsTail 避免整文件读盘
 * - P2-4: recordWeakSignal 校验 task_policy / task suppression，且替换旧 active 记忆时同步失效 delivery_ref 与 session_exposure
 * - P2-5: listSaved & GET /api/memory/list 支持服务端 offset 分页、跨 body/slot/kind/scopeName 大小写不敏感搜索与真实 total/hasMore
 */

import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-r3-rev-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, writeMeta, appendEventLine } = await import("@/lib/server/task-fs-core");
const { memoryStore, closeMemoryStore, getSyncInvalidationSnapshot } = await import(
  "@/lib/server/memory/store"
);
const { getDeliveredMemoryTurnIdForTask, memoryService } = await import(
  "@/lib/server/memory/service"
);
const { detectExplicitMemoryCommand } = await import("@/lib/server/memory/terms");
const {
  cleanupChatQueueState,
  enqueueChatMessage,
  failQueuedItems,
  getChatQueueCount,
  isMessageOperationTerminal,
} = await import("@/lib/server/chat-queue");
const { takeQueuedTextForKeepAlive } = await import("@/lib/server/chat-runner");
const { GET: listMemoryGet } = await import("@/app/api/memory/list/route");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

async function seedWindow(opts: {
  id: string;
  title: string;
  repoPaths?: string[];
  messages?: Array<{
    id: string;
    role: "user" | "assistant";
    text: string;
    ts: number;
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

describe("Round 3 Review — P1-1: commitForget 与 event_suppress 精准失效，不误伤活跃会话", () => {
  it("exclude_current（这段别记）与删除未曝光 saved 记忆不会把其他或当前健康会话标成 needs_rebuild", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    await seedWindow({ id: "win_other_active", title: "其他活跃会话", messages: [] });
    await seedWindow({
      id: "win_curr_exclude",
      title: "当前会话",
      messages: [
        { id: "ev_prev_u1", role: "user", text: "临时发的一段测试数据", ts: Date.now() - 2000 },
        { id: "ev_curr_u2", role: "user", text: "这段别记", ts: Date.now() - 1000 },
      ],
    });

    // 为两个活跃会话建立正常 exposure
    await memoryStore.reserveExposure(
      {
        taskId: "win_other_active",
        instanceKey: "inst_other_1",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.reserveExposure(
      {
        taskId: "win_curr_exclude",
        instanceKey: "inst_curr_1",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: TMP_ROOT },
    );

    // 1. 当前会话执行「这段别记」
    const res = await memoryService.handleExplicitCommand({
      taskId: "win_curr_exclude",
      eventId: "ev_curr_u2",
      text: "这段别记",
      dataRoot: TMP_ROOT,
    });
    expect(res.handled).toBe(true);
    expect(res.action).toBe("excluded_current");

    // 两个活跃会话均不应被标为 needs_rebuild，且当前会话不被加入 invalidatedTaskAllInstances
    const expOther = await memoryStore.getExposure(
      { taskId: "win_other_active", instanceKey: "inst_other_1" },
      { dataRoot: TMP_ROOT },
    );
    const expCurr = await memoryStore.getExposure(
      { taskId: "win_curr_exclude", instanceKey: "inst_curr_1" },
      { dataRoot: TMP_ROOT },
    );
    expect((expOther as { state?: string } | null)?.state).not.toBe("needs_rebuild");
    expect((expCurr as { state?: string } | null)?.state).not.toBe("needs_rebuild");
    expect(
      getSyncInvalidationSnapshot(TMP_ROOT).invalidatedTaskAllInstances.has("win_curr_exclude"),
    ).toBe(false);

    // 2. 删除从未曝光过的 saved 记忆，也不应失效其他活跃会话
    const personal = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    const saved = await memoryStore.createSaved(
      {
        scopeId: personal.id,
        kind: "preference",
        body: "从未曝光的临时偏好",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: TMP_ROOT },
    );
    const preview = await memoryStore.previewForget(
      { mode: "saved", savedId: saved.item!.id },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.commitForget({ confirmToken: preview.confirmToken }, { dataRoot: TMP_ROOT });

    const expOtherAfter = await memoryStore.getExposure(
      { taskId: "win_other_active", instanceKey: "inst_other_1" },
      { dataRoot: TMP_ROOT },
    );
    expect((expOtherAfter as { state?: string } | null)?.state).not.toBe("needs_rebuild");

    // 3. mode === "all" 仍会全局失效所有已曝光会话
    const previewAll = await memoryStore.previewForget({ mode: "all" }, { dataRoot: TMP_ROOT });
    await memoryStore.commitForget(
      { confirmToken: previewAll.confirmToken },
      { dataRoot: TMP_ROOT },
    );
    const expOtherAll = await memoryStore.getExposure(
      { taskId: "win_other_active", instanceKey: "inst_other_1" },
      { dataRoot: TMP_ROOT },
    );
    expect((expOtherAll as { state?: string } | null)?.state).toBe("needs_rebuild");
  });
});

describe("Round 3 Review — P1-2: takeQueuedTextForKeepAlive 防复活与延迟提交/回滚", () => {
  it("返回前不提前结算 delivered/handedOff；commitDelivered 后才生效，abortDelivered 回滚并退回队列", async () => {
    const taskId = "win_r3_ka_defer";
    cleanupChatQueueState(taskId);
    try {
      await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
      await seedWindow({ id: taskId, title: "保活延迟提交测试", messages: [] });
      const personal = await memoryStore.ensureScope(
        { kind: "personal", locator: "personal", displayName: "个人" },
        { dataRoot: TMP_ROOT },
      );
      await memoryStore.createSaved(
        {
          scopeId: personal.id,
          slot: "build.package_manager",
          kind: "preference",
          body: "包管理器优先用 pnpm",
          state: "active",
          origin: "explicit",
        },
        { dataRoot: TMP_ROOT },
      );

      // 场景 A：取件后调用 abortDelivered -> 不应设置 deliveredMemoryTurnId，且消息退回队首（带 skipPersistEvent）
      enqueueChatMessage(taskId, {
        itemId: "item_r3_abort",
        agentText: "帮我安装一下依赖",
        displayText: "帮我安装一下依赖",
        enqueuedAt: Date.now(),
        memoryTrigger: "local-user",
      });
      const resA = await takeQueuedTextForKeepAlive(taskId);
      expect(resA?.kind).toBe("text");
      // 未调 commitDelivered 前，deliveredMemoryTurnId 尚未设置，且消息操作未终态
      expect(getDeliveredMemoryTurnIdForTask(taskId)).toBeUndefined();
      expect(isMessageOperationTerminal(taskId, "item_r3_abort")).toBe(false);

      if (resA?.kind === "text") {
        resA.abortDelivered();
      }
      expect(getDeliveredMemoryTurnIdForTask(taskId)).toBeUndefined();
      expect(getChatQueueCount(taskId)).toBe(1);

      // 场景 B：再次取出同一条，这次调用 commitDelivered -> 设置 deliveredMemoryTurnId 并标记 handedOff
      const resB = await takeQueuedTextForKeepAlive(taskId);
      expect(resB?.kind).toBe("text");
      if (resB?.kind === "text") {
        expect(resB.text).toContain("pnpm");
        resB.commitDelivered();
      }
      expect(getDeliveredMemoryTurnIdForTask(taskId)).toBeTruthy();
      expect(isMessageOperationTerminal(taskId, "item_r3_abort")).toBe(true);

      // 场景 C：取件后队列被 Stop/Rewind 清空（generation 变化），abortDelivered 不得把消息复活回队
      enqueueChatMessage(taskId, {
        itemId: "item_r3_cancelled",
        agentText: "帮我看下构建日志",
        displayText: "帮我看下构建日志",
        enqueuedAt: Date.now(),
        memoryTrigger: "local-user",
      });
      const resC = await takeQueuedTextForKeepAlive(taskId);
      expect(resC?.kind).toBe("text");
      failQueuedItems(taskId, { reason: "stopped" });
      if (resC?.kind === "text") {
        resC.abortDelivered();
      }
      expect(getChatQueueCount(taskId)).toBe(0);
    } finally {
      cleanupChatQueueState(taskId);
    }
  });
});

describe("Round 3 Review — P1-3: 「刚才那句别记 / 上条别记」识别与尾部读取", () => {
  it("detectExplicitMemoryCommand 识别「刚才那句别记」「上条别记」且 handleExplicitCommand 仅读尾部不调用 fs.readFile 全量读盘", async () => {
    expect(detectExplicitMemoryCommand("刚才那句别记")?.action).toBe("exclude_current");
    expect(detectExplicitMemoryCommand("上条别记")?.action).toBe("exclude_current");

    await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    await seedWindow({
      id: "win_r3_tail",
      title: "尾部读取验证",
      messages: [
        { id: "ev_r3_prev", role: "user", text: "上一句要被抑制的内容", ts: Date.now() - 2000 },
        { id: "ev_r3_cmd", role: "user", text: "刚才那句别记", ts: Date.now() - 1000 },
      ],
    });

    const readFileSpy = vi.spyOn(fs, "readFile");
    try {
      const res = await memoryService.handleExplicitCommand({
        taskId: "win_r3_tail",
        eventId: "ev_r3_cmd",
        text: "刚才那句别记",
        dataRoot: TMP_ROOT,
      });
      expect(res.handled).toBe(true);
      expect(res.action).toBe("excluded_current");
      // 不应直接调用 fs.readFile 读取 events.jsonl
      const readEventsWholeFile = readFileSpy.mock.calls.some((c) =>
        String(c[0]).endsWith("events.jsonl"),
      );
      expect(readEventsWholeFile).toBe(false);
    } finally {
      readFileSpy.mockRestore();
    }

    const supPrev = await memoryStore.isSuppressed("event", "win_r3_tail:ev_r3_prev", {
      dataRoot: TMP_ROOT,
    });
    expect(supPrev.suppressed).toBe(true);
  });
});

describe("Round 3 Review — P2-4: recordWeakSignal 任务隔离与替换旧记忆时失效曝光会话", () => {
  it("被排除或已 task 屏蔽的窗口不能写入弱信号；弱信号替换已曝光旧记忆时同步失效 delivery_ref 与 session_exposure", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const personal = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );

    // 1. 排除任务被拒绝
    await memoryStore.upsertTaskPolicy(
      "win_r3_excl",
      { isExcluded: true, excludeReason: "user" },
      { dataRoot: TMP_ROOT },
    );
    const exclRes = await memoryStore.recordWeakSignal(
      {
        scopeId: personal.id,
        slot: "build.package_manager",
        valueKey: "yarn",
        body: "优先用 yarn",
        kind: "preference",
        taskId: "win_r3_excl",
        eventId: "ev_1",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(exclRes.promoted).toBe(false);
    expect(exclRes.reason).toBe("task_excluded");

    // 2. 先写入一条旧 active 记忆并曝光给 win_r3_exposed
    const oldSaved = await memoryStore.createSaved(
      {
        scopeId: personal.id,
        slot: "build.package_manager",
        kind: "preference",
        body: "包管理器默认用 npm",
        state: "active",
        origin: "suggested",
      },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.reserveExposure(
      {
        taskId: "win_r3_exposed",
        instanceKey: "inst_r3_exp",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.recordDeliveryRefs(
      {
        turnId: "turn_r3_old",
        taskId: "win_r3_exposed",
        instanceKey: "inst_r3_exp",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${oldSaved.item!.id}`,
            sourceType: "saved",
            savedId: oldSaved.item!.id,
            role: "saved",
            scopeLabel: "个人",
            at: Date.now(),
            revision: "1",
          },
        ],
      },
      { dataRoot: TMP_ROOT },
    );

    // 3. 两个独立窗口的新弱信号转正并取代旧 active 记忆 -> 曝光会话应失效
    await memoryStore.recordWeakSignal(
      {
        scopeId: personal.id,
        slot: "build.package_manager",
        valueKey: "pnpm",
        body: "包管理器默认用 pnpm",
        kind: "preference",
        taskId: "win_r3_ws1",
        eventId: "ev_ws1",
      },
      { dataRoot: TMP_ROOT },
    );
    const promoted = await memoryStore.recordWeakSignal(
      {
        scopeId: personal.id,
        slot: "build.package_manager",
        valueKey: "pnpm",
        body: "包管理器默认用 pnpm",
        kind: "preference",
        taskId: "win_r3_ws2",
        eventId: "ev_ws2",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(promoted.promoted).toBe(true);
    expect(promoted.affectedTaskIds).toContain("win_r3_exposed");

    const refsAfter = await memoryStore.getDeliveryRefsByTurn("turn_r3_old", {
      dataRoot: TMP_ROOT,
    });
    expect(refsAfter[0]?.status).toBe("invalidated");
    const expAfter = await memoryStore.getExposure(
      { taskId: "win_r3_exposed", instanceKey: "inst_r3_exp" },
      { dataRoot: TMP_ROOT },
    );
    expect((expAfter as { state?: string } | null)?.state).toBe("needs_rebuild");
    expect(
      getSyncInvalidationSnapshot(TMP_ROOT).invalidatedTaskAllInstances.has("win_r3_exposed"),
    ).toBe(true);
  });
});

describe("Round 3 Review — P2-5: /api/memory/list 服务端分页、全库搜索与真实 total/hasMore", () => {
  it("支持 offset/limit 分页与跨 body/slot/kind/scopeName 大小写不敏感搜索", async () => {
    await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const projScope = await memoryStore.ensureScope(
      { kind: "project", locator: "/workspace/alpha-portal", displayName: "AlphaPortal" },
      { dataRoot: TMP_ROOT },
    );
    const personal = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );

    // 写入 5 条记忆（其中 1 条在 AlphaPortal 项目下，1 条带特定 slot）
    for (let i = 1; i <= 3; i++) {
      await memoryStore.createSaved(
        {
          scopeId: personal.id,
          kind: "preference",
          body: `常规偏好条目 ${i}`,
          state: "active",
          origin: "explicit",
        },
        { dataRoot: TMP_ROOT },
      );
    }
    await memoryStore.createSaved(
      {
        scopeId: projScope.id,
        slot: "deploy.Strategy",
        kind: "decision",
        body: "灰度发布先放 10% 流量",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.createSaved(
      {
        scopeId: personal.id,
        kind: "fact",
        body: "主力开发机是 MacBook Pro",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: TMP_ROOT },
    );

    // 第 1 页：limit=2, offset=0 -> total=5, hasMore=true
    const page1Res = await listMemoryGet(
      new Request("http://localhost/api/memory/list?state=active&limit=2&offset=0"),
    );
    const page1 = (await page1Res.json()) as {
      ok: boolean;
      items: Array<{ id: string }>;
      total: number;
      hasMore: boolean;
      offset: number;
    };
    expect(page1.ok).toBe(true);
    expect(page1.items.length).toBe(2);
    expect(page1.total).toBe(5);
    expect(page1.hasMore).toBe(true);
    expect(page1.offset).toBe(0);

    // 第 3 页：limit=2, offset=4 -> items=1, total=5, hasMore=false
    const page3Res = await listMemoryGet(
      new Request("http://localhost/api/memory/list?state=active&limit=2&offset=4"),
    );
    const page3 = (await page3Res.json()) as {
      ok: boolean;
      items: Array<{ id: string }>;
      total: number;
      hasMore: boolean;
    };
    expect(page3.items.length).toBe(1);
    expect(page3.total).toBe(5);
    expect(page3.hasMore).toBe(false);

    // 按项目名（大小写不敏感）搜索
    const byScopeRes = await listMemoryGet(
      new Request("http://localhost/api/memory/list?state=active&q=alphaportal"),
    );
    const byScope = (await byScopeRes.json()) as {
      ok: boolean;
      items: Array<{ body: string }>;
      total: number;
    };
    expect(byScope.total).toBe(1);
    expect(byScope.items[0]?.body).toContain("灰度发布");

    // 按 slot（大小写不敏感）搜索
    const bySlotRes = await listMemoryGet(
      new Request("http://localhost/api/memory/list?state=active&q=deploy.strategy"),
    );
    const bySlot = (await bySlotRes.json()) as {
      ok: boolean;
      items: Array<{ body: string }>;
      total: number;
    };
    expect(bySlot.total).toBe(1);
    expect(bySlot.items[0]?.body).toContain("灰度发布");
  });
});
