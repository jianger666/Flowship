import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { indexTaskIncremental } from "@/lib/server/memory/observe";
import { createTask } from "@/lib/server/task-fs";
import { appendEventLine } from "@/lib/server/task-fs-core";

describe("Global Memory V2 — Round 11 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r11-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1: commitForget(all) and importLogicalSnapshot open excluded time range so paused-window messages stay excluded after re-enable", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });

    const tClear = Date.now() + 10_000;
    const tDuringPause = tClear + 5_000;
    const tReenable = tClear + 10_000;
    const tAfterReenable = tClear + 15_000;

    // 1) 清空全部记忆并暂停：必须记录开放的暂停排除区间 { from: tClear, to: null }
    const preview = await memoryStore.previewForget({ mode: "all" }, { dataRoot: tmpRoot });
    const committed = await memoryStore.commitForget(
      { confirmToken: preview.confirmToken, nowMs: tClear },
      { dataRoot: tmpRoot },
    );
    expect(committed.committed).toBe(true);
    expect(committed.enabled).toBe(false);

    const pausedPolicy = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    expect(pausedPolicy.enabled).toBe(false);
    expect(pausedPolicy.clearBoundaryTs).toBe(tClear);
    const openRange = pausedPolicy.excludedTimeRanges.find((r) => r.to === null);
    expect(openRange).toBeDefined();
    expect(openRange!.from).toBe(tClear);

    // 2) 稍后重新开启记忆：开放区间闭合为 { from: tClear, to: tReenable }
    const resumed = await memoryStore.updatePolicy(
      { patch: { enabled: true }, nowMs: tReenable },
      { dataRoot: tmpRoot },
    );
    expect(resumed.policy.enabled).toBe(true);
    expect(
      resumed.policy.excludedTimeRanges.some((r) => r.from === tClear && r.to === tReenable),
    ).toBe(true);

    // 3) 验证暂停期间产生的对话不会被索引与自动学习，恢复后的对话正常索引
    const t = await createTask({ title: "pause range isolation", mode: "chat", repoPaths: [] });
    await appendEventLine(t.id, {
      id: "ev_r11_paused_1",
      ts: tDuringPause,
      kind: "user_reply",
      text: "以后回答我都必须使用 R11PAUSEONLY999 格式",
    });
    await appendEventLine(t.id, {
      id: "ev_r11_after_1",
      ts: tAfterReenable,
      kind: "user_reply",
      text: "我们在讨论 R11AFTEROPEN888 的发布计划",
    });

    const idx = await indexTaskIncremental(t.id, { autoExtract: true, dataRoot: tmpRoot });
    expect(idx.status).toBe("done");

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    const evRows = await memoryStore.getRecentEvidence(
      { scopeId: personalScope.id, limit: 20 },
      { dataRoot: tmpRoot },
    );
    expect(evRows.some((r) => r.eventId === "ev_r11_paused_1")).toBe(false);
    expect(evRows.some((r) => r.eventId === "ev_r11_after_1")).toBe(true);

    const saved = await memoryStore.listSaved({ state: "active" }, { dataRoot: tmpRoot });
    expect(saved.items.some((s) => s.body.includes("R11PAUSEONLY999"))).toBe(false);

    // 4) importLogicalSnapshot 重置为暂停态时，也必须打开 { from, to: null } 排除区间
    const imp = await memoryStore.importLogicalSnapshot(
      {
        excludedTimeRanges: [{ from: tClear, to: tReenable }],
        excludedTaskIds: [],
        saved: [],
      },
      { dataRoot: tmpRoot },
    );
    expect(imp.ok).toBe(true);
    const afterImportPolicy = await memoryStore.getPolicy({ dataRoot: tmpRoot });
    expect(afterImportPolicy.enabled).toBe(false);
    expect(afterImportPolicy.excludedTimeRanges.some((r) => r.to === null)).toBe(true);
  });

  it("P1-2: forget, exclude, invalidate, truncate, and import paths purge weak_signal so stale signals cannot promote", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    const baseNow = Date.now() + 20_000;

    // 场景 A：单事件遗忘（commitForget mode: event）应清除该事件的弱信号
    const rA1 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_event_forget",
        valueKey: "v_pnpm",
        body: "偏好使用 pnpm",
        kind: "preference",
        taskId: "task_r11_a1",
        eventId: "ev_r11_a1",
        nowMs: baseNow,
      },
      { dataRoot: tmpRoot },
    );
    expect(rA1.promoted).toBe(false);
    expect(rA1.count).toBe(1);

    const pfEv = await memoryStore.previewForget(
      { mode: "event", taskId: "task_r11_a1", eventId: "ev_r11_a1" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.commitForget({ confirmToken: pfEv.confirmToken }, { dataRoot: tmpRoot });

    const rA2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_event_forget",
        valueKey: "v_pnpm",
        body: "偏好使用 pnpm",
        kind: "preference",
        taskId: "task_r11_a2",
        eventId: "ev_r11_a2",
        nowMs: baseNow + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(rA2.promoted).toBe(false);
    expect(rA2.count).toBe(1);

    // 场景 B：按任务遗忘（commitForget mode: task）应清除该任务的弱信号
    await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_task_forget",
        valueKey: "v_ts",
        body: "默认使用 TypeScript",
        kind: "convention",
        taskId: "task_r11_b1",
        eventId: "ev_r11_b1",
        nowMs: baseNow,
      },
      { dataRoot: tmpRoot },
    );
    const pfTask = await memoryStore.previewForget(
      { mode: "task", taskId: "task_r11_b1" },
      { dataRoot: tmpRoot },
    );
    await memoryStore.commitForget({ confirmToken: pfTask.confirmToken }, { dataRoot: tmpRoot });

    const rB2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_task_forget",
        valueKey: "v_ts",
        body: "默认使用 TypeScript",
        kind: "convention",
        taskId: "task_r11_b2",
        eventId: "ev_r11_b2",
        nowMs: baseNow + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(rB2.promoted).toBe(false);
    expect(rB2.count).toBe(1);

    // 场景 C：将窗口设为排除（upsertTaskPolicy isExcluded: true）应清除该任务弱信号
    await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_task_exclude",
        valueKey: "v_vitest",
        body: "测试框架用 Vitest",
        kind: "convention",
        taskId: "task_r11_c1",
        eventId: "ev_r11_c1",
        nowMs: baseNow,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.upsertTaskPolicy("task_r11_c1", { isExcluded: true }, { dataRoot: tmpRoot });

    const rC2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_task_exclude",
        valueKey: "v_vitest",
        body: "测试框架用 Vitest",
        kind: "convention",
        taskId: "task_r11_c2",
        eventId: "ev_r11_c2",
        nowMs: baseNow + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(rC2.promoted).toBe(false);
    expect(rC2.count).toBe(1);

    // 场景 D：invalidateTaskEvidence 应清除该任务弱信号
    await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_invalidate_task",
        valueKey: "v_bun",
        body: "使用 bun",
        kind: "preference",
        taskId: "task_r11_d1",
        eventId: "ev_r11_d1",
        nowMs: baseNow,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.invalidateTaskEvidence(
      { taskId: "task_r11_d1", reason: "deleted" },
      { dataRoot: tmpRoot },
    );

    const rD2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_invalidate_task",
        valueKey: "v_bun",
        body: "使用 bun",
        kind: "preference",
        taskId: "task_r11_d2",
        eventId: "ev_r11_d2",
        nowMs: baseNow + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(rD2.promoted).toBe(false);
    expect(rD2.count).toBe(1);

    // 场景 E：invalidateTruncatedEvents 应清除被截断事件的弱信号
    await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_truncate_ev",
        valueKey: "v_deno",
        body: "使用 deno",
        kind: "preference",
        taskId: "task_r11_e1",
        eventId: "ev_r11_e1",
        nowMs: baseNow,
      },
      { dataRoot: tmpRoot },
    );
    await memoryStore.invalidateTruncatedEvents(
      { taskId: "task_r11_e1", truncatedEventIds: ["ev_r11_e1"], reason: "rollback" },
      { dataRoot: tmpRoot },
    );

    const rE2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_truncate_ev",
        valueKey: "v_deno",
        body: "使用 deno",
        kind: "preference",
        taskId: "task_r11_e2",
        eventId: "ev_r11_e2",
        nowMs: baseNow + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(rE2.promoted).toBe(false);
    expect(rE2.count).toBe(1);

    // 场景 F：按 saved 遗忘（commitForget mode: saved）应清除同槽位残留弱信号
    const createdF = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "slot_saved_forget",
        kind: "preference",
        body: "默认输出英文",
        state: "active",
        origin: "suggested",
        sources: [{ taskId: "task_r11_f0", eventId: "ev_r11_f0" }],
      },
      { dataRoot: tmpRoot },
    );
    expect(createdF.committed).toBe(true);
    await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_saved_forget",
        valueKey: "v_en_weak",
        body: "默认输出英文",
        kind: "preference",
        taskId: "task_r11_f1",
        eventId: "ev_r11_f1",
        nowMs: baseNow,
      },
      { dataRoot: tmpRoot },
    );
    const pfSaved = await memoryStore.previewForget(
      { mode: "saved", savedId: createdF.item!.id },
      { dataRoot: tmpRoot },
    );
    await memoryStore.commitForget({ confirmToken: pfSaved.confirmToken }, { dataRoot: tmpRoot });

    const rF2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "slot_saved_forget",
        valueKey: "v_en_weak",
        body: "默认输出英文",
        kind: "preference",
        taskId: "task_r11_f2",
        eventId: "ev_r11_f2",
        nowMs: baseNow + 1000,
      },
      { dataRoot: tmpRoot },
    );
    expect(rF2.promoted).toBe(false);
    expect(rF2.count).toBe(1);
  });

  it("P1-3: auto-inference and weak signals cannot overwrite explicit active memories, and out-of-order weak signals cannot supersede newer active memories", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );

    const t0 = Date.now() + 30_000;

    // 1) 用户显式记忆（origin = "explicit"）写入 pkg_manager
    const expSaved = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "pkg_manager",
        kind: "preference",
        body: "始终使用 pnpm",
        state: "active",
        origin: "explicit",
        effectiveAt: t0,
      },
      { dataRoot: tmpRoot },
    );
    expect(expSaved.committed).toBe(true);

    // 2) 自动强信号推断（origin = "suggested"）不得覆盖 explicit 记忆
    const autoOverride = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "pkg_manager",
        kind: "preference",
        body: "改用 npm",
        state: "active",
        origin: "suggested",
        effectiveAt: t0 + 5_000,
      },
      { dataRoot: tmpRoot },
    );
    expect(autoOverride.committed).toBe(false);
    expect(autoOverride.reason).toBe("explicit_precedence");

    // 3) 2 条独立任务的弱信号转正也不得覆盖 explicit 记忆
    const ws1 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "pkg_manager",
        valueKey: "yarn",
        body: "使用 yarn",
        kind: "preference",
        taskId: "task_r11_exp_1",
        eventId: "ev_r11_exp_1",
        nowMs: t0 + 6_000,
      },
      { dataRoot: tmpRoot },
    );
    expect(ws1.promoted).toBe(false);

    const ws2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "pkg_manager",
        valueKey: "yarn",
        body: "使用 yarn",
        kind: "preference",
        taskId: "task_r11_exp_2",
        eventId: "ev_r11_exp_2",
        nowMs: t0 + 7_000,
      },
      { dataRoot: tmpRoot },
    );
    expect(ws2.promoted).toBe(false);
    expect(ws2.reason).toBe("explicit_precedence");

    const activePkg = (
      await memoryStore.listSaved({ scopeId: scope.id, state: "active" }, { dataRoot: tmpRoot })
    ).items.find((s) => s.slot === "pkg_manager");
    expect(activePkg?.body).toBe("始终使用 pnpm");
    expect(activePkg?.origin).toBe("explicit");

    // 4) 乱序弱信号（nowMs < existingActive.effectiveAt）不得覆盖更新的 suggested 记忆
    const newerSuggested = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        slot: "code_style",
        kind: "convention",
        body: "使用双引号",
        state: "active",
        origin: "suggested",
        effectiveAt: t0 + 20_000,
      },
      { dataRoot: tmpRoot },
    );
    expect(newerSuggested.committed).toBe(true);

    const oldWs1 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "code_style",
        valueKey: "single_quote",
        body: "使用单引号",
        kind: "convention",
        taskId: "task_r11_old_1",
        eventId: "ev_r11_old_1",
        nowMs: t0 + 10_000,
      },
      { dataRoot: tmpRoot },
    );
    expect(oldWs1.promoted).toBe(false);

    const oldWs2 = await memoryStore.recordWeakSignal(
      {
        scopeId: scope.id,
        slot: "code_style",
        valueKey: "single_quote",
        body: "使用单引号",
        kind: "convention",
        taskId: "task_r11_old_2",
        eventId: "ev_r11_old_2",
        nowMs: t0 + 15_000,
      },
      { dataRoot: tmpRoot },
    );
    expect(oldWs2.promoted).toBe(false);
    expect(oldWs2.reason).toBe("older_than_active");

    const activeStyle = (
      await memoryStore.listSaved({ scopeId: scope.id, state: "active" }, { dataRoot: tmpRoot })
    ).items.find((s) => s.slot === "code_style");
    expect(activeStyle?.body).toBe("使用双引号");
  });
});
