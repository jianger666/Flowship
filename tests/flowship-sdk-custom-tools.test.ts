/**
 * Cursor SDK 系统工具走 local.customTools（不再注入 HTTP flowshipChat）。
 */
import { describe, expect, it } from "vitest";

import {
  FLOWSHIP_SDK_CUSTOM_TOOLS_SERVER,
  buildNotifyTestersResult,
  buildSdkCustomTools,
  flowShipTools,
  withFlowshipSdkCustomTools,
} from "@/lib/server/flowship-tools";

describe("buildSdkCustomTools", () => {
  it("覆盖全部平台工具名，且 schema 是 JSON object", () => {
    const tools = buildSdkCustomTools("caller_test");
    expect(Object.keys(tools).sort()).toEqual(
      flowShipTools.map((t) => t.name).sort(),
    );
    expect(tools.ask_user?.description).toContain("curl");
    expect(tools.submit_work?.inputSchema).toMatchObject({ type: "object" });
    expect(typeof tools.ask_user?.execute).toBe("function");
  });

  it("无 callerToken 不挂 customTools；已有的不覆盖", () => {
    expect(withFlowshipSdkCustomTools({ cwd: "/tmp" }, undefined)).toEqual({
      cwd: "/tmp",
    });
    const existing = { cwd: "/tmp", customTools: { keep: { execute: async () => "" } } };
    expect(withFlowshipSdkCustomTools(existing, "tok")).toBe(existing);
    const attached = withFlowshipSdkCustomTools({ cwd: "/tmp" }, "tok") as {
      cwd: string;
      customTools?: Record<string, { execute?: unknown }>;
    };
    expect(attached.customTools?.ask_user).toBeDefined();
  });

  it("合成 MCP 名是 custom-user-tools", () => {
    expect(FLOWSHIP_SDK_CUSTOM_TOOLS_SERVER).toBe("custom-user-tools");
  });

  it("notify_group_testers 与 share_to_group 职责分开", () => {
    const names = flowShipTools.map((t) => t.name);
    expect(names).toContain("notify_group_testers");
    expect(names).toContain("share_to_group");
    const notify = flowShipTools.find((t) => t.name === "notify_group_testers");
    const share = flowShipTools.find((t) => t.name === "share_to_group");
    expect(notify?.description).toContain("share_to_group");
    expect(share?.description).toContain("notify_group_testers");
    // failed / 防重语义必须写进描述，否则 agent 拿到 failed 会愣住不知道该不该重试
    expect(notify?.description).toContain("failed");
    expect(notify?.description).toContain("skipped_duplicate");
    // 去重只按 action：新一轮提测要走新 action（2026-11-18：原 action 里补发，新 MR 的通知被吞）
    expect(notify?.description).toContain("只按 action_id");
    expect(notify?.description).toContain("advance_next");
  });

  it("notify_group_testers：skipped_duplicate 附 hint 指路新 action；其它 outcome 原样不带 hint", () => {
    const dup = buildNotifyTestersResult("skipped_duplicate", "act_9");
    expect(dup).toMatchObject({ ok: true, outcome: "skipped_duplicate" });
    expect(dup.hint).toContain("act_9");
    expect(dup.hint).toContain("什么都没发");
    expect(dup.hint).toContain("按 action 去重");
    expect(dup.hint).toContain("advance_next");
    // 与工具描述同口径：skipped_duplicate 只说明占位还在——可能已发出，也可能是上次超时没能确认送达
    expect(dup.hint).toContain("可能已经发出");
    expect(dup.hint).toContain("没能确认送达");
    expect(dup.hint).toContain("去群里看一眼");

    for (const outcome of ["sent", "failed", "skipped_no_group", "skipped_bot_not_in_group"]) {
      expect(buildNotifyTestersResult(outcome, "act_9")).toEqual({ ok: true, outcome });
    }
  });

  it("notify_group_testers caller 不对 → 忽略", async () => {
    const notify = flowShipTools.find((t) => t.name === "notify_group_testers");
    const result = await notify!.handler(
      { task_id: "task-x", action_id: "act-1" },
      "not-the-owner",
    );
    const first = result.content[0];
    expect(first?.type === "text" ? first.text : "").toContain("接管");
  });
});
