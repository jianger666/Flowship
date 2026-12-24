import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMemoryStore,
  getSyncInvalidationSnapshot,
  memoryStore,
  syncBlockInProcess,
} from "@/lib/server/memory/store";
import { memoryService } from "@/lib/server/memory/service";
import { indexTaskIncremental } from "@/lib/server/memory/observe";
import {
  prepareMemoryForTurn,
  restoreExcludeNextForTask,
} from "@/lib/server/memory/turn-bridge";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { createTask, getTask } from "@/lib/server/task-fs";
import { appendEventLine } from "@/lib/server/task-fs-core";
import { flowShipTools } from "@/lib/server/flowship-tools";
import * as chatRunner from "@/lib/server/chat-runner";

describe("Global Memory V2 — Round 4 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r4-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1: verifyExposureIfPending stays fail-closed on Worker timeout/RPC error", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const taskId = "task_r4_failclosed";
    const instanceKey = "inst_1";
    const instId = `${taskId}:${instanceKey}`;

    syncBlockInProcess({ kind: "invalidate_instance", taskId, instanceKey }, tmpRoot);
    syncBlockInProcess({ kind: "invalidate_instance", taskId }, tmpRoot);

    const snap = getSyncInvalidationSnapshot(tmpRoot);
    expect(snap.invalidatedInstances.has(instId)).toBe(true);
    expect(snap.invalidatedTaskAllInstances.has(taskId)).toBe(true);

    vi.spyOn(memoryStore, "getExposure").mockRejectedValueOnce(
      new MemoryApiError(504, "timeout", "记忆操作超时", true),
    );

    const exp = await memoryService.verifyExposureIfPending(taskId, instanceKey, tmpRoot, {
      force: true,
    });
    expect(exp).toBeNull();
    // 绝不能清空失效标记或错误标记为 freshlyReserved
    expect(snap.invalidatedInstances.has(instId)).toBe(true);
    expect(snap.freshlyReservedInstances.has(instId)).toBe(false);
    expect(memoryService.checkSessionBeforeSend(taskId, instanceKey, tmpRoot)).toBe("restart");
  });

  it("P1-2a: background indexTaskIncremental respects useSaved: false and explicitAutoExtractOff", async () => {
    const p0 = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    // 关闭长期记忆 useSaved: false
    const p1 = (
      await memoryStore.updatePolicy(
        { expectedEpoch: p0.policyEpoch, patch: { useSaved: false } },
        { dataRoot: tmpRoot },
      )
    ).policy;

    const t1 = await createTask({ title: "useSaved off test", mode: "chat", repoPaths: [] });
    await appendEventLine(t1.id, {
      id: "ev_r4_1",
      ts: Date.now() + 1000,
      kind: "user_reply",
      text: "以后回答我都先给结论，再展开细节",
    });

    const res1 = await indexTaskIncremental(t1.id, { dataRoot: tmpRoot });
    expect(res1.status).toBe("done");
    const saved1 = await memoryStore.listSaved({ state: "active" }, { dataRoot: tmpRoot });
    expect(saved1.items.length).toBe(0);

    // 重新开启 useSaved，但显式关闭 autoExtract（设置 userOverrides.explicitAutoExtractOff）
    await memoryStore.updatePolicy(
      { expectedEpoch: p1.policyEpoch, patch: { useSaved: true, autoExtract: false } },
      { dataRoot: tmpRoot },
    );
    const t2 = await createTask({ title: "explicitAutoExtractOff test", mode: "chat", repoPaths: [] });
    await appendEventLine(t2.id, {
      id: "ev_r4_2",
      ts: Date.now() + 2000,
      kind: "user_reply",
      text: "以后回答我都先给结论，再展开细节",
    });

    // 即使调用方误传 autoExtract: true，仍须尊重 explicitAutoExtractOff
    const res2 = await indexTaskIncremental(t2.id, { autoExtract: true, dataRoot: tmpRoot });
    expect(res2.status).toBe("done");
    const saved2 = await memoryStore.listSaved({ state: "active" }, { dataRoot: tmpRoot });
    expect(saved2.items.length).toBe(0);
  });

  it("P1-2b: createSaved deduplicates active slot=null rows with identical body across callers", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    const first = await memoryStore.createSaved(
      {
        requestId: "v2auto:t1:e1:preference:no-slot-test",
        scopeId: scope.id,
        slot: null,
        kind: "preference",
        body: "所有 API 响应统一使用 camelCase 字段名",
        state: "active",
        origin: "suggested",
        sources: [{ taskId: "t1", eventId: "e1" }],
      },
      { dataRoot: tmpRoot },
    );
    expect(first.committed).toBe(true);
    expect(first.merged).toBe(false);

    const second = await memoryStore.createSaved(
      {
        requestId: "auto:t1:e1:preference",
        scopeId: scope.id,
        slot: null,
        kind: "preference",
        body: "所有 API 响应统一使用 camelCase 字段名",
        state: "active",
        origin: "suggested",
        sources: [{ taskId: "t1", eventId: "e1" }],
      },
      { dataRoot: tmpRoot },
    );
    expect(second.committed).toBe(true);
    expect(second.merged).toBe(true);
    expect(second.item?.id).toBe(first.item?.id);

    const listed = await memoryStore.listSaved({ state: "active" }, { dataRoot: tmpRoot });
    expect(listed.total).toBe(1);
  });

  it("P1-3: restoreExcludeNextForTask preserves exclude_next across restart fallback", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const created = await createTask({ title: "exclude next restart test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    // 第 1 轮：用户声明「下条消息不要记」
    const prep0 = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "下条消息不要记",
      eventId: "ev_cmd_next",
    });
    expect(prep0?.explicitCommandNote).toContain("下一条消息不会记入记忆");

    // 第 2 轮（热路径尝试）：消费 excludeNext，返回 hadExcludeNext=true，并抑制 ev_hot_1
    const prep1 = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "以后回答我都先给结论，再展开分析",
      eventId: "ev_hot_1",
    });
    expect(prep1?.hadExcludeNext).toBe(true);

    // 模拟 memory gate 返回 restart，chat-inject 恢复 excludeNext 并复用 ev_hot_1 进入 Mode 2
    await restoreExcludeNextForTask(task.id);

    const prep2 = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "以后回答我都先给结论，再展开分析",
      eventId: "ev_hot_1",
    });
    expect(prep2?.hadExcludeNext).toBe(true);

    // 静默自动学习不应落盘，且 ev_hot_1 处于 suppressed 状态
    const saved = await memoryStore.listSaved({ state: "active" }, { dataRoot: tmpRoot });
    expect(saved.total).toBe(0);
    const sup = await memoryStore.isSuppressed("event", `${task.id}:ev_hot_1`, {
      dataRoot: tmpRoot,
    });
    expect(sup.suppressed).toBe(true);
  });

  it("P2-4: updateSaved invalidates both self and superseded same-slot exposures and syncs in-process snapshot", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    const itemA = (
      await memoryStore.createSaved(
        {
          scopeId: scope.id,
          slot: "pkg_manager",
          kind: "preference",
          body: "默认使用 pnpm",
          state: "active",
          origin: "explicit",
        },
        { dataRoot: tmpRoot },
      )
    ).item!;
    const itemB = (
      await memoryStore.createSaved(
        {
          scopeId: scope.id,
          slot: null,
          kind: "preference",
          body: "默认使用 yarn",
          state: "active",
          origin: "explicit",
        },
        { dataRoot: tmpRoot },
      )
    ).item!;

    // taskA 暴露过 itemA，taskB 暴露过 itemB
    await memoryStore.reserveExposure(
      {
        taskId: "task_slot_a",
        instanceKey: "inst_a",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.recordDeliveryRefs(
      {
        turnId: "turn_a",
        taskId: "task_slot_a",
        instanceKey: "inst_a",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${itemA.id}`,
            sourceType: "saved",
            savedId: itemA.id,
            role: "saved",
            scopeLabel: "个人",
            at: Date.now(),
            revision: String(itemA.revision),
          },
        ],
      },
      { dataRoot: tmpRoot },
    );

    await memoryStore.reserveExposure(
      {
        taskId: "task_slot_b",
        instanceKey: "inst_b",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.recordDeliveryRefs(
      {
        turnId: "turn_b",
        taskId: "task_slot_b",
        instanceKey: "inst_b",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${itemB.id}`,
            sourceType: "saved",
            savedId: itemB.id,
            role: "saved",
            scopeLabel: "个人",
            at: Date.now(),
            revision: String(itemB.revision),
          },
        ],
      },
      { dataRoot: tmpRoot },
    );

    // 将 itemB 改槽位为 pkg_manager，顶替 itemA
    const updated = await memoryStore.updateSaved(
      {
        id: itemB.id,
        expectedRevision: itemB.revision,
        slot: "pkg_manager",
        body: "改用 bun",
      },
      { dataRoot: tmpRoot },
    );
    expect(updated.committed).toBe(true);
    expect(updated.affectedTaskIds).toEqual(expect.arrayContaining(["task_slot_a", "task_slot_b"]));

    // SQLite session_exposure 均应标记 needs_rebuild
    const expA = await memoryStore.getExposure(
      { taskId: "task_slot_a", instanceKey: "inst_a" },
      { dataRoot: tmpRoot },
    );
    const expB = await memoryStore.getExposure(
      { taskId: "task_slot_b", instanceKey: "inst_b" },
      { dataRoot: tmpRoot },
    );
    expect((expA as { state?: string } | null)?.state).toBe("needs_rebuild");
    expect((expB as { state?: string } | null)?.state).toBe("needs_rebuild");

    // 进程内同步快照应立即可拦截，无需额外 DB 查询
    expect(memoryService.checkSessionBeforeSend("task_slot_a", "inst_a", tmpRoot)).toBe("restart");
    expect(memoryService.checkSessionBeforeSend("task_slot_b", "inst_b", tmpRoot)).toBe("restart");
  });

  it("P2-5: wait(until_message=true) aborts queued message instead of committing when signal is aborted", async () => {
    const commitDelivered = vi.fn();
    const abortDelivered = vi.fn();
    const ac = new AbortController();

    vi.spyOn(chatRunner, "takeQueuedTextForKeepAlive").mockImplementationOnce(async () => {
      ac.abort();
      return {
        kind: "text",
        text: "queued follow-up",
        commitDelivered,
        abortDelivered,
      };
    });

    const waitTool = flowShipTools.find((t) => t.name === "wait")!;
    const res = await waitTool.handler({ until_message: true }, undefined, {
      taskId: "task_wait_abort",
      signal: ac.signal,
      backend: "pi",
    });

    expect(abortDelivered).toHaveBeenCalledTimes(1);
    expect(commitDelivered).not.toHaveBeenCalled();
    const outText = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(outText).toContain("[WAIT_CANCELLED]");
  });
});
