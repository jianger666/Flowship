/**
 * Flowship 全局记忆复审。复制到 tests/memory/flowship-memory-review-r3.test.ts 后运行
 * pnpm exec vitest run tests/memory/flowship-memory-review-r3.test.ts
 * 使用独立临时目录。模拟 SDK 会话编号和第三方 Embedding，未连接真实飞书或模型。
 * 测试预期是修复后的行为。允许用等效的拒绝发送或干净重建替换 restart。
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
const savedRoot = process.env.FLOWSHIP_DATA_DIR;
const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-review-r3-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;
const { DATA_DIR, writeMeta, appendEventLine } = await import("@/lib/server/task-fs-core");
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { indexTaskIncremental: indexTaskEvents } = await import("@/lib/server/memory/observe");
if (!DATA_DIR.startsWith(TMP_ROOT)) {
    throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}
const TEST_RECIPIENT = "cursor@default";
async function seedChatWindow(opts: {
    id: string;
    title: string;
    repoPaths?: string[];
    memoryPrivate?: boolean;
    memoryExcluded?: boolean;
    memoryTemporary?: boolean;
    feishuGroupChatId?: string;
    messages: Array<{
        id: string;
        role: "user" | "assistant";
        text: string;
        ts: number;
    }>;
}): Promise<void> {
    await writeMeta({
        id: opts.id,
        title: opts.title,
        mode: "chat",
        repoStatus: "developing",
        runStatus: "idle",
        currentActionId: null,
        actions: [],
        mrs: [],
        repoPaths: opts.repoPaths ?? [],
        memoryPrivate: opts.memoryPrivate,
        memoryExcluded: opts.memoryExcluded,
        memoryTemporary: opts.memoryTemporary,
        feishuGroupChatId: opts.feishuGroupChatId,
        createdAt: opts.messages[0]?.ts ?? Date.now() - 60000,
        updatedAt: opts.messages[opts.messages.length - 1]?.ts ?? Date.now(),
    });
    for (const m of opts.messages) {
        await appendEventLine(opts.id, {
            id: m.id,
            kind: m.role === "user" ? "user_reply" : "assistant_message",
            ts: m.ts,
            text: m.text,
        });
    }
}
async function enableMemory(extra: Record<string, unknown> = {}): Promise<void> {
    await memoryStore.updatePolicy({
        patch: {
            enabled: true,
            useSaved: true,
            useHistory: true,
            includeLegacyBeforeEnable: true,
            semanticEnabled: true,
            allowedRecipients: [
                {
                    recipientKey: TEST_RECIPIENT,
                    providerId: "cursor",
                    label: "Cursor",
                    allowedAt: Date.now(),
                },
            ],
            ...extra,
        },
    });
}
beforeAll(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
});
beforeEach(async () => {
    await closeMemoryStore(TMP_ROOT);
    await fs.rm(path.join(TMP_ROOT, "memory"), { recursive: true, force: true });
    await fs.rm(DATA_DIR, { recursive: true, force: true });
    await fs.mkdir(DATA_DIR, { recursive: true });
    await enableMemory();
});
afterAll(async () => {
    await closeMemoryStore(TMP_ROOT);
    await fs.rm(TMP_ROOT, { recursive: true, force: true });
    if (savedRoot === undefined)
        delete process.env.FLOWSHIP_DATA_DIR;
    else
        process.env.FLOWSHIP_DATA_DIR = savedRoot;
});
const { prepareMemoryForTurn, reserveAndCheckMemoryBeforeSend } = await import("@/lib/server/memory/turn-bridge");
const makeWindow = (id: string) => seedChatWindow({ id, title: id, messages: [] });
const sample = "灯塔海盐模块我们最后决定采用分片续传，文件块固定为 24MB。";
const query = "上次灯塔海盐模块分片续传是怎么决定的？";
async function readWindow(id: string) {
    const { getTask } = await import("@/lib/server/task-fs");
    const task = await getTask(id);
    if (!task)
        throw new Error("Missing fixture " + id);
    return task;
}
const prep = async (id: string, originalText: string) => prepareMemoryForTurn({ task: await readWindow(id), providerId: "cursor", trigger: "local-user", channel: "chat", originalText });
const seed = async () => { await seedChatWindow({ id: "history", title: "history", messages: [{ id: 'ev_sample', role: "user", ts: Date.now() - 5000, text: sample }] }); await indexTaskEvents("history", { dataRoot: TMP_ROOT }); };
const { settleTurnMemory, isActiveMemoryTurnAllowedForTool, resolveMemoryTriggerFromOptions } = await import("@/lib/server/memory/turn-bridge");
const sendPrivate = async (id: string, key = "11", agent = "agent_11") => {
    await makeWindow(id);
    await seed();
    const pre = await prep(id, query);
    expect(pre?.plan.status).toBe("ready");
    const gate = await reserveAndCheckMemoryBeforeSend(pre, key, agent, { taskId: id });
    expect(gate.memorySection).toContain("24MB");
    settleTurnMemory(pre, "delivered", key);
    const exp = await memoryStore.getExposure({ taskId: id, instanceKey: key });
    expect(exp?.state).toBe("delivered");
};

it("resume same agent after memory disabled", async () => {
    const id = "resume";
    await sendPrivate(id);
    await memoryStore.updatePolicy({ patch: { enabled: false } });
    const exp = await memoryStore.getExposure({ taskId: id, instanceKey: "11" });
    expect(exp?.state).toBe("needs_rebuild");
    const p = await prep(id, "你好");
    expect(p).toBeNull();
    const direct = await reserveAndCheckMemoryBeforeSend(p, "11", "agent_11", { taskId: id });
    const resumed = await reserveAndCheckMemoryBeforeSend(p, "12", "agent_11", { taskId: id });
    const fresh = await reserveAndCheckMemoryBeforeSend(p, "13", "agent_13", { taskId: id });
    expect(direct.decision).toBe("restart");
    expect(fresh.decision).toBe("allow");
    expect(resumed.decision).toBe("restart");
});
for (const src of ["feishu", "scheduled"]) {
    it("switch from local to " + src + " requires a clean agent", async () => {
        const id = "external_" + src;
        await sendPrivate(id);
        const trigger = resolveMemoryTriggerFromOptions({ userReplyMetaExtra: { source: src } });
        const pre = await prepareMemoryForTurn({ task: await readWindow(id), providerId: "cursor", channel: "chat", trigger, originalText: "继续处理" });
        expect(pre).toBeNull();
        const gate = await reserveAndCheckMemoryBeforeSend(pre, "11", "agent_11", { taskId: id });
        expect(gate.decision).toBe("restart");
    });
}

it("an external run remains external past 15min", async () => {
    const id = "time";
    await makeWindow(id);
    await prepareMemoryForTurn({ task: await readWindow(id), providerId: "cursor", channel: "chat", trigger: "scheduled", originalText: "更新报告" });
    const before = isActiveMemoryTurnAllowedForTool(id);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60 * 1000);
    const after = isActiveMemoryTurnAllowedForTool(id);
    clock.mockRestore();
    expect(before.allowed).toBe(false);
    expect(after.allowed).toBe(false);
});

it("tool-only memory must require restart when source deleted", async () => {
    const id = "toolonly";
    await makeWindow(id);
    await seed();
    const pre = await prep(id, "你好");
    expect(pre?.plan.status).toBe("empty");
    const gate = await reserveAndCheckMemoryBeforeSend(pre, "11", "agent_11", { taskId: id });
    expect(gate.decision).toBe("allow");
    settleTurnMemory(pre, "delivered", "11");
    const res = await memoryService.searchMemoryForTool({ taskId: id, turnId: pre!.turnId, recipientKey: TEST_RECIPIENT, query });
    expect(res.snippets[0]?.text).toContain("24MB");
    await memoryStore.invalidateTaskEvidence({ taskId: "history", reason: "task_deleted", removeSavedSources: true });
    const following = await prep(id, "你好");
    const after = await reserveAndCheckMemoryBeforeSend(following, "11", "agent_11", { taskId: id });
    expect(after.decision).toBe("restart");
});

it("global pause excludes the paused interval (real policy PATCH + automatic backfill)", async () => {
    const { PATCH } = await import("@/app/api/memory/policy/route");
    const { createTask, appendEvent } = await import("@/lib/server/task-fs");
    const { scheduleBackfill } = await import("@/lib/server/memory/backfill");
    const patch = async (p: Record<string, boolean>) => { const res = await PATCH(new Request("http://localhost/api/memory/policy", { method: "PATCH", body: JSON.stringify(p) })); expect(res.status).toBe(200); };
    await patch({ includeLegacyBeforeEnable: false });
    const a = await createTask({ title: "private source", mode: "chat", repoPaths: [] });
    const b = await createTask({ title: "other window", mode: "chat", repoPaths: [] });
    await patch({ enabled: false });
    await new Promise(r => setTimeout(r, 10));
    await appendEvent(a.id, { kind: "user_reply", text: sample });
    await new Promise(r => setTimeout(r, 10));
    await patch({ enabled: true });
    await scheduleBackfill();
    const after = await prep(b.id, query);
    expect((await memoryStore.getPolicy()).includeLegacyBeforeEnable).toBe(false);
    expect(after?.renderedBlock ?? '').not.toContain('24MB');
});

it("turning off legacy should still index new messages in older windows", async () => {
    const id = "existing";
    await memoryStore.updatePolicy({ patch: { includeLegacyBeforeEnable: false } });
    await makeWindow(id);
    await makeWindow("newWin");
    await appendEventLine(id, { id: "after", kind: "user_reply", text: sample, ts: Date.now() });
    await indexTaskEvents(id, { dataRoot: TMP_ROOT });
    const after = await prep("newWin", query);
    expect(after?.renderedBlock ?? '').toContain("24MB");
});
const { resolveEmbedderFromPolicy } = await import("@/lib/server/memory/semantic/embedder");
const mockEmbedding = (status = 200) => vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
    const payload = JSON.parse(String(init?.body)) as {
        input: string[];
    };
    return new Response(JSON.stringify({ data: payload.input.map((_: string, index: number) => ({ index, embedding: [0.1, 0.2, 0.3, 0.4] })) }), { status });
});
const modelCfg = { semanticProvider: "openai-compat" as const, semanticEnabled: true, semanticBaseUrl: "https://provider-one.example.test/v1" };

it("changing embedding provider should isolate its settings", async () => {
    const mock = mockEmbedding();
    try {
        const { POST } = await import("@/app/api/memory/semantic/probe/route");
        await memoryStore.updatePolicy({ patch: { ...modelCfg, semanticModelId: "model-probe", semanticApiKey: "synthetic-test-marker" } });
        const another = "https://provider-two.example.test/v1";
        const res = await POST(new Request("http://localhost/api/memory/semantic/probe", { method: "POST", body: JSON.stringify({ semanticBaseUrl: another }) }));
        expect(res.status).toBe(200);
        expect(mock).toHaveBeenCalledTimes(1);
        const hasOldAuth = new Headers(mock.mock.calls[0][1]?.headers).get("Authorization") === "Bearer synthetic-test-marker";
        await memoryStore.updatePolicy({ patch: { semanticBaseUrl: another } });
        const policy = await memoryStore.getPolicy();
        expect.soft(hasOldAuth).toBe(false);
        expect(policy.semanticApiKey).not.toBe("synthetic-test-marker");
    }
    finally {
        mock.mockRestore();
    }
});

it("changing key in settings refreshes the active model", async () => {
    const mock = mockEmbedding();
    try {
        const cfg = { ...modelCfg, semanticModelId: "model-rotate", semanticApiKey: "fake-1" };
        await memoryStore.updatePolicy({ patch: cfg });
        const old = resolveEmbedderFromPolicy(await memoryStore.getPolicy());
        await old.embedder.embedBatch(["sample"], "query");
        await memoryStore.updatePolicy({ patch: { semanticApiKey: "fake-2" } });
        const curr = resolveEmbedderFromPolicy(await memoryStore.getPolicy());
        await curr.embedder.embedBatch(["sample"], "query");
        const isNew = new Headers(mock.mock.calls[1][1]?.headers).get("Authorization") === "Bearer fake-2";
        expect(isNew).toBe(true);
    }
    finally {
        mock.mockRestore();
    }
});

it("fallback state must match actual requests", async () => {
    const mock = mockEmbedding(503);
    try {
        const cfg = { ...modelCfg, semanticModelId: "model-down" };
        await memoryStore.updatePolicy({ patch: cfg });
        await seed();
        expect(mock).toHaveBeenCalled();
        const state = resolveEmbedderFromPolicy(await memoryStore.getPolicy());
        const before = mock.mock.calls.length;
        await makeWindow("fresh");
        const p = await prep("fresh", query);
        expect(p?.renderedBlock).toContain("24MB");
        if (state.runtime.activeBackend === "local-fallback") {
            expect.soft(mock.mock.calls.length).toBe(before);
        }
        expect(state.runtime.activeBackend).toBe(state.embedder.backend);
    }
    finally {
        mock.mockRestore();
    }
});
