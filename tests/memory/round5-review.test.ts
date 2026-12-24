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
import { retrieveMemoryForTurn } from "@/lib/server/memory/retrieve";
import { prepareMemoryForTurn } from "@/lib/server/memory/turn-bridge";
import { MemoryApiError } from "@/lib/server/memory/contracts";
import { createTask, getTask } from "@/lib/server/task-fs";
import { appendEventLine } from "@/lib/server/task-fs-core";

describe("Global Memory V2 — Round 5 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r5-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1: createSaved & decideSaved superseding same-slot active item invalidate delivery_ref, session_exposure, and sync snapshot", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    // 1) createSaved 写入槽位 pkg_manager = pnpm 并暴露给 task_r5_create
    const item1 = (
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

    await memoryStore.reserveExposure(
      {
        taskId: "task_r5_create",
        instanceKey: "inst_c1",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.recordDeliveryRefs(
      {
        turnId: "turn_r5_c1",
        taskId: "task_r5_create",
        instanceKey: "inst_c1",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${item1.id}`,
            sourceType: "saved",
            savedId: item1.id,
            role: "saved",
            scopeLabel: "个人",
            at: Date.now(),
            revision: String(item1.revision),
          },
        ],
      },
      { dataRoot: tmpRoot },
    );

    // 同槽位覆盖写入 yarn
    const created2 = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "pkg_manager",
        kind: "preference",
        body: "以后改用 yarn",
        state: "active",
        origin: "explicit",
      },
      { dataRoot: tmpRoot },
    );
    expect(created2.committed).toBe(true);
    expect(created2.affectedTaskIds).toContain("task_r5_create");

    const exp1 = await memoryStore.getExposure(
      { taskId: "task_r5_create", instanceKey: "inst_c1" },
      { dataRoot: tmpRoot },
    );
    expect((exp1 as { state?: string } | null)?.state).toBe("needs_rebuild");
    expect(getSyncInvalidationSnapshot(tmpRoot).invalidatedTaskAllInstances.has("task_r5_create")).toBe(true);
    expect(memoryService.checkSessionBeforeSend("task_r5_create", "inst_c1", tmpRoot)).toBe("restart");

    // 2) 将 item2 暴露给 task_r5_decide，再通过 decideSaved(accept) 覆盖同槽位
    const item2 = created2.item!;
    await memoryStore.reserveExposure(
      {
        taskId: "task_r5_decide",
        instanceKey: "inst_d1",
        recipientKey: "cursor@default",
        policyEpoch: policy.policyEpoch,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.recordDeliveryRefs(
      {
        turnId: "turn_r5_d1",
        taskId: "task_r5_decide",
        instanceKey: "inst_d1",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${item2.id}`,
            sourceType: "saved",
            savedId: item2.id,
            role: "saved",
            scopeLabel: "个人",
            at: Date.now(),
            revision: String(item2.revision),
          },
        ],
      },
      { dataRoot: tmpRoot },
    );

    const pendingItem = (
      await memoryStore.createSaved(
        {
          scopeId: scope.id,
          slot: "pkg_manager",
          kind: "preference",
          body: "改用 bun",
          state: "pending",
          origin: "suggested",
        },
        { dataRoot: tmpRoot },
      )
    ).item!;

    const decided = await memoryStore.decideSaved(
      {
        id: pendingItem.id,
        expectedRevision: pendingItem.revision,
        decision: "accept",
      },
      { dataRoot: tmpRoot },
    );
    expect(decided.committed).toBe(true);
    expect(decided.affectedTaskIds).toContain("task_r5_decide");

    const exp2 = await memoryStore.getExposure(
      { taskId: "task_r5_decide", instanceKey: "inst_d1" },
      { dataRoot: tmpRoot },
    );
    expect((exp2 as { state?: string } | null)?.state).toBe("needs_rebuild");
    expect(memoryService.checkSessionBeforeSend("task_r5_decide", "inst_d1", tmpRoot)).toBe("restart");
  });

  it("P1-2: scanRecentUnindexedFallback inherits pause_assistant_pairing from scan_state on incremental tail scan", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const histTask = await createTask({ title: "scheduled tail pairing test", mode: "chat", repoPaths: [] });
    const queryTask = await createTask({ title: "query task", mode: "chat", repoPaths: [] });

    const baseTs = Date.now() + 1000;
    // 1) 写入一条定时触发用户消息并完成增量索引，使 scan_state 持久化 pause_assistant_pairing = 1
    await appendEventLine(histTask.id, {
      id: "ev_r5_sched_u1",
      ts: baseTs,
      kind: "user_reply",
      text: "请执行每日定时巡检",
      meta: { isScheduled: true },
    });
    const idxRes = await indexTaskIncremental(histTask.id, { dataRoot: tmpRoot });
    expect(idxRes.status).toBe("done");

    // 2) 追加一条尚未被后台索引的 assistant_message（紧跟在定时触发之后），触发增量尾扫（startOffset > 0）
    await appendEventLine(histTask.id, {
      id: "ev_r5_sched_a1",
      ts: baseTs + 500,
      kind: "assistant_message",
      text: "定时巡检报告完成：关键标记 R5SCHEDALPHA9981 异常已记录",
    });

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    const scopeLabels = new Map<string, string>([[personalScope.id, "个人"]]);

    const retBlocked = await retrieveMemoryForTurn({
      policy,
      taskId: queryTask.id,
      scopeIds: [personalScope.id],
      primaryScopeId: personalScope.id,
      scopeLabels,
      queryText: "R5SCHEDALPHA9981 定时巡检报告",
      allowAssistantEvidence: true,
      forceExplicitRecall: true,
      dataRoot: tmpRoot,
    });
    const blockedTexts = JSON.stringify(retBlocked.sources);
    expect(blockedTexts).not.toContain("R5SCHEDALPHA9981");

    // 3) 随后追加一条正常用户消息与回复（未索引），应恢复配对并能被兜底尾扫召回
    await appendEventLine(histTask.id, {
      id: "ev_r5_normal_u2",
      ts: baseTs + 1500,
      kind: "user_reply",
      text: "帮我确认一下 R5NORMALBETA7742 的部署配置",
    });
    await appendEventLine(histTask.id, {
      id: "ev_r5_normal_a2",
      ts: baseTs + 2000,
      kind: "assistant_message",
      text: "R5NORMALBETA7742 的部署配置已确认为双活网关",
    });

    const retAllowed = await retrieveMemoryForTurn({
      policy,
      taskId: queryTask.id,
      scopeIds: [personalScope.id],
      primaryScopeId: personalScope.id,
      scopeLabels,
      queryText: "R5NORMALBETA7742 部署配置",
      allowAssistantEvidence: true,
      forceExplicitRecall: true,
      dataRoot: tmpRoot,
    });
    const allowedTexts = JSON.stringify(retAllowed.sources);
    expect(allowedTexts).toContain("R5NORMALBETA7742");
  });

  it("P2-3: excludeThisTurn binds exclusion to the specific message without stealing task-level excludeNext", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const created = await createTask({ title: "message bound exclude test", mode: "chat", repoPaths: [] });
    const task = (await getTask(created.id))!;

    // 先在任务级设置「下条消息不要记」（模拟另一条并发/后续消息的 excludeNext）
    const prepCmd = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "下条消息不要记",
      eventId: "ev_r5_cmd",
    });
    expect(prepCmd?.explicitCommandNote).toContain("下一条消息不会记入记忆");

    // 当前重入消息自带 excludeThisTurn=true，应只抑制自身 ev_r5_restarted，不消耗任务级 excludeNext
    const prepBound = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "以后回答我都先给结论，再展开分析",
      eventId: "ev_r5_restarted",
      excludeThisTurn: true,
    });
    expect(prepBound?.hadExcludeNext).toBe(true);
    const supBound = await memoryStore.isSuppressed("event", `${task.id}:ev_r5_restarted`, {
      dataRoot: tmpRoot,
    });
    expect(supBound.suppressed).toBe(true);

    // 紧接着的下一条普通消息仍应正常消费到上面未被动过的任务级 excludeNext
    const prepNext = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "以后都用中文简洁回复",
      eventId: "ev_r5_next_real",
    });
    expect(prepNext?.hadExcludeNext).toBe(true);
    const supNext = await memoryStore.isSuppressed("event", `${task.id}:ev_r5_next_real`, {
      dataRoot: tmpRoot,
    });
    expect(supNext.suppressed).toBe(true);

    // 校验 chat-inject.ts 不再在 restart 后回写任务级 restoreExcludeNextForTask，且保活 restart 直接跳过热发送块
    const injectSrc = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/chat-inject.ts"),
      "utf-8",
    );
    expect(injectSrc).not.toContain("restoreExcludeNextForTask");
    expect(injectSrc).toContain("if (!memoryRestartedFromKeepAlive)");
  });

  it("P2-4: indexTaskIncremental fails closed for autoExtract when getPolicy() transiently fails", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const t = await createTask({ title: "policy fail closed test", mode: "chat", repoPaths: [] });
    await appendEventLine(t.id, {
      id: "ev_r5_fc_1",
      ts: Date.now() + 1000,
      kind: "user_reply",
      text: "以后回答我都先给结论，再展开细节",
    });

    vi.spyOn(memoryStore, "getPolicy").mockRejectedValue(
      new MemoryApiError(504, "timeout", "记忆操作超时", true),
    );

    const res = await indexTaskIncremental(t.id, { autoExtract: true, dataRoot: tmpRoot });
    expect(res.status).toBe("done");

    const saved = await memoryStore.listSaved({ state: "active" }, { dataRoot: tmpRoot });
    expect(saved.total).toBe(0);
  });
});
