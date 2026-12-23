import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTask, appendEvent } from "@/lib/server/task-fs";
import { closeMemoryStore, memoryStore } from "@/lib/server/memory/store";
import { memoryService } from "@/lib/server/memory/service";
import { indexTaskIncremental } from "@/lib/server/memory/observe";
import { triggerIndexRebuild } from "@/lib/server/memory/backfill";
import {
  getOrCreateToolMemoryTurnId,
  isActiveMemoryTurnAllowedForTool,
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  resolveMemoryTriggerFromOptions,
  settleTurnMemory,
} from "@/lib/server/memory/turn-bridge";
import {
  clearChatQueue,
  enqueueChatMessage,
  peekQueuedChatHead,
} from "@/lib/server/chat-queue";
import { takeQueuedTextForKeepAlive } from "@/lib/server/chat-runner";
import { POST as postTaskRewind } from "@/app/api/tasks/[id]/rewind/route";
import { PATCH as patchWindowMemory } from "@/app/api/memory/windows/[taskId]/route";
import {
  GET as getPolicyRoute,
  PATCH as patchPolicyRoute,
} from "@/app/api/memory/policy/route";
import { GET as getStatusRoute } from "@/app/api/memory/status/route";
import { POST as probeSemanticRoute } from "@/app/api/memory/semantic/probe/route";
import { clearRegisteredEmbedders } from "@/lib/server/memory/semantic/embedder";

let tmpDir: string;
let origDataDir: string | undefined;

beforeEach(async () => {
  origDataDir = process.env.FLOWSHIP_DATA_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowship-mem-r2-"));
  process.env.FLOWSHIP_DATA_DIR = tmpDir;
  await closeMemoryStore();
  clearRegisteredEmbedders();
  await memoryStore.updatePolicy({
    patch: {
      enabled: true,
      useSaved: true,
      useHistory: true,
      includeLegacyBeforeEnable: true,
      autoExtract: false,
      semanticEnabled: false,
      allowedRecipients: [
        { recipientKey: "cursor@default", providerId: "cursor", allowedAt: Date.now() },
        { recipientKey: "pi@default", providerId: "pi", allowedAt: Date.now() },
      ],
    },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeMemoryStore(tmpDir);
  clearRegisteredEmbedders();
  if (origDataDir === undefined) {
    delete process.env.FLOWSHIP_DATA_DIR;
  } else {
    process.env.FLOWSHIP_DATA_DIR = origDataDir;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Round 2 Review 回归测试（全生产链路）", () => {
  it("1. 无记忆窗口永久隔离：切回 normal 后增量索引与全量重建均不得召回无记忆期间原话", async () => {
    const winA = await createTask({ title: "隐私隔离窗口 A", mode: "chat", repoPaths: [] });
    const winB = await createTask({ title: "全新验证窗口 B", mode: "chat", repoPaths: [] });

    // 通过真实 API 将窗口 A 切为无记忆模式
    const excludeRes = await patchWindowMemory(
      new Request("http://localhost/api/memory/windows/" + winA.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "excluded" }),
      }),
      { params: Promise.resolve({ taskId: winA.id }) },
    );
    expect(excludeRes.status).toBe(200);

    // 写入无记忆期间的秘密内容（分别覆盖带 meta.memoryExcluded 与无 meta 仅靠时间区间保护）
    await appendEvent(winA.id, {
      kind: "user_reply",
      text: "绝密暗号：北极星-7788 仅在无记忆期间说过一次，绝不能被记住",
      meta: { memoryExcluded: true },
    });
    await appendEvent(winA.id, {
      kind: "user_reply",
      text: "无标记但在排除区间内的秘密：黑曜石-9900",
    });

    // 等待 10ms 确保切回 normal 后的事件时间戳严格晚于 excludedRange.to
    await new Promise((r) => setTimeout(r, 10));

    // 切回 normal 模式
    const restoreRes = await patchWindowMemory(
      new Request("http://localhost/api/memory/windows/" + winA.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "normal" }),
      }),
      { params: Promise.resolve({ taskId: winA.id }) },
    );
    expect(restoreRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 5));

    // 切回正常模式后说的新内容应当可以被索引和召回
    await appendEvent(winA.id, {
      kind: "user_reply",
      text: "恢复正常后的公开决策：后端网关统一使用 Fastify 框架",
    });

    // 分别执行增量索引和全量重建
    await indexTaskIncremental(winA.id);
    await triggerIndexRebuild();

    // 从全新窗口 B 检索无记忆期间原话 -> 必须完全不可见
    const secretPrep1 = await prepareMemoryForTurn({
      task: winB,
      channel: "chat",
      trigger: "local-user",
      originalText: "北极星-7788 绝密暗号",
      providerId: "cursor",
    });
    expect(secretPrep1?.renderedBlock ?? "").not.toContain("北极星-7788");

    const secretPrep2 = await prepareMemoryForTurn({
      task: winB,
      channel: "chat",
      trigger: "local-user",
      originalText: "黑曜石-9900 排除区间秘密",
      providerId: "cursor",
    });
    expect(secretPrep2?.renderedBlock ?? "").not.toContain("黑曜石-9900");

    // 恢复 normal 后的公开决策必须正常被新窗口召回
    const publicPrep = await prepareMemoryForTurn({
      task: winB,
      channel: "chat",
      trigger: "local-user",
      originalText: "后端网关统一使用什么框架 Fastify",
      providerId: "cursor",
    });
    expect(publicPrep?.renderedBlock ?? "").toContain("Fastify");
  });

  it("2. SDK 会话记忆残留防护：prepareMemoryForTurn 返回 null 时仍须拦截已标记 needs_rebuild 的旧会话", async () => {
    const task = await createTask({ title: "会话失效验证窗口", mode: "chat", repoPaths: [] });
    const personalScope = await memoryStore.ensureScope({
      kind: "personal",
      locator: "personal",
      displayName: "个人",
    });
    const created = await memoryStore.createSaved({
      scopeId: personalScope.id,
      kind: "preference",
      body: "每次代码评审都先列出风险点",
      origin: "manual",
      state: "active",
    });

    const realInstanceKey = "108";
    const prepared = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "local-user",
      originalText: "请帮我做一次代码评审",
      providerId: "cursor",
    });
    expect(prepared).not.toBeNull();

    const gate1 = await reserveAndCheckMemoryBeforeSend(
      prepared,
      realInstanceKey,
      "agent_108",
      { taskId: task.id },
    );
    expect(gate1.decision).toBe("allow");
    settleTurnMemory(prepared, "delivered", realInstanceKey);
    // 等待异步 recordExposure 落库
    await new Promise((r) => setTimeout(r, 80));

    // 删除该记忆（通过真实 forget preview + commit 链路），触发 session_exposure.needs_rebuild = 1
    expect(created.item?.id).toBeTruthy();
    const preview = await memoryStore.previewForget({ mode: "saved", savedId: created.item!.id });
    await memoryStore.commitForget({ confirmToken: preview.confirmToken });

    // 即使本轮 prepareMemoryForTurn 返回 null（例如本轮无新召回或触发器跳过），
    // 发送前检查依然必须识别旧实例 needs_rebuild 并要求重启重建
    const gate2 = await reserveAndCheckMemoryBeforeSend(
      null,
      realInstanceKey,
      "agent_108",
      { taskId: task.id },
    );
    expect(gate2.decision).toBe("restart");

    // 而全新的干净实例标识（如 "109"）不受旧实例影响，可以正常放行
    const gateNew = await reserveAndCheckMemoryBeforeSend(
      null,
      "109",
      "agent_109",
      { taskId: task.id },
    );
    expect(gateNew.decision).toBe("allow");
  });

  it("3. 飞书/定时/自动化/外来内容全链路隔离：冷启动、排队保活与 search_memory 均不得退回 local-user", async () => {
    const task = await createTask({ title: "来源隔离验证窗口", mode: "chat", repoPaths: [] });
    const personalScope = await memoryStore.ensureScope({
      kind: "personal",
      locator: "personal",
      displayName: "个人",
    });
    await memoryStore.createSaved({
      scopeId: personalScope.id,
      kind: "preference",
      body: "我叫陆江，偏好 TypeScript 严格模式",
      origin: "manual",
      state: "active",
    });

    // 3a. 服务端来源推导覆盖全部非本机来源
    expect(
      resolveMemoryTriggerFromOptions({
        userReplyMetaExtra: { source: "feishu", feishuMessageId: "om_1" },
        text: "你好",
      }),
    ).toBe("bridge");
    expect(
      resolveMemoryTriggerFromOptions({
        userReplyMetaExtra: { source: "feishu_group" },
        text: "你好",
      }),
    ).toBe("bridge");
    expect(
      resolveMemoryTriggerFromOptions({
        scheduledTrigger: true,
        text: "检查构建状态",
      }),
    ).toBe("scheduled");
    expect(
      resolveMemoryTriggerFromOptions({
        triggerSource: "browser_handback",
        text: "用户已完成登录",
      }),
    ).toBe("internal");
    expect(
      resolveMemoryTriggerFromOptions({
        foreignContentTurn: true,
        text: "转发同事的一段话",
      }),
    ).toBe("foreign");

    // 3b. 飞书私聊冷启动：prepareMemoryForTurn 必须返回 null，且 search_memory 门禁必须拦截
    const feishuPrepared = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "bridge",
      originalText: "我叫什么名字？偏好什么语言？",
      providerId: "cursor",
    });
    expect(feishuPrepared).toBeNull();
    const feishuToolGate = isActiveMemoryTurnAllowedForTool(task.id);
    expect(feishuToolGate.allowed).toBe(false);
    expect(feishuToolGate.trigger).toBe("bridge");

    // 3c. 定时任务触发：同样拒绝注入且拦截 search_memory
    const schedPrepared = await prepareMemoryForTurn({
      task,
      channel: "chat",
      trigger: "scheduled",
      originalText: "[定时任务触发] 汇总今天的进度",
      providerId: "cursor",
    });
    expect(schedPrepared).toBeNull();
    expect(isActiveMemoryTurnAllowedForTool(task.id)).toEqual({
      allowed: false,
      trigger: "scheduled",
    });

    // 3d. 队列与保活路径：入队保留 memoryTrigger，且 keepalive 必须 defer 飞书/定时消息到 flush
    enqueueChatMessage(task.id, {
      itemId: "item_feishu_1",
      agentText: "飞书排队消息",
      displayText: "飞书排队消息",
      enqueuedAt: Date.now(),
      memoryTrigger: "bridge",
      extraMeta: { source: "feishu" },
    });
    expect(peekQueuedChatHead(task.id)?.memoryTrigger).toBe("bridge");
    const kaResult = await takeQueuedTextForKeepAlive(task.id);
    expect(kaResult).toEqual({ kind: "defer_to_flush" });

    clearChatQueue(task.id);
  });

  it("4. 对话编辑/回退后精确失效显式长期记忆：截断事件关联记忆被清除，未截断部分保留", async () => {
    const winA = await createTask({ title: "回退测试窗口 A", mode: "chat", repoPaths: [] });
    const winB = await createTask({ title: "回退验证窗口 B", mode: "chat", repoPaths: [] });

    // 第一条正常用户消息（回退后保留）
    const evKeep = await appendEvent(winA.id, {
      kind: "user_reply",
      text: "记住，前端包管理器统一使用 pnpm",
    });
    expect(evKeep).not.toBeNull();
    const prepKeep = await prepareMemoryForTurn({
      task: winA,
      channel: "chat",
      trigger: "local-user",
      originalText: "记住，前端包管理器统一使用 pnpm",
      providerId: "cursor",
      eventId: evKeep!.id,
    });
    expect(prepKeep).not.toBeNull();

    // 第二条将被撤回/回退的用户消息
    const evRewind = await appendEvent(winA.id, {
      kind: "user_reply",
      text: "记住，方案先给结论再给步骤",
    });
    expect(evRewind).not.toBeNull();
    const prepRewind = await prepareMemoryForTurn({
      task: winA,
      channel: "chat",
      trigger: "local-user",
      originalText: "记住，方案先给结论再给步骤",
      providerId: "cursor",
      eventId: evRewind!.id,
    });
    expect(prepRewind).not.toBeNull();

    // 回退前确认两条均已写入并可被新窗口召回
    const beforeRewind = await prepareMemoryForTurn({
      task: winB,
      channel: "chat",
      trigger: "local-user",
      originalText: "方案结构与包管理器偏好",
      providerId: "cursor",
    });
    expect(beforeRewind?.renderedBlock ?? "").toContain("方案先给结论再给步骤");
    expect(beforeRewind?.renderedBlock ?? "").toContain("pnpm");

    // 走真实生产 HTTP 回退路由 POST /api/tasks/[id]/rewind 撤回第二条消息
    const rewindRes = await postTaskRewind(
      new Request("http://localhost/api/tasks/" + winA.id + "/rewind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: evRewind!.id, mode: "edit" }),
      }),
      { params: Promise.resolve({ id: winA.id }) },
    );
    expect(rewindRes.status).toBe(200);

    // 回退后从全新窗口 B 检索：被撤回的「方案先给结论再给步骤」必须彻底消失，未撤回的「pnpm」必须保留
    const afterRewind = await prepareMemoryForTurn({
      task: winB,
      channel: "chat",
      trigger: "local-user",
      originalText: "方案先给结论再给步骤 包管理器 pnpm",
      providerId: "cursor",
    });
    expect(afterRewind?.renderedBlock ?? "").not.toContain("方案先给结论再给步骤");
    expect(afterRewind?.renderedBlock ?? "").toContain("pnpm");
  });

  it("5. search_memory 并发预算原子控制：同一轮 Promise.all 并发 3 次最多放行 2 次且不超字节/不重复", async () => {
    const srcTask = await createTask({ title: "并发检索源窗口", mode: "chat", repoPaths: [] });
    const queryTask = await createTask({ title: "并发检索目标窗口", mode: "chat", repoPaths: [] });

    for (let i = 1; i <= 6; i++) {
      await appendEvent(srcTask.id, {
        kind: "user_reply",
        text: `微服务熔断限流规范第 ${i} 条：所有下游 RPC 超时必须小于 1500ms 并开启退避重试与告警指标记录`,
      });
    }
    await indexTaskIncremental(srcTask.id);

    const turnId = getOrCreateToolMemoryTurnId(queryTask.id, "caller_tok_concurrent");
    const [r1, r2, r3] = await Promise.all([
      memoryService.searchMemoryForTool({
        taskId: queryTask.id,
        turnId,
        recipientKey: "cursor@default",
        query: "微服务熔断限流规范 RPC 超时",
      }),
      memoryService.searchMemoryForTool({
        taskId: queryTask.id,
        turnId,
        recipientKey: "cursor@default",
        query: "微服务熔断限流规范 退避重试",
      }),
      memoryService.searchMemoryForTool({
        taskId: queryTask.id,
        turnId,
        recipientKey: "cursor@default",
        query: "微服务熔断限流规范 告警指标",
      }),
    ]);

    const results = [r1, r2, r3];
    const okResults = results.filter((r) => r.ok);
    const rejectedResults = results.filter((r) => !r.ok);

    // 严格最多允许 2 次成功，第 3 次必须被拦截
    expect(okResults.length).toBe(2);
    expect(rejectedResults.length).toBe(1);
    expect(rejectedResults[0]?.error).toContain("上限");

    // 校验跨并发调用的累计字节不超过 4096 且来源不重复
    const seenKeys = new Set<string>();
    let totalBytes = 0;
    for (const r of okResults) {
      for (const s of r.snippets) {
        expect(seenKeys.has(s.ref)).toBe(false);
        seenKeys.add(s.ref);
        totalBytes += Buffer.byteLength(s.text, "utf8");
      }
    }
    expect(seenKeys.size).toBeGreaterThan(0);
    expect(totalBytes).toBeLessThanOrEqual(4096);
  });

  it("6. 真实语义模型产品化配置：API 配置、密钥脱敏、可用性检测与不可用降级状态完整闭环", async () => {
    // 拦截 fetch 模拟 OpenAI 兼容 /embeddings 响应（避免沙盒监听端口限制）
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/embeddings")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const inputs = Array.isArray(body.input) ? body.input : [""];
        const data = inputs.map((_, index) => ({
          index,
          embedding: Array.from({ length: 16 }, (__, d) => (d === index % 16 ? 1 : 0.05)),
        }));
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const baseUrl = "https://embeddings.example.test/v1";

    // 6a. 远端非回环地址在 remoteBudgetUsd <= 0 时必须被门禁拒绝
    const blockedRemoteRes = await patchPolicyRoute(
      new Request("http://localhost/api/memory/policy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          semanticEnabled: true,
          semanticProvider: "openai-compat",
          semanticModelId: "bge-m3-test",
          semanticBaseUrl: baseUrl,
          semanticApiKey: "sk-secret-do-not-leak",
        }),
      }),
    );
    expect(blockedRemoteRes.status).toBe(400);

    // 6b. 显式设置 remoteBudgetUsd > 0 后，通过策略 API 配置真实远程/兼容 Embedding 模型
    const patchRes = await patchPolicyRoute(
      new Request("http://localhost/api/memory/policy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          semanticEnabled: true,
          semanticProvider: "openai-compat",
          semanticModelId: "bge-m3-test",
          semanticBaseUrl: baseUrl,
          semanticApiKey: "sk-secret-do-not-leak",
          remoteBudgetUsd: 5,
        }),
      }),
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      ok: boolean;
      policy: {
        semanticProvider: string;
        semanticModelId: string;
        semanticApiKey: string;
        semanticApiKeyConfigured: boolean;
      };
    };
    expect(patchJson.ok).toBe(true);
    expect(patchJson.policy.semanticProvider).toBe("openai-compat");
    expect(patchJson.policy.semanticModelId).toBe("bge-m3-test");
    // 密钥不得明文回传前端
    expect(patchJson.policy.semanticApiKey).toBe("");
    expect(patchJson.policy.semanticApiKeyConfigured).toBe(true);

    // 6b. GET policy 同样脱敏
    const getRes = await getPolicyRoute();
    const getJson = (await getRes.json()) as {
      ok: boolean;
      policy: { semanticApiKey: string; semanticApiKeyConfigured: boolean };
    };
    expect(getJson.policy.semanticApiKey).toBe("");
    expect(getJson.policy.semanticApiKeyConfigured).toBe(true);

    // 6c. 可用性探测真实端点 -> 真实语义生效且未降级
    const probeOkRes = await probeSemanticRoute(
      new Request("http://localhost/api/memory/semantic/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(probeOkRes.status).toBe(200);
    const probeOkJson = (await probeOkRes.json()) as {
      ok: boolean;
      probe: {
        ok: boolean;
        runtime: {
          configuredProvider: string;
          activeBackend: string;
          activeModelId: string;
          dimension: number;
          degraded: boolean;
        };
      };
    };
    expect(probeOkJson.ok).toBe(true);
    expect(probeOkJson.probe.ok).toBe(true);
    expect(probeOkJson.probe.runtime.degraded).toBe(false);
    expect(probeOkJson.probe.runtime.activeBackend).toBe("openai-compat");
    expect(probeOkJson.probe.runtime.activeModelId).toContain("bge-m3-test");
    expect(probeOkJson.probe.runtime.dimension).toBe(16);
    expect(fetchSpy).toHaveBeenCalled();

    // 6d. 状态接口正确展示实际生效模型
    const statusRes = await getStatusRoute();
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      semanticRuntime: {
        configuredProvider: string;
        activeBackend: string;
        activeModelId: string;
        degraded: boolean;
      };
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.semanticRuntime.configuredProvider).toBe("openai-compat");
    expect(statusJson.semanticRuntime.activeBackend).toBe("openai-compat");
    expect(statusJson.semanticRuntime.activeModelId).toContain("bge-m3-test");
    expect(statusJson.semanticRuntime.degraded).toBe(false);

    // 6e. 探测不可用的本地 ONNX 模型（不静默下载）-> 必须明确返回降级提示
    const probeFailRes = await probeSemanticRoute(
      new Request("http://localhost/api/memory/semantic/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          semanticEnabled: true,
          semanticProvider: "onnx-local",
          semanticModelId: "non-existent/local-only-model-xyz",
        }),
      }),
    );
    expect(probeFailRes.status).toBe(200);
    const probeFailJson = (await probeFailRes.json()) as {
      ok: boolean;
      probe: {
        ok: boolean;
        message: string;
        runtime: {
          degraded: boolean;
          activeBackend: string;
        };
      };
    };
    expect(probeFailJson.ok).toBe(true);
    expect(probeFailJson.probe.ok).toBe(false);
    expect(probeFailJson.probe.runtime.degraded).toBe(true);
    expect(probeFailJson.probe.runtime.activeBackend).toBe("local-fallback");
    expect(probeFailJson.probe.message.length).toBeGreaterThan(0);
  });
});
