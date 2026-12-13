import { describe, expect, it } from "vitest";

import {
  coerceStaleRunningTools,
  countDiffStats,
  isEphemeralToolOutputDelta,
  isTodoTool,
  isVerbGroupMember,
  mergeToolDisplayEvents,
  parseTaskToolArgs,
  parseTodoToolArgs,
  parseToolArgsJson,
  parseUnifiedDiff,
  todoListSummary,
  toolBlockArgsTruncatedHint,
  toolBlockDefaultCollapsed,
  toolBlockAutoCollapsed,
  toolBlockDetailLine,
  toolBlockExpandedArgsPreview,
  toolBlockSummary,
  type ToolBlock,
  type ToolVerbGroup,
  verbGroupLabel,
} from "../src/lib/tool-display";
import { truncate } from "../src/lib/server/task-stream";
import { LOOP_WAIT_TOOL_NAME } from "../src/lib/wait-display";
import type { TaskEvent } from "../src/lib/types";

const ev = (
  partial: Partial<TaskEvent> & Pick<TaskEvent, "id" | "kind" | "text">,
): TaskEvent => ({
  ts: 1,
  ...partial,
});

const block = (
  partial: Partial<ToolBlock> & Pick<ToolBlock, "name">,
): ToolBlock => ({
  kind: "__tool_block__",
  id: "b1",
  callId: "c1",
  status: "success",
  text: "调用",
  ts: 1,
  ...partial,
});

describe("tool-display merge / GB 折叠规则", () => {
  it("过滤 ephemeral tool_output_delta", () => {
    const delta = ev({
      id: "ephemeral_tod_c1_1",
      kind: "tool_output_delta",
      text: "",
      meta: { callId: "c1", chunk: "hi" },
    });
    expect(isEphemeralToolOutputDelta(delta)).toBe(true);
    expect(mergeToolDisplayEvents([delta])).toEqual([]);
  });

  it("同 callId 的 tool_call + tool_result 合并成一块", () => {
    const call = ev({
      id: "a",
      kind: "tool_call",
      text: "调用 shell",
      meta: { callId: "c1", name: "shell", args: "ls" },
    });
    const result = ev({
      id: "b",
      kind: "tool_result",
      text: "工具完成 shell",
      ts: 2,
      meta: {
        callId: "c1",
        name: "shell",
        status: "success",
        output: "ok",
        exitCode: 0,
      },
    });
    const out = mergeToolDisplayEvents([call, result]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: "__tool_block__",
      callId: "c1",
      name: "shell",
      status: "success",
    });
  });

  it("tool_result status=interrupted → 块 status=interrupted（非 success）", () => {
    const call = ev({
      id: "a",
      kind: "tool_call",
      text: "调用 shell",
      meta: { callId: "c_int", name: "shell" },
    });
    const result = ev({
      id: "b",
      kind: "tool_result",
      text: "工具已中断 shell",
      ts: 2,
      meta: {
        callId: "c_int",
        name: "shell",
        status: "interrupted",
        output: "",
      },
    });
    const out = mergeToolDisplayEvents([call, result]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: "__tool_block__",
      callId: "c_int",
      status: "interrupted",
    });
  });

  it("回合内工具失败的 kind=error 不进渲染流（历史双写兜底）", () => {
    const call = ev({
      id: "a",
      kind: "tool_call",
      text: "调用 grep",
      meta: { callId: "c_grep", name: "grep" },
    });
    const boom = ev({
      id: "err",
      kind: "error",
      text: "工具调用失败 grep：ripgrep 不可用",
      ts: 2,
      meta: { callId: "c_grep", name: "grep" },
    });
    const result = ev({
      id: "b",
      kind: "tool_result",
      text: "工具失败 grep",
      ts: 3,
      meta: {
        callId: "c_grep",
        name: "grep",
        status: "error",
        output: "ripgrep is not available",
      },
    });
    const out = mergeToolDisplayEvents([call, boom, result]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: "__tool_block__",
      callId: "c_grep",
      status: "error",
    });
  });

  it("coerceStaleRunningTools：非 running 会话把转圈块改成 interrupted", () => {
    const running = block({
      id: "r1",
      callId: "c_stale",
      name: "shell",
      status: "running",
    });
    const ok = block({
      id: "r2",
      callId: "c_ok",
      name: "read",
      status: "success",
    });
    const out = coerceStaleRunningTools([running, ok]);
    expect(out[0]).toMatchObject({
      kind: "__tool_block__",
      callId: "c_stale",
      status: "interrupted",
    });
    expect(out[1]).toBe(ok);
  });

  it("同 callId 多条 tool_call 去重：args 取更长、id/ts 留第一条并配对 result", () => {
    // 历史双写：SDK 对同一 call 发两次 running，落盘成两条 tool_call
    const shortArgs = JSON.stringify({ description: "扫代码" });
    const longArgs = JSON.stringify({
      description: "扫代码找 bug",
      prompt: "请完整排查 auth 相关路径",
      model: "fast",
    });
    const call1 = ev({
      id: "tc_first",
      kind: "tool_call",
      text: "调用 task",
      ts: 10,
      meta: { callId: "dup1", name: "task", args: shortArgs },
    });
    const call2 = ev({
      id: "tc_second",
      kind: "tool_call",
      text: "调用 task",
      ts: 11,
      meta: { callId: "dup1", name: "task", args: longArgs },
    });
    const result = ev({
      id: "tr1",
      kind: "tool_result",
      text: "工具完成 task",
      ts: 20,
      meta: {
        callId: "dup1",
        name: "task",
        status: "success",
        output: "## 结论\n已修好",
      },
    });
    const out = mergeToolDisplayEvents([call1, call2, result]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: "__tool_block__",
      id: "tc_first",
      callId: "dup1",
      name: "task",
      status: "success",
      args: longArgs,
    });
    // ts 用第一条 tool_call 的 id 锚定位置；配对后 result 的 ts 覆盖（与单条配对一致）
    expect((out[0] as ToolBlock).ts).toBe(20);
  });

  it("连续 read/grep 收成 verb group", () => {
    const mk = (id: string, callId: string, name: string): TaskEvent[] => [
      ev({
        id: `${id}_c`,
        kind: "tool_call",
        text: `调用 ${name}`,
        meta: { callId, name },
      }),
      ev({
        id: `${id}_r`,
        kind: "tool_result",
        text: `完成 ${name}`,
        meta: {
          callId,
          name,
          status: "success",
          output: "x",
        },
      }),
    ];
    const events = [
      ...mk("1", "c1", "read"),
      ...mk("2", "c2", "grep"),
      ...mk("3", "c3", "shell"),
    ];
    const out = mergeToolDisplayEvents(events);
    expect(out).toHaveLength(2);
    expect(out[0]?.kind).toBe("__tool_verb_group__");
    const group = out[0] as ToolVerbGroup;
    expect(group.members).toHaveLength(2);
    // 成员是 read + grep：文案按实际动作分类计数、不再一律说「读取了 2 个文件」
    expect(verbGroupLabel(group)).toContain("读取了 1 个文件 · 搜索了 1 次");
    expect(out[1]).toMatchObject({ kind: "__tool_block__", name: "shell" });
  });

  it("isVerbGroupMember 排除 shell/edit/mcp", () => {
    expect(isVerbGroupMember("read")).toBe(true);
    expect(isVerbGroupMember("grep")).toBe(true);
    expect(isVerbGroupMember("shell")).toBe(false);
    expect(isVerbGroupMember("edit")).toBe(false);
    expect(isVerbGroupMember("mcp:feishu:x")).toBe(false);
    expect(isVerbGroupMember("mcp__feishu__x")).toBe(false);
  });

  it("shell 默认折叠、edit 默认展开", () => {
    expect(toolBlockDefaultCollapsed("shell")).toBe(true);
    expect(toolBlockDefaultCollapsed("read")).toBe(true);
    expect(toolBlockDefaultCollapsed("edit")).toBe(false);
  });

  it("write 完成后自动折叠，跑着时仍展开", () => {
    expect(toolBlockAutoCollapsed("write", "running")).toBe(false);
    expect(toolBlockAutoCollapsed("write", "success")).toBe(true);
    expect(toolBlockAutoCollapsed("write", "error")).toBe(true);
    expect(toolBlockAutoCollapsed("edit", "success")).toBe(false);
  });

  it("countDiffStats 数 +/−", () => {
    const diff = [
      "--- a/f",
      "+++ b/f",
      "@@ -1,2 +1,3 @@",
      " ctx",
      "-old",
      "+new",
      "+new2",
    ].join("\n");
    expect(countDiffStats(diff)).toEqual({ added: 2, removed: 1 });
  });

  it("countDiffStats：内容行恰好以 -- / ++ 开头不被当文件头漏数（S11-01）", () => {
    // 删除 `-- sql 注释`（diff 里是 `--- sql 注释`）、删除 markdown `---`（`----`）、新增 `++i;`（`+++i;` 无空格）、
    // 新增 `++ x`（`+++ x`）——都是真实增删行
    const diff = [
      "--- a/f.sql",
      "+++ b/f.sql",
      "@@ -1,4 +1,3 @@",
      " keep",
      "--- sql 注释",
      "----",
      "+++i;",
      "+++ x",
      "+tail",
    ].join("\n");
    expect(countDiffStats(diff)).toEqual({ added: 3, removed: 2 });
  });

  it("countDiffStats：多文件 diff 的第二个文件头仍被正确跳过", () => {
    const diff = [
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,1 @@",
      "-a",
      "+A",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1,1 +1,2 @@",
      " b",
      "+B",
    ].join("\n");
    expect(countDiffStats(diff)).toEqual({ added: 2, removed: 1 });
  });
});

describe("toolBlockSummary 人类可读解析", () => {
  it("shell 从 args.command 解析，不 dump JSON", () => {
    const args = JSON.stringify({
      command: "ls -la ... && wc -l ...",
      working_directory: "/tmp",
    });
    const s = toolBlockSummary(
      block({ name: "shell", args, text: `调用 shell:${args}` }),
    );
    expect(s.startsWith("$ ls -la")).toBe(true);
    expect(s.includes("{")).toBe(false);
  });

  it("read 显示路径", () => {
    const args = JSON.stringify({ path: "src/lib/foo.ts" });
    expect(toolBlockSummary(block({ name: "read", args }))).toBe(
      "src/lib/foo.ts",
    );
  });

  it("grep 显示 pattern + path", () => {
    const args = JSON.stringify({
      pattern: "toolBlock",
      path: "src/lib",
    });
    expect(toolBlockSummary(block({ name: "grep", args }))).toBe(
      "/toolBlock/ src/lib",
    );
  });

  // V4-05：Cursor SDK 的 glob 工具 args 是 camelCase（tool-call-types.d.ts：globPattern / targetDirectory），
  // prompts/_super.md 也这么教模型，pi 桥 `prepareGlobArgs` 同时认两种。摘要只认 snake_case 时折叠行看不出在找什么。
  it("glob：camelCase 的 globPattern 显示 pattern（SDK / pi 真实形状）", () => {
    const args = JSON.stringify({
      globPattern: "**/*.test.ts",
      targetDirectory: "/repo/tests",
    });
    expect(toolBlockSummary(block({ name: "glob", args }))).toBe("**/*.test.ts");
  });

  it("glob：只有 targetDirectory 时退到目录；snake_case 老形状不回归", () => {
    expect(
      toolBlockSummary(
        block({
          name: "glob",
          args: JSON.stringify({ targetDirectory: "/repo/src" }),
        }),
      ),
    ).toBe("/repo/src");
    expect(
      toolBlockSummary(
        block({
          name: "glob",
          args: JSON.stringify({ glob_pattern: "*.md", target_directory: "/r" }),
        }),
      ),
    ).toBe("*.md");
  });

  it("grep：camelCase 的 targetDirectory 也算搜索范围", () => {
    const args = JSON.stringify({
      pattern: "needle",
      targetDirectory: "/repo/src",
    });
    expect(toolBlockSummary(block({ name: "grep", args }))).toBe(
      "/needle/ /repo/src",
    );
  });

  it("未映射工具的通用兜底也认 globPattern；args 被截断时前缀里的 globPattern 照样抠得出", () => {
    expect(
      toolBlockSummary(
        block({
          name: "some_mcp_search",
          args: JSON.stringify({ globPattern: "src/**/*.tsx" }),
        }),
      ),
    ).toBe("src/**/*.tsx");
    const long = JSON.stringify({
      globPattern: "src/**/*.tsx",
      targetDirectory: "/repo",
      note: "n".repeat(900),
    });
    const truncated = `${long.slice(0, 500)}…(truncated ${long.length - 500} chars)`;
    expect(parseToolArgsJson(truncated)).toBeNull();
    expect(toolBlockSummary(block({ name: "glob", args: truncated }))).toBe(
      "src/**/*.tsx",
    );
  });

  it("edit 显示 filePath +N/−M", () => {
    const diff = ["--- a/f", "+++ b/f", "-a", "+b", "+c"].join("\n");
    const s = toolBlockSummary(
      block({
        name: "edit",
        args: JSON.stringify({ path: "a.ts", old: "x".repeat(200) }),
        result: {
          callId: "c1",
          name: "edit",
          status: "success",
          output: "",
          filePath: "src/a.ts",
          diff,
        },
      }),
    );
    expect(s).toBe("src/a.ts +2/−1");
    expect(s.includes("{")).toBe(false);
  });

  it("args 截断后缀仍可 parse；纯 JSON 兜底不 dump", () => {
    const raw = JSON.stringify({ command: "echo hi" });
    const truncated = `${raw.slice(0, 10)}…(truncated 99 chars)`;
    expect(parseToolArgsJson(raw)).toEqual({ command: "echo hi" });
    const parsed = parseToolArgsJson(truncated);
    if (!parsed) {
      const s = toolBlockSummary(block({ name: "shell", args: truncated }));
      expect(s.includes('"command"')).toBe(false);
    }
  });

  it("非 JSON args 且不像对象字面量时保留原文截断", () => {
    expect(
      toolBlockSummary(block({ name: "unknown", args: "plain text cmd" })),
    ).toBe("plain text cmd");
  });
});

/**
 * V4-01：工具参数被服务端 truncate 后（`…(truncated N chars)`）摘要必须仍可读。
 * 旧测试漏网是因为 helper 的 text 写成字面量「调用」、args 又是完整 JSON；
 * 真实事件是 `text = 调用 shell:{…前 120 字符}`、`meta.args = 前 N 字符 + …(truncated K chars)`。
 * 这里用服务端同一个 `truncate` + 真实事件形状，经 mergeToolDisplayEvents 走完整配对再断言。
 */
describe("V4-01：参数被截断后的摘要（真实事件形状）", () => {
  /** 与 sdk-message-handler 落盘一致：text 截 120、meta.args 截 max */
  const realCall = (
    name: string,
    args: Record<string, unknown>,
    opts: { max?: number; result?: Record<string, unknown> } = {},
  ): ToolBlock => {
    const argsStr = JSON.stringify(args);
    const call = ev({
      id: "call1",
      kind: "tool_call",
      text: `调用 ${name}:${truncate(argsStr, 120)}`,
      meta: {
        callId: "cc1",
        name,
        args: truncate(argsStr, opts.max ?? 500),
      },
    });
    const events = [call];
    if (opts.result) {
      events.push(
        ev({
          id: "res1",
          kind: "tool_result",
          text: `工具完成 ${name}`,
          ts: 2,
          meta: {
            callId: "cc1",
            name,
            status: "success",
            output: "",
            ...opts.result,
          },
        }),
      );
    }
    const out = mergeToolDisplayEvents(events);
    expect(out).toHaveLength(1);
    return out[0] as ToolBlock;
  };

  const heredoc = `cd /repo && python3 - <<'PY'\n${"print('hello world')\n".repeat(60)}PY`;

  it("shell heredoc 超 500 字符：运行中摘要是 `$ 命令前缀`，不是裸 `调用 shell:{…`", () => {
    const b = realCall("shell", { command: heredoc, working_directory: "/repo" });
    expect(b.args).toMatch(/…\(truncated \d+ chars\)$/);
    expect(parseToolArgsJson(b.args)).toBeNull(); // 前提：整段 JSON 确实 parse 不了
    const s = toolBlockSummary(b);
    expect(s.startsWith("$ cd /repo && python3 - <<'PY'")).toBe(true);
    expect(s).not.toContain('{"command"');
    expect(s).not.toContain("调用");
  });

  it("shell 完成后：摘要仍是命令，不退化成输出首行（修前是 `hello world`）", () => {
    const b = realCall(
      "shell",
      { command: heredoc },
      { result: { output: "hello world\nhello world\n", exitCode: 0 } },
    );
    const s = toolBlockSummary(b);
    expect(s).not.toBe("hello world");
    expect(s.startsWith("$ cd /repo")).toBe(true);
    // 展开区「一层」同样是命令
    expect(toolBlockDetailLine(b)?.startsWith("$ cd /repo")).toBe(true);
  });

  it("命令本体被截断 → 摘要尾带 …、提示「命令过长已截断」；命令完整 → 不提示", () => {
    const cut = realCall("shell", { command: heredoc });
    expect(toolBlockSummary(cut).endsWith("…")).toBe(true);
    expect(toolBlockArgsTruncatedHint(cut)).toBe("命令过长已截断");

    // 命令完整、只是后面的短字段被截（command 在前、尾部字段溢出）→ 命令是全的，不报截断
    const tail = realCall("shell", {
      command: "pnpm test",
      description: "x".repeat(900),
    });
    expect(tail.args).toMatch(/…\(truncated \d+ chars\)$/);
    expect(toolBlockSummary(tail)).toBe("$ pnpm test");
    expect(toolBlockArgsTruncatedHint(tail)).toBeNull();

    // 根本没截断
    const short = realCall("shell", { command: "ls" });
    expect(toolBlockSummary(short)).toBe("$ ls");
    expect(toolBlockArgsTruncatedHint(short)).toBeNull();
  });

  it("展开区「一层」命令不再被摘要的 500 字符上限吃掉（服务端放宽到 4000 后能看到更多）", () => {
    const long = `echo ${"a".repeat(1500)}`;
    const b = realCall("shell", { command: long }, { max: 4000 });
    expect(b.args).not.toMatch(/truncated/);
    const detail = toolBlockDetailLine(b);
    expect(detail?.length).toBe(`$ ${long}`.length);
    expect(toolBlockArgsTruncatedHint(b)).toBeNull();
  });

  it("JSON 转义在截断前缀里单遍还原：Windows 路径 C:\\new\\temp 不会被误还原成换行 + ew", () => {
    const cmd = `dir "C:\\new\\temp" && echo ${"z".repeat(700)}`;
    const b = realCall("shell", { command: cmd });
    const s = toolBlockSummary(b);
    expect(s.startsWith('$ dir "C:\\new\\temp" && echo zzz')).toBe(true);
  });

  it("write：关键字段 path 前置后，即使 content 超长被截断，摘要仍是路径", () => {
    // 服务端新形状：path 在前、content 在后
    const b = realCall("write", {
      path: "/repo/src/big.ts",
      content: "x".repeat(2000),
    });
    expect(b.args).toMatch(/…\(truncated \d+ chars\)$/);
    expect(toolBlockSummary(b)).toBe("/repo/src/big.ts");
    // path 完整 → 没有「命令过长」提示
    expect(toolBlockArgsTruncatedHint(b)).toBeNull();
  });

  it("grep：pattern 在截断前缀里照样出摘要", () => {
    const b = realCall("grep", {
      pattern: "needle",
      path: "/repo/src",
      glob: "*.ts".repeat(300),
    });
    expect(toolBlockSummary(b)).toBe("/needle/ /repo/src");
  });

  it("截断前缀里一个可抠的字段都没有（command 被挤到窗口外）→ 退回旧兜底、不抛错、不报「命令过长」", () => {
    const b = realCall("shell", { description: "d".repeat(900), command: "ls" });
    expect(toolBlockSummary(b)).toBe(b.text);
    expect(toolBlockArgsTruncatedHint(b)).toBeNull();
  });
});

describe("parseTaskToolArgs", () => {
  it("完整 JSON 字符串解析 description + prompt", () => {
    const args = JSON.stringify({
      description: "修登录态",
      prompt: "请排查 auth cookie\n第二行",
      model: "fast",
    });
    expect(parseTaskToolArgs(args)).toEqual({
      description: "修登录态",
      prompt: "请排查 auth cookie\n第二行",
      model: "fast",
      effort: null,
    });
  });

  it("effort 与 model 一起解析（对象 / JSON / 残缺流式前缀三种形态）", () => {
    const full = { description: "d", prompt: "p", model: "gpt-5", effort: "high" };
    expect(parseTaskToolArgs(full)).toEqual(full);
    expect(parseTaskToolArgs(JSON.stringify(full))).toEqual(full);
    expect(
      parseTaskToolArgs('{"description":"d","model":"gpt-5","effort":"hi')?.effort,
    ).toBe("hi");
  });

  it("接受已解析对象", () => {
    expect(
      parseTaskToolArgs({
        description: "读代码",
        prompt: "扫 src/",
      }),
    ).toEqual({
      description: "读代码",
      prompt: "扫 src/",
      model: null,
      effort: null,
    });
  });

  it("残缺流式 JSON 前缀安全抠字段", () => {
    const partial =
      '{"description":"调研库","prompt":"去 github 找找有什么库、我们直接';
    const got = parseTaskToolArgs(partial);
    expect(got).not.toBeNull();
    expect(got?.description).toBe("调研库");
    expect(got?.prompt?.startsWith("去 github")).toBe(true);
  });

  it("只有 description 的残缺前缀也可", () => {
    expect(parseTaskToolArgs('{"description":"半成品任务"')).toEqual({
      description: "半成品任务",
      prompt: null,
      model: null,
      effort: null,
    });
  });

  it("完全无法解析时返 null", () => {
    expect(parseTaskToolArgs("")).toBeNull();
    expect(parseTaskToolArgs(undefined)).toBeNull();
    expect(parseTaskToolArgs("{")).toBeNull();
    expect(parseTaskToolArgs('{"foo":1}')).toBeNull();
  });

  it("非 task 形态 args（无 description/prompt）返 null", () => {
    expect(
      parseTaskToolArgs(JSON.stringify({ command: "ls -la", path: "/tmp" })),
    ).toBeNull();
  });
});

describe("toolBlockExpandedArgsPreview", () => {
  it("task 工具展示 description + prompt 前几行", () => {
    const preview = toolBlockExpandedArgsPreview(
      block({
        name: "task",
        status: "running",
        args: JSON.stringify({
          description: "子代理修 bug",
          prompt: "第一行\n第二行\n第三行\n第四行不该出现",
        }),
      }),
    );
    expect(preview).toContain("子代理修 bug");
    expect(preview).toContain("第一行");
    expect(preview).toContain("第三行");
    expect(preview?.includes("第四行")).toBe(false);
  });

  it("无 detailLine 时截断 args JSON 单行兜底", () => {
    const args = JSON.stringify({ weird_field: "x".repeat(80) });
    // text 含 { 且等于 summary → detailLine 返 null，走 args 截断
    const preview = toolBlockExpandedArgsPreview(
      block({
        name: "obscure_tool",
        args,
        text: `调用 obscure_tool:${args}`,
      }),
    );
    expect(preview).toBeTruthy();
    expect(preview!.includes("weird_field")).toBe(true);
    expect(preview!.endsWith("…") || preview!.length <= 160).toBe(true);
  });
});

describe("parseUnifiedDiff", () => {
  it("标准 diff：剥 ---/+++ 头、递推行号、剥 +/- 前缀", () => {
    const diff = [
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -7,5 +7,5 @@ function demo() {",
      "   keep",
      "-  old",
      "+  new",
      "   tail",
    ].join("\n");

    const lines = parseUnifiedDiff(diff);
    expect(lines.some((l) => l.text.includes("---") || l.text.includes("+++"))).toBe(
      false,
    );
    expect(lines[0]).toEqual({ kind: "hunk", text: "" });
    expect(lines[1]).toEqual({
      kind: "context",
      oldLine: 7,
      newLine: 7,
      text: "  keep",
    });
    expect(lines[2]).toEqual({ kind: "del", oldLine: 8, text: "  old" });
    expect(lines[3]).toEqual({ kind: "add", newLine: 8, text: "  new" });
    expect(lines[4]).toEqual({
      kind: "context",
      oldLine: 9,
      newLine: 9,
      text: "  tail",
    });
  });

  it("多 hunk：第二个 hunk 行号从新起点重置", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "index 111..222 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,3 +1,3 @@",
      " a",
      "-b",
      "+B",
      "@@ -20,2 +20,3 @@",
      " x",
      "+y",
    ].join("\n");

    const lines = parseUnifiedDiff(diff);
    const hunks = lines.filter((l) => l.kind === "hunk");
    expect(hunks).toHaveLength(2);

    const secondHunkIdx = lines.findIndex(
      (l, i) => l.kind === "hunk" && i > 0,
    );
    expect(lines[secondHunkIdx + 1]).toEqual({
      kind: "context",
      oldLine: 20,
      newLine: 20,
      text: "x",
    });
    expect(lines[secondHunkIdx + 2]).toEqual({
      kind: "add",
      newLine: 21,
      text: "y",
    });
  });

  it("内容行以 -- / ++ 开头：保留为 del / add、行号不错位（S11-01）", () => {
    const diff = [
      "--- a/f.sql",
      "+++ b/f.sql",
      "@@ -10,4 +10,3 @@",
      " keep",
      "--- sql 注释",
      "----",
      "+++i;",
      "+tail",
    ].join("\n");
    const lines = parseUnifiedDiff(diff);
    expect(lines).toEqual([
      { kind: "hunk", text: "" },
      { kind: "context", oldLine: 10, newLine: 10, text: "keep" },
      { kind: "del", oldLine: 11, text: "-- sql 注释" },
      { kind: "del", oldLine: 12, text: "---" },
      { kind: "add", newLine: 11, text: "++i;" },
      { kind: "add", newLine: 12, text: "tail" },
    ]);
  });

  it("多文件 diff：hunk 正文结束后的下一个 ---/+++ 头照常剥掉", () => {
    const diff = [
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-a",
      "+A",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -5 +5 @@",
      "-b",
      "+B",
    ].join("\n");
    const lines = parseUnifiedDiff(diff);
    expect(lines.map((l) => l.kind)).toEqual([
      "hunk",
      "del",
      "add",
      "hunk",
      "del",
      "add",
    ]);
    expect(lines[4]).toEqual({ kind: "del", oldLine: 5, text: "b" });
  });

  it("hunk 行数对不上（截断）时，三行模式仍能认出下一个文件头", () => {
    const diff = [
      "@@ -1,9 +1,9 @@",
      "-a",
      "+A",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -5 +5 @@",
      "-b",
    ].join("\n");
    const lines = parseUnifiedDiff(diff);
    expect(lines.map((l) => l.kind)).toEqual(["hunk", "del", "add", "hunk", "del"]);
  });

  it("hunk 正文里被编辑器剥了尾空格的空上下文行：占旧 / 新各一行、有行号、后续行号不漂（评审 2026-11-01）", () => {
    // 旧行为：空串当「非法上下文」——无行号、不递推，后面所有行号整体少算一行
    const diff = ["@@ -1,4 +1,4 @@", " a", "", "-b", "+B", " c"].join("\n");
    expect(parseUnifiedDiff(diff)).toEqual([
      { kind: "hunk", text: "" },
      { kind: "context", oldLine: 1, newLine: 1, text: "a" },
      { kind: "context", oldLine: 2, newLine: 2, text: "" },
      { kind: "del", oldLine: 3, text: "b" },
      { kind: "add", newLine: 3, text: "B" },
      { kind: "context", oldLine: 4, newLine: 4, text: "c" },
    ]);
  });

  it("末尾换行不产生幽灵行：diff 以 \\n 结尾时，split 留下的末尾空串不是一行内容", () => {
    const withNewline = ["@@ -1,2 +1,2 @@", "-a", "+A", " tail", ""].join("\n");
    const without = withNewline.slice(0, -1);
    expect(parseUnifiedDiff(withNewline)).toEqual(parseUnifiedDiff(without));
    expect(parseUnifiedDiff(withNewline).at(-1)).toEqual({
      kind: "context",
      oldLine: 2,
      newLine: 2,
      text: "tail",
    });
    // 统计口径不受影响
    expect(countDiffStats(withNewline)).toEqual({ added: 1, removed: 1 });
  });

  it("截断在行边界（hunk 正文没读完、diff 以换行结尾）：末尾那个空串同样只是 split 的假象，不产生带行号的幽灵行", () => {
    const diff = ["@@ -1,3 +1,3 @@", " a", ""].join("\n");
    expect(parseUnifiedDiff(diff).at(-1)).toEqual({
      kind: "context",
      oldLine: 1,
      newLine: 1,
      text: "a",
    });
    // 末尾真有一行被剥了空格的空上下文行（它后面跟着换行）：仍然算一行
    const withBlank = ["@@ -1,3 +1,3 @@", " a", "", ""].join("\n");
    expect(parseUnifiedDiff(withBlank).at(-1)).toEqual({
      kind: "context",
      oldLine: 2,
      newLine: 2,
      text: "",
    });
  });

  it("CRLF 文件里被剥了前导空格的空上下文行（只剩 \\r）：占行、有行号，后续行号不漂", () => {
    const diff = ["@@ -1,4 +1,4 @@", " a\r", "\r", "-b\r", "+B\r", " c\r"].join("\n");
    const rows = parseUnifiedDiff(diff);
    expect(rows[2]).toEqual({ kind: "context", oldLine: 2, newLine: 2, text: "" });
    expect(rows[3]).toMatchObject({ kind: "del", oldLine: 3 });
    expect(rows[4]).toMatchObject({ kind: "add", newLine: 3 });
    expect(rows[5]).toMatchObject({ kind: "context", oldLine: 4, newLine: 4 });
  });

  it("截断残行 / 空输入容错", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("@@ -1,2 +1,2 @@")).toEqual([
      { kind: "hunk", text: "" },
    ]);

    // 残缺 @@ 与无前缀残行：当 context、行号缺省
    const truncated = parseUnifiedDiff(
      ["@@ broken hunk header", "\\ No newline at end of file", "orphan"].join(
        "\n",
      ),
    );
    expect(truncated[0]).toEqual({ kind: "hunk", text: "" });
    expect(truncated[1]).toEqual({
      kind: "context",
      text: "\\ No newline at end of file",
    });
    expect(truncated[2]).toEqual({ kind: "context", text: "orphan" });
    expect(truncated[1].oldLine).toBeUndefined();
    expect(truncated[2].newLine).toBeUndefined();
  });
});

describe("parseTodoToolArgs / updateTodos 合并", () => {
  it("isTodoTool 识别 updateTodos / update_todos / todo_write 变体", () => {
    expect(isTodoTool("updateTodos")).toBe(true);
    expect(isTodoTool("Update_Todos")).toBe(true);
    expect(isTodoTool("todo_write")).toBe(true);
    expect(isTodoTool("TodoWrite")).toBe(true);
    expect(isTodoTool("shell")).toBe(false);
    expect(isVerbGroupMember("updateTodos")).toBe(false);
  });

  it("完整 JSON 解析 todos + 非法 status 当 pending", () => {
    const args = JSON.stringify({
      todos: [
        { content: "A", status: "completed" },
        { content: "B", status: "weird" },
        { status: "in_progress" },
      ],
      merge: true,
    });
    expect(parseTodoToolArgs(args)).toEqual([
      { content: "A", status: "completed" },
      { content: "B", status: "pending" },
      { content: "", status: "in_progress" },
    ]);
  });

  it("V4-06：Cursor SDK 真实形状 inProgress（驼峰）→ in_progress，不再掉成 pending", () => {
    // 形状取自真实 events.jsonl 的 updateTodos 产出：status 是 completed / inProgress / pending
    const args = JSON.stringify({
      todos: [
        { content: "核实前提", status: "completed" },
        { content: "实现 store", status: "inProgress" },
        { content: "单测", status: "pending" },
      ],
    });
    expect(parseTodoToolArgs(args)).toEqual([
      { content: "核实前提", status: "completed" },
      { content: "实现 store", status: "in_progress" },
      { content: "单测", status: "pending" },
    ]);
  });

  it("V4-06：status 大小写 / 连字符 / 空白变体都归一（IN_PROGRESS / in-progress / In Progress）", () => {
    for (const raw of ["IN_PROGRESS", "in-progress", "In Progress", "inprogress"]) {
      const got = parseTodoToolArgs({ todos: [{ content: "x", status: raw }] });
      expect(got, raw).toEqual([{ content: "x", status: "in_progress" }]);
    }
    // 其它枚举也走同一条归一化路径：Completed / CANCELLED 不再因大小写掉成 pending
    expect(
      parseTodoToolArgs({
        todos: [
          { content: "a", status: "Completed" },
          { content: "b", status: "CANCELLED" },
        ],
      }),
    ).toEqual([
      { content: "a", status: "completed" },
      { content: "b", status: "cancelled" },
    ]);
  });

  it("V4-06：截断 JSON 前缀里的 inProgress 条目同样归一", () => {
    const partial =
      '{"todos":[{"content":"一","status":"completed"},{"content":"二","status":"inProgress"},{"content":"三未闭合';
    expect(parseTodoToolArgs(partial)).toEqual([
      { content: "一", status: "completed" },
      { content: "二", status: "in_progress" },
    ]);
  });

  it("截断 JSON 尽量抠完整条目", () => {
    // 第三条 content 未闭合 → 只保留前两条完整对象
    const partial =
      '{"todos":[{"content":"一","status":"completed"},{"content":"二","status":"pending"},{"content":"三未闭合';
    const got = parseTodoToolArgs(partial);
    expect(got).toEqual([
      { content: "一", status: "completed" },
      { content: "二", status: "pending" },
    ]);
  });

  it("抠不出条目返 null", () => {
    expect(parseTodoToolArgs("")).toBeNull();
    expect(parseTodoToolArgs("{}")).toBeNull();
    expect(parseTodoToolArgs('{"todos":[')).toBeNull();
  });

  it("todoListSummary 与默认展开", () => {
    expect(
      todoListSummary([
        { content: "a", status: "completed" },
        { content: "b", status: "pending" },
        { content: "c", status: "completed" },
      ]),
    ).toBe("3 项 · 2 完成");
    expect(toolBlockDefaultCollapsed("updateTodos")).toBe(false);
    expect(
      toolBlockSummary(
        block({
          name: "updateTodos",
          args: JSON.stringify({
            todos: [
              { content: "x", status: "completed" },
              { content: "y", status: "pending" },
            ],
          }),
        }),
      ),
    ).toBe("2 项 · 1 完成");
  });

  it("连续三连 updateTodos + assistant 隔开的第四条 → 保留最新第三条 + 第四条", () => {
    const mkTodo = (
      id: string,
      callId: string,
      label: string,
      ts: number,
    ): TaskEvent =>
      ev({
        id,
        kind: "tool_call",
        text: "调用 updateTodos",
        ts,
        meta: {
          callId,
          name: "updateTodos",
          args: JSON.stringify({
            todos: [{ content: label, status: "pending" }],
            merge: true,
          }),
        },
      });

    const out = mergeToolDisplayEvents([
      mkTodo("t1", "c1", "v1", 1),
      mkTodo("t2", "c2", "v2", 2),
      mkTodo("t3", "c3", "v3", 3),
      ev({
        id: "a1",
        kind: "assistant_message",
        text: "中间旁白",
        ts: 4,
      }),
      mkTodo("t4", "c4", "v4", 5),
    ]);

    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({
      kind: "__tool_block__",
      id: "t3",
      callId: "c3",
      name: "updateTodos",
    });
    expect((out[0] as ToolBlock).args).toContain("v3");
    expect(out[1]).toMatchObject({ kind: "assistant_message", text: "中间旁白" });
    expect(out[2]).toMatchObject({
      kind: "__tool_block__",
      id: "t4",
      callId: "c4",
    });
    expect((out[2] as ToolBlock).args).toContain("v4");
  });
});

describe("答完保持连接的保活块（loop_wait）：只画「当前正挂着」的那条", () => {
  const lwCall = (cid: string) =>
    ev({
      id: `c-${cid}`,
      kind: "tool_call",
      text: "调用 shell",
      meta: { callId: cid, name: LOOP_WAIT_TOOL_NAME, args: '{"until_message":true}' },
    });
  const lwResult = (cid: string, output = "[LOOP_TIMEOUT]") =>
    ev({
      id: `r-${cid}`,
      kind: "tool_result",
      text: "工具完成 loop_wait",
      meta: { callId: cid, name: LOOP_WAIT_TOOL_NAME, status: "success", output },
    });

  it("已结束的心跳（tool_result 已到）不渲染：不会每次 10 分钟刷一行协议输出", () => {
    const items = mergeToolDisplayEvents([lwCall("lw1"), lwResult("lw1")]);
    expect(items.filter((it): it is ToolBlock => it.kind === "__tool_block__")).toHaveLength(0);
  });

  it("当前在挂的那条照常渲染（它是「会话还挂着」的实时信号）", () => {
    const items = mergeToolDisplayEvents([
      lwCall("lw1"),
      lwResult("lw1"),
      lwCall("lw2"),
    ]);
    const blocks = items.filter((it): it is ToolBlock => it.kind === "__tool_block__");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.name).toBe(LOOP_WAIT_TOOL_NAME);
    expect(blocks[0]!.status).toBe("running");
  });

  it("普通 shell / wait 块不受影响（隐藏只针对保活这个伪工具名）", () => {
    const items = mergeToolDisplayEvents([
      ev({
        id: "c-shell",
        kind: "tool_call",
        text: "调用 shell",
        meta: { callId: "sh1", name: "shell", args: '{"command":"ls"}' },
      }),
      ev({
        id: "r-shell",
        kind: "tool_result",
        text: "工具完成 shell",
        meta: { callId: "sh1", name: "shell", status: "success", output: "a" },
      }),
    ]);
    expect(items.filter((it) => it.kind === "__tool_block__")).toHaveLength(1);
  });
});
