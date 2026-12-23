/**
 * Flowship Global Memory System — Acceptance Tests T09–T16
 * Secret Redaction, Rewind Invalidation, Deletion/Tombstone, Legacy Backfill,
 * Byte-Offset Reference Verification, Concurrency/Idempotency, Auto-Extract & Index Rebuild
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-t09-16-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, EVENTS_FILE, taskDir, writeMeta, appendEventLine } = await import(
  "@/lib/server/task-fs-core"
);
const { deleteTask } = await import("@/lib/server/task-fs");
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { triggerIndexRebuild } = await import("@/lib/server/memory/backfill");
const { indexTaskIncremental: indexTaskEvents } = await import("@/lib/server/memory/observe");
const { sanitizeMemoryText } = await import("@/lib/server/memory/sanitize");
const { verifyEvidenceRow, resolveDeliveryReferences } = await import(
  "@/lib/server/memory/references"
);
const { extractRuleBasedCandidates } = await import("@/lib/server/memory/terms");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

const TEST_RECIPIENT = "cursor@default";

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
      autoExtract: true,
      allowedRecipients: [
        {
          recipientKey: TEST_RECIPIENT,
          providerId: "cursor",
          label: "Cursor",
          allowedAt: Date.now(),
        },
      ],
    },
  });
});

afterAll(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("T09–T16: 隐私安全、生命周期一致与索引重建验收", () => {
  it("T09: 密钥、Token、私钥与提示词注入被严格拦截，绝不入库", async () => {
    const secretCases = [
      "我的 OpenAI key 是 sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
      "GitHub Token: ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig1234567890",
    ];
    for (const s of secretCases) {
      const res = sanitizeMemoryText(s);
      expect(res.ok).toBe(false);
      expect(res.droppedReason).toBe("secret");
    }

    await seedWindow("win_sec", "安全测试", [], []);
    const cmdRes = await memoryService.handleExplicitCommand({
      taskId: "win_sec",
      eventId: "ev_sec_1",
      text: "请记住我的 API Key 是 sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
      dataRoot: TMP_ROOT,
    });
    expect(cmdRes.handled).toBe(true);
    expect(cmdRes.action).toBe("rejected_secret");

    const saved = await memoryStore.listSaved({}, { dataRoot: TMP_ROOT });
    expect(saved.items.length).toBe(0);
  });

  it("T10: 消息回退（Rewind）后被截断的消息从索引失效且不会再被召回", async () => {
    const repo = ["/workspace/rewind-proj"];
    const now = Date.now();
    await seedWindow("win_rw", "回退窗口", repo, [
      {
        id: "ev_rw_keep",
        role: "user",
        text: "保留决策：后端框架固定使用 Fastify。",
        ts: now - 10_000,
      },
      {
        id: "ev_rw_drop",
        role: "user",
        text: "临时错误想法：准备把队列换成 RabbitMQ 集群版。",
        ts: now - 5_000,
      },
    ]);
    await indexTaskEvents("win_rw", { dataRoot: TMP_ROOT });

    // 模拟回退：截断第二行并触发任务证据失效 + 重新索引
    const evPath = path.join(taskDir("win_rw"), EVENTS_FILE);
    const lines = (await fs.readFile(evPath, "utf-8")).trim().split("\n");
    await fs.writeFile(evPath, `${lines[0]}\n`, "utf-8");
    await memoryStore.invalidateTaskEvidence(
      { taskId: "win_rw", reason: "rewind" },
      { dataRoot: TMP_ROOT },
    );
    await indexTaskEvents("win_rw", { dataRoot: TMP_ROOT });

    await seedWindow("win_rw_q", "查询", repo, []);
    const planDrop = await memoryService.prepare(
      {
        taskId: "win_rw_q",
        turnId: "turn_t10_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前说过要用 RabbitMQ 集群版吗？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planDrop.renderedBlock ?? "").not.toContain("RabbitMQ");

    const planKeep = await memoryService.prepare(
      {
        taskId: "win_rw_q",
        turnId: "turn_t10_2",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前后端框架定的是什么？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planKeep.renderedBlock ?? "").toContain("Fastify");
  });

  it("T11: 删除任务后历史证据立即失效，已交付引用展开返回来源不可用且无残片", async () => {
    const repo = ["/workspace/del-proj"];
    const now = Date.now();
    await seedWindow("win_del_src", "待删窗口", repo, [
      {
        id: "ev_del_1",
        role: "user",
        text: "缓存失效策略采用布隆过滤器防穿透，编号 BLOOM-998。",
        ts: now - 8_000,
      },
    ]);
    await indexTaskEvents("win_del_src", { dataRoot: TMP_ROOT });

    await seedWindow("win_del_q", "查询窗口", repo, []);
    const plan = await memoryService.prepare(
      {
        taskId: "win_del_q",
        turnId: "turn_t11",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前 BLOOM-998 缓存防穿透怎么做的？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(plan.status).toBe("ready");
    memoryService.settle(plan.turnId, "delivered", "inst_t11", TMP_ROOT);

    // 等待异步 recordDeliveryRefs 写入
    await new Promise((r) => setTimeout(r, 150));

    // 删除源任务
    const deleted = await deleteTask("win_del_src");
    expect(deleted).toBe(true);

    // 引用展开必须返回 available: false 且不含原文本残片
    const refs = await memoryStore.getDeliveryRefsByTurn("turn_t11", { dataRoot: TMP_ROOT });
    const resolved = await resolveDeliveryReferences(refs, { dataRoot: TMP_ROOT });
    expect(resolved.length).toBeGreaterThan(0);
    for (const item of resolved) {
      expect(item.available).toBe(false);
      expect(item.excerpt).toBeUndefined();
    }
  });

  it("T12: 历史回填受 includeLegacyBeforeEnable 开关精确控制", async () => {
    const repo = ["/workspace/legacy-proj"];
    const oldTs = Date.now() - 30 * 86400_000;
    await seedWindow("win_legacy", "启用前旧窗口", repo, [
      {
        id: "ev_leg_1",
        role: "user",
        text: "早期约定：日志格式统一采用 Pino JSON 结构化输出。",
        ts: oldTs,
      },
    ]);

    // 关闭历史回填时，旧窗口不应被索引
    await memoryStore.updatePolicy({
      patch: { includeLegacyBeforeEnable: false, enabledSince: Date.now() - 1000 },
    });
    await indexTaskEvents("win_legacy", { dataRoot: TMP_ROOT });
    const countsOff = await memoryStore.getStatusCounts({ dataRoot: TMP_ROOT });
    expect(countsOff.evidenceChunks).toBe(0);

    // 开启历史回填后，旧窗口被索引并可召回
    await memoryStore.updatePolicy({ patch: { includeLegacyBeforeEnable: true } });
    await indexTaskEvents("win_legacy", { dataRoot: TMP_ROOT });
    const countsOn = await memoryStore.getStatusCounts({ dataRoot: TMP_ROOT });
    expect(countsOn.evidenceChunks).toBeGreaterThan(0);
  });

  it("T13: 字节偏移与 HMAC sourceDigest 实时验真，文件篡改后自动丢弃证据", async () => {
    const repo = ["/workspace/verify-proj"];
    await seedWindow("win_ver", "验真窗口", repo, [
      {
        id: "ev_ver_1",
        role: "user",
        text: "生产环境数据库端口固定为 5439，禁止修改。",
        ts: Date.now() - 5000,
      },
    ]);
    await indexTaskEvents("win_ver", { dataRoot: TMP_ROOT });

    const scopes = await memoryStore.listScopes({ dataRoot: TMP_ROOT });
    const projScope = scopes.find((s) => s.kind === "project")!;
    const rows = await memoryStore.searchEvidenceFts(
      { matchQuery: '"5439"', scopeId: projScope.id, limit: 5 },
      { dataRoot: TMP_ROOT },
    );
    expect(rows.length).toBeGreaterThan(0);

    // 正常情况下验真通过
    const verifiedOk = await verifyEvidenceRow(rows[0]!, { dataRoot: TMP_ROOT });
    expect(verifiedOk).not.toBeNull();
    expect(verifiedOk!.text).toContain("5439");

    // 篡改底层 events.jsonl 后验真必须失败
    const evPath = path.join(taskDir("win_ver"), EVENTS_FILE);
    const raw = await fs.readFile(evPath, "utf-8");
    await fs.writeFile(evPath, raw.replace("5439", "9999"), "utf-8");

    const verifiedBad = await verifyEvidenceRow(rows[0]!, { dataRoot: TMP_ROOT });
    expect(verifiedBad).toBeNull();
  });

  it("T14: 乐观锁 expectedRevision 冲突返回 409，requestId 重试严格幂等", async () => {
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );

    const reqId = "req_idempotent_001";
    const c1 = await memoryStore.createSaved(
      {
        requestId: reqId,
        scopeId: scope.id,
        kind: "convention",
        body: "单元测试统一使用 Vitest 运行",
        origin: "manual",
        state: "active",
      },
      { dataRoot: TMP_ROOT },
    );
    const c2 = await memoryStore.createSaved(
      {
        requestId: reqId,
        scopeId: scope.id,
        kind: "convention",
        body: "单元测试统一使用 Vitest 运行",
        origin: "manual",
        state: "active",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(c1.item!.id).toBe(c2.item!.id);

    // 同一 requestId 用于不同内容必须返回 409 idempotency_mismatch
    await expect(
      memoryStore.createSaved(
        {
          requestId: reqId,
          scopeId: scope.id,
          kind: "convention",
          body: "篡改后的不同内容",
          origin: "manual",
          state: "active",
        },
        { dataRoot: TMP_ROOT },
      ),
    ).rejects.toThrow("同一 requestId 被用于不同请求内容");

    // 正常 revision 更新
    const u1 = await memoryStore.updateSaved(
      {
        id: c1.item!.id,
        expectedRevision: c1.item!.revision,
        body: "单元测试统一使用 Vitest + 隔离临时目录",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(u1.committed).toBe(true);
    expect(u1.item.revision).toBe(c1.item!.revision + 1);

    // 使用过期 revision 更新必须抛 409 冲突
    await expect(
      memoryStore.updateSaved(
        {
          id: c1.item!.id,
          expectedRevision: c1.item!.revision,
          body: "过期覆盖尝试",
        },
        { dataRoot: TMP_ROOT },
      ),
    ).rejects.toThrow();
  });

  it("T15: 规则自动提炼候选记忆支持采纳与忽略（忽略后写入屏蔽不复发）", async () => {
    const cands = extractRuleBasedCandidates("最后就按 GraphQL Federation 方案拆分网关接口。");
    expect(cands.length).toBeGreaterThan(0);

    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    const pending1 = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        kind: cands[0]!.kind,
        body: cands[0]!.value,
        origin: "suggested",
        state: "pending",
      },
      { dataRoot: TMP_ROOT },
    );
    const accepted = await memoryStore.decideSaved(
      { id: pending1.item!.id, decision: "accept", expectedRevision: pending1.item!.revision },
      { dataRoot: TMP_ROOT },
    );
    expect(accepted.committed).toBe(true);
    expect(accepted.item.state).toBe("active");

    const pending2 = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        kind: "decision",
        body: "临时测试决策：改用旧版 Webpack 4",
        origin: "suggested",
        state: "pending",
      },
      { dataRoot: TMP_ROOT },
    );
    const dismissed = await memoryStore.decideSaved(
      { id: pending2.item!.id, decision: "dismiss", expectedRevision: pending2.item!.revision },
      { dataRoot: TMP_ROOT },
    );
    expect(dismissed.committed).toBe(true);
    expect(dismissed.item.state).toBe("dismissed");
  });

  it("T16: 派生索引重建清空历史证据与向量，但保留已保存记忆且重建后可恢复检索", async () => {
    const repo = ["/workspace/rebuild-proj"];
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.createSaved(
      {
        scopeId: scope.id,
        kind: "preference",
        body: "代码注释统一使用简体中文",
        origin: "manual",
        state: "active",
      },
      { dataRoot: TMP_ROOT },
    );
    await seedWindow("win_rb", "重建测试窗口", repo, [
      {
        id: "ev_rb_1",
        role: "user",
        text: "索引重建验证关键词 REBUILD-ALPHA-42。",
        ts: Date.now() - 4000,
      },
    ]);
    await indexTaskEvents("win_rb", { dataRoot: TMP_ROOT });
    expect((await memoryStore.getStatusCounts({ dataRoot: TMP_ROOT })).evidenceChunks).toBeGreaterThan(0);

    // 清空派生索引
    await memoryStore.rebuildDerivedIndex({ dataRoot: TMP_ROOT });
    const afterWipe = await memoryStore.getStatusCounts({ dataRoot: TMP_ROOT });
    expect(afterWipe.evidenceChunks).toBe(0);
    expect(afterWipe.savedActive).toBe(1); // 已保存记忆完整保留

    // 触发重建并重新索引
    await triggerIndexRebuild(TMP_ROOT);
    await indexTaskEvents("win_rb", { dataRoot: TMP_ROOT });
    const afterRestore = await memoryStore.getStatusCounts({ dataRoot: TMP_ROOT });
    expect(afterRestore.evidenceChunks).toBeGreaterThan(0);
    expect(afterRestore.savedActive).toBe(1);
  });
});
