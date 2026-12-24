import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { createTask } from "@/lib/server/task-fs";
import { readEventsTail } from "@/lib/server/task-fs-core";
import { enqueueChatMessage } from "@/lib/server/chat-queue";
import { takeQueuedTextForKeepAlive } from "@/lib/server/chat-runner";
import { GET as listMemoryRoute } from "@/app/api/memory/list/route";

describe("Global Memory V2 — Round 6 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r6-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1 & P2-3: chat-inject preserves pre-generated eventId & hadExcludeNext on fallback and passes firstMessageDisplayText", async () => {
    const src = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/chat-inject.ts"),
      "utf-8",
    );
    // P1-1a: 保活投递失败无论 ka.persisted 真假都保留 kaEventId 与 hadExcludeNext
    expect(src).toContain("keepAlivePersistedEventId = kaEventId;");
    expect(src).toContain("keepAliveExcludeMemoryThisTurn = Boolean(kaMem?.hadExcludeNext);");
    expect(src).toContain("...(keepAliveExcludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),");

    // P1-1b: 热发送 busy / no_session / send_failed 回落前继承 sendEventId 与 hadExcludeNext
    const busyIdx = src.indexOf('if (sent === "busy")');
    const inheritIdx = src.lastIndexOf("restartedEventId = sendEventId;", busyIdx);
    const inheritExcludeIdx = src.lastIndexOf(
      "restartedExcludeMemoryThisTurn = Boolean(sendMem?.hadExcludeNext);",
      busyIdx,
    );
    expect(busyIdx).toBeGreaterThan(0);
    expect(inheritIdx).toBeGreaterThan(0);
    expect(inheritExcludeIdx).toBeGreaterThan(inheritIdx);
    expect(busyIdx - inheritExcludeIdx).toBeLessThan(450);

    // P2-3: Mode 2 两处 runChatSession 均传入 firstMessageDisplayText
    expect(src).toContain("firstMessageDisplayText: head.displayText || head.agentText,");
    expect(src).toContain("firstMessageDisplayText: text || fallbackText,");
  });

  it("P1-2: takeQueuedTextForKeepAlive reuses taken.persistedEventId when persisting unpersisted queued head", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const created = await createTask({ title: "keepalive preassigned id test", mode: "chat", repoPaths: [] });
    const preId = "ev_r6_preassigned_keepalive_001";

    const enq = enqueueChatMessage(created.id, {
      agentText: "以后都用 yarn",
      displayText: "以后都用 yarn",
      enqueuedAt: Date.now(),
      skipPersistEvent: false,
      persistedEventId: preId,
      excludeMemoryThisTurn: true,
    });
    expect(enq.ok).toBe(true);

    const taken = await takeQueuedTextForKeepAlive(created.id);
    expect(taken?.kind).toBe("text");
    if (taken?.kind === "text") {
      taken.commitDelivered();
    }

    // 落盘的 user_reply 事件 ID 必须与预分配的 preId 一致，且已被 event_suppress 抑制
    const { events } = await readEventsTail(created.id, 10);
    const replyEv = events.find((e) => e.kind === "user_reply");
    expect(replyEv?.id).toBe(preId);

    const sup = await memoryStore.isSuppressed("event", `${created.id}:${preId}`, {
      dataRoot: tmpRoot,
    });
    expect(sup.suppressed).toBe(true);
  });

  it("P2-4: GET /api/memory/list filters deleted/excluded/suppressed sources and drawer skips synthetic eventId", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    const activeTask = await createTask({ title: "active source task", mode: "chat", repoPaths: [] });
    const excludedTask = await createTask({ title: "excluded source task", mode: "chat", repoPaths: [] });
    await memoryStore.upsertTaskPolicy(excludedTask.id, { isExcluded: true }, { dataRoot: tmpRoot });

    // 对 activeTask 上的一条事件执行抑制
    const p = await memoryStore.previewForget(
      { mode: "event", taskId: activeTask.id, eventId: "ev_r6_suppressed" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.commitForget({ confirmToken: p.confirmToken }, { dataRoot: tmpRoot });

    const created = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r6_source_filter",
        kind: "preference",
        body: "测试来源过滤",
        state: "active",
        origin: "explicit",
        sources: [
          { taskId: "task_r6_deleted_missing", eventId: "ev_missing" },
          { taskId: excludedTask.id, eventId: "ev_excluded" },
          { taskId: activeTask.id, eventId: "ev_r6_suppressed" },
          { taskId: activeTask.id, eventId: "turn:synthetic_turn_1" },
          { taskId: activeTask.id, eventId: "ev_r6_valid_real" },
        ],
      },
      { dataRoot: tmpRoot },
    );
    expect(created.committed).toBe(true);

    const resp = await listMemoryRoute(new Request("http://localhost/api/memory/list?state=active"));
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as {
      ok: boolean;
      items: Array<{ id: string; sources?: Array<{ taskId: string; eventId: string }> }>;
    };
    expect(json.ok).toBe(true);
    const target = json.items.find((it) => it.id === created.item?.id);
    expect(target).toBeDefined();
    const returnedEventIds = (target?.sources ?? []).map((s) => `${s.taskId}:${s.eventId}`);
    expect(returnedEventIds).not.toContain("task_r6_deleted_missing:ev_missing");
    expect(returnedEventIds).not.toContain(`${excludedTask.id}:ev_excluded`);
    expect(returnedEventIds).not.toContain(`${activeTask.id}:ev_r6_suppressed`);
    expect(returnedEventIds).toContain(`${activeTask.id}:ev_r6_valid_real`);
    expect(returnedEventIds).toContain(`${activeTask.id}:turn:synthetic_turn_1`);

    // 校验管理抽屉忽略 turn:/task: 合成 eventId 并优先挑选真实 eventId
    const drawerSrc = await fs.readFile(
      path.join(process.cwd(), "src/components/settings/memory-manage-drawer.tsx"),
      "utf-8",
    );
    expect(drawerSrc).toContain('!eventId.startsWith("turn:") && !eventId.startsWith("task:")');
    expect(drawerSrc).toContain('!s.eventId.startsWith("turn:")');
  });
});
