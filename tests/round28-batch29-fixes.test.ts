/**
 * Round 28 / Batch 29 审核修复回归测试
 *
 * 覆盖：
 * - P2-1: resolveGroupRoute 顺带缓存非目标群时同样挑选同群本地多绑任务并使用 MULTI_BOUND_TTL_MS
 * - P2-2: pumpGroupQuestionQueue 队列抽干状态挂在 globalThis 单例上，并发调用串行并在 wanted 时补跑
 * - P2-3: fetchInboundMessageDetail 在 bot 身份返回空列表/缺正文时降级到 user；deleted=true 时短路返回 null
 * - P2-4: routeGroupInboundMessage 对机器人发件人优先使用 sender_bot_open_id 作为 requester.openId
 * - P3-1: sendFileMessageToChat 对 "." / ".." / 前导 "-" 文件名安全降级，防止目录写入与 CLI 参数注入
 * - P3-2: downloadMessageResource 在同一毫秒内生成互不碰撞的随机输出文件名
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Task, TaskSummary } from "@/lib/types";
import {
  __resetGroupChatCacheForTest,
  __setGroupRouteDepsForTest,
  pumpGroupQuestionQueue,
  resolveGroupRoute,
  routeGroupInboundMessage,
  type GroupRouteCtx,
} from "@/lib/server/feishu-bridge/group-route";
import {
  enqueueGroupQuestion,
  shiftGroupQuestionQueue,
} from "@/lib/server/feishu-bridge/group-shared";
import {
  __resetBotAppInfoCacheForTest,
  __resetLarkBinCacheForTest,
  __setLarkExecForTest,
  downloadMessageResource,
  fetchInboundMessageDetail,
  sendFileMessageToChat,
} from "@/lib/server/feishu-bridge/lark-api";
import type { FeishuInboundMessage } from "@/lib/server/feishu-bridge/types";
import { agentSessions } from "@/lib/server/task-stream";

const QUESTION_PUMP_STATE_KEY = "__flowshipGroupQuestionPumpV1__";

const makeTask = (overrides: Partial<Task> & { id: string }): Task => ({
  title: overrides.id,
  mode: "task",
  repoStatus: "developing",
  runStatus: "idle",
  createdAt: 1_000,
  updatedAt: 1_000,
  repoPaths: [],
  currentActionId: null,
  mrs: [],
  actions: [],
  events: [],
  ...overrides,
});

const toSummary = (task: Task): TaskSummary => ({
  ...task,
  actionCount: task.actions.length,
});

let tmpDataDir = "";
let prevDataDir: string | undefined;

beforeEach(async () => {
  prevDataDir = process.env.FLOWSHIP_DATA_DIR;
  tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r28-b29-"));
  process.env.FLOWSHIP_DATA_DIR = tmpDataDir;
  __resetGroupChatCacheForTest();
  __setGroupRouteDepsForTest(null);
  __setLarkExecForTest(null);
  __resetLarkBinCacheForTest();
  __resetBotAppInfoCacheForTest();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetGroupChatCacheForTest();
  __setGroupRouteDepsForTest(null);
  __setLarkExecForTest(null);
  __resetLarkBinCacheForTest();
  __resetBotAppInfoCacheForTest();
  if (prevDataDir === undefined) {
    delete process.env.FLOWSHIP_DATA_DIR;
  } else {
    process.env.FLOWSHIP_DATA_DIR = prevDataDir;
  }
  if (tmpDataDir) {
    await fs.rm(tmpDataDir, { recursive: true, force: true });
    tmpDataDir = "";
  }
});

describe("P2-1: resolveGroupRoute 顺带缓存非目标多绑群", () => {
  it("扫描群 A 顺路缓存群 B 时，挑选正在运行的本地同绑同伴、保留 coBound 并采用 60s MULTI_BOUND_TTL_MS", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T10:00:00.000Z"));

    const taskB1 = makeTask({
      id: "task-b1-idle",
      title: "群B-新空闲任务",
      runStatus: "idle",
      updatedAt: 3_000,
      feishuGroupChatId: "oc_group_b",
    });
    const taskB2 = makeTask({
      id: "task-b2-running",
      title: "群B-旧运行中任务",
      runStatus: "running",
      updatedAt: 2_000,
      feishuGroupChatId: "oc_group_b",
    });
    const taskA1 = makeTask({
      id: "task-a1",
      title: "群A任务",
      runStatus: "idle",
      updatedAt: 1_000,
      feishuGroupChatId: "oc_group_a",
    });

    let listCalls = 0;
    const tasksById = new Map<string, Task>([
      [taskB1.id, taskB1],
      [taskB2.id, taskB2],
      [taskA1.id, taskA1],
    ]);

    __setGroupRouteDepsForTest({
      listTasks: async () => {
        listCalls += 1;
        return [taskB1, taskB2, taskA1].map(toSummary);
      },
      getTask: async (id) => tasksById.get(id) ?? null,
      getBoundGroupChatId: async (task) =>
        (task as Task).feishuGroupChatId ?? null,
    });

    // 1) 群 A 触发全量扫描，顺带扫过群 B 的 B1 / B2
    const routeA = await resolveGroupRoute("oc_group_a");
    expect(routeA).toEqual({ taskId: taskA1.id, coBound: [] });
    expect(listCalls).toBe(1);

    // 2) 随后查询群 B：直接命中缓存，且返回运行中的 B2 与完整 coBound（长度 2）
    const routeB = await resolveGroupRoute("oc_group_b");
    expect(listCalls).toBe(1);
    expect(routeB?.taskId).toBe(taskB2.id);
    expect(routeB?.coBound.map((c) => c.id)).toEqual([taskB1.id, taskB2.id]);

    // 3) 推进 61 秒（超过 MULTI_BOUND_TTL_MS=60s，但远小于 POSITIVE_TTL_MS=10min）
    //    若错误使用了 10 分钟 TTL 则不会触发重扫；正确实现应已过期并重新 listTasks
    vi.advanceTimersByTime(61_000);
    // 把 B2 改成 idle，验证重扫后切换到较新的 B1
    taskB2.runStatus = "idle";
    const routeBAfterTtl = await resolveGroupRoute("oc_group_b");
    expect(listCalls).toBe(2);
    expect(routeBAfterTtl?.taskId).toBe(taskB1.id);
    expect(routeBAfterTtl?.coBound.map((c) => c.id)).toEqual([
      taskB1.id,
      taskB2.id,
    ]);
  });
});

describe("P2-2: pumpGroupQuestionQueue 挂在 globalThis 单例并串行补圈", () => {
  it("共享 globalThis 状态、并发重入不并行执行并在 wanted 时补跑一轮", async () => {
    const taskId = "task-pump-singleton";
    const task = makeTask({
      id: taskId,
      runStatus: "idle",
      feishuGroupChatId: "oc_pump",
    });

    let activeInjects = 0;
    let maxConcurrentInjects = 0;
    const seenMessageIds: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    __setGroupRouteDepsForTest({
      getTask: async () => task,
      getPendingAsk: () => null,
      sendTextToChat: async () => ({ chat_id: "oc_pump", message_id: "om_ack" }),
      rememberGroupReply: () => ({
        token: "tok-pump",
        runTag: "tag-pump",
        previous: null,
      }),
      handleTaskQuestionInject: async (_tid, _body, opts) => {
        activeInjects += 1;
        maxConcurrentInjects = Math.max(maxConcurrentInjects, activeInjects);
        const msgId = String(opts?.userReplyMetaExtra?.feishuMessageId ?? "");
        seenMessageIds.push(msgId);
        if (msgId === "om_q1") {
          await firstGate;
        }
        activeInjects -= 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const enqueueOne = (messageId: string) =>
      enqueueGroupQuestion(
        taskId,
        {
          messageId,
          chatId: "oc_pump",
          text: `问题 ${messageId}`,
          parsed: { text: `问题 ${messageId}`, images: [], attachments: [] },
          requester: { openId: "ou_user_1", name: "测试同学" },
          boot: { apiKey: "k", model: { id: "m" } },
        },
        Date.now(),
      );

    enqueueOne("om_q1");

    const p1 = pumpGroupQuestionQueue(taskId);
    await vi.waitFor(() => expect(seenMessageIds).toEqual(["om_q1"]));

    // 验证运行态已挂在 globalThis 单例上
    const g = globalThis as unknown as Record<
      string,
      { running: Set<string>; wanted: Set<string> } | undefined
    >;
    const pumpState = g[QUESTION_PUMP_STATE_KEY];
    expect(pumpState).toBeDefined();
    expect(pumpState?.running.has(taskId)).toBe(true);

    // 运行期间再入队一条并并发调用 pump：应只记 wanted，不并发启动第二轮 inject
    enqueueOne("om_q2");
    await pumpGroupQuestionQueue(taskId);
    expect(pumpState?.wanted.has(taskId)).toBe(true);
    expect(maxConcurrentInjects).toBe(1);

    releaseFirst();
    await p1;

    expect(seenMessageIds).toEqual(["om_q1", "om_q2"]);
    expect(maxConcurrentInjects).toBe(1);
    expect(pumpState?.running.has(taskId)).toBe(false);
    expect(pumpState?.wanted.has(taskId)).toBe(false);
    // 清理残余队列
    expect(shiftGroupQuestionQueue(taskId).head).toBeNull();
  });
});

describe("P2-3: fetchInboundMessageDetail bot 空返回降级 user / deleted 短路", () => {
  it("bot 身份返回空 messages 数组时降级用 user 身份重试并返回消息详情", async () => {
    const asCalls: string[] = [];
    __setLarkExecForTest(async (_bin, args) => {
      const asIdx = args.indexOf("--as");
      const asRole = asIdx >= 0 ? args[asIdx + 1]! : "";
      asCalls.push(asRole);
      if (asRole === "bot") {
        return {
          stdout: JSON.stringify({ ok: true, data: { messages: [] } }),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          data: {
            messages: [
              {
                message_id: "om_target_1",
                chat_id: "oc_g1",
                msg_type: "text",
                content: "来自 user 身份的正文",
                sender: { id: "ou_sender_1", sender_type: "user" },
              },
            ],
          },
        }),
        stderr: "",
      };
    });

    const detail = await fetchInboundMessageDetail("om_target_1", 5_000);
    expect(asCalls).toEqual(["bot", "user"]);
    expect(detail?.text).toBe("来自 user 身份的正文");
  });

  it("bot 身份返回 deleted=true 时立即短路返回 null，不再调用 user 身份", async () => {
    const asCalls: string[] = [];
    __setLarkExecForTest(async (_bin, args) => {
      const asIdx = args.indexOf("--as");
      const asRole = asIdx >= 0 ? args[asIdx + 1]! : "";
      asCalls.push(asRole);
      return {
        stdout: JSON.stringify({
          ok: true,
          data: {
            messages: [
              {
                message_id: "om_deleted_1",
                chat_id: "oc_g1",
                msg_type: "text",
                deleted: true,
                content: "",
              },
            ],
          },
        }),
        stderr: "",
      };
    });

    const detail = await fetchInboundMessageDetail("om_deleted_1", 5_000);
    expect(detail).toBeNull();
    expect(asCalls).toEqual(["bot"]);
  });
});

describe("P2-4: routeGroupInboundMessage 机器人发件人优先用 sender_bot_open_id", () => {
  it("机器人消息带 sender_bot_open_id 时，groupSenderOpenId / groupNonOwner.openId / queueIfBusy.senderKey 均使用 ou_bot", async () => {
    const taskId = "task-bot-open-id";
    const task = makeTask({
      id: taskId,
      runStatus: "idle",
      feishuGroupChatId: "oc_bot_group",
    });

    let capturedMetaOpenId: unknown;
    let capturedNonOwnerOpenId: unknown;
    let capturedSenderKey: unknown;

    // 放入一个活会话句柄以走 sameSessionNonOwner，从而同时覆盖 groupSenderOpenId / groupNonOwner / queueIfBusy.senderKey
    const fakeSession = {} as NonNullable<ReturnType<typeof agentSessions.get>>;
    agentSessions.set(taskId, fakeSession);

    try {
      __setGroupRouteDepsForTest({
        getBotAppInfo: async () => ({
          appId: "cli_self_app",
          ownerOpenId: "ou_owner_self",
        }),
        getBotOpenId: async () => "ou_self_bot",
        getBotDisplayName: async () => "本机助手",
        listTasks: async () => [toSummary(task)],
        getTask: async (id) => (id === taskId ? task : null),
        getBoundGroupChatId: async () => "oc_bot_group",
        getPendingAsk: () => null,
        fetchGroupRoster: async () => ({
          chatId: "oc_bot_group",
          members: [],
          fetchedAt: Date.now(),
          source: "api",
        }),
        sendTextToChat: async () => ({
          chat_id: "oc_bot_group",
          message_id: "om_reply",
        }),
        handleTaskQuestionInject: async (_tid, _body, opts) => {
          capturedMetaOpenId = opts?.userReplyMetaExtra?.groupSenderOpenId;
          capturedNonOwnerOpenId = opts?.groupNonOwner?.openId;
          capturedSenderKey = opts?.queueIfBusy?.senderKey;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      const msg: FeishuInboundMessage = {
        type: "message",
        create_time: String(Date.now()),
        message_id: "om_from_other_bot",
        chat_id: "oc_bot_group",
        chat_type: "group",
        message_type: "text",
        content: "@本机助手 帮我看下这个接口",
        sender_id: "cli_other_bot_app",
        sender_type: "app",
        sender_bot_open_id: "ou_other_bot_open",
        sender_app_id: "cli_other_bot_app",
        sender_name: "后端机器人",
        mentions: [{ openId: "ou_self_bot", name: "本机助手" }],
      };

      const ctx: GroupRouteCtx = {
        parseContent: async (m) => ({
          text: m.content,
          images: [],
          attachments: [],
        }),
        loadBootContext: async () => ({
          apiKey: "test-key",
          model: { id: "test-model" },
        }),
      };

      const res = await routeGroupInboundMessage(msg, ctx);
      expect(res.kind).toBe("sent");
      expect(capturedMetaOpenId).toBe("ou_other_bot_open");
      expect(capturedNonOwnerOpenId).toBe("ou_other_bot_open");
      expect(capturedSenderKey).toBe("ou_other_bot_open");
    } finally {
      agentSessions.delete(taskId);
    }
  });
});

describe("P3-1: sendFileMessageToChat 文件名边界与前导短横线清洗", () => {
  it("对 '.', '..', '-a.md', '-.', '---' 清洗为合法非选项文件名并传给 --file", async () => {
    const passedFiles: string[] = [];
    __setLarkExecForTest(async (_bin, args, opts) => {
      const fileIdx = args.indexOf("--file");
      const fname = fileIdx >= 0 ? args[fileIdx + 1]! : "";
      passedFiles.push(fname);
      // 验证临时目录中实际写出的文件存在且不是目录
      const stat = await fs.stat(path.join(opts.cwd!, fname));
      expect(stat.isFile()).toBe(true);
      return {
        stdout: JSON.stringify({
          ok: true,
          data: { chat_id: "oc_file", message_id: "om_file" },
        }),
        stderr: "",
      };
    });

    await sendFileMessageToChat("oc_file", ".", "content");
    await sendFileMessageToChat("oc_file", "..", "content");
    await sendFileMessageToChat("oc_file", "-a.md", "content");
    await sendFileMessageToChat("oc_file", "-.", "content");
    await sendFileMessageToChat("oc_file", "-..", "content");
    await sendFileMessageToChat("oc_file", "---", "content");

    expect(passedFiles).toEqual([
      "shared.md",
      "shared.md",
      "a.md",
      "shared.md",
      "shared.md",
      "shared.md",
    ]);
  });
});

describe("P3-2: downloadMessageResource 同毫秒不撞文件名", () => {
  it("Date.now() 固定在同一毫秒时两次调用生成不同的 --output 文件名", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_765_950_000_000);
    const outputs: string[] = [];

    __setLarkExecForTest(async (_bin, args, opts) => {
      const outIdx = args.indexOf("--output");
      const outName = outIdx >= 0 ? args[outIdx + 1]! : "";
      outputs.push(outName);
      await fs.writeFile(path.join(opts.cwd!, outName), "fake-bytes", "utf-8");
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    const p1 = await downloadMessageResource("om_1", "file_key_same", "file");
    const p2 = await downloadMessageResource("om_1", "file_key_same", "file");

    expect(outputs).toHaveLength(2);
    expect(outputs[0]).not.toBe(outputs[1]);
    expect(p1).not.toBe(p2);
  });
});
