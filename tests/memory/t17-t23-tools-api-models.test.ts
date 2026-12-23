/**
 * Flowship Global Memory System — Acceptance Tests T17–T23
 * search_memory Tool Guards, Multi-Channel, Multi-Provider Recipient Isolation,
 * Temporal Filtering, Token/Byte Budget, Diagnostics/Export Hygiene & HTTP API Routes
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-t17-23-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, writeMeta, appendEventLine } = await import("@/lib/server/task-fs-core");
const { memoryStore, closeMemoryStore, isMemoryPotentiallyEnabledSync } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { indexTaskIncremental: indexTaskEvents } = await import("@/lib/server/memory/observe");
const { normalizeRecipientKey } = await import("@/lib/server/memory/policy");
const {
  REGULAR_BUDGET,
  EXPLICIT_RECALL_BUDGET,
} = await import("@/lib/server/memory/contracts");

// HTTP API Route handlers
const statusRoute = await import("@/app/api/memory/status/route");
const policyRoute = await import("@/app/api/memory/policy/route");
const itemsRoute = await import("@/app/api/memory/items/route");
const itemIdRoute = await import("@/app/api/memory/items/[id]/route");
const listRoute = await import("@/app/api/memory/list/route");
const historySearchRoute = await import("@/app/api/memory/history/search/route");
const forgetPreviewRoute = await import("@/app/api/memory/forget/preview/route");
const forgetCommitRoute = await import("@/app/api/memory/forget/commit/route");
const windowRoute = await import("@/app/api/memory/windows/[taskId]/route");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

const CURSOR_KEY = normalizeRecipientKey({ providerId: "cursor" });
const PI_KEY = normalizeRecipientKey({ providerId: "pi", baseUrl: "https://api.example.com/v1" });
const ANTIGRAVITY_KEY = normalizeRecipientKey({ providerId: "antigravity" });

async function seedWindow(
  id: string,
  title: string,
  repoPaths: string[],
  messages: Array<{ id: string; role: "user" | "assistant"; text: string; ts: number }>,
): Promise<void> {
  await writeMeta({
    id,
    title,
    mode: "chat",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths,
    createdAt: messages[0]?.ts ?? Date.now() - 60_000,
    updatedAt: messages[messages.length - 1]?.ts ?? Date.now(),
  });
  for (const m of messages) {
    await appendEventLine(id, {
      id: m.id,
      kind: m.role === "user" ? "user_reply" : "assistant_message",
      ts: m.ts,
      text: m.text,
    });
  }
}

beforeAll(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
});

beforeEach(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(path.join(TMP_ROOT, "memory"), { recursive: true, force: true });
  await fs.rm(DATA_DIR, { recursive: true, force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
  await memoryStore.updatePolicy({
    patch: {
      enabled: true,
      useSaved: true,
      useHistory: true,
      includeLegacyBeforeEnable: true,
      semanticEnabled: true,
      allowedRecipients: [
        { recipientKey: CURSOR_KEY, providerId: "cursor", label: "Cursor", allowedAt: Date.now() },
        { recipientKey: ANTIGRAVITY_KEY, providerId: "antigravity", label: "Antigravity", allowedAt: Date.now() },
      ],
    },
  });
});

afterAll(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("T17–T23: 工具守卫、多模型隔离、时间过滤、预算控制与 HTTP API 验收", () => {
  it("T17: search_memory 工具强制单轮 2 次调用上限、每次 <= 3 段且校验接收端许可", async () => {
    const repo = ["/workspace/tool-proj"];
    const now = Date.now();
    await seedWindow("win_tool_src", "历史记录", repo, [
      { id: "ev_t1", role: "user", text: "部署规范 DEPLOY-101：灰度发布比例从 5% 起步。", ts: now - 50_000 },
      { id: "ev_t2", role: "user", text: "部署规范 DEPLOY-102：回滚脚本必须校验数据库版本。", ts: now - 40_000 },
      { id: "ev_t3", role: "user", text: "部署规范 DEPLOY-103：压测 QPS 需超过 3000。", ts: now - 30_000 },
      { id: "ev_t4", role: "user", text: "部署规范 DEPLOY-104：告警阈值 P99 > 250ms。", ts: now - 20_000 },
    ]);
    await indexTaskEvents("win_tool_src", { dataRoot: TMP_ROOT });

    await seedWindow("win_tool_cur", "当前窗口", repo, []);

    const r1 = await memoryService.searchMemoryForTool({
      taskId: "win_tool_cur",
      turnId: "turn_t17",
      recipientKey: CURSOR_KEY,
      query: "部署规范 DEPLOY",
      dataRoot: TMP_ROOT,
    });
    expect(r1.ok).toBe(true);
    expect(r1.snippets.length).toBeGreaterThan(0);
    expect(r1.snippets.length).toBeLessThanOrEqual(3);

    const r2 = await memoryService.searchMemoryForTool({
      taskId: "win_tool_cur",
      turnId: "turn_t17",
      recipientKey: CURSOR_KEY,
      query: "灰度发布 回滚脚本",
      dataRoot: TMP_ROOT,
    });
    expect(r2.ok).toBe(true);

    // 第 3 次调用必须被上限拦截
    const r3 = await memoryService.searchMemoryForTool({
      taskId: "win_tool_cur",
      turnId: "turn_t17",
      recipientKey: CURSOR_KEY,
      query: "告警阈值",
      dataRoot: TMP_ROOT,
    });
    expect(r3.ok).toBe(false);
    expect(r3.error).toContain("上限");

    // 未授权的接收端必须被拒绝
    const rDenied = await memoryService.searchMemoryForTool({
      taskId: "win_tool_cur",
      turnId: "turn_t17_denied",
      recipientKey: PI_KEY,
      query: "部署规范",
      dataRoot: TMP_ROOT,
    });
    expect(rDenied.ok).toBe(false);
  });

  it("T18 & T19: Chat / Task / One-Shot 跨模型共享一致记忆，未授权模型严格隔离", async () => {
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        kind: "preference",
        slot: "reply.language",
        body: "所有技术说明均使用简体中文并附带命令示例",
        origin: "manual",
        state: "active",
      },
      { dataRoot: TMP_ROOT },
    );
    await seedWindow("win_multi_ch", "多通道测试", [], []);

    for (const channel of ["chat", "task-question", "task-action", "one-shot"] as const) {
      // 已授权 Cursor & Antigravity 均能获取一致记忆
      const planCursor = await memoryService.prepare(
        {
          taskId: "win_multi_ch",
          turnId: `turn_${channel}_cursor`,
          channel,
          trigger: "local-user",
          originalText: "帮我解释一下 Docker 多阶段构建",
          recipientKey: CURSOR_KEY,
        },
        { dataRoot: TMP_ROOT },
      );
      expect(planCursor.status).toBe("ready");
      expect(planCursor.renderedBlock).toContain("简体中文");

      const planAnti = await memoryService.prepare(
        {
          taskId: "win_multi_ch",
          turnId: `turn_${channel}_anti`,
          channel,
          trigger: "local-user",
          originalText: "帮我解释一下 Docker 多阶段构建",
          recipientKey: ANTIGRAVITY_KEY,
        },
        { dataRoot: TMP_ROOT },
      );
      expect(planAnti.status).toBe("ready");
      expect(planAnti.renderedBlock).toContain("简体中文");

      // 未授权的自定义模型 endpoint 被拒绝
      const planPi = await memoryService.prepare(
        {
          taskId: "win_multi_ch",
          turnId: `turn_${channel}_pi`,
          channel,
          trigger: "local-user",
          originalText: "帮我解释一下 Docker 多阶段构建",
          recipientKey: PI_KEY,
        },
        { dataRoot: TMP_ROOT },
      );
      expect(planPi.status).toBe("denied");
    }
  });

  it("T20: 时间过滤（截至某日）精确排除该时间点之后的历史变更新增", async () => {
    const repo = ["/workspace/time-proj"];
    const febTs = Date.UTC(2025, 1, 15, 10, 0, 0);
    const aprTs = Date.UTC(2025, 3, 20, 10, 0, 0);
    await seedWindow("win_time_old", "2月方案", repo, [
      {
        id: "ev_feb_1",
        role: "user",
        text: "缓存方案决定使用 Memcached 节点。",
        ts: febTs,
      },
    ]);
    await seedWindow("win_time_new", "4月方案", repo, [
      {
        id: "ev_apr_1",
        role: "user",
        text: "缓存方案全面迁移到 DragonflyDB。",
        ts: aprTs,
      },
    ]);
    await indexTaskEvents("win_time_old", { dataRoot: TMP_ROOT });
    await indexTaskEvents("win_time_new", { dataRoot: TMP_ROOT });

    await seedWindow("win_time_q", "时间回溯查询", repo, []);
    const planAsOf = await memoryService.prepare(
      {
        taskId: "win_time_q",
        turnId: "turn_t20",
        channel: "chat",
        trigger: "local-user",
        originalText: "截至 2025-03-01 我们之前缓存方案定的是什么？",
        recipientKey: CURSOR_KEY,
        nowMs: Date.UTC(2025, 5, 1),
      },
      { dataRoot: TMP_ROOT },
    );

    expect(planAsOf.status).toBe("ready");
    expect(planAsOf.renderedBlock).toContain("Memcached");
    expect(planAsOf.renderedBlock).not.toContain("DragonflyDB");
  });

  it("T21: 严格遵守字节与 Token 预算上限，并按 remainingPromptBytes 动态让位", async () => {
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    for (let i = 0; i < 8; i++) {
      await memoryStore.createSaved(
        {
          scopeId: scope.id,
          kind: "convention",
          body: `长期工程规范第 ${i + 1} 条：${"严格遵守模块解耦与错误边界检查规范，".repeat(8)}`,
          origin: "manual",
          state: "active",
        },
        { dataRoot: TMP_ROOT },
      );
    }

    await seedWindow("win_budget", "预算窗口", [], []);

    const regularPlan = await memoryService.prepare(
      {
        taskId: "win_budget",
        turnId: "turn_t21_reg",
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我检查模块拆分方案",
        recipientKey: CURSOR_KEY,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(regularPlan.renderedBytes ?? 0).toBeLessThanOrEqual(REGULAR_BUDGET.maxBytes);
    expect(regularPlan.estimatedTokens ?? 0).toBeLessThanOrEqual(REGULAR_BUDGET.maxTokens);

    const tightPlan = await memoryService.prepare(
      {
        taskId: "win_budget",
        turnId: "turn_t21_tight",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前我们有哪些工程规范？",
        recipientKey: CURSOR_KEY,
      },
      { dataRoot: TMP_ROOT, remainingPromptBytes: 900 },
    );
    expect(tightPlan.renderedBytes ?? 0).toBeLessThanOrEqual(
      Math.min(EXPLICIT_RECALL_BUDGET.maxBytes, 900),
    );
  });

  it("T22: 脱敏状态汇总与逻辑导出保护（默认不导出明文正文）", async () => {
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        kind: "fact",
        body: "个人项目代号 SECRET-CODENAME-777",
        origin: "manual",
        state: "active",
      },
      { dataRoot: TMP_ROOT },
    );

    const summary = await memoryService.getStatusSummary(TMP_ROOT);
    expect(summary.health).toBe("ok");
    expect(summary.counts.savedActive).toBe(1);
    expect(JSON.stringify(summary)).not.toContain("SECRET-CODENAME-777");

    const exportedNoBody = await memoryStore.exportLogicalSnapshot(
      { includeSavedBodies: false },
      { dataRoot: TMP_ROOT },
    );
    expect(JSON.stringify(exportedNoBody)).not.toContain("SECRET-CODENAME-777");
  });

  it("T23: HTTP API 路由全链路闭环（状态、策略、CRUD、搜索、窗口开关、两步遗忘与 no-store）", async () => {
    // 1. GET /api/memory/status
    const stRes = await statusRoute.GET();
    expect(stRes.status).toBe(200);
    expect(stRes.headers.get("cache-control")).toContain("no-store");
    const stJson = (await stRes.json()) as { ok: boolean; health: string };
    expect(stJson.ok).toBe(true);
    expect(stJson.health).toBe("ok");

    // 2. PATCH /api/memory/policy
    const polRes = await policyRoute.PATCH(
      new Request("http://localhost/api/memory/policy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoExtract: true, semanticEnabled: true }),
      }),
    );
    expect(polRes.status).toBe(200);
    expect(polRes.headers.get("cache-control")).toContain("no-store");

    // 3. POST /api/memory/items -> GET /api/memory/list -> PATCH /api/memory/items/[id]
    const createRes = await itemsRoute.POST(
      new Request("http://localhost/api/memory/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "preference", content: "代码评审重点关注并发安全" }),
      }),
    );
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      ok: boolean;
      item: { id: string; revision: number; body: string };
    };
    expect(createdJson.ok).toBe(true);

    const listRes = await listRoute.GET(new Request("http://localhost/api/memory/list?state=active"));
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { ok: boolean; items: Array<{ id: string }> };
    expect(listJson.items.some((x) => x.id === createdJson.item.id)).toBe(true);

    const patchRes = await itemIdRoute.PATCH(
      new Request(`http://localhost/api/memory/items/${createdJson.item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: createdJson.item.revision,
          content: "代码评审重点关注并发安全与内存泄漏",
        }),
      }),
      { params: Promise.resolve({ id: createdJson.item.id }) },
    );
    expect(patchRes.status).toBe(200);

    // 4. PATCH /api/memory/windows/[taskId]
    await seedWindow("win_api_toggle", "开关窗口", ["/workspace/api-proj"], [
      { id: "ev_api_1", role: "user", text: "API 检索词 API-SEARCH-99", ts: Date.now() - 2000 },
    ]);
    await indexTaskEvents("win_api_toggle", { dataRoot: TMP_ROOT });

    const searchRes = await historySearchRoute.POST(
      new Request("http://localhost/api/memory/history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "API-SEARCH-99", limit: 20 }),
      }),
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { ok: boolean; results: Array<{ eventId: string }> };
    expect(searchJson.results.some((r) => r.eventId === "ev_api_1")).toBe(true);

    const winPatchRes = await windowRoute.PATCH(
      new Request("http://localhost/api/memory/windows/win_api_toggle", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "private" }),
      }),
      { params: Promise.resolve({ taskId: "win_api_toggle" }) },
    );
    expect(winPatchRes.status).toBe(200);

    // 4.5 验证 POST /api/memory/items 写入个人作用域后能被 prepare() 端到端召回，且 private 窗口仍允许本地使用记忆
    await seedWindow("win_api_recall", "API 召回验证", ["/workspace/api-proj"], []);
    const recallAfterApi = await memoryService.prepare(
      {
        taskId: "win_api_recall",
        turnId: "turn_api_recall_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我做一次代码评审，重点看什么？",
        recipientKey: CURSOR_KEY,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(recallAfterApi.status).toBe("ready");
    expect(recallAfterApi.renderedBlock).toContain("并发安全与内存泄漏");

    // private 模式（仅本机对话）仍允许本地读取记忆，仅禁止向飞书外发
    const privateLocalPlan = await memoryService.prepare(
      {
        taskId: "win_api_toggle",
        turnId: "turn_api_private_local",
        channel: "chat",
        trigger: "local-user",
        originalText: "API-SEARCH-99 之前讨论过什么？",
        recipientKey: CURSOR_KEY,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(privateLocalPlan.status).toBe("ready");

    // 5. POST /api/memory/forget/preview -> /api/memory/forget/commit
    const prevRes = await forgetPreviewRoute.POST(
      new Request("http://localhost/api/memory/forget/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "all" }),
      }),
    );
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as {
      ok: boolean;
      preview: { confirmToken: string };
    };
    const commitRes = await forgetCommitRoute.POST(
      new Request("http://localhost/api/memory/forget/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmToken: prevJson.preview.confirmToken }),
      }),
    );
    expect(commitRes.status).toBe(200);
    const afterList = (await (
      await listRoute.GET(new Request("http://localhost/api/memory/list?state=active"))
    ).json()) as { items: unknown[] };
    expect(afterList.items.length).toBe(0);
    // mode=all 遗忘提交后，进程内同步快判快照应立即转为未启用（false）
    expect(isMemoryPotentiallyEnabledSync(TMP_ROOT)).toBe(false);
  });
});
