import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { indexTaskIncremental } from "@/lib/server/memory/observe";
import { verifyEvidenceRow } from "@/lib/server/memory/references";
import * as embedderMod from "@/lib/server/memory/semantic/embedder";
import * as backfillMod from "@/lib/server/memory/backfill";
import { POST as postHistorySearch } from "@/app/api/memory/history/search/route";
import { POST as postResolveRef } from "@/app/api/memory/references/resolve/route";
import { PATCH as patchPolicy } from "@/app/api/memory/policy/route";
import { createTask } from "@/lib/server/task-fs";
import { appendEventLine } from "@/lib/server/task-fs-core";

function makeJsonReq(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Global Memory V2 — Round 12 Review Fixes", () => {
  let tmpRoot: string;
  const origEnv = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-mem-r12-"));
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMemoryStore(tmpRoot);
    if (origEnv === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = origEnv;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("P1-1a: POST /api/memory/history/search short-circuits without FTS or embedder when memory is paused or useHistory is false", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });

    const embedSpy = vi.spyOn(embedderMod, "resolveEmbedderFromPolicy");
    const ftsSpy = vi.spyOn(memoryStore, "searchEvidenceFts");

    // 1) 暂停记忆（enabled: false）且开启 semanticEnabled
    await memoryStore.updatePolicy(
      { patch: { enabled: false, semanticEnabled: true } },
      { dataRoot: tmpRoot },
    );

    const resPaused = await postHistorySearch(
      makeJsonReq("http://localhost/api/memory/history/search", "POST", { q: "部署网关方案" }),
    );
    const jsonPaused = (await resPaused.json()) as { ok: boolean; results: unknown[]; total: number };
    expect(resPaused.status).toBe(200);
    expect(jsonPaused).toEqual({ ok: true, results: [], total: 0 });
    expect(embedSpy).not.toHaveBeenCalled();
    expect(ftsSpy).not.toHaveBeenCalled();

    // 2) 开启记忆但关闭历史召回（enabled: true, useHistory: false, semanticEnabled: true）
    await memoryStore.updatePolicy(
      { patch: { enabled: true, useHistory: false, semanticEnabled: true } },
      { dataRoot: tmpRoot },
    );

    const resNoHist = await postHistorySearch(
      makeJsonReq("http://localhost/api/memory/history/search", "POST", { q: "部署网关方案" }),
    );
    const jsonNoHist = (await resNoHist.json()) as { ok: boolean; results: unknown[]; total: number };
    expect(resNoHist.status).toBe(200);
    expect(jsonNoHist).toEqual({ ok: true, results: [], total: 0 });
    expect(embedSpy).not.toHaveBeenCalled();
    expect(ftsSpy).not.toHaveBeenCalled();
  });

  it("P1-1b: verifyEvidenceRow enforces taskPolicy excludedRanges/isExcluded and event-level exclusion markers", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    const t = await createTask({ title: "verifyEvidenceRow isolation", mode: "chat", repoPaths: [] });
    const baseTs = Date.now() + 5_000;

    await appendEventLine(t.id, {
      id: "ev_r12_v1",
      ts: baseTs,
      kind: "user_reply",
      text: "项目采用 R12VERIFYGATE7711 双活方案",
    });

    const idx = await indexTaskIncremental(t.id, { dataRoot: tmpRoot });
    expect(idx.status).toBe("done");

    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: tmpRoot },
    );
    const rows = await memoryStore.getRecentEvidence(
      { scopeId: scope.id, limit: 10 },
      { dataRoot: tmpRoot },
    );
    const row = rows.find((r) => r.eventId === "ev_r12_v1");
    expect(row).toBeDefined();

    // 正常情况下校验通过
    const okVerified = await verifyEvidenceRow(row!, { dataRoot: tmpRoot });
    expect(okVerified).not.toBeNull();
    expect(okVerified!.text).toContain("R12VERIFYGATE7711");

    // 1) 窗口 taskPolicy.excludedRanges 覆盖该事件时间后，verifyEvidenceRow 必须拒绝
    await memoryStore.upsertTaskPolicy(
      t.id,
      { excludedRanges: [{ from: baseTs - 1000, to: baseTs + 1000 }] },
      { dataRoot: tmpRoot },
    );
    const blockedByRange = await verifyEvidenceRow(row!, { dataRoot: tmpRoot });
    expect(blockedByRange).toBeNull();

    // 2) 清空 excludedRanges 但标记 taskPolicy.isExcluded = true 时也必须拒绝
    await memoryStore.upsertTaskPolicy(
      t.id,
      { excludedRanges: [], isExcluded: true },
      { dataRoot: tmpRoot },
    );
    const blockedByExcluded = await verifyEvidenceRow(row!, { dataRoot: tmpRoot });
    expect(blockedByExcluded).toBeNull();
  });

  it("P1-2: POST /api/memory/references/resolve blocks non-dialogue, foreign/excluded/scheduled events, and policy/task excluded time ranges", async () => {
    const baseTs = Date.now() + 10_000;
    const tClear = baseTs + 2_000;
    const tGlobalPauseFrom = baseTs + 4_000;
    const tGlobalPauseTo = baseTs + 6_000;
    const tTaskPauseFrom = baseTs + 8_000;
    const tTaskPauseTo = baseTs + 10_000;
    const tValid = baseTs + 12_000;

    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    await memoryStore.updatePolicy(
      {
        patch: {
          enabled: true,
          clearBoundaryTs: tClear,
          excludedTimeRanges: [{ from: tGlobalPauseFrom, to: tGlobalPauseTo }],
        },
      },
      { dataRoot: tmpRoot },
    );

    const t = await createTask({ title: "resolve ref isolation", mode: "chat", repoPaths: [] });
    await memoryStore.upsertTaskPolicy(
      t.id,
      { excludedRanges: [{ from: tTaskPauseFrom, to: tTaskPauseTo }] },
      { dataRoot: tmpRoot },
    );

    // 写入各类应被拦截的事件 + 1 条合规事件
    await appendEventLine(t.id, {
      id: "ev_r12_kind_sys",
      ts: tValid,
      kind: "tool_call",
      text: "工具调用内部事件正文",
    });
    await appendEventLine(t.id, {
      id: "ev_r12_feishu",
      ts: tValid,
      kind: "user_reply",
      text: "来自飞书的外部消息",
      meta: { source: "feishu" },
    });
    await appendEventLine(t.id, {
      id: "ev_r12_inline_excl",
      ts: tValid,
      kind: "user_reply",
      text: "行内排除的私密消息",
      meta: { memoryExcluded: true },
    });
    await appendEventLine(t.id, {
      id: "ev_r12_sched",
      ts: tValid,
      kind: "user_reply",
      text: "定时任务触发消息",
      meta: { isScheduled: true },
    });
    await appendEventLine(t.id, {
      id: "ev_r12_before_clear",
      ts: tClear - 500,
      kind: "user_reply",
      text: "清空边界之前的旧消息",
    });
    await appendEventLine(t.id, {
      id: "ev_r12_global_pause",
      ts: tGlobalPauseFrom + 500,
      kind: "user_reply",
      text: "全局暂停期间的消息",
    });
    await appendEventLine(t.id, {
      id: "ev_r12_task_pause",
      ts: tTaskPauseFrom + 500,
      kind: "user_reply",
      text: "窗口无记忆期间的消息",
    });
    await appendEventLine(t.id, {
      id: "ev_r12_valid",
      ts: tValid + 1000,
      kind: "user_reply",
      text: "合规可引用的普通用户消息 R12VALIDOK",
    });

    const blockedIds = [
      "ev_r12_kind_sys",
      "ev_r12_feishu",
      "ev_r12_inline_excl",
      "ev_r12_sched",
      "ev_r12_before_clear",
      "ev_r12_global_pause",
      "ev_r12_task_pause",
    ];
    for (const evId of blockedIds) {
      const res = await postResolveRef(
        makeJsonReq("http://localhost/api/memory/references/resolve", "POST", {
          taskId: t.id,
          eventId: evId,
        }),
      );
      const data = (await res.json()) as { ok: boolean; valid: boolean; reason?: string };
      expect(res.status).toBe(200);
      expect(data.ok).toBe(true);
      expect(data.valid).toBe(false);
      expect(data.reason).toBe("来源已被排除或遗忘");
    }

    const okRes = await postResolveRef(
      makeJsonReq("http://localhost/api/memory/references/resolve", "POST", {
        taskId: t.id,
        eventId: "ev_r12_valid",
      }),
    );
    const okData = (await okRes.json()) as {
      ok: boolean;
      valid: boolean;
      event?: { excerpt: string };
    };
    expect(okRes.status).toBe(200);
    expect(okData.ok).toBe(true);
    expect(okData.valid).toBe(true);
    expect(okData.event?.excerpt).toContain("R12VALIDOK");
  });

  it("P2-3: PATCH /api/memory/policy triggers scheduleBackfill when useHistory transitions from false to true", async () => {
    await memoryStore.getPolicy({ dataRoot: tmpRoot });
    // 模拟旧版用户已开启记忆与历史回填，但关闭了 useHistory
    await memoryStore.updatePolicy(
      {
        patch: {
          enabled: true,
          includeLegacyBeforeEnable: true,
          useHistory: false,
        },
      },
      { dataRoot: tmpRoot },
    );

    const backfillSpy = vi.spyOn(backfillMod, "scheduleBackfill").mockResolvedValue(undefined);

    // 1) 直接将 useHistory 切回 true
    const res1 = await patchPolicy(
      makeJsonReq("http://localhost/api/memory/policy", "PATCH", { useHistory: true }),
    );
    expect(res1.status).toBe(200);
    expect(backfillSpy).toHaveBeenCalledTimes(1);

    // 2) 再次关闭 useHistory 后点击「使用自动设置」（resetToAuto: true）同样应触发 scheduleBackfill
    await memoryStore.updatePolicy({ patch: { useHistory: false } }, { dataRoot: tmpRoot });
    backfillSpy.mockClear();

    const res2 = await patchPolicy(
      makeJsonReq("http://localhost/api/memory/policy", "PATCH", { resetToAuto: true }),
    );
    expect(res2.status).toBe(200);
    expect(backfillSpy).toHaveBeenCalledTimes(1);
  });
});
