/**
 * task 注入链的「纯附件消息」：喂给 agent 的文本垫占位句，落盘的用户气泡不放占位文案。
 *
 * 背景（第 36 轮评审 P3：`user-turn` 的穷举等价只对照了旧 chat 的内联公式，task 一侧的
 * `composeUserTurnText(...) || attachmentOnlyFallback(...)` 与 `user_reply.text` 没有集成测试）：
 *  - agent 一侧：没有正文、也没有任何前缀 / skill 指引 / 上下文时，agent（resume 指令 / 一次性答疑 / 直送）
 *    不能收到一条空消息 → 垫 `ATTACHMENT_ONLY_AGENT_TEXT`；带了上下文（引用块）时先垫占位句再接上下文，
 *    agent 不会只看到一个孤零零的引用块（task 旧实现就是「\n\n上下文」）；
 *  - 事件一侧：气泡里就是用户原文（空串），缩略图 / chip 本身就是内容（2026-07-20 用户拍板，与 chat 同口径）。
 *    这份文本只进 agent.send，绝不进事件日志。
 *
 * 全走真实注入链（只 mock 读盘 / 真正送达给 agent 的那一下 / user_reply 落盘，拿 spy 看它们收到了什么）。
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-tq-attach-only-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const taskStream = await import("@/lib/server/task-stream");
const { agentSessions, runningTasks } = taskStream;
const taskFs = await import("@/lib/server/task-fs");
const taskRunner = await import("@/lib/server/task-runner");
const { __resetTaskTalkQueueForTest } = await import("@/lib/server/task-talk-queue");
const { handleTaskQuestionInject } = await import("@/lib/server/task-question-inject");
const { ATTACHMENT_ONLY_AGENT_TEXT } = await import("@/lib/server/user-turn");

let seq = 0;
const freshTaskId = (): string => `attach_only_task_${++seq}_${Date.now()}`;

const ATTACHMENT = path.join(TMP_ROOT, "design.pdf");
writeFileSync(ATTACHMENT, "%PDF-1.4 stub");

const metaOf = (id: string) => ({
  id,
  title: "t",
  mode: "task" as const,
  runStatus: "idle" as const,
  repoStatus: "developing" as const,
  repoPaths: [] as string[],
  actions: [],
  currentActionId: null,
  mrs: [],
  events: [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

/** 读盘 mock + 「送达给 agent」成功 + user_reply 落盘成功；返回 spy 看它们各自收到了什么 */
const arrange = () => {
  vi.spyOn(taskFs, "getTaskMeta").mockImplementation((async (id: string) => metaOf(id)) as never);
  vi.spyOn(taskFs, "getTaskWithTailEvents").mockImplementation((async (id: string) =>
    metaOf(id)) as never);
  const deliver = vi
    .spyOn(taskRunner, "deliverTaskQuestion")
    .mockResolvedValue("sent" as Awaited<ReturnType<typeof taskRunner.deliverTaskQuestion>>);
  const persist = vi
    .spyOn(taskStream, "writeUserEventAndPublishStrict")
    .mockResolvedValue({ id: "ev_1" } as never);
  return { deliver, persist };
};

const BOOT = { apiKey: "k", model: { id: "m" } };

const send = (
  taskId: string,
  body: { text: string; attachments?: string[] },
  options: Parameters<typeof handleTaskQuestionInject>[2] = {},
) => handleTaskQuestionInject(taskId, { ...body, bootArgs: BOOT }, options);

const agentTextOf = (deliver: ReturnType<typeof arrange>["deliver"]): string => {
  expect(deliver).toHaveBeenCalledTimes(1);
  return String(deliver.mock.calls[0]![1]);
};

const userReplyOf = (persist: ReturnType<typeof arrange>["persist"]) => {
  expect(persist).toHaveBeenCalledTimes(1);
  return persist.mock.calls[0]![1] as {
    kind: string;
    text: string;
    meta?: { attachments?: Array<{ absPath: string }> };
  };
};

afterEach(() => {
  runningTasks.clear();
  agentSessions.clear();
  __resetTaskTalkQueueForTest();
  vi.restoreAllMocks();
});

describe("task 注入链：纯附件消息（没有正文）", () => {
  it("agent 收到占位句、不是空消息；落盘的用户气泡文本仍是空串（占位句只进 agent.send）", async () => {
    const taskId = freshTaskId();
    const { deliver, persist } = arrange();

    const res = await send(taskId, { text: "", attachments: [ATTACHMENT] });
    expect(res.status).toBe(200);

    expect(agentTextOf(deliver)).toBe(ATTACHMENT_ONLY_AGENT_TEXT);
    const reply = userReplyOf(persist);
    expect(reply.kind).toBe("user_reply");
    // 缩略图 / chip 本身就是内容：气泡不放占位文案（chat 同口径）
    expect(reply.text).toBe("");
    expect(reply.text).not.toContain(ATTACHMENT_ONLY_AGENT_TEXT);
    // 附件走 meta 渲染 chip
    expect(reply.meta?.attachments?.map((a) => a.absPath)).toEqual([ATTACHMENT]);
  });

  it("纯附件 + 只给 agent 看的上下文（引用块）：先垫占位句再接上下文，agent 不会只看到一个孤零零的引用块", async () => {
    const taskId = freshTaskId();
    const { deliver, persist } = arrange();
    const quote = "[引用] 上一条回复里的那段话";

    await send(taskId, { text: "", attachments: [ATTACHMENT] }, { agentContext: quote });

    expect(agentTextOf(deliver)).toBe(`${ATTACHMENT_ONLY_AGENT_TEXT}\n\n${quote}`);
    // 上下文同样不进气泡
    const reply = userReplyOf(persist);
    expect(reply.text).toBe("");
    expect(JSON.stringify(reply)).not.toContain(quote);
  });
});

describe("task 注入链：有正文时不垫占位句（正文就是内容）", () => {
  it("只有正文：agent 收到的就是原文", async () => {
    const taskId = freshTaskId();
    const { deliver, persist } = arrange();

    await send(taskId, { text: "看下这个方案" });

    expect(agentTextOf(deliver)).toBe("看下这个方案");
    expect(userReplyOf(persist).text).toBe("看下这个方案");
  });

  it("正文 + 附件：agent 收到原文（附件走路径清单 / 图片通道，不用占位句顶替正文）", async () => {
    const taskId = freshTaskId();
    const { deliver, persist } = arrange();

    await send(taskId, { text: "按这个文档改", attachments: [ATTACHMENT] });

    const agentText = agentTextOf(deliver);
    expect(agentText).toBe("按这个文档改");
    expect(agentText).not.toContain(ATTACHMENT_ONLY_AGENT_TEXT);
    expect(userReplyOf(persist).text).toBe("按这个文档改");
  });

  it("正文 + 上下文：用空行隔开接在原文后面（不垫占位句）", async () => {
    const taskId = freshTaskId();
    const { deliver } = arrange();

    await send(taskId, { text: "解释一下" }, { agentContext: "[引用] 那段话" });

    expect(agentTextOf(deliver)).toBe("解释一下\n\n[引用] 那段话");
  });
});
