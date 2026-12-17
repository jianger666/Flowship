/**
 * 「答完保持连接」的等待通道（lib/server/loop-wait.ts）：token 生命周期 + 给模型跑的 curl。
 *
 * 重点钉「同任务复用同一个 token」：prompt 每轮都带这段，每次换 token 会让模型手里正在跑的
 * 那条 curl 立刻失效 → 它跑「同一条命令」拿到 `[LOOP_END]`、这一轮就被断掉了（正是用户报的症状）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  LOOP_WAIT_CAP_MS,
  LOOP_WAIT_IDLE_MAX_MS,
  __resetLoopWaitForTest,
  buildLoopWaitUrl,
  endLoopWaitActive,
  ensureLoopWaitCurl,
  getLoopWaitToken,
  isLoopWaitActive,
  loopWaitIdleMs,
  markLoopWaitActivity,
  openLoopWait,
} from "@/lib/server/loop-wait";
import { WAIT_KEEPALIVE_MAX_MS } from "@/lib/server/session-wait";

const TASK = "t_loop_wait_1";

describe("loop-wait 通道", () => {
  beforeEach(() => __resetLoopWaitForTest());

  it("ensureLoopWaitCurl：同一任务反复取 → 同一条命令（token 不变）", () => {
    const first = ensureLoopWaitCurl(TASK);
    const second = ensureLoopWaitCurl(TASK);
    expect(second).toBe(first);
    expect(first).toContain(`/api/tasks/${TASK}/loop-wait?token=`);
    expect(getLoopWaitToken(TASK)).toBeTruthy();
  });

  it("不同任务各开各的通道", () => {
    const a = ensureLoopWaitCurl("t_a");
    const b = ensureLoopWaitCurl("t_b");
    expect(a).not.toBe(b);
    expect(getLoopWaitToken("t_a")).not.toBe(getLoopWaitToken("t_b"));
  });

  it("openLoopWait 会顶掉旧 token（旧 curl 只能拿到“已失效”），ensure 则永远复用同一条", () => {
    const first = openLoopWait(TASK);
    expect(getLoopWaitToken(TASK)).toBe(first.token);
    const second = openLoopWait(TASK);
    expect(second.token).not.toBe(first.token);
    expect(getLoopWaitToken(TASK)).toBe(second.token);
    // 顶掉之后 ensure 取到的是新那条（不会又开第三条）
    expect(ensureLoopWaitCurl(TASK)).toContain(second.token);
  });

  it("URL 与命令形状：本机回环 + 不缓冲（模型读的是正文首行标记）", () => {
    expect(buildLoopWaitUrl(TASK, "tok")).toBe(
      `http://127.0.0.1:${process.env.PORT?.trim() || "8876"}/api/tasks/${TASK}/loop-wait?token=tok`,
    );
    const curl = ensureLoopWaitCurl(TASK);
    expect(curl).toMatch(/^curl/);
    expect(curl).toContain("--no-buffer");
  });

  it("单次上限小于「保活空闲上限」：到点靠 [LOOP_TIMEOUT] 续，而不是一路挂到没有心跳", () => {
    expect(LOOP_WAIT_CAP_MS).toBe(10 * 60 * 1000);
  });

  it("保活进行中标记：ensureLoopWaitCurl 置 true（拼了保活 prompt 的轮次）、endLoopWaitActive 置 false；超过空闲上限视为不再进行中", () => {
    expect(isLoopWaitActive(TASK)).toBe(false);
    openLoopWait(TASK);
    expect(isLoopWaitActive(TASK)).toBe(false);
    ensureLoopWaitCurl(TASK);
    expect(isLoopWaitActive(TASK)).toBe(true);
    endLoopWaitActive(TASK);
    expect(isLoopWaitActive(TASK)).toBe(false);

    vi.useFakeTimers();
    ensureLoopWaitCurl(TASK);
    vi.setSystemTime(new Date(Date.now() + LOOP_WAIT_IDLE_MAX_MS + 1_000));
    expect(isLoopWaitActive(TASK)).toBe(false);
    vi.useRealTimers();
  });
});

describe("整段保活的空闲计时（v1.10.7 评审 P1）", () => {
  it("空闲上限与旧载体同一个数（30 分钟），别在两处各写一个", () => {
    expect(LOOP_WAIT_IDLE_MAX_MS).toBe(WAIT_KEEPALIVE_MAX_MS);
    expect(LOOP_WAIT_IDLE_MAX_MS).toBe(30 * 60 * 1000);
    // 单次上限必须小于空闲上限，否则一次就挂过头
    expect(LOOP_WAIT_CAP_MS).toBeLessThan(LOOP_WAIT_IDLE_MAX_MS);
  });

  it("markLoopWaitActivity 把空闲计时清零；ensure 也算一次活动（新一轮拼 prompt = 用户回来了）", () => {
    vi.useFakeTimers();
    ensureLoopWaitCurl(TASK);
    vi.setSystemTime(new Date(Date.now() + 20 * 60_000));
    expect(loopWaitIdleMs(TASK)).toBe(20 * 60_000);
    markLoopWaitActivity(TASK);
    expect(loopWaitIdleMs(TASK)).toBe(0);
    vi.setSystemTime(new Date(Date.now() + 5 * 60_000));
    expect(loopWaitIdleMs(TASK)).toBe(5 * 60_000);
    ensureLoopWaitCurl(TASK);
    expect(loopWaitIdleMs(TASK)).toBe(0);
    // 没通道 = null（路由按「不知道」处理，不据此收尾）
    expect(loopWaitIdleMs("t_none")).toBeNull();
    vi.useRealTimers();
  });
});
