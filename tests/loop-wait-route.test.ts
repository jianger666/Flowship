/**
 * GET /api/tasks/[id]/loop-wait —— 「答完保持连接」的 shell 前台 curl 领消息通道。
 *
 * 钉两件评审抓到的真 bug：
 *   P1 `[LOOP_TIMEOUT]` 必须真出现：`untilMessage` 模式会忽略 `plannedMs`，单次上限只能走
 *      `keepAliveCapMs`；漏传就变成 30 分钟才收尾，而 shell 侧 11 分钟就把 curl 杀了 → 保活断掉。
 *   P2 客户端断开（`cancel()` / `req.signal`）必须把挂着的等待一起取消，否则它变成孤儿 waiter，
 *      把下一条用户消息摘走、`write` 又因 closed 丢弃 → 消息静默消失。
 *
 * 真调 handler + 真的 session-wait 注册表（只 mock 掉磁盘读 task 与设置快照）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/tasks/[id]/loop-wait/route";
import { LOOP_WAIT_CAP_MS, __resetLoopWaitForTest, openLoopWait } from "@/lib/server/loop-wait";
import { activeWaitCount, hasMessageWaiter, interruptWaits } from "@/lib/server/session-wait";

const TASK = "t_loop_wait_route";

const { keepAliveSetting } = vi.hoisted(() => ({
  keepAliveSetting: vi.fn<() => boolean | null>(() => null),
}));

vi.mock("@/lib/server/task-fs", () => ({
  getTask: async (id: string) => (id === TASK ? { id } : null),
}));
vi.mock("@/lib/server/keep-alive", () => ({
  keepAliveSettingNow: () => keepAliveSetting(),
  keepAliveEnabledNow: () => keepAliveSetting() === true,
}));

const ctx = { params: Promise.resolve({ id: TASK }) };

/** 打开通道、返回带 token 的请求（与 model 跑的那条 curl 同一个 URL） */
const openRequest = (opts: { signal?: AbortSignal } = {}) => {
  const { token } = openLoopWait(TASK);
  const url = new URL(`http://127.0.0.1/api/tasks/${TASK}/loop-wait`);
  url.searchParams.set("token", token);
  return new Request(url, { signal: opts.signal });
};

/** 把流读干净（定时器推进完之后一次读完：header / 心跳 / 结尾标记都在队列里） */
const drain = async (body: ReadableStream<Uint8Array> | null): Promise<string> => {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  return out;
};

beforeEach(() => {
  vi.useFakeTimers();
  __resetLoopWaitForTest();
  keepAliveSetting.mockReturnValue(null);
});

describe("单次上限（评审 P1：plannedMs 在 untilMessage 模式下被忽略）", () => {
  it("挂满 10 分钟 → [LOOP_TIMEOUT] 让模型重跑（不是拖到 30 分钟才有回应）", async () => {
    const res = await GET(openRequest(), ctx);
    expect(res.status).toBe(200);

    await vi.advanceTimersByTimeAsync(LOOP_WAIT_CAP_MS + 1000);
    const out = await drain(res.body);

    expect(out).toContain("# loop-wait connected");
    expect(out).toContain("[LOOP_TIMEOUT]");
    expect(out).toContain("立即再运行同一条等待命令");
    // 等待已从表里摘掉（不会留一个还要再挂 20 分钟的 waiter）
    expect(activeWaitCount(TASK)).toBe(0);
    vi.useRealTimers();
  });

  it("用户消息到达 → [LOOP_MESSAGES] + 正文 + 「回复完立刻再挂」提醒", async () => {
    const res = await GET(openRequest(), ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hasMessageWaiter(TASK)).toBe(true);

    expect(interruptWaits(TASK, "steer", { message: "帮我看看 CI" })).toBe(1);
    const out = await drain(res.body);

    expect(out).toContain("[LOOP_MESSAGES]");
    expect(out).toContain("帮我看看 CI");
    expect(out).toContain("立即再运行同一条等待命令");
    vi.useRealTimers();
  });

  it("开关被关掉 → 到点不再叫它重跑，直接 [LOOP_END]（否则关了也永不休止）", async () => {
    keepAliveSetting.mockReturnValue(false);
    const res = await GET(openRequest(), ctx);
    await vi.advanceTimersByTimeAsync(LOOP_WAIT_CAP_MS + 1000);
    const out = await drain(res.body);
    expect(out).toContain("[LOOP_END]");
    expect(out).not.toContain("[LOOP_TIMEOUT]");
    vi.useRealTimers();
  });

  it("错 token / 已换通道 → [LOOP_END]（HTTP 200，模型据此收尾而不是重试）", async () => {
    openLoopWait(TASK);
    const url = new URL(`http://127.0.0.1/api/tasks/${TASK}/loop-wait`);
    url.searchParams.set("token", "stale-token");
    const res = await GET(new Request(url), ctx);
    expect(res.status).toBe(200);
    expect(await drain(res.body)).toContain("[LOOP_END]");
    expect(activeWaitCount(TASK)).toBe(0);
    vi.useRealTimers();
  });
});

describe("客户端断开（评审 P2：孤儿 waiter 会抢走用户消息）", () => {
  it("流被 cancel（curl 被杀）→ 挂着的等待一起取消，表里不再有人等", async () => {
    const res = await GET(openRequest(), ctx);
    await vi.advanceTimersByTimeAsync(1000);
    expect(hasMessageWaiter(TASK)).toBe(true);

    await res.body!.cancel();
    // cancel 是同步 abort 的：等待立刻摘掉，下一条用户消息不会再被它抢走
    expect(activeWaitCount(TASK)).toBe(0);
    expect(hasMessageWaiter(TASK)).toBe(false);
    vi.useRealTimers();
  });

  it("req.signal 已 abort（框架先断）→ 不登记等待", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await GET(openRequest({ signal: ac.signal }), ctx);
    expect(activeWaitCount(TASK)).toBe(0);
    await drain(res.body);
    vi.useRealTimers();
  });
});
