import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMemoryStore,
  getSyncInvalidationSnapshot,
  memoryStore,
} from "@/lib/server/memory/store";
import { memoryService } from "@/lib/server/memory/service";
import { indexTaskIncremental } from "@/lib/server/memory/observe";
import { GET as getMemoryStatus } from "@/app/api/memory/status/route";
import { createTask, setTaskGroupAssociation } from "@/lib/server/task-fs";
import { appendEventLine } from "@/lib/server/task-fs-core";

describe("Global Memory V2 — Round 13 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r13-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P0: GET /api/memory/status returns flattened MemoryStatusSummary and preference-card.tsx parses it without requiring json.status", async () => {
    const res = await getMemoryStatus();
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;

    expect(json.ok).toBe(true);
    expect(json.status).toBeUndefined();
    expect(typeof json.health).toBe("string");
    expect(json.policy).toBeDefined();
    const policy = json.policy as Record<string, unknown>;
    expect(typeof policy.enabled).toBe("boolean");
    expect(policy.semanticApiKey).toBe("");
    expect(json.counts).toBeDefined();

    // 确认前端 preference-card.tsx 按平铺契约解析（不再死等 json.status）
    const prefSrc = await fs.readFile(
      path.join(process.cwd(), "src/components/settings/preference-card.tsx"),
      "utf-8",
    );
    expect(prefSrc).toContain("json.status ?? (json.policy ?");
    expect(prefSrc).not.toContain("if (json.ok && json.status)");
  });

  it("P1: setTaskGroupAssociation immediately excludes task, purges evidence/weak_signal/saved_source, marks session_exposure needs_rebuild, and stays conservative on unbind", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    const task = await createTask({ title: "feishu bind isolation", mode: "chat", repoPaths: [] });
    const baseTs = Date.now() + 2_000;

    // 1) 写入对话消息并完成索引（落入 evidence）
    await appendEventLine(task.id, {
      id: "ev_r13_bind_1",
      ts: baseTs,
      kind: "user_reply",
      text: "我们内部代号 R13GROUPBIND991 仅限私聊讨论",
    });
    const idx = await indexTaskIncremental(task.id, { dataRoot: tmpRoot });
    expect(idx.status).toBe("done");

    const evBefore = await memoryStore.getRecentEvidence(
      { scopeId: scope.id, limit: 20 },
      { dataRoot: tmpRoot },
    );
    expect(evBefore.some((r) => r.taskId === task.id)).toBe(true);

    // 2) 记录一条弱信号、一条仅来源于该任务的自动推断记忆，以及活跃会话暴露
    await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "r13_group_slot",
        valueKey: "v_only_private",
        body: "仅限私聊的弱信号偏好",
        kind: "preference",
        taskId: task.id,
        eventId: "ev_r13_bind_1",
        nowMs: baseTs,
      },
      { dataRoot: tmpRoot },
    );
    const savedCreated = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "r13_single_source_slot",
        kind: "fact",
        body: "来自私聊任务的单源推断事实",
        state: "active",
        origin: "suggested",
        sources: [{ taskId: task.id, eventId: "ev_r13_bind_1" }],
      },
      { dataRoot: tmpRoot },
    );
    expect(savedCreated.committed).toBe(true);

    await memoryStore.reserveExposure(
      {
        taskId: task.id,
        instanceKey: "inst_r13_live",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: tmpRoot },
    );
    expect(memoryService.checkSessionBeforeSend(task.id, "inst_r13_live", tmpRoot)).toBe("allow");

    // 3) 绑定飞书群：应立即失效，无需等下次增量索引
    const bound = await setTaskGroupAssociation(task.id, {
      chatId: "oc_r13_group_1",
      chatName: "测试需求群",
    });
    expect(bound?.feishuGroupChatId).toBe("oc_r13_group_1");

    // 3a) task_policy 立即标记排除
    const tp = await memoryStore.getTaskPolicy(task.id, { dataRoot: tmpRoot });
    expect(tp?.isExcluded).toBe(true);
    expect(tp?.historyIncluded).toBe(false);
    expect(tp?.excludeReason).toBe("feishu_group_bound");

    // 3b) evidence 立即清空
    const evAfter = await memoryStore.getRecentEvidence(
      { scopeId: scope.id, limit: 20 },
      { dataRoot: tmpRoot },
    );
    expect(evAfter.some((r) => r.taskId === task.id)).toBe(false);

    // 3c) weak_signal 立即清空（另一任务再录 1 条弱信号不得转正）
    const wsAfter = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "r13_group_slot",
        valueKey: "v_only_private",
        body: "仅限私聊的弱信号偏好",
        kind: "preference",
        taskId: "task_r13_other",
        eventId: "ev_r13_other_1",
        nowMs: baseTs + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(wsAfter.promoted).toBe(false);
    expect(wsAfter.count).toBe(1);

    // 3d) 仅来源于该任务的自动推断 saved 记忆已被移除
    const savedAfter = await memoryStore.getSavedById(savedCreated.item!.id, {
      dataRoot: tmpRoot,
    });
    expect(savedAfter).toBeNull();

    // 3e) session_exposure 与进程内快照立即标脏，强制重建干净会话
    const expAfter = await memoryStore.getExposure(
      { taskId: task.id, instanceKey: "inst_r13_live" },
      { dataRoot: tmpRoot },
    );
    expect((expAfter as { state?: string } | null)?.state).toBe("needs_rebuild");
    expect(getSyncInvalidationSnapshot(tmpRoot).excludedTaskIds.has(task.id)).toBe(true);
    expect(memoryService.checkSessionBeforeSend(task.id, "inst_r13_live", tmpRoot)).toBe("restart");

    // 4) 取消群关联时保持保守，不自动解除排除（避免群聊历史泄露）
    const unbound = await setTaskGroupAssociation(task.id, null);
    expect(unbound?.feishuGroupChatId).toBeUndefined();
    const tpAfterUnbind = await memoryStore.getTaskPolicy(task.id, { dataRoot: tmpRoot });
    expect(tpAfterUnbind?.isExcluded).toBe(true);
  });
});
