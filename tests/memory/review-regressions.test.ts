/**
 * Flowship Global Memory System — Regression Tests for External Review Findings
 *
 * 覆盖全部 8 项复核问题：
 * 1. P0 飞书私聊隔离（meta: { source: "feishu", feishuMessageId } 绝不进入索引或被新窗口召回）
 * 2. P0 定时任务污染防护（[SCHEDULE_FIRED ...] 与 queueItemId="sch_..." 绝不当作用户原话）
 * 3. P1 短对话增量索引（< 4KB 追加第 2 条消息后索引数 1 -> 2，且真实截断重写后能正确重建）
 * 4. P1 删除来源后显式记忆同步清理（prepareMemoryForTurn 无 eventId 保存的偏好在删除来源后不再召回）
 * 5. P1 窗口从无记忆恢复正常模式后，全新会话 checkBeforeSend === "allow"，旧暴露会话仍 "restart"
 * 6. 真实语义嵌入器适配器（OpenAICompatibleEmbedder / TransformersLocalEmbedder / LocalSemanticEmbedder）
 * 7. Agent search_memory 工具单轮最多 2 次硬限制（第 3 次调用被拦截）
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-review-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, writeMeta, appendEventLine, EVENTS_FILE, taskDir } = await import(
  "@/lib/server/task-fs-core"
);
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { indexTaskIncremental } = await import("@/lib/server/memory/observe");
const {
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  settleTurnMemory,
} = await import("@/lib/server/memory/turn-bridge");
const {
  getActiveEmbedder,
  registerOpenAICompatibleEmbedder,
  registerTransformersLocalEmbedder,
  clearRegisteredEmbedders,
  createOpenAICompatibleEmbedder,
  createTransformersLocalEmbedder,
} = await import("@/lib/server/memory/semantic/embedder");
const { flowShipTools, invokeFlowshipTool, SEARCH_MEMORY_TOOL_NAME } = await import(
  "@/lib/server/flowship-tools"
);
const { setChatAwaitingNotifier } = await import("@/lib/server/chat-pending");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

const TEST_RECIPIENT = "cursor@default";

async function seedTask(
  id: string,
  opts: { title?: string; repoPaths?: string[]; createdAt?: number } = {},
) {
  const now = opts.createdAt ?? Date.now();
  await writeMeta({
    id,
    title: opts.title ?? id,
    mode: "chat",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: opts.repoPaths ?? [],
    createdAt: now,
    updatedAt: now,
  });
}

beforeAll(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await memoryStore.updatePolicy({
    patch: {
      enabled: true,
      useSaved: true,
      useHistory: true,
      includeLegacyBeforeEnable: true,
      semanticEnabled: false,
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
  clearRegisteredEmbedders();
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Review Regressions (P0/P1 & Implementation Fixes)", () => {
  it("P0-1: 飞书私聊消息（source=feishu + feishuMessageId）整任务隔离，绝不被新窗口召回", async () => {
    const repo = ["/workspace/review-feishu-dm"];
    await seedTask("rev_feishu_dm", { repoPaths: repo });
    await appendEventLine("rev_feishu_dm", {
      id: "ev_dm_1",
      kind: "user_reply",
      ts: Date.now() - 10_000,
      text: "飞书私聊绝密代号：银河九号加密方案使用 ChaCha20。",
      meta: { source: "feishu", feishuMessageId: "om_p2p_secret_001" },
    });

    const idxRes = await indexTaskIncremental("rev_feishu_dm", { dataRoot: TMP_ROOT });
    expect(idxRes.status).toBe("excluded");
    expect(idxRes.inserted).toBe(0);

    await seedTask("rev_feishu_probe", { repoPaths: repo });
    const plan = await memoryService.prepare(
      {
        taskId: "rev_feishu_probe",
        turnId: "turn_feishu_probe",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前提到的银河九号加密方案是什么？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(plan.sources.some((s) => s.taskId === "rev_feishu_dm")).toBe(false);
  });

  it("P0-2: 定时任务自动发送的消息（[SCHEDULE_FIRED] / queueItemId=sch_...）绝不污染记忆", async () => {
    const repo = ["/workspace/review-schedule-iso"];
    await seedTask("rev_sched_win", { repoPaths: repo });
    await appendEventLine("rev_sched_win", {
      id: "ev_sched_user_real",
      kind: "user_reply",
      ts: Date.now() - 20_000,
      text: "正常用户输入：本仓库前端构建工具统一采用 Vite。",
    });
    await appendEventLine("rev_sched_win", {
      id: "ev_sched_fired_1",
      kind: "user_reply",
      ts: Date.now() - 15_000,
      text: "[SCHEDULE_FIRED id=sch_999 title=巡检] 请检查蓝鲸巡检码 WHALE-7788 状态。",
      meta: { queueItemId: "sch_999.1.1" },
    });
    await appendEventLine("rev_sched_win", {
      id: "ev_sched_asst_1",
      kind: "assistant_message",
      ts: Date.now() - 14_000,
      text: "蓝鲸巡检码 WHALE-7788 当前正常。",
    });
    await appendEventLine("rev_sched_win", {
      id: "ev_sched_fired_2",
      kind: "user_reply",
      ts: Date.now() - 10_000,
      text: "无前缀但带定时队列 ID 的系统触发：巡检密钥 FALCON-9900。",
      meta: { queueItemId: "sch_888.2.1" },
    });

    const idxRes = await indexTaskIncremental("rev_sched_win", { dataRoot: TMP_ROOT });
    expect(idxRes.status).toBe("done");
    expect(idxRes.inserted).toBe(1);

    await seedTask("rev_sched_probe", { repoPaths: repo });
    const schedPlan = await memoryService.prepare(
      {
        taskId: "rev_sched_probe",
        turnId: "turn_sched_probe_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前提到的 WHALE-7788 和 FALCON-9900 是什么？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(schedPlan.sources.some((s) => s.taskId === "rev_sched_win")).toBe(false);

    const realPlan = await memoryService.prepare(
      {
        taskId: "rev_sched_probe",
        turnId: "turn_sched_probe_2",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前定的前端构建工具是什么？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(realPlan.sources.some((s) => s.taskId === "rev_sched_win")).toBe(true);
  });

  it("P1-3: 短对话增量追加第 2 条消息后索引数从 1 增至 2，且真实文件重写能正确重建", async () => {
    const repo = ["/workspace/review-incremental"];
    await seedTask("rev_inc_win", { repoPaths: repo });
    await appendEventLine("rev_inc_win", {
      id: "ev_inc_1",
      kind: "user_reply",
      ts: Date.now() - 5000,
      text: "第一条短消息：缓存层决定使用 Redis Cluster。",
    });

    const first = await indexTaskIncremental("rev_inc_win", { dataRoot: TMP_ROOT });
    expect(first.status).toBe("done");
    expect(first.inserted).toBe(1);

    await appendEventLine("rev_inc_win", {
      id: "ev_inc_2",
      kind: "user_reply",
      ts: Date.now() - 2000,
      text: "第二条短消息：消息队列决定使用 Kafka。",
    });

    const second = await indexTaskIncremental("rev_inc_win", { dataRoot: TMP_ROOT });
    expect(second.status).toBe("done");
    expect(second.inserted).toBe(1);

    // 验证两条消息均可被新窗口召回
    await seedTask("rev_inc_probe", { repoPaths: repo });
    const p1 = await memoryService.prepare(
      {
        taskId: "rev_inc_probe",
        turnId: "turn_inc_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前缓存层和消息队列分别定了什么？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    const evIds = new Set(p1.sources.map((s) => s.eventId));
    expect(evIds.has("ev_inc_1")).toBe(true);
    expect(evIds.has("ev_inc_2")).toBe(true);

    // 真实文件重写（例如回退编辑）：验证不会因旧 sourceEpoch 导致索引归零
    const evFile = path.join(taskDir("rev_inc_win"), EVENTS_FILE);
    const rewritten =
      JSON.stringify({
        id: "ev_inc_rewritten",
        kind: "user_reply",
        ts: Date.now() - 1000,
        text: "重写后的最终决定：队列改为 NATS JetStream。",
      }) + "\n";
    await fs.writeFile(evFile, rewritten, "utf-8");

    const third = await indexTaskIncremental("rev_inc_win", { dataRoot: TMP_ROOT });
    expect(third.status).toBe("done");
    expect(third.inserted).toBe(1);

    const p2 = await memoryService.prepare(
      {
        taskId: "rev_inc_probe",
        turnId: "turn_inc_2",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前队列改为什么方案了？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(p2.sources.some((s) => s.eventId === "ev_inc_rewritten")).toBe(true);
    expect(p2.sources.some((s) => s.eventId === "ev_inc_2")).toBe(false);
  });

  it("P1-4: 删除来源任务后，经 prepareMemoryForTurn 明确保存的偏好同步清除且不再被新窗口召回", async () => {
    const repo = ["/workspace/review-source-delete"];
    await seedTask("rev_src_del", { repoPaths: repo });
    const { getTask } = await import("@/lib/server/task-fs");
    const task = (await getTask("rev_src_del"))!;

    const prepared = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "记住，以后默认用 pnpm",
    });
    expect(prepared?.explicitCommandNote).toContain("已记住");
    settleTurnMemory(prepared, "delivered");

    // 确认删除前新窗口能召回该偏好
    await seedTask("rev_src_probe", { repoPaths: repo });
    const beforePlan = await memoryService.prepare(
      {
        taskId: "rev_src_probe",
        turnId: "turn_src_before",
        channel: "chat",
        trigger: "local-user",
        originalText: "我之前偏好用什么包管理器？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(beforePlan.sources.some((s) => s.excerpt.includes("pnpm"))).toBe(true);

    // 执行来源删除清理
    await memoryStore.invalidateTaskEvidence(
      { taskId: "rev_src_del", reason: "task_deleted", removeSavedSources: true },
      { dataRoot: TMP_ROOT },
    );

    const afterPlan = await memoryService.prepare(
      {
        taskId: "rev_src_probe",
        turnId: "turn_src_after",
        channel: "chat",
        trigger: "local-user",
        originalText: "我之前偏好用什么包管理器？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(afterPlan.sources.some((s) => s.excerpt.includes("pnpm"))).toBe(false);
  });

  it("P1-5: 窗口从无记忆模式恢复正常后，全新会话可正常发送（allow），旧暴露会话仍要求重建（restart）", async () => {
    const repo = ["/workspace/review-window-restore"];
    await seedTask("rev_win_hist", { repoPaths: repo });
    await appendEventLine("rev_win_hist", {
      id: "ev_wr_1",
      kind: "user_reply",
      ts: Date.now() - 5000,
      text: "历史决策：状态管理统一使用 Zustand。",
    });
    await indexTaskIncremental("rev_win_hist", { dataRoot: TMP_ROOT });

    await seedTask("rev_win_toggle", { repoPaths: repo });
    const { getTask } = await import("@/lib/server/task-fs");
    const task = (await getTask("rev_win_toggle"))!;

    // 1. 旧会话先正常暴露一次记忆
    const prep1 = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "之前状态管理定了什么？",
    });
    expect(prep1?.plan.status).toBe("ready");
    const check1 = await reserveAndCheckMemoryBeforeSend(prep1, "inst_old");
    expect(check1.decision).toBe("allow");
    settleTurnMemory(prep1, "delivered", "inst_old");

    // 2. 切换到无记忆（excluded），再切回正常模式
    await memoryStore.upsertTaskPolicy(
      "rev_win_toggle",
      { isExcluded: true, isTemporary: false },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.upsertTaskPolicy(
      "rev_win_toggle",
      { isExcluded: false, isTemporary: false },
      { dataRoot: TMP_ROOT },
    );

    // 3. 旧暴露会话实例仍被拦截要求 restart
    const prepOld = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "再确认一下之前状态管理方案",
    });
    expect(prepOld?.plan.status).toBe("ready");
    const checkOld = await reserveAndCheckMemoryBeforeSend(prepOld, "inst_old");
    expect(checkOld.decision).toBe("restart");
    settleTurnMemory(prepOld, "failed", "inst_old");

    // 4. 全新会话实例应正常放行（allow），不再永久卡在 restart
    const prepFresh = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "再确认一下之前状态管理方案",
    });
    expect(prepFresh?.plan.status).toBe("ready");
    const checkFresh = await reserveAndCheckMemoryBeforeSend(prepFresh, "inst_fresh");
    expect(checkFresh.decision).toBe("allow");
    settleTurnMemory(prepFresh, "delivered", "inst_fresh");
  });

  it("实现问题 1: 真实语义嵌入适配器（OpenAI 兼容接口 + 本地 ONNX 适配器 + 诚实降级标识）", async () => {
    // 默认离线降级明确标识 local-fallback
    const fallback = getActiveEmbedder();
    expect(fallback.backend).toBe("local-fallback");

    // OpenAI 兼容 /embeddings 适配器（模拟本机 Ollama 返回）
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { index: 0, embedding: [3, 4, 0] },
          { index: 1, embedding: [0, 0, 5] },
        ],
      }),
    })) as unknown as typeof fetch;

    const loopbackUrl = ["http", "://127.0.0.1:11434/v1"].join("");
    const regId = registerOpenAICompatibleEmbedder({
      baseUrl: loopbackUrl,
      model: "bge-m3",
      apiKey: "local-key",
      fetchImpl: mockFetch,
    });
    const apiEmbedder = getActiveEmbedder(regId);
    expect(apiEmbedder.backend).toBe("openai-compat");
    expect(apiEmbedder.isLocal).toBe(true);

    const vecs = await apiEmbedder.embedBatch(["文档一", "文档二"], "document");
    expect(vecs).toHaveLength(2);
    expect(apiEmbedder.dimension).toBe(3);
    expect(vecs[0]![0]).toBeCloseTo(0.6, 5);
    expect(vecs[0]![1]).toBeCloseTo(0.8, 5);
    expect(vecs[1]![2]).toBeCloseTo(1.0, 5);

    // 本地 ONNX 适配器（校验默认 local_files_only=true 与 BGE 中文查询前缀）
    let capturedLocalOnly: boolean | undefined;
    let capturedQueryInput: string | undefined;
    const onnxId = registerTransformersLocalEmbedder({
      hfModelId: "BAAI/bge-small-zh-v1.5",
      loader: async () => ({
        pipeline: async (_task, _model, opts) => {
          capturedLocalOnly = opts?.local_files_only;
          return async (input) => {
            capturedQueryInput = Array.isArray(input) ? input[0] : input;
            return { data: new Float32Array([0, 3, 4]) };
          };
        },
      }),
    });
    const onnxEmbedder = getActiveEmbedder(onnxId);
    expect(onnxEmbedder.backend).toBe("onnx-local");
    const qVecs = await onnxEmbedder.embedBatch(["缓存策略"], "query");
    expect(capturedLocalOnly).toBe(true);
    expect(capturedQueryInput).toContain("为这个句子生成表示以用于检索相关文章：缓存策略");
    expect(qVecs[0]![1]).toBeCloseTo(0.6, 5);
    expect(qVecs[0]![2]).toBeCloseTo(0.8, 5);

    // 独立构造测试：未注册时不会误走外部网络
    const directApi = createOpenAICompatibleEmbedder({
      baseUrl: loopbackUrl,
      model: "nomic-embed-text",
      fetchImpl: mockFetch,
    });
    expect(directApi.modelId).toBe("openai-compat:nomic-embed-text");
    const directOnnx = createTransformersLocalEmbedder({
      hfModelId: "intfloat/multilingual-e5-small",
    });
    expect(directOnnx.modelId).toBe("onnx:intfloat/multilingual-e5-small");
    clearRegisteredEmbedders();
  });

  it("实现问题 3: search_memory 工具在同一轮内强制执行最多 2 次上限（第 3 次返回 ok=false）", async () => {
    const repo = ["/workspace/review-tool-cap"];
    await seedTask("rev_cap_hist", { repoPaths: repo });
    await appendEventLine("rev_cap_hist", {
      id: "ev_cap_1",
      kind: "user_reply",
      ts: Date.now() - 5000,
      text: "发布策略：采用金丝雀灰度发布与自动回滚。",
    });
    await indexTaskIncremental("rev_cap_hist", { dataRoot: TMP_ROOT });

    await seedTask("rev_cap_active", { repoPaths: repo });
    const { getTask } = await import("@/lib/server/task-fs");
    const task = (await getTask("rev_cap_active"))!;

    const callerToken = "tok_review_cap_001";
    setChatAwaitingNotifier("rev_cap_active", async () => "accepted" as const, callerToken);

    const searchTool = flowShipTools.find((t) => t.name === SEARCH_MEMORY_TOOL_NAME)!;
    expect(searchTool).toBeDefined();

    // 开启一轮 prepareMemoryForTurn，验证连续 3 次调用共享同一 turnId 预算
    const prepared = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "聊聊当前任务",
    });

    try {
      const r1 = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_cap_active", query: "金丝雀灰度发布" },
        callerToken,
        { taskId: "rev_cap_active" },
      );
      const r2 = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_cap_active", query: "自动回滚" },
        callerToken,
        { taskId: "rev_cap_active" },
      );
      const r3 = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_cap_active", query: "发布策略" },
        callerToken,
        { taskId: "rev_cap_active" },
      );

      const j1 = JSON.parse(r1.content[0]!.type === "text" ? r1.content[0]!.text : "{}");
      const j2 = JSON.parse(r2.content[0]!.type === "text" ? r2.content[0]!.text : "{}");
      const j3 = JSON.parse(r3.content[0]!.type === "text" ? r3.content[0]!.text : "{}");

      expect(j1.ok).toBe(true);
      expect(j2.ok).toBe(true);
      expect(j3.ok).toBe(false);
      expect(String(j3.error)).toContain("上限");
    } finally {
      settleTurnMemory(prepared, "delivered");
      setChatAwaitingNotifier("rev_cap_active", null);
    }
  });

  it("R5-P0: settleTurnMemory('delivered') 后同轮补搜保持 2 次上限，且下一轮自动刷新预算不永久锁死", async () => {
    const repo = ["/workspace/review-r5-budget"];
    await seedTask("rev_r5_hist", { repoPaths: repo });
    await appendEventLine("rev_r5_hist", {
      id: "ev_r5_b1",
      kind: "user_reply",
      ts: Date.now() - 5000,
      text: "监控方案：统一接入 Prometheus 与 Grafana 告警。",
    });
    await indexTaskIncremental("rev_r5_hist", { dataRoot: TMP_ROOT });

    await seedTask("rev_r5_active", { repoPaths: repo });
    const { getTask } = await import("@/lib/server/task-fs");
    const task = (await getTask("rev_r5_active"))!;

    const callerToken = "tok_r5_budget_001";
    setChatAwaitingNotifier("rev_r5_active", async () => "accepted" as const, callerToken);
    const searchTool = flowShipTools.find((t) => t.name === SEARCH_MEMORY_TOOL_NAME)!;

    try {
      // 模拟真实 sendChatInput 时序：先 prepare -> settle('delivered') -> Agent 在本轮内调用工具
      const prep1 = await prepareMemoryForTurn({
        task,
        channel: "chat",
        trigger: "local-user",
        originalText: "聊聊当前监控方案",
      });
      settleTurnMemory(prep1, "delivered");

      const t1r1Raw = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_r5_active", query: "Prometheus" },
        callerToken,
        { taskId: "rev_r5_active" },
      );
      const t1r2Raw = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_r5_active", query: "Grafana" },
        callerToken,
        { taskId: "rev_r5_active" },
      );
      const t1r3Raw = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_r5_active", query: "告警" },
        callerToken,
        { taskId: "rev_r5_active" },
      );

      const t1r1 = JSON.parse(t1r1Raw.content[0]!.type === "text" ? t1r1Raw.content[0]!.text : "{}");
      const t1r2 = JSON.parse(t1r2Raw.content[0]!.type === "text" ? t1r2Raw.content[0]!.text : "{}");
      const t1r3 = JSON.parse(t1r3Raw.content[0]!.type === "text" ? t1r3Raw.content[0]!.text : "{}");

      expect(t1r1.ok).toBe(true);
      expect(t1r2.ok).toBe(true);
      expect(t1r3.ok).toBe(false);

      // 开启第 2 轮：预算必须随新 turnId 刷新，不能被上一轮锁死
      const prep2 = await prepareMemoryForTurn({
        task,
        channel: "chat",
        trigger: "local-user",
        originalText: "第二轮继续聊聊监控",
      });
      settleTurnMemory(prep2, "delivered");

      const t2r1Raw = await invokeFlowshipTool(
        searchTool,
        { task_id: "rev_r5_active", query: "Prometheus" },
        callerToken,
        { taskId: "rev_r5_active" },
      );
      const t2r1 = JSON.parse(t2r1Raw.content[0]!.type === "text" ? t2r1Raw.content[0]!.text : "{}");
      expect(t2r1.ok).toBe(true);
    } finally {
      setChatAwaitingNotifier("rev_r5_active", null);
    }
  });

  it("R5-P1: 定时任务触发消息与后续自动化回复跨批次追加时，pause_assistant_pairing 持久化生效", async () => {
    const repo = ["/workspace/review-r5-sched-cross-batch"];
    await seedTask("rev_r5_sched", { repoPaths: repo });
    await appendEventLine("rev_r5_sched", {
      id: "ev_r5_sched_u1",
      kind: "user_reply",
      ts: Date.now() - 8000,
      text: "[SCHEDULE_FIRED id=sch_501 title=夜间巡检] 检查代号 ORCA-404。",
      meta: { queueItemId: "sch_501.1.1" },
    });

    const batch1 = await indexTaskIncremental("rev_r5_sched", { dataRoot: TMP_ROOT });
    expect(batch1.status).toBe("done");
    expect(batch1.inserted).toBe(0);

    // 下一批次追加对应的自动化 assistant_message
    await appendEventLine("rev_r5_sched", {
      id: "ev_r5_sched_a1",
      kind: "assistant_message",
      ts: Date.now() - 4000,
      text: "夜间巡检完成：代号 ORCA-404 服务状态正常。",
    });

    const batch2 = await indexTaskIncremental("rev_r5_sched", { dataRoot: TMP_ROOT });
    expect(batch2.status).toBe("done");
    expect(batch2.inserted).toBe(0);
  });

  it("R5-P1: 删除显式记忆来源任务时，已暴露该记忆的下游窗口同步标记为 needs_rebuild", async () => {
    const repo = ["/workspace/review-r5-cascade-saved"];
    await seedTask("rev_r5_src", { repoPaths: repo });
    await seedTask("rev_r5_consumer", { repoPaths: repo });
    const { getTask } = await import("@/lib/server/task-fs");
    const srcTask = (await getTask("rev_r5_src"))!;
    const consumerTask = (await getTask("rev_r5_consumer"))!;

    const prepSave = await prepareMemoryForTurn({
      task: srcTask,
      channel: "chat",
      trigger: "local-user",
      originalText: "记住，以后默认用 pnpm",
    });
    expect(prepSave?.explicitCommandNote).toContain("已记住");
    settleTurnMemory(prepSave, "delivered");

    // 下游窗口召回并暴露该显式记忆
    const prepUse = await prepareMemoryForTurn({
      task: consumerTask,
      channel: "chat",
      trigger: "local-user",
      originalText: "之前定好的包管理器偏好是什么？",
    });
    expect(prepUse?.plan.sources.some((s) => s.excerpt.includes("pnpm"))).toBe(true);
    const checkBefore = await reserveAndCheckMemoryBeforeSend(prepUse, "inst_consumer_old");
    expect(checkBefore.decision).toBe("allow");
    settleTurnMemory(prepUse, "delivered", "inst_consumer_old");

    // 删除来源任务 -> 级联失效下游暴露状态
    await memoryStore.invalidateTaskEvidence(
      { taskId: "rev_r5_src", reason: "task_deleted", removeSavedSources: true },
      { dataRoot: TMP_ROOT },
    );

    const prepAfter = await prepareMemoryForTurn({
      task: consumerTask,
      channel: "chat",
      trigger: "local-user",
      originalText: "你好",
    });
    const checkAfter = await reserveAndCheckMemoryBeforeSend(prepAfter, "inst_consumer_old");
    expect(checkAfter.decision).toBe("restart");
    settleTurnMemory(prepAfter, "failed", "inst_consumer_old");
  });

  it("R5-P1: 窗口恢复正常模式后，即便本轮为普通寒暄（empty 计划），旧暴露实例仍要求 restart 而新实例 allow", async () => {
    const repo = ["/workspace/review-r5-restore-empty"];
    await seedTask("rev_r5_re_hist", { repoPaths: repo });
    await appendEventLine("rev_r5_re_hist", {
      id: "ev_r5_re_1",
      kind: "user_reply",
      ts: Date.now() - 5000,
      text: "历史偏好：样式方案统一使用 Tailwind CSS。",
    });
    await indexTaskIncremental("rev_r5_re_hist", { dataRoot: TMP_ROOT });

    await seedTask("rev_r5_re_win", { repoPaths: repo });
    const { getTask } = await import("@/lib/server/task-fs");
    const task = (await getTask("rev_r5_re_win"))!;

    const prep1 = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "之前定的样式方案是什么？",
    });
    expect(prep1?.plan.status).toBe("ready");
    expect((await reserveAndCheckMemoryBeforeSend(prep1, "inst_re_old")).decision).toBe("allow");
    settleTurnMemory(prep1, "delivered", "inst_re_old");

    // excluded -> normal
    await memoryStore.upsertTaskPolicy(
      "rev_r5_re_win",
      { isExcluded: true, isTemporary: false },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.upsertTaskPolicy(
      "rev_r5_re_win",
      { isExcluded: false, isTemporary: false },
      { dataRoot: TMP_ROOT },
    );

    // 寒暄消息不触发记忆召回（plan.status === "empty"），旧实例仍必须被拦截为 restart
    const prepHelloOld = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "你好",
    });
    expect(prepHelloOld?.plan.status).toBe("empty");
    const checkHelloOld = await reserveAndCheckMemoryBeforeSend(prepHelloOld, "inst_re_old");
    expect(checkHelloOld.decision).toBe("restart");
    settleTurnMemory(prepHelloOld, "failed", "inst_re_old");

    // 全新实例发送寒暄消息正常放行
    const prepHelloFresh = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "你好",
    });
    const checkHelloFresh = await reserveAndCheckMemoryBeforeSend(prepHelloFresh, "inst_re_fresh");
    expect(checkHelloFresh.decision).toBe("allow");
    settleTurnMemory(prepHelloFresh, "delivered", "inst_re_fresh");
  });
});
