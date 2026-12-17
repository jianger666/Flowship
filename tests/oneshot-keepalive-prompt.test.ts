/**
 * 「答完保持连接」+ 纯答疑（没有 action、没有会话的一次性 agent）：
 * keepAlive 段必须真的进到一次性 agent 的 prompt 里。
 *
 * 回归：task-question-inject 把 keepAliveSection 拼在 liveAgentText 上，但起一次性 agent 时传的是
 * 没拼过的 agentText——只答疑的任务永远接不到保活指令，答完就收尾，后续飞书群 / 输入条消息
 * 也就进不了同一个保活会话。
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskMetaV06 } from "@/lib/server/task-fs-core";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-oneshot-ka-prompt-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const mockCreate = vi.fn();
vi.mock("@cursor/sdk", () => ({
  Agent: {
    create: (...args: unknown[]) => mockCreate(...args),
    resume: vi.fn(),
  },
}));
vi.mock("@/lib/server/keep-alive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/keep-alive")>();
  return { ...actual, keepAliveEnabledNow: () => true };
});
vi.mock("@/lib/server/mcp-oauth", () => ({
  enrichMcpServersWithOAuth: async <T>(servers: T) => servers,
}));
vi.mock("@/lib/server/mcp-probe", () => ({
  filterHealthyMcp: async (servers: Record<string, unknown>) => ({ servers, dropped: [] }),
  invalidateMcpProbeCache: () => {},
}));
vi.mock("@/lib/server/skills-loader", () => ({
  loadSkills: async () => [],
  loadSkillsForTask: async () => [],
  renderSkillsForPrompt: () => "",
}));
vi.mock("@/lib/server/kill-orphans", () => ({ reapTaskOrphans: vi.fn() }));
vi.mock("@/lib/server/meegle-cli", () => ({ resolveUserIdentityForPrompt: async () => "" }));

const { taskDir, writeMeta } = await import("@/lib/server/task-fs-core");
const { handleTaskQuestionInject } = await import("@/lib/server/task-question-inject");
const { clearChatGate, endChatLifecycle } = await import("@/lib/server/chat-gate");
const { cleanupChatTaskState } = await import("@/lib/server/chat-pending");
const {
  clearTaskStarting,
  pendingStopRequests,
  revokeTaskOps,
  runningTasks,
} = await import("@/lib/server/task-stream");
const { __resetLoopWaitForTest, getLoopWaitToken } = await import("@/lib/server/loop-wait");

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR 未隔离到 TMP：${taskDir("probe")}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(20);
  }
  throw new Error(`waitUntil 超时 ${ms}ms`);
};

const makeFakeAgent = (agentId: string) => {
  const send = vi.fn().mockResolvedValue({
    stream: async function* () {},
    wait: vi.fn().mockResolvedValue({ status: "finished" as const }),
    cancel: vi.fn().mockResolvedValue(undefined),
  });
  return { agentId, close: vi.fn(), send };
};

let seq = 0;
const ids: string[] = [];
const alloc = (): string => {
  const id = `t_oneshot_ka_${++seq}_${Date.now()}`;
  ids.push(id);
  return id;
};

const seedNoActionTask = async (id: string): Promise<void> => {
  await writeMeta({
    id,
    title: "纯答疑",
    mode: "task",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as TaskMetaV06);
};

beforeEach(() => {
  mockCreate.mockReset();
  __resetLoopWaitForTest();
});

afterEach(async () => {
  for (const id of ids) {
    cleanupChatTaskState(id);
    clearTaskStarting(id);
    pendingStopRequests.delete(id);
    revokeTaskOps(id);
    clearChatGate(id);
    endChatLifecycle(id);
    runningTasks.delete(id);
  }
  await sleep(20);
  for (const id of ids) {
    await fs.rm(taskDir(id), { recursive: true, force: true }).catch(() => {});
  }
  ids.length = 0;
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true }).catch(() => {});
});

describe("一次性答疑 agent 也拿到「答完保持连接」段", () => {
  it("keepAlive 开着 → 一次性 agent 的 prompt 含保活段与 loop-wait 命令；loop-wait 通道已开", async () => {
    const id = alloc();
    await seedNoActionTask(id);
    const agent = makeFakeAgent("agent_oneshot_ka");
    mockCreate.mockResolvedValue(agent);

    const res = await handleTaskQuestionInject(
      id,
      { text: "帮我看下这个接口怎么调", bootArgs: { apiKey: "k", model: { id: "m" } } },
      {},
    );
    expect(res.status).toBe(200);
    await waitUntil(() => agent.send.mock.calls.length === 1);

    const prompt = agent.send.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("答完保持连接（本次已开启）");
    expect(prompt).toContain("/api/tasks/");
    expect(prompt).toContain("loop-wait?token=");
    expect(getLoopWaitToken(id)).toBeTruthy();
  });
});
