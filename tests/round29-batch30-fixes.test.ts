/**
 * Round 29 / Batch 30 审核修复回归测试
 *
 * 覆盖：
 * - P2-1: inbound.ts 的 upgradeHoldForInstall 挂在 globalThis.__flowshipFeishuBridgeRuntimeV1__，
 *         置位后 syncBridgeRuntime 立即返回，复位后恢复拉起
 * - P2-2: router.ts 的 commandHandlers / cardActionHandler / injectResultListeners 挂在 globalThis.__flowshipFeishuRouterStateV1__
 * - P2-3: router.ts 的 extractMarkdownFiles 按 MAX_ATTACHMENTS=10 上限截断下载并输出 warn
 * - P2-4: group-outbound.ts 的 pumpRetryActive / pumpRetryTimers 迁入 globalThis.__flowshipFeishuGroupOutboundV1__，
 *         且 ensureStreamState 超限淘汰时尽力调用被淘汰流式卡的 finalize([])
 * - P3-1: inbound.ts 的 stopBridgeRuntime 并行停止所有 consumer，且 stopChildGracefully 退出时清理超时定时器
 * - P3-2: router.ts 的 resolveReplyContext 对 msg.message_id 做 encodeURIComponent 编码
 */
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetBridgeRuntimeForTest,
  __setInboundSpawnForTest,
  __setStopGraceForTest,
  stopBridgeRuntime,
  syncBridgeRuntime,
} from "@/lib/server/feishu-bridge/inbound";
import {
  __clearBridgeCommandsForTest,
  __clearInjectResultListenersForTest,
  __emitInjectResultForTest,
  __setRouterDepsForTest,
  addInjectResultListener,
  dispatchCardActionEvent,
  parseInboundContent,
  registerBridgeCommand,
  registerCardActionHandler,
  resolveReplyContext,
} from "@/lib/server/feishu-bridge/router";
import {
  __resetGroupOutboundForTest,
  __setGroupOutboundDepsForTest,
  handleGroupOutboundEvent,
} from "@/lib/server/feishu-bridge/group-outbound";
import {
  enqueueGroupQuestion,
  rememberGroupReply,
  shiftGroupQuestionQueue,
} from "@/lib/server/feishu-bridge/group-shared";
import type { FeishuInboundMessage } from "@/lib/server/feishu-bridge/types";

const RUNTIME_KEY = "__flowshipFeishuBridgeRuntimeV1__";
const ROUTER_STATE_KEY = "__flowshipFeishuRouterStateV1__";
const GROUP_OUTBOUND_REG_KEY = "__flowshipFeishuGroupOutboundV1__";

let tmpDataDir = "";
let prevDataDir: string | undefined;

const makeFakeChild = (): ChildProcess & {
  stdinEndMock: ReturnType<typeof vi.fn>;
  killMock: ReturnType<typeof vi.fn>;
} => {
  const ee = new EventEmitter();
  const stdinEndMock = vi.fn();
  const killMock = vi.fn();
  const child = Object.assign(ee, {
    pid: 99_999,
    killed: false,
    exitCode: null as number | null,
    stdin: { end: stdinEndMock },
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: killMock,
    stdinEndMock,
    killMock,
  });
  return child as unknown as ChildProcess & {
    stdinEndMock: ReturnType<typeof vi.fn>;
    killMock: ReturnType<typeof vi.fn>;
  };
};

beforeEach(async () => {
  prevDataDir = process.env.FLOWSHIP_DATA_DIR;
  tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r29-b30-"));
  process.env.FLOWSHIP_DATA_DIR = tmpDataDir;
  await __resetBridgeRuntimeForTest();
  __setInboundSpawnForTest(null);
  __setStopGraceForTest(null);
  __clearBridgeCommandsForTest();
  registerCardActionHandler(null);
  __clearInjectResultListenersForTest();
  __setRouterDepsForTest(null);
  __resetGroupOutboundForTest();
  __setGroupOutboundDepsForTest(null);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await __resetBridgeRuntimeForTest();
  __setInboundSpawnForTest(null);
  __setStopGraceForTest(null);
  __clearBridgeCommandsForTest();
  registerCardActionHandler(null);
  __clearInjectResultListenersForTest();
  __setRouterDepsForTest(null);
  __resetGroupOutboundForTest();
  __setGroupOutboundDepsForTest(null);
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

describe("P2-1: inbound.ts upgradeHoldForInstall 挂在 globalThis 单例", () => {
  it("通过 globalThis 单例置位 upgradeHoldForInstall 后 syncBridgeRuntime 立即返回，重置后恢复", async () => {
    // 写入启用配置，验证正常情况下 syncBridgeRuntime 会继续执行
    await fs.writeFile(
      path.join(tmpDataDir, "config.json"),
      JSON.stringify({ feishuChatBridge: { enabled: true } }),
      "utf-8",
    );

    const spawnSpy = vi.fn(() => {
      throw new Error("should not spawn while upgradeHoldForInstall is true");
    });
    __setInboundSpawnForTest(spawnSpy);

    const g = globalThis as unknown as Record<
      string,
      { upgradeHoldForInstall?: boolean } | undefined
    >;
    const rt = g[RUNTIME_KEY];
    expect(rt).toBeDefined();
    expect(rt?.upgradeHoldForInstall).toBe(false);

    // 模拟另一 chunk 置位 hold
    rt!.upgradeHoldForInstall = true;
    await syncBridgeRuntime();
    expect(spawnSpy).not.toHaveBeenCalled();

    // __resetBridgeRuntimeForTest 应复位单例上的 upgradeHoldForInstall
    await __resetBridgeRuntimeForTest();
    expect(rt?.upgradeHoldForInstall).toBe(false);
  });
});

describe("P2-2: router.ts 注册表挂在 globalThis 单例", () => {
  it("commandHandlers / cardActionHandler / injectResultListeners 均读写 globalThis.__flowshipFeishuRouterStateV1__", async () => {
    const cmdHandler = vi.fn(async () => "handled" as const);
    const cardHandler = vi.fn(async () => {});
    const listener = vi.fn();

    registerBridgeCommand("/Ping", cmdHandler);
    registerCardActionHandler(cardHandler);
    const unsub = addInjectResultListener(listener);

    const g = globalThis as unknown as Record<
      string,
      | {
          commandHandlers: Map<string, unknown>;
          cardActionHandler: unknown;
          injectResultListeners: Set<unknown>;
        }
      | undefined
    >;
    const state = g[ROUTER_STATE_KEY];
    expect(state).toBeDefined();
    expect(state?.commandHandlers.get("ping")).toBe(cmdHandler);
    expect(state?.cardActionHandler).toBe(cardHandler);
    expect(state?.injectResultListeners.has(listener)).toBe(true);

    await dispatchCardActionEvent({ action: "ok" });
    expect(cardHandler).toHaveBeenCalledWith({ action: "ok" });

    await __emitInjectResultForTest({ kind: "sent", messageId: "om_1" });
    expect(listener).toHaveBeenCalledWith({ kind: "sent", messageId: "om_1" });

    unsub();
    expect(state?.injectResultListeners.has(listener)).toBe(false);

    __clearBridgeCommandsForTest();
    registerCardActionHandler(null);
    __clearInjectResultListenersForTest();
    expect(state?.commandHandlers.size).toBe(0);
    expect(state?.cardActionHandler).toBeNull();
    expect(state?.injectResultListeners.size).toBe(0);
  });
});

describe("P2-3: router.ts extractMarkdownFiles 限制最大下载附件数", () => {
  it("包含 12 个 markdown 文件链接时最多只下载前 10 个（MAX_ATTACHMENTS）并输出告警", async () => {
    const downloadDir = path.join(tmpDataDir, "dl");
    await fs.mkdir(downloadDir, { recursive: true });
    let downloadCalls = 0;

    __setRouterDepsForTest({
      downloadMessageResource: async (_msgId, fileKey) => {
        downloadCalls += 1;
        const p = path.join(downloadDir, `${fileKey}.txt`);
        await fs.writeFile(p, `content-${fileKey}`, "utf-8");
        return p;
      },
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const links = Array.from(
      { length: 12 },
      (_, idx) => `[doc${idx + 1}.txt](file_key_${idx + 1})`,
    ).join(" ");

    const msg: FeishuInboundMessage = {
      type: "message",
      create_time: String(Date.now()),
      message_id: "om_many_files",
      chat_id: "oc_p2p",
      chat_type: "p2p",
      message_type: "text",
      sender_id: "ou_owner",
      content: `请看附件 ${links}`,
    };

    const parsed = await parseInboundContent(msg);
    expect(downloadCalls).toBe(10);
    expect(parsed.attachments).toHaveLength(10);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("markdown 文件链接超过上限"),
    );
  });
});

describe("P2-4: group-outbound.ts 重试状态入 globalThis 且淘汰流式状态时收口卡片", () => {
  it("pumpRetryActive / pumpRetryTimers 位于 globalThis 单例且随 __resetGroupOutboundForTest 清理", async () => {
    vi.useFakeTimers();
    const taskId = "task-outbound-retry-singleton";

    __setGroupOutboundDepsForTest({
      isBridgeEnabled: async () => true,
      pumpGroupQuestionQueue: async () => {
        // 模拟仍忙：不消费队首，触发 armPumpRetries
      },
    });

    enqueueGroupQuestion(
      taskId,
      {
        messageId: "om_q_retry",
        chatId: "oc_retry",
        text: "排队问题",
        parsed: { text: "排队问题", images: [], attachments: [] },
        requester: { openId: "ou_u1", name: "同学甲" },
        boot: { apiKey: "k", model: { id: "m" } },
      },
      Date.now(),
    );

    await handleGroupOutboundEvent(taskId, {
      kind: "done",
      task: {
        id: taskId,
        title: taskId,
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
      },
      ok: true,
    });

    const g = globalThis as unknown as Record<
      string,
      | {
          pumpRetryActive: Set<string>;
          pumpRetryTimers: Map<string, ReturnType<typeof setTimeout>>;
        }
      | undefined
    >;
    const reg = g[GROUP_OUTBOUND_REG_KEY];
    expect(reg).toBeDefined();
    expect(reg?.pumpRetryActive.has(taskId)).toBe(true);
    expect(reg?.pumpRetryTimers.has(taskId)).toBe(true);

    __resetGroupOutboundForTest();
    expect(reg?.pumpRetryActive.size).toBe(0);
    expect(reg?.pumpRetryTimers.size).toBe(0);
    // 清理队列
    shiftGroupQuestionQueue(taskId);
  });

  it("streams 达到上限（64）淘汰最老条目时，对持有在途流式卡的条目调用 finalize([])", async () => {
    const taskId = "task-stream-evict";
    const oldestFinalize = vi.fn(async () => {});

    const g = globalThis as unknown as Record<
      string,
      | {
          streams: Map<
            string,
            {
              enabled: boolean;
              parts: Array<{ kind: "thinking" | "tool"; text: string }>;
              toolIndex: Map<string, number>;
              stream?: { finalize: (parts: unknown[]) => Promise<void> };
            }
          >;
        }
      | undefined
    >;

    // 先触发一次 reset 初始化 globalThis 单例
    __resetGroupOutboundForTest();
    const reg = g[GROUP_OUTBOUND_REG_KEY]!;

    // 填满 64 条（GROUP_STREAM_STATES_MAX），最老的一条挂载带 finalize 的 stream
    reg.streams.set("tok_oldest", {
      enabled: true,
      parts: [],
      toolIndex: new Map(),
      stream: { finalize: oldestFinalize },
    });
    for (let i = 1; i < 64; i += 1) {
      reg.streams.set(`tok_pad_${i}`, {
        enabled: true,
        parts: [],
        toolIndex: new Map(),
      });
    }
    expect(reg.streams.size).toBe(64);

    __setGroupOutboundDepsForTest({
      isBridgeEnabled: async () => true,
      isStreamingEnabled: async () => false,
      getTask: async () => null,
      createGroupCardStream: () => {
        throw new Error("streaming disabled");
      },
    });

    const handle = rememberGroupReply(taskId, {
      chatId: "oc_evict",
      requesterOpenId: "ou_u2",
      requesterName: "同学乙",
      kind: "question",
      channel: "owner",
    });
    expect(handle).not.toBeNull();

    await handleGroupOutboundEvent(taskId, {
      kind: "assistant_delta",
      text: "新回答片段",
    });

    expect(reg.streams.has("tok_oldest")).toBe(false);
    expect(oldestFinalize).toHaveBeenCalledTimes(1);
    expect(oldestFinalize).toHaveBeenCalledWith([]);
  });
});

describe("P3-1: inbound.ts 并行停止 consumer 且清理 stopChildGracefully 定时器", () => {
  it("stopBridgeRuntime 并行调用所有 consumer 的停止流程，且子进程提前退出后无残留活跃定时器", async () => {
    vi.useFakeTimers();
    __setStopGraceForTest(5_000);

    const c1 = makeFakeChild();
    const c2 = makeFakeChild();

    const g = globalThis as unknown as Record<
      string,
      | {
          consumers: Map<
            string,
            {
              spec: { eventKey: string; label: string };
              child: ChildProcess | null;
              state: string;
              restartTimer: ReturnType<typeof setTimeout> | null;
              backoffAttempt: number;
              stopping: boolean;
              stopEpoch: number;
            }
          >;
        }
      | undefined
    >;
    const rt = g[RUNTIME_KEY]!;
    rt.consumers.set("im.message.receive_v1", {
      spec: { eventKey: "im.message.receive_v1", label: "msg" },
      child: c1,
      state: "running",
      restartTimer: null,
      backoffAttempt: 0,
      stopping: false,
      stopEpoch: 0,
    });
    rt.consumers.set("card.action.trigger", {
      spec: { eventKey: "card.action.trigger", label: "card" },
      child: c2,
      state: "running",
      restartTimer: null,
      backoffAttempt: 0,
      stopping: false,
      stopEpoch: 0,
    });

    const stopPromise = stopBridgeRuntime();
    // 让微任务跑起来，两个 consumer 应已并行调用 stdin.end()（未等 c1 退出就开始停 c2）
    await Promise.resolve();
    expect(c1.stdinEndMock).toHaveBeenCalledTimes(1);
    expect(c2.stdinEndMock).toHaveBeenCalledTimes(1);

    // c1 收到 stdin EOF 后直接退出；c2 拖到 SIGTERM 后退出
    (c1 as unknown as { exitCode: number }).exitCode = 0;
    c1.emit("exit", 0);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(c2.killMock).toHaveBeenCalledWith("SIGTERM");
    (c2 as unknown as { exitCode: number }).exitCode = 0;
    c2.emit("exit", 0);

    await stopPromise;
    // 两个退出路径的 setTimeout 都已 clearTimeout，无残留活跃定时器
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("P3-2: router.ts resolveReplyContext 对 message_id 做 URL 编码", () => {
  it("反查消息详情接口路径对含斜杠、问号和井号的 message_id 正确 encodeURIComponent", async () => {
    const calledPaths: string[] = [];
    __setRouterDepsForTest({
      larkApi: async (_method, apiPath) => {
        calledPaths.push(apiPath);
        return {
          ok: true,
          data: {
            items: [{ root_id: "om_root", parent_id: "om_parent" }],
          },
        };
      },
    });

    const rawId = "om_123/../../evil?a=1#frag";
    const msg: FeishuInboundMessage = {
      type: "message",
      create_time: String(Date.now()),
      message_id: rawId,
      chat_id: "oc_p2p",
      chat_type: "p2p",
      message_type: "text",
      sender_id: "ou_owner",
      content: "回复内容",
    };

    const res = await resolveReplyContext(msg);
    expect(calledPaths).toEqual([
      `/open-apis/im/v1/messages/${encodeURIComponent(rawId)}`,
    ]);
    expect(res.ids).toEqual(["om_root", "om_parent"]);
    expect(res.parentId).toBe("om_parent");
  });
});
