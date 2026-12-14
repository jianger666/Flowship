/**
 * `wait` 工具的展示层（纯函数）：入参解析 / 一行摘要 / Cursor MCP 外壳改写 / 状态行 / 工具块摘要。
 * 消息形状取自 2026-10-16 真实 Cursor SDK 运行（E2E s2/s4/s5：name=mcp、providerIdentifier=custom-user-tools、
 * toolName=wait、args 里再套一层真入参）。
 */
import { describe, expect, it } from "vitest";

import {
  CURSOR_CUSTOM_TOOLS_SERVER,
  isCursorWaitCall,
  toSubagentDisplayCall,
  toWaitDisplayCall,
} from "@/lib/cursor-subagent-display";
import {
  WAIT_STATUS_LABEL,
  deriveActiveStatus,
} from "@/lib/chat-turns";
import { toolBlockSummary, type ToolBlock } from "@/lib/tool-display";
import {
  LOOP_WAIT_DETAIL,
  LOOP_WAIT_STATUS_LABEL,
  LOOP_WAIT_TOOL_NAME,
  WAIT_TOOL_NAME,
  isKeepAliveWaitPending,
  isLoopWaitCommand,
  isSkippableWaitBlock,
  loopWaitCommandOf,
  parseWaitToolArgs,
  waitToolSummary,
} from "@/lib/wait-display";
import { FLOWSHIP_SDK_CUSTOM_TOOLS_SERVER, flowShipTools } from "@/lib/server/flowship-tools";
import type { TaskEvent } from "@/lib/types";

const running = {
  type: "tool_call",
  call_id: "tool_w1",
  name: "mcp",
  status: "running",
  args: {
    providerIdentifier: "custom-user-tools",
    toolName: "wait",
    args: { seconds: 14, reason: "等待后台 sleep 12 命令完成" },
  },
};

const envelope = (text: string, isError = false) => ({
  status: "success",
  value: { content: [{ text: { text } }], isError },
});

describe("常量守护", () => {
  it("工具名 = flowShipTools 里注册的那个（改了一边另一边要跟着改，否则 UI 认不出）", () => {
    expect(flowShipTools.map((t) => t.name)).toContain(WAIT_TOOL_NAME);
  });

  it("合成 MCP server 名与 SDK 注册名一致", () => {
    expect(CURSOR_CUSTOM_TOOLS_SERVER).toBe(FLOWSHIP_SDK_CUSTOM_TOOLS_SERVER);
  });
});

describe("parseWaitToolArgs", () => {
  it("正常入参", () => {
    expect(parseWaitToolArgs('{"seconds":60,"reason":" 等 CI "}')).toEqual({
      seconds: 60,
      reason: "等 CI",
    });
  });

  it("缺字段 / 字段类型不对 = 当没有，不抛", () => {
    expect(parseWaitToolArgs('{"seconds":"60","reason":5}')).toEqual({});
    expect(parseWaitToolArgs('{"seconds":-3}')).toEqual({});
    expect(parseWaitToolArgs('{"seconds":0}')).toEqual({});
    expect(parseWaitToolArgs('{"reason":"   "}')).toEqual({});
  });

  it("不是对象 / 坏 JSON / 空 = null", () => {
    expect(parseWaitToolArgs(undefined)).toBeNull();
    expect(parseWaitToolArgs("")).toBeNull();
    expect(parseWaitToolArgs("not json")).toBeNull();
    expect(parseWaitToolArgs("[1,2]")).toBeNull();
    expect(parseWaitToolArgs("42")).toBeNull();
  });
});

describe("waitToolSummary", () => {
  it("计划时长 + 原因", () => {
    expect(waitToolSummary('{"seconds":60,"reason":"等 CI 跑完"}')).toBe(
      "共 1m0s · 等 CI 跑完",
    );
  });

  it("只有一项也成句", () => {
    expect(waitToolSummary('{"seconds":15}')).toBe("共 15s");
    expect(waitToolSummary('{"reason":"冷却"}')).toBe("冷却");
  });

  it("什么都没有 → 空串（调用方回落通用摘要）", () => {
    expect(waitToolSummary(undefined)).toBe("");
    expect(waitToolSummary("{}")).toBe("");
    expect(waitToolSummary("garbage")).toBe("");
  });
});

describe("isCursorWaitCall / toWaitDisplayCall", () => {
  it("只认 mcp + custom-user-tools + wait", () => {
    expect(isCursorWaitCall(running)).toBe(true);
    expect(isCursorWaitCall({ ...running, name: "wait" })).toBe(false);
    expect(
      isCursorWaitCall({ ...running, args: { ...running.args, toolName: "subagent" } }),
    ).toBe(false);
    expect(
      isCursorWaitCall({ ...running, args: { ...running.args, providerIdentifier: "x" } }),
    ).toBe(false);
    expect(isCursorWaitCall({ name: "mcp", args: "oops" })).toBe(false);
    expect(isCursorWaitCall({})).toBe(false);
  });

  it("running：name → wait，args → 扁平真入参；不动原消息", () => {
    const snapshot = JSON.parse(JSON.stringify(running));
    const out = toWaitDisplayCall(running);
    expect(out.name).toBe("wait");
    expect(out.args).toEqual({ seconds: 14, reason: "等待后台 sleep 12 命令完成" });
    expect(out.call_id).toBe("tool_w1");
    expect(out.status).toBe("running");
    expect(running).toEqual(snapshot);
  });

  it("completed：拆 MCP 信封成纯文本", () => {
    const out = toWaitDisplayCall({
      ...running,
      status: "completed",
      result: envelope("[WAIT_DONE] 已等 14 秒"),
    });
    expect(out.result).toBe("[WAIT_DONE] 已等 14 秒");
    expect(out.status).toBe("completed");
  });

  it("信封 isError → status 折成 error（卡片才会标红）", () => {
    const out = toWaitDisplayCall({
      ...running,
      status: "completed",
      result: envelope("boom", true),
    });
    expect(out.status).toBe("error");
    expect(out.result).toBe("boom");
  });

  it("认不出的结果形状原样保留（不吞信息）", () => {
    const weird = { something: "else" };
    const out = toWaitDisplayCall({ ...running, status: "completed", result: weird });
    expect(out.result).toBe(weird);
  });

  it("入参缺失 / 不是对象 → 空对象，不抛", () => {
    const out = toWaitDisplayCall({
      ...running,
      args: { providerIdentifier: "custom-user-tools", toolName: "wait" },
    });
    expect(out.name).toBe("wait");
    expect(out.args).toEqual({});
  });

  it("不是 wait 的消息原样返回（同一引用）", () => {
    const shell = { name: "shell", args: { command: "ls" } };
    expect(toWaitDisplayCall(shell)).toBe(shell);
    const sub = { ...running, args: { ...running.args, toolName: "subagent" } };
    expect(toWaitDisplayCall(sub)).toBe(sub);
  });

  it("与 subagent 改写互不干扰：链式调用时各改各的", () => {
    // sdk-message-handler 里是 toWaitDisplayCall(toSubagentDisplayCall(raw))
    const chained = toWaitDisplayCall(toSubagentDisplayCall(running));
    expect(chained.name).toBe("wait");
    const sub = {
      ...running,
      args: { ...running.args, toolName: "subagent", args: { prompt: "p" } },
    };
    expect(toWaitDisplayCall(toSubagentDisplayCall(sub)).name).toBe("task");
  });
});

// ---------- 状态行 ----------

const ev = (
  partial: Partial<TaskEvent> & Pick<TaskEvent, "id" | "kind" | "text">,
): TaskEvent => ({ ts: 1, ...partial });

const user = ev({ id: "u", kind: "user_reply", text: "等一会", ts: 1 });

const waitCall = (args: string | Record<string, unknown> | undefined, ts = 2): TaskEvent =>
  ev({
    id: "w",
    kind: "tool_call",
    text: "调用 wait",
    ts,
    meta: {
      callId: "w1",
      name: WAIT_TOOL_NAME,
      ...(args === undefined
        ? {}
        : { args: typeof args === "string" ? args : JSON.stringify(args) }),
    },
  });

describe("状态行：wait 在跑", () => {
  it("未配对的 wait → 「等待中」+ 摘要 + 可跳过 + 走字起点", () => {
    const status = deriveActiveStatus(
      [user, waitCall({ seconds: 60, reason: "等 CI 跑完" })],
      undefined,
    );
    expect(status).toMatchObject({
      label: WAIT_STATUS_LABEL,
      detail: "共 1m0s · 等 CI 跑完",
      skippable: true,
      sinceTs: 2,
    });
  });

  it("入参读不出来 / 没有：照样是「等待中」+ 可跳过，只是没有 detail", () => {
    for (const args of ["garbage", undefined]) {
      const status = deriveActiveStatus([user, waitCall(args)], undefined);
      expect(status?.label).toBe(WAIT_STATUS_LABEL);
      expect(status?.skippable).toBe(true);
      expect(status?.detail).toBeUndefined();
    }
  });

  it("wait 返回后（tool_result 配对）不再是「等待中」、也不再可跳过", () => {
    const done = ev({
      id: "r",
      kind: "tool_result",
      text: "完成",
      ts: 62,
      meta: { callId: "w1", name: WAIT_TOOL_NAME, status: "success" },
    });
    const status = deriveActiveStatus(
      [user, waitCall({ seconds: 60 }), done],
      undefined,
    );
    expect(status?.label).not.toBe(WAIT_STATUS_LABEL);
    expect(status?.skippable).toBeUndefined();
  });

  it("别的工具在跑不带 skippable（按钮只属于 wait）", () => {
    const shell = ev({
      id: "s",
      kind: "tool_call",
      text: "调用 shell",
      ts: 2,
      meta: { callId: "s1", name: "shell", args: '{"command":"ls"}' },
    });
    const status = deriveActiveStatus([user, shell], undefined);
    expect(status?.skippable).toBeUndefined();
  });

  it("wait 在跑时不会叠上「仍在等待」沉默兜底（它自己就是等待，状态已经说清楚了）", () => {
    const status = deriveActiveStatus(
      [user, waitCall({ seconds: 60 })],
      undefined,
      { lastActivityTs: 2 },
    );
    expect(status).not.toHaveProperty("stallSinceTs");
  });
});

// ---------- 工具块摘要 ----------

describe("toolBlockSummary：wait", () => {
  const block = (args: string | undefined) =>
    ({
      kind: "__tool_block__",
      id: "b1",
      callId: "w1",
      name: WAIT_TOOL_NAME,
      status: "running",
      text: "调用 wait",
      args,
      ts: 1,
    }) satisfies ToolBlock;

  it("有入参 → 摘要走 waitToolSummary", () => {
    expect(
      toolBlockSummary(block('{"seconds":30,"reason":"等限流冷却"}')),
    ).toBe("共 30s · 等限流冷却");
  });

  it("入参读不出来 → 回落通用逻辑（最终兜底是 block.text），不抛、不空白", () => {
    expect(toolBlockSummary(block("garbage"))).toBe("garbage");
    expect(toolBlockSummary(block(undefined))).toBe("调用 wait");
    expect(toolBlockSummary(block("{}"))).toBe("调用 wait");
  });
});

describe("isSkippableWaitBlock：工具块上「跳过等待」的出现条件", () => {
  it("只有「wait 且正在跑」才出：跑完 / 出错 / 被中断都不出（睡眠已经结束，按钮没东西可叫醒）", () => {
    expect(isSkippableWaitBlock({ name: WAIT_TOOL_NAME, status: "running" })).toBe(true);
    for (const status of ["completed", "error", "interrupted"]) {
      expect(isSkippableWaitBlock({ name: WAIT_TOOL_NAME, status }), status).toBe(false);
    }
  });

  it("别的工具在跑不出（按钮只属于 wait）；工具名大小写不敏感，与状态行同口径", () => {
    expect(isSkippableWaitBlock({ name: "shell", status: "running" })).toBe(false);
    expect(isSkippableWaitBlock({ name: "subagent", status: "running" })).toBe(false);
    expect(isSkippableWaitBlock({ name: "Wait", status: "running" })).toBe(true);
  });
});

describe("isKeepAliveWaitPending：task 页据此不把「推进」藏掉", () => {
  const call = (callId: string, name: string, args: string) => ({
    kind: "tool_call" as const,
    meta: { callId, name, args },
  });
  const result = (callId: string) => ({ kind: "tool_result" as const, meta: { callId } });

  it("唯一未完成的调用是 wait(until_message) → true", () => {
    expect(
      isKeepAliveWaitPending([
        call("c0", "read", "{}"),
        result("c0"),
        call("c1", "wait", '{"until_message":true,"reason":"等用户下一条消息"}'),
      ]),
    ).toBe(true);
  });

  it("wait 已完成（有 tool_result）→ false（本轮已经继续了）", () => {
    expect(
      isKeepAliveWaitPending([
        call("c1", "wait", '{"until_message":true}'),
        result("c1"),
      ]),
    ).toBe(false);
  });

  it("最后一个未完成的是普通 wait（带 seconds）→ false", () => {
    expect(
      isKeepAliveWaitPending([call("c1", "wait", '{"seconds":60,"reason":"等 CI"}')]),
    ).toBe(false);
  });

  it("最后一个未完成的是别的工具 → false（真在干活）", () => {
    expect(
      isKeepAliveWaitPending([
        call("c1", "wait", '{"until_message":true}'),
        result("c1"),
        call("c2", "shell", '{"command":"pnpm build"}'),
      ]),
    ).toBe(false);
  });

  it("空事件 / 参数坏掉的 wait → false（不误放）", () => {
    expect(isKeepAliveWaitPending([])).toBe(false);
    expect(isKeepAliveWaitPending([call("c1", "wait", "not-json")])).toBe(false);
  });
});

describe("isKeepAliveWaitPending：残缺事件一律 fail-closed（误判会放开推进、cancel 掉正在跑的那一轮）", () => {
  it("tool_result 缺 callId（配对不可判定）→ false", () => {
    expect(
      isKeepAliveWaitPending([
        { kind: "tool_call", meta: { callId: "c1", name: "wait", args: '{"until_message":true}' } },
        { kind: "tool_result", meta: {} },
      ]),
    ).toBe(false);
  });

  it("最后一个 tool_call 缺 callId → false（不知道它是不是 wait）", () => {
    expect(
      isKeepAliveWaitPending([
        { kind: "tool_call", meta: { callId: "c1", name: "wait", args: '{"until_message":true}' } },
        { kind: "tool_result", meta: { callId: "c1" } },
        { kind: "tool_call", meta: { name: "shell", args: "{}" } },
      ]),
    ).toBe(false);
  });

  it("tool_call 缺 name → false（认不出工具就不当保活）", () => {
    expect(
      isKeepAliveWaitPending([
        { kind: "tool_call", meta: { callId: "c1", args: '{"until_message":true}' } },
      ]),
    ).toBe(false);
  });
});

describe("落盘截断后的 wait 入参（评审 P3）：长 reason 不该让保活判定打穿", () => {
  const truncatedTail = (n: number) => `…(truncated ${n} chars)`;

  it("args 被截断（JSON 非法）但头部有 until_message → 仍认出保活", () => {
    // 落盘端前置关键字段后的真实形态：{"until_message":true,"reason":"很长……被截断
    const args = `{"until_message":true,"seconds":1800,"reason":"${"等".repeat(400)}${truncatedTail(123)}`;
    expect(parseWaitToolArgs(args)).toEqual({ untilMessage: true });
    expect(isKeepAliveWaitPending([{ kind: "tool_call", meta: { callId: "c1", name: "wait", args } }])).toBe(true);
  });

  it("截断串里没有 until_message（普通定时 wait）→ 不认保活", () => {
    const args = `{"seconds":600,"reason":"${"等".repeat(400)}${truncatedTail(99)}`;
    expect(parseWaitToolArgs(args)).toEqual({});
    expect(isKeepAliveWaitPending([{ kind: "tool_call", meta: { callId: "c1", name: "wait", args } }])).toBe(false);
  });

  it("不是截断尾巴的坏 JSON → 仍然 null（不靠正则硬猜）", () => {
    expect(parseWaitToolArgs('{"until_message":true,"reason":"半截')).toBeNull();
    expect(parseWaitToolArgs("not-json")).toBeNull();
  });
});

describe("落盘端：wait 的关键字段前置 + 上限（评审 P3）", () => {
  it("超长 reason 也把 until_message / seconds 留在头部，且不会被 500 截掉", async () => {
    const { __stringifyToolCallArgsForTest } = await import(
      "@/lib/server/sdk-message-handler"
    );
    const { argsStr, truncateMax } = __stringifyToolCallArgsForTest("wait", {
      reason: "等".repeat(600),
      seconds: 1800,
      until_message: true,
    });
    // 前置：关键字段在最前（键序 = 前置顺序）
    expect(argsStr.startsWith('{"until_message":true,"seconds":1800,"reason":')).toBe(true);
    expect(truncateMax).toBeGreaterThanOrEqual(argsStr.length); // 600 字 reason 也不会被截
    // 即使将来 reason 更长被截，头部也一定含 until_message
    expect(argsStr.slice(0, 80)).toContain('"until_message":true');
  });

  it("普通 wait（只有 seconds）同样前置；其它工具维持原上限", async () => {
    const { __stringifyToolCallArgsForTest } = await import(
      "@/lib/server/sdk-message-handler"
    );
    expect(
      __stringifyToolCallArgsForTest("wait", { reason: "等 CI", seconds: 600 }).argsStr,
    ).toBe('{"seconds":600,"reason":"等 CI"}');
    expect(__stringifyToolCallArgsForTest("grep", { pattern: "x" }).truncateMax).toBe(500);
  });
});

describe("截断尾巴的单一真相源（评审 P4：不靠跨模块字符串约定）", () => {
  it("truncate 生成的尾巴能被 isTruncated 认出来（生成 / 识别同源）", async () => {
    const { truncate } = await import("@/lib/server/task-stream");
    const { isTruncated, truncatedSuffix } = await import("@/lib/text-truncate");
    const cut = truncate("x".repeat(600), 500);
    expect(isTruncated(cut)).toBe(true);
    expect(cut.endsWith(truncatedSuffix(100))).toBe(true);
    // 没截断的不算
    expect(isTruncated("x".repeat(600))).toBe(false);
    // 尾巴不在末尾不算（中间提到不算）
    expect(isTruncated(`…(truncated 5 chars) 后面还有字`)).toBe(false);
  });
});

// ---------- 连续对话的保活：shell 前台 curl → 伪工具 loop_wait ----------

describe("连续对话的保活（落盘前改写成 loop_wait）", () => {
  const curlCmd = (token = "tok-1") =>
    `curl -NsS --no-buffer "http://127.0.0.1:8876/api/tasks/t_abc/loop-wait?token=${token}"`;

  it("isLoopWaitCommand 只认我们自己的等待地址（grep / 写文件里出现同样的词不算）", () => {
    expect(isLoopWaitCommand(curlCmd())).toBe(true);
    expect(isLoopWaitCommand("grep -rn loop-wait src")).toBe(false);
    expect(isLoopWaitCommand("curl http://127.0.0.1:8876/api/tasks/t1/wait?token=x")).toBe(false);
  });

  it("loopWaitCommandOf 只看 command / cmd 字段：write 的 content、grep 的 pattern 里出现不算", () => {
    expect(loopWaitCommandOf({ command: curlCmd() })).toBe(curlCmd());
    expect(loopWaitCommandOf({ cmd: curlCmd() })).toBe(curlCmd());
    expect(loopWaitCommandOf({ path: "a.md", content: curlCmd() })).toBeNull();
    expect(loopWaitCommandOf({ pattern: "loop-wait?token=" })).toBeNull();
    expect(loopWaitCommandOf(null)).toBeNull();
    expect(loopWaitCommandOf("curl")).toBeNull();
  });

  it("isKeepAliveWaitPending 认这条未完成的 loop_wait（推进 / 切换靠它放行）", () => {
    expect(
      isKeepAliveWaitPending([
        { kind: "tool_call", meta: { callId: "c1", name: LOOP_WAIT_TOOL_NAME } },
      ]),
    ).toBe(true);
    // 已经配上 tool_result（这一轮心跳结束了）→ 不再算挂着
    expect(
      isKeepAliveWaitPending([
        { kind: "tool_call", meta: { callId: "c1", name: LOOP_WAIT_TOOL_NAME } },
        { kind: "tool_result", meta: { callId: "c1", name: LOOP_WAIT_TOOL_NAME } },
      ]),
    ).toBe(false);
  });

  it("toLoopWaitDisplayCall 把保活 curl 改写成 loop_wait + 保活入参，其它调用原样返回", async () => {
    const { toLoopWaitDisplayCall } = await import("@/lib/server/sdk-message-handler");
    const rewritten = toLoopWaitDisplayCall({
      type: "tool_call",
      name: "shell",
      args: { command: curlCmd() },
      status: "running",
    });
    expect(rewritten.name).toBe(LOOP_WAIT_TOOL_NAME);
    expect(rewritten.args).toEqual({ until_message: true });

    // 普通 shell 命令不动（含「碰巧有 loop-wait 字样但没 ?token=」的）
    for (const command of ["ls -la", "grep -rn loop-wait src"]) {
      const msg = { type: "tool_call", name: "shell", args: { command }, status: "running" };
      expect(toLoopWaitDisplayCall(msg)).toBe(msg);
    }
  });

  it("状态行：说「会话保持中 + 会话未断开」，跳过按钮叫「结束保持」（不是 wait 的「等待中」）", () => {
    const status = deriveActiveStatus([
      ev({ id: "u", kind: "user_reply", text: "你好", ts: 1 }),
      ev({
        id: "lw",
        kind: "tool_call",
        text: `调用 shell:${curlCmd()}`,
        ts: 2,
        meta: { callId: "lw1", name: LOOP_WAIT_TOOL_NAME, args: '{"until_message":true}' },
      }),
    ]);
    expect(status?.label).toBe(LOOP_WAIT_STATUS_LABEL);
    expect(status?.label).not.toBe(WAIT_STATUS_LABEL);
    expect(status?.detail).toBe(LOOP_WAIT_DETAIL);
    expect(status?.skippable).toBe(true);
    expect(status?.skipLabel).toBe("结束保持");
    // 状态行据此换成一整条保活栏（不跟普通状态行同形）
    expect(status?.keepAlive).toBe(true);
  });
});

describe("保活栏的计时：跨心跳连续（评审：跟着当前心跳走会每 10 分钟归零）", () => {
  const loopCall = (cid: string, ts: number) => ({
    id: `c-${cid}`,
    kind: "tool_call" as const,
    text: "调用 shell",
    ts,
    meta: { callId: cid, name: LOOP_WAIT_TOOL_NAME, args: '{"until_message":true}' },
  });
  const loopResult = (cid: string, ts: number) => ({
    id: `r-${cid}`,
    kind: "tool_result" as const,
    text: "工具完成 loop_wait",
    ts,
    meta: { callId: cid, name: LOOP_WAIT_TOOL_NAME, status: "success", output: "[LOOP_TIMEOUT]" },
  });

  it("第二次心跳挂着时，起点仍是这段保活的第一条心跳", () => {
    const events = [
      ev({ id: "u", kind: "user_reply", text: "在吗", ts: 500 }),
      ev({ id: "a", kind: "assistant_message", text: "在", ts: 900 }),
      loopCall("h1", 1000),
      loopResult("h1", 601_000),
      loopCall("h2", 601_500),
    ] as unknown as Parameters<typeof deriveActiveStatus>[0];
    expect(deriveActiveStatus(events)?.sinceTs).toBe(1000);
  });

  it("用户插话后模型答完重新挂 → 新的一段从新心跳起算（不把上一段算进来）", () => {
    const events = [
      loopCall("h1", 1000),
      loopResult("h1", 601_000),
      ev({ id: "u2", kind: "user_reply", text: "说个别的", ts: 700_000 }),
      ev({ id: "a2", kind: "assistant_message", text: "好", ts: 701_000 }),
      loopCall("h2", 702_000),
    ] as unknown as Parameters<typeof deriveActiveStatus>[0];
    expect(deriveActiveStatus(events)?.sinceTs).toBe(702_000);
  });
});
