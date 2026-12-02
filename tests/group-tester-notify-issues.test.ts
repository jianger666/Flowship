/**
 * 提测通知没送达时给属主留 info（B4-4 / Q12b-04）。
 *
 * 原来：`notify_group_testers` 除 sent 外（bot 不在群 / 测试人员都没邮箱 / 发送失败 / 超时）只把 outcome 回给 agent，
 * 写不写进 artifact 全看模型，事件流里没有任何痕迹，属主以为测试已被 @；`skipped_no_open_ids` 连没 @ 到的人名都不报。
 * 现在：这几种情形各留一条可操作的 info（提测通知是 ship 的最后一拍，之后没有人会再提醒测试，属主得知道要自己去 @）。
 *
 * 刻意仍然静默的：没群（不是每个任务都用群）、skipped_not_ship / lightweight / no_testers / conflicts / no_mrs / duplicate。
 *
 * 全部 mock 外部调用——禁止真调飞书。
 */
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionRecord, Task } from "@/lib/types";
import { __setFeishuGroupDepsForTest, FeishuGroupError, shareToRequirementGroup } from "@/lib/server/feishu-group";
import { MeegleError } from "@/lib/server/meegle-cli";

import { type CardCliReply, type FakeCardCli, installFakeCardCli } from "./helpers/fake-lark-card-cli";

process.env.FLOWSHIP_DATA_DIR = path.join(
  os.tmpdir(),
  `group-tester-notify-issues-${Date.now()}`,
  "data",
);

const {
  __resetTesterNotifyDedupForTest,
  __setGroupTesterNotifyDepsForTest,
  TESTER_NOTIFY_TIMEOUT_MS,
  notifyShipTestersInGroup,
  testerNotifyIssueText,
} = await import("@/lib/server/feishu-bridge/group-tester-notify");

const shipAction = (over: Partial<ActionRecord> = {}): ActionRecord =>
  ({
    id: "act-9",
    n: 3,
    type: "ship",
    status: "awaiting_ack",
    userInstruction: "",
    artifactPath: "actions/3-ship.md",
    startedAt: Date.now(),
    sideEffects: {
      mrs: [
        {
          repoPath: "/tmp/crm-web",
          mrUrl: "https://gitlab.example/crm-web/-/merge_requests/1",
          mrVersion: 1,
          branch: "feature/x",
          commitHash: "abc",
        },
      ],
    },
    ...over,
  }) as ActionRecord;

const taskOf = (action: ActionRecord, over: Partial<Task> = {}): Task =>
  ({
    id: "task-1",
    title: "登录优化",
    mode: "task",
    repoStatus: "developing",
    runStatus: "awaiting_user",
    currentActionId: action.id,
    repoPaths: ["/tmp/crm-web"],
    mrs: [],
    actions: [action],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    feishuStoryUrl: "https://project.feishu.cn/space/story/detail/10001",
    feishuTesterUserKeys: ["uk_zhang"],
    ...over,
  }) as unknown as Task;

const baseDeps = (over: Record<string, unknown> = {}) => ({
  getBoundGroupChatId: async () => "oc_req",
  decodeStory: async () => ({ workItemId: "10001", simpleName: "space" }),
  fetchRoleMembers: async () => [
    { userKey: "uk_zhang", email: "zhang@example.com", name: "张三" },
  ],
  searchUsers: async () => [],
  parseSearchMap: () => ({}),
  readRegistry: async () => ({
    "zhang@example.com": { openId: "ou_zhang", name: "张三" },
  }),
  shareToGroup: vi.fn(async () => ({ messageId: "om_n" })),
  warn: () => {},
  ...over,
});

beforeEach(() => {
  __resetTesterNotifyDedupForTest();
});

afterEach(() => {
  vi.useRealTimers();
  __resetTesterNotifyDedupForTest();
  __setGroupTesterNotifyDepsForTest(null);
  __setFeishuGroupDepsForTest(null);
});

describe("testerNotifyIssueText：每句 = 没发出去 + 为什么 + 现在该手动做什么", () => {
  it("bot 不在群：带 bot 名（有就带），请加回群并手动 @", () => {
    expect(testerNotifyIssueText({ kind: "bot_not_in_group", botLabel: "Flowship·甲" })).toBe(
      "提测通知没发出去：机器人「Flowship·甲」不在需求群里（可能被移出了群）。请把它加回群，并手动 @ 测试人员",
    );
    expect(testerNotifyIssueText({ kind: "bot_not_in_group" })).toBe(
      "提测通知没发出去：机器人不在需求群里（可能被移出了群）。请把它加回群，并手动 @ 测试人员",
    );
  });

  it("换不出邮箱：点名（顿号分隔）；没名字就泛称「测试人员」", () => {
    expect(testerNotifyIssueText({ kind: "no_identity", names: ["张三", "李四"] })).toBe(
      "提测通知没发出去：没能换出 张三、李四 的飞书邮箱（工作项角色里没有、user search 也没查到），无法 @。请手动 @ 他们",
    );
    expect(testerNotifyIssueText({ kind: "no_identity", names: [] })).toContain("没能换出 测试人员 的飞书邮箱");
  });

  it("群已解散 / 你已不在群里 / 发送失败 / 超时 / 准备失败", () => {
    expect(testerNotifyIssueText({ kind: "group_unreachable" })).toBe(
      "提测通知没发出去：需求群已解散或失效。请在「需求群」弹窗换绑 / 重建一个群，并手动 @ 测试人员",
    );
    expect(testerNotifyIssueText({ kind: "owner_not_in_group" })).toBe(
      "提测通知没发出去：你已不在需求群里。请先回到群里（或在「需求群」弹窗换绑），并手动 @ 测试人员",
    );
    expect(testerNotifyIssueText({ kind: "send_failed", reason: "net down" })).toBe(
      "提测通知发送失败（net down）。发送超时 / 没收到回执时，卡片可能其实已经发出，请先到需求群看一眼；没有的话请手动 @ 测试人员，或稍后重新提测",
    );
    expect(testerNotifyIssueText({ kind: "timeout" })).toBe(
      "提测通知超时，没能确认是否发出（可能已经发出，请到需求群看一眼）。没有的话请手动 @ 测试人员",
    );
    expect(testerNotifyIssueText({ kind: "prepare_failed", reason: "meegle down" })).toBe(
      "提测通知没能发出去（meegle down）。请手动 @ 测试人员",
    );
  });

  it("原因：折叠空白、超长截断到 200 字（带省略号）", () => {
    const text = testerNotifyIssueText({ kind: "send_failed", reason: "a\n\n  b\t c" });
    expect(text).toContain("（a b c）");
    const long = testerNotifyIssueText({ kind: "send_failed", reason: "x".repeat(500) });
    expect(long).toContain(`（${"x".repeat(199)}…）`);
    expect(long).not.toContain("x".repeat(200));
  });
});

describe("notifyShipTestersInGroup：失败类 outcome 给属主留 info", () => {
  it("测试人员都换不出邮箱：skipped_no_open_ids + 点名（展示名或 key），不发卡", async () => {
    const shareToGroup = vi.fn();
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(
      baseDeps({
        shareToGroup,
        fetchRoleMembers: async () => [{ userKey: "uk_a", name: "甲" }],
        readRegistry: async () => ({}),
      }),
    );
    const action = shipAction();
    await expect(
      notifyShipTestersInGroup(taskOf(action, { feishuTesterUserKeys: ["uk_a", "uk_b", "uk_a"] }), action, {
        emitInfo,
      }),
    ).resolves.toBe("skipped_no_open_ids");
    expect(shareToGroup).not.toHaveBeenCalled();
    expect(emitInfo).toHaveBeenCalledTimes(1);
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "no_identity", names: ["甲", "uk_b"] }));
  });

  it("没邮箱的两个人同名（key 不同）：info 里只点一次名，不写成「甲、甲」", async () => {
    const shareToGroup = vi.fn();
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(
      baseDeps({
        shareToGroup,
        fetchRoleMembers: async () => [
          { userKey: "uk_a", name: "甲" },
          { userKey: "uk_c", name: "甲" },
        ],
        readRegistry: async () => ({}),
      }),
    );
    const action = shipAction();
    await expect(
      notifyShipTestersInGroup(taskOf(action, { feishuTesterUserKeys: ["uk_a", "uk_c"] }), action, { emitInfo }),
    ).resolves.toBe("skipped_no_open_ids");
    expect(shareToGroup).not.toHaveBeenCalled();
    expect(emitInfo).toHaveBeenCalledTimes(1);
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "no_identity", names: ["甲"] }));
    expect(emitInfo).not.toHaveBeenCalledWith(testerNotifyIssueText({ kind: "no_identity", names: ["甲", "甲"] }));
  });

  it("没邮箱换不出身份的一次提测不占防重名额：之后换出来了可以正常发（原有行为不变）", async () => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(baseDeps({ fetchRoleMembers: async () => [], readRegistry: async () => ({}) }));
    const action = shipAction();
    const task = taskOf(action);
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("skipped_no_open_ids");
    __setGroupTesterNotifyDepsForTest(baseDeps());
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("sent");
    expect(emitInfo).toHaveBeenCalledTimes(2);
    expect(emitInfo).toHaveBeenLastCalledWith(expect.stringContaining("已在需求群 @ 张三"));
  });

  it("bot 不在群但 FeishuGroupError 没带 botLabel：info 里不编造 bot 名", async () => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(
      baseDeps({
        shareToGroup: async () => {
          throw new FeishuGroupError("bot_not_in_group", "群里还没有你的机器人", { chatId: "oc_req" });
        },
      }),
    );
    const action = shipAction();
    await expect(notifyShipTestersInGroup(taskOf(action), action, { emitInfo })).resolves.toBe(
      "skipped_bot_not_in_group",
    );
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "bot_not_in_group" }));
  });

  it("群已解散（group_unreachable）→ failed + 可操作的 info；你已不在群（owner_not_in_group）同理", async () => {
    for (const [code, kind] of [
      ["group_unreachable", "group_unreachable"],
      ["owner_not_in_group", "owner_not_in_group"],
    ] as const) {
      __resetTesterNotifyDedupForTest();
      const emitInfo = vi.fn();
      __setGroupTesterNotifyDepsForTest(
        baseDeps({
          shareToGroup: async () => {
            throw new FeishuGroupError(code, "不重要的原文", { chatId: "oc_req" });
          },
        }),
      );
      const action = shipAction();
      await expect(notifyShipTestersInGroup(taskOf(action), action, { emitInfo })).resolves.toBe("failed");
      expect(emitInfo).toHaveBeenCalledTimes(1);
      expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind }));
    }
  });

  it("其它发送失败 → failed + 带原因的 info；退坑照旧（可再调一次）", async () => {
    const emitInfo = vi.fn();
    const shareToGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("net down"))
      .mockResolvedValue({ messageId: "om_n" });
    __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
    const action = shipAction();
    const task = taskOf(action);
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("failed");
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "send_failed", reason: "net down" }));
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("sent");
    expect(shareToGroup).toHaveBeenCalledTimes(2);
    expect(emitInfo).toHaveBeenCalledTimes(2);
  });

  it("准备阶段失败（读注册表炸了）→ failed + prepare_failed 的 info", async () => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(
      baseDeps({
        readRegistry: async () => {
          throw new Error("registry unreadable");
        },
      }),
    );
    const action = shipAction();
    await expect(notifyShipTestersInGroup(taskOf(action), action, { emitInfo })).resolves.toBe("failed");
    expect(emitInfo).toHaveBeenCalledTimes(1);
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "prepare_failed", reason: "registry unreadable" }));
  });

  it("runNotify 里 try 之外抛出（未捕获）→ failed + prepare_failed，不抛", async () => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(baseDeps());
    const action = shipAction();
    const task = taskOf(action);
    Object.defineProperty(task, "feishuTesterUserKeys", {
      get() {
        throw new Error("getter exploded");
      },
    });
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("failed");
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "prepare_failed", reason: "getter exploded" }));
  });

  it("超时：failed + 「没能确认」的 info；后台那次随后真发出去时再写「已在需求群 @」（先说没能确认、再补一句已发出，不矛盾）", async () => {
    vi.useFakeTimers();
    const emitInfo = vi.fn();
    let release: (v: unknown) => void = () => {};
    const shareToGroup = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
    const action = shipAction();
    const pending = notifyShipTestersInGroup(taskOf(action), action, { emitInfo });
    await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
    await expect(pending).resolves.toBe("failed");
    expect(emitInfo).toHaveBeenCalledTimes(1);
    expect(emitInfo).toHaveBeenCalledWith(testerNotifyIssueText({ kind: "timeout" }));
    // 在途请求后来落卡了
    release({ messageId: "om_late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(emitInfo).toHaveBeenCalledTimes(2);
    expect(emitInfo).toHaveBeenLastCalledWith(expect.stringContaining("已在需求群 @ 张三"));
  });

  // 第 38 轮评审 P3-2：外层 30 秒超时先到、lark 单次超时（也是 30 秒）随后才抛——runNotify 的 catch 以前无条件退坑，
  // 函数头与 releaseNotify 都写着「超时占位不放」，agent 重调就可能双 @；测试标题也写「超时仍占位」、实际只测了发送失败
  describe("外层超时之后后台才抛错（占位语义）", () => {
    /** 发出去的那次调用一直挂着，返回 reject 它的句柄 */
    const hangingShare = () => {
      const handle: { fail: (e: unknown) => void; ok: (v: unknown) => void } = { fail: () => {}, ok: () => {} };
      const shareToGroup = vi.fn().mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            handle.ok = resolve;
            handle.fail = reject;
          }),
      );
      return { shareToGroup, handle };
    };

    it.each([
      ["普通 Error（lark-cli 子进程超时 / 回执丢了）", () => new Error("lark-cli timed out")],
      ["带码但结果不明的 FeishuGroupError（lark_error：lark 返回了错误，卡片未必没落）", () => new FeishuGroupError("lark_error", "lark-cli timed out")],
    ])("后台抛的是结果不明的错——%s：不退坑，重调 skipped_duplicate、shareToGroup 只调过一次；属主仍收到那句「发送失败（可能已发出）」", async (_label, makeErr) => {
      vi.useFakeTimers();
      const emitInfo = vi.fn();
      const { shareToGroup, handle } = hangingShare();
      __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
      const action = shipAction();
      const task = taskOf(action);
      const pending = notifyShipTestersInGroup(task, action, { emitInfo });
      await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
      await expect(pending).resolves.toBe("failed");
      handle.fail(makeErr());
      await vi.advanceTimersByTimeAsync(0);
      expect(emitInfo).toHaveBeenLastCalledWith(testerNotifyIssueText({ kind: "send_failed", reason: "lark-cli timed out" }));
      await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("skipped_duplicate");
      expect(shareToGroup).toHaveBeenCalledTimes(1);
    });

    it("后台抛的是「确定没发出去」的错误码（机器人不在群）：照常退坑——重调能再发，不会因为超时过一次就永远挡住", async () => {
      vi.useFakeTimers();
      const emitInfo = vi.fn();
      const { shareToGroup, handle } = hangingShare();
      shareToGroup.mockResolvedValue({ messageId: "om_retry" });
      __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
      const action = shipAction();
      const task = taskOf(action);
      const pending = notifyShipTestersInGroup(task, action, { emitInfo });
      await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
      await expect(pending).resolves.toBe("failed");
      handle.fail(new FeishuGroupError("bot_not_in_group", "x", { botLabel: "B" }));
      await vi.advanceTimersByTimeAsync(0);
      await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("sent");
      expect(shareToGroup).toHaveBeenCalledTimes(2);
    });

    it("后台那次随后成功落卡：占位照旧不放（重调 skipped_duplicate）", async () => {
      vi.useFakeTimers();
      const emitInfo = vi.fn();
      const { shareToGroup, handle } = hangingShare();
      __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
      const action = shipAction();
      const task = taskOf(action);
      const pending = notifyShipTestersInGroup(task, action, { emitInfo });
      await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
      await expect(pending).resolves.toBe("failed");
      handle.ok({ messageId: "om_late" });
      await vi.advanceTimersByTimeAsync(0);
      await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("skipped_duplicate");
      expect(shareToGroup).toHaveBeenCalledTimes(1);
    });

    it("没超时的发送失败照旧退坑（调用方正在等、这就是最终结果）：重调能再发", async () => {
      const shareToGroup = vi.fn().mockRejectedValueOnce(new Error("net down")).mockResolvedValue({ messageId: "om_2" });
      __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
      const action = shipAction();
      const task = taskOf(action);
      await expect(notifyShipTestersInGroup(task, action)).resolves.toBe("failed");
      await expect(notifyShipTestersInGroup(task, action)).resolves.toBe("sent");
      expect(shareToGroup).toHaveBeenCalledTimes(2);
    });

    it("没超时时即便错误标了「可能已发出」也照旧退坑（已披露的取舍：漏 @ 比极小概率双 @ 恶劣；要堵它得做 unconfirmed 状态，待产品定）", async () => {
      const shareToGroup = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new FeishuGroupError("lark_error", "lark-cli timed out"), { maybeDelivered: true }))
        .mockResolvedValue({ messageId: "om_2" });
      __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
      const action = shipAction();
      const task = taskOf(action);
      await expect(notifyShipTestersInGroup(task, action)).resolves.toBe("failed");
      await expect(notifyShipTestersInGroup(task, action)).resolves.toBe("sent");
      expect(shareToGroup).toHaveBeenCalledTimes(2);
    });
  });

  // 第 39 轮评审 P3-2：白名单只有 5 个码，漏掉 `meegle_*` / `lark_permission` 这类其实一条没发的错，重调只会得到 skipped_duplicate（文案还说「可能已发出」）；
  // 4 个码没有单独用例。现在：错误自带 `maybeDelivered`（shareToRequirementGroup 按「出自哪一步」标）时直接用，没带才按码兜底——每个码都有用例
  describe("外层超时之后才抛错：按「卡片有没有可能已落群」判是否退占位（第 39 轮评审 P3-2）", () => {
    /** 每个 FeishuGroupError 码的归类（Record 逼着新增码时在这里表态：tsc 会因缺键而红）：not_sent = 码本身就说明没落群，unknown = 结果不明 */
    const CLASS: Record<FeishuGroupError["code"], "not_sent" | "unknown"> = {
      no_story: "not_sent",
      meegle_not_installed: "not_sent",
      meegle_not_authed: "not_sent",
      meegle_error: "not_sent",
      lark_not_authed: "not_sent",
      lark_permission: "not_sent",
      lark_error: "unknown",
      bot_not_in_group: "not_sent",
      owner_not_in_group: "not_sent",
      group_unreachable: "not_sent",
      no_group: "not_sent",
      invalid_input: "not_sent",
    };

    /** 第一次调用挂着（外层 30 秒先超时），超时之后再让它抛 err；返回「重调一次」的结果与 shareToGroup 的调用次数 */
    const lateFailThenRetry = async (makeErr: () => unknown) => {
      vi.useFakeTimers();
      const emitInfo = vi.fn();
      let fail: (e: unknown) => void = () => {};
      const shareToGroup = vi
        .fn()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
        .mockResolvedValue({ messageId: "om_retry" });
      __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup }));
      const action = shipAction();
      const task = taskOf(action);
      const pending = notifyShipTestersInGroup(task, action, { emitInfo });
      await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
      await expect(pending).resolves.toBe("failed");
      fail(makeErr());
      await vi.advanceTimersByTimeAsync(0);
      const retry = await notifyShipTestersInGroup(task, action, { emitInfo });
      return { retry, calls: shareToGroup.mock.calls.length };
    };

    it.each(Object.entries(CLASS))("错误码 %s（没带 maybeDelivered，按码兜底）：%s", async (code, kind) => {
      const { retry, calls } = await lateFailThenRetry(() => new FeishuGroupError(code as FeishuGroupError["code"], "x", { chatId: "oc_req" }));
      if (kind === "not_sent") {
        expect(retry, `${code} 确定没落卡，超时之后才抛也该退占位、允许重调`).toBe("sent");
        expect(calls).toBe(2);
      } else {
        expect(retry, `${code} 结果不明，超时之后才抛不能退占位（否则重调可能双 @）`).toBe("skipped_duplicate");
        expect(calls).toBe(1);
      }
    });

    it("不是 FeishuGroupError 的普通错误 / 抛出非 Error 值，也没带标记 → 一律按结果不明：不退占位", async () => {
      for (const makeErr of [() => new Error("lark-cli timed out"), () => "字符串也能被 reject", () => null]) {
        __resetTesterNotifyDedupForTest();
        const { retry, calls } = await lateFailThenRetry(makeErr);
        expect(retry).toBe("skipped_duplicate");
        expect(calls).toBe(1);
      }
    });

    it("错误自带 maybeDelivered 时以它为准，压过错误码：lark_error 但 false（发卡片之前读群信息失败）→ 退占位；bot_not_in_group 但 true → 不退", async () => {
      const early = await lateFailThenRetry(() => Object.assign(new FeishuGroupError("lark_error", "读群信息失败"), { maybeDelivered: false }));
      expect(early).toEqual({ retry: "sent", calls: 2 });
      __resetTesterNotifyDedupForTest();
      const odd = await lateFailThenRetry(() => Object.assign(new FeishuGroupError("bot_not_in_group", "x"), { maybeDelivered: true }));
      expect(odd).toEqual({ retry: "skipped_duplicate", calls: 1 });
      __resetTesterNotifyDedupForTest();
      const plain = await lateFailThenRetry(() => Object.assign(new Error("别处抛的"), { maybeDelivered: false }));
      expect(plain).toEqual({ retry: "sent", calls: 2 });
    });

    // 跨层：不注入假的 shareToGroup，走真 shareToRequirementGroup（只桩外部调用），证明标记真的是它按「出自哪一步」标的、提测侧真的用上了
    describe("真 shareToRequirementGroup 驱动（只桩飞书 / meegle 调用）", () => {
      const wireReal = (over: Record<string, unknown> = {}) => {
        const sendCard = vi.fn().mockResolvedValue({ chat_id: "oc_req", message_id: "om_real", card_id: "c1" });
        __setFeishuGroupDepsForTest({
          fetchRoleMemberEmails: async () => [],
          readMemberRegistry: async () => ({ version: 1, members: {} }) as never,
          scheduleSelfRegister: () => {},
          fetchGroupType: async () => ({ value: "bind", groupId: "oc_req" }),
          decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
          fetchWorkitemName: async () => "登录优化",
          resolveSenderName: async () => "测试用户",
          getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
          probeAuthStatus: async () => ({ appId: "cli_self", userOpenId: "ou_me", botAvailable: true }),
          sendCard,
          ...over,
        } as never);
        __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup: shareToRequirementGroup }));
        return { sendCard };
      };

      /** 第一次调用挂在 `hangAt` 上，外层超时之后让它抛 err；重调时依赖恢复正常 */
      const run = async (hangAt: "fetchGroupType" | "sendCard", makeErr: () => unknown) => {
        vi.useFakeTimers();
        let fail: (e: unknown) => void = () => {};
        const hang = () => new Promise<never>((_resolve, reject) => { fail = reject; });
        const normalSend = { chat_id: "oc_req", message_id: "om_real", card_id: "c1" };
        const sendCard = vi.fn().mockResolvedValue(normalSend);
        const fetchGroupType = vi.fn().mockResolvedValue({ value: "bind", groupId: "oc_req" });
        if (hangAt === "sendCard") sendCard.mockImplementationOnce(hang);
        else fetchGroupType.mockImplementationOnce(hang);
        wireReal({ sendCard, fetchGroupType });
        const action = shipAction();
        const task = taskOf(action);
        const pending = notifyShipTestersInGroup(task, action, { emitInfo: vi.fn() });
        await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
        await expect(pending).resolves.toBe("failed");
        fail(makeErr());
        await vi.advanceTimersByTimeAsync(0);
        const retry = await notifyShipTestersInGroup(task, action, { emitInfo: vi.fn() });
        return { retry, sendCalls: sendCard.mock.calls.length };
      };

      it("发卡片那一步超时之后才抛 lark-cli 超时（结果不明）→ 不退占位：重调 skipped_duplicate、没有第二次 sendCard", async () => {
        const r = await run("sendCard", () => new Error("lark-cli timed out"));
        expect(r).toEqual({ retry: "skipped_duplicate", sendCalls: 1 });
      });

      it("发卡片之前（读群类型）超时之后才抛 meegle 错 → 确定没发出：退占位，重调真发出去了", async () => {
        const r = await run("fetchGroupType", () => new MeegleError("error", "meegle timed out"));
        expect(r).toEqual({ retry: "sent", sendCalls: 1 }); // 第一次根本没走到 sendCard；重调那次发了 1 张
      });

      it("发卡片之前的 lark_error（同一个码，但出在发卡片之前）→ 也退占位：不被「lark_error = 结果不明」一刀切", async () => {
        const r = await run("fetchGroupType", () => new Error("lark-cli exploded while reading chat info"));
        expect(r).toEqual({ retry: "sent", sendCalls: 1 });
      });

      it("发卡片被明确拒收（权限不足）超时之后才抛 → 退占位：重调能再发", async () => {
        const { LarkApiError } = await import("@/lib/server/feishu-bridge/types");
        const r = await run("sendCard", () => new LarkApiError("Access denied", { code: 99991672, permissionViolations: ["im:message"] }));
        expect(r).toEqual({ retry: "sent", sendCalls: 2 });
      });

      // 第 40 轮评审 P3-2：230025（消息体超长）是飞书对请求体的明确拒收（HTTP 400，消息没创建）——以前被一并算成「可能已发出」，重调只会得到 skipped_duplicate
      it("发卡片被飞书对请求体明确拒收（消息体超长 230025）超时之后才抛 → 退占位：重调能再发", async () => {
        const { LarkApiError } = await import("@/lib/server/feishu-bridge/types");
        const r = await run("sendCard", () => new LarkApiError("The length of the message content reaches its limit", { code: 230025 }));
        expect(r).toEqual({ retry: "sent", sendCalls: 2 });
      });

      // 对照：同一张官方错误码表里的 230049「消息正在发送中」不是拒收（在途那条随后会落群）——不能一刀切成「带业务码 = 没发出」，否则重调就双 @ 了
      it("飞书回「消息正在发送中」（230049，业务码但不是拒收）超时之后才抛 → 不退占位：重调 skipped_duplicate", async () => {
        const { LarkApiError } = await import("@/lib/server/feishu-bridge/types");
        const r = await run("sendCard", () => new LarkApiError("The message is being sent", { code: 230049 }));
        expect(r).toEqual({ retry: "skipped_duplicate", sendCalls: 1 });
      });

      // 再往里一层：连 sendCard 也不注入——走真的默认实现（建卡实体 → 发消息），只把 lark-cli 子进程换成假的。
      // 第 40 轮评审 P3-2：建卡那一步的失败 = 一定没发出去（建卡不往群里落消息），超时之后才抛也该退占位；发消息那一步的失败 = 结果不明，不退。
      describe("真默认 sendCard 驱动（只把 lark-cli 子进程换成假的）", () => {
        let cli: FakeCardCli | undefined;
        afterEach(() => {
          cli?.restore();
          cli = undefined;
        });

        /** 第一次调用在 `hangStage` 那一步挂住（lark-cli 没回），外层超时之后才让它以 `lateReply` 收尾；重调时 lark-cli 恢复正常 */
        const runDefault = async (
          hangStage: "create" | "send",
          lateReply: Exclude<CardCliReply, { kind: "hang" }>,
          /** 事后查 auth status 读到的 bot 可用性（默认可用）；`false` = 本机凭据恰好失效（第 41 轮评审 (c)） */
          { botAvailable = true }: { botAvailable?: boolean } = {},
        ) => {
          // 先装假 lark-cli（里面有一次真 fs.access）、再装假定时器
          cli = await installFakeCardCli(hangStage === "create" ? { create: [{ kind: "hang" }] } : { send: [{ kind: "hang" }] });
          vi.useFakeTimers();
          __setFeishuGroupDepsForTest({
            fetchRoleMemberEmails: async () => [],
            readMemberRegistry: async () => ({ version: 1, members: {} }) as never,
            scheduleSelfRegister: () => {},
            fetchGroupType: async () => ({ value: "bind", groupId: "oc_req" }),
            decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
            fetchWorkitemName: async () => "登录优化",
            resolveSenderName: async () => "测试用户",
            getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
            probeAuthStatus: async () => ({ appId: "cli_self", userOpenId: "ou_me", botAvailable }),
            // 故意不给 sendCard：走 defaultDeps 里真的默认实现
          } as never);
          __setGroupTesterNotifyDepsForTest(baseDeps({ shareToGroup: shareToRequirementGroup }));
          const action = shipAction();
          const task = taskOf(action);
          const pending = notifyShipTestersInGroup(task, action, { emitInfo: vi.fn() });
          await vi.advanceTimersByTimeAsync(TESTER_NOTIFY_TIMEOUT_MS + 1);
          await expect(pending).resolves.toBe("failed");
          cli.settleHang(lateReply);
          await vi.advanceTimersByTimeAsync(0);
          const retry = await notifyShipTestersInGroup(task, action, { emitInfo: vi.fn() });
          return { retry, calls: [...cli.calls] };
        };

        it.each<[string, Exclude<CardCliReply, { kind: "hang" }>]>([
          ["lark-cli 超时被杀", { kind: "killed" }],
          ["飞书拒收卡片（200860 卡片内容超限）", { kind: "reject", error: { code: 200860, message: "card content exceeds limit" } }],
        ])("建卡那一步挂住、外层超时之后才抛（%s）→ 一定没发出去：退占位，重调真发出去了", async (_label, lateReply) => {
          const r = await runDefault("create", lateReply);
          // 第一次：建卡（挂 → 迟到的失败）；重调：建卡 + 发消息各一次
          expect(r).toEqual({ retry: "sent", calls: ["create", "create", "send"] });
        });

        it("发消息那一步挂住、外层超时之后才抛 lark-cli 超时（结果不明）→ 不退占位：重调 skipped_duplicate、没有第二次建卡 / 发消息", async () => {
          const r = await runDefault("send", { kind: "killed" });
          expect(r).toEqual({ retry: "skipped_duplicate", calls: ["create", "send"] });
        });

        // 第 41 轮评审（b）：230025 / 230049 以前只在「注入的 sendCard」那一层测——这里走真的默认链（假 lark-cli 在发消息那一步迟到地回业务码）
        it("发消息那一步挂住、外层超时之后才被飞书对请求体明确拒收（消息体超长 230025）→ 一定没发出去：退占位，重调真发出去了", async () => {
          const r = await runDefault("send", { kind: "reject", error: { code: 230025, message: "The length of the message content reaches its limit" } });
          // 第一次：建卡 + 发消息（挂 → 迟到的拒收）；重调：建卡 + 发消息各一次
          expect(r).toEqual({ retry: "sent", calls: ["create", "send", "create", "send"] });
        });

        it("发消息那一步挂住、外层超时之后才回「消息正在发送中」（230049，在途那条随后会落群）→ 不退占位：重调 skipped_duplicate、没有第二次建卡 / 发消息", async () => {
          const r = await runDefault("send", { kind: "reject", error: { code: 230049, message: "The message is being sent" } });
          expect(r).toEqual({ retry: "skipped_duplicate", calls: ["create", "send"] });
        });

        // 第 41 轮评审 (c)：外层已超时、发消息那一步随后才抛 lark-cli 超时（结果不明），而这时本机凭据恰好失效（mapExternalError 事后查 auth status → bot 不可用）。
        // 以前：被映射成 lark_not_authed、算「明确拒收」→ maybeDelivered=false → 退占位 → agent 重调 → 第二条 @ 卡真的发出去（calls 里多出第二轮建卡 + 发消息；若第一条其实已落群 = 双 @）。
        it("发消息那一步挂住、外层超时之后才抛 lark-cli 超时，且本机凭据恰好失效（事后查出 bot 不可用）→ 仍按结果不明：不退占位，重调 skipped_duplicate（不双 @）", async () => {
          const r = await runDefault("send", { kind: "killed" }, { botAvailable: false });
          expect(r).toEqual({ retry: "skipped_duplicate", calls: ["create", "send"] });
        });

        // 对照：迟到的错误**本身**就明说没登录（lark-cli 的措辞）= 请求被拒、没落群 → 照常退占位、允许重调
        it("…对照：迟到的错误本身明说没登录（lark-cli 报 not logged in）、bot 也确实不可用 → 一定没发出去：退占位，重调真发出去了", async () => {
          const r = await runDefault(
            "send",
            { kind: "reject", error: { message: "not logged in: run `lark-cli auth login` first" } },
            { botAvailable: false },
          );
          expect(r).toEqual({ retry: "sent", calls: ["create", "send", "create", "send"] });
        });
      });
    });
  });

  it("emitInfo 抛 / 返回 rejected promise：不影响 outcome（info 写失败只吞掉）", async () => {
    const throwing = vi.fn(() => {
      throw new Error("event log full");
    });
    const rejecting = vi.fn(async () => {
      throw new Error("event log full");
    });
    for (const emitInfo of [throwing, rejecting]) {
      __resetTesterNotifyDedupForTest();
      __setGroupTesterNotifyDepsForTest(
        baseDeps({
          shareToGroup: async () => {
            throw new FeishuGroupError("bot_not_in_group", "x", { botLabel: "B" });
          },
        }),
      );
      const action = shipAction();
      await expect(notifyShipTestersInGroup(taskOf(action), action, { emitInfo })).resolves.toBe(
        "skipped_bot_not_in_group",
      );
      expect(emitInfo).toHaveBeenCalledTimes(1);
    }
  });

  it("不传 emitInfo：各分支都不抛", async () => {
    __setGroupTesterNotifyDepsForTest(
      baseDeps({
        shareToGroup: async () => {
          throw new Error("net down");
        },
      }),
    );
    const action = shipAction();
    await expect(notifyShipTestersInGroup(taskOf(action), action)).resolves.toBe("failed");
  });
});

describe("仍然静默的 outcome（不是失败，或本来就没打算发）", () => {
  const run = async (
    deps: Record<string, unknown>,
    over: { action?: Record<string, unknown>; task?: Partial<Task> } = {},
  ) => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(baseDeps(deps));
    const action = shipAction(over.action as Partial<ActionRecord> | undefined);
    const outcome = await notifyShipTestersInGroup(taskOf(action, over.task), action, { emitInfo });
    return { outcome, emitInfo };
  };

  it("没绑群：skipped_no_group，不留 info（不是每个任务都用群）", async () => {
    const { outcome, emitInfo } = await run({ getBoundGroupChatId: async () => null });
    expect(outcome).toBe("skipped_no_group");
    expect(emitInfo).not.toHaveBeenCalled();
  });

  it("发送时才发现没群 / 没关联工作项（no_group / no_story）：同样静默", async () => {
    for (const code of ["no_group", "no_story"] as const) {
      __resetTesterNotifyDedupForTest();
      const { outcome, emitInfo } = await run({
        shareToGroup: async () => {
          throw new FeishuGroupError(code, "x");
        },
      });
      expect(outcome).toBe("skipped_no_group");
      expect(emitInfo).not.toHaveBeenCalled();
    }
  });

  it("非 ship / 轻量任务 / 没配测试人员 / MR 有冲突 / 没有 MR：都静默", async () => {
    expect((await run({}, { action: { type: "review" } })).emitInfo).not.toHaveBeenCalled();
    expect((await run({}, { task: { feishuTesterUserKeys: [] } })).emitInfo).not.toHaveBeenCalled();
    expect(
      (
        await run(
          {},
          {
            action: {
              sideEffects: {
                mrs: [
                  {
                    repoPath: "/tmp/crm-web",
                    mrUrl: "https://gitlab.example/crm-web/-/merge_requests/1",
                    mrVersion: 1,
                    branch: "f",
                    commitHash: "a",
                    hasConflicts: true,
                  },
                ],
              },
            },
          },
        )
      ).emitInfo,
    ).not.toHaveBeenCalled();
    expect((await run({}, { action: { sideEffects: { mrs: [] } } })).emitInfo).not.toHaveBeenCalled();
  });

  it("重复调用（已发过）：skipped_duplicate，不再留 info", async () => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(baseDeps());
    const action = shipAction();
    const task = taskOf(action);
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("sent");
    emitInfo.mockClear();
    await expect(notifyShipTestersInGroup(task, action, { emitInfo })).resolves.toBe("skipped_duplicate");
    expect(emitInfo).not.toHaveBeenCalled();
  });

  it("sent 路径文案不变：已在需求群 @ 张三（卡片 @）", async () => {
    const emitInfo = vi.fn();
    __setGroupTesterNotifyDepsForTest(baseDeps());
    const action = shipAction();
    await expect(notifyShipTestersInGroup(taskOf(action), action, { emitInfo })).resolves.toBe("sent");
    expect(emitInfo).toHaveBeenCalledTimes(1);
    expect(emitInfo).toHaveBeenCalledWith("已在需求群 @ 张三（卡片 @）");
  });
});
