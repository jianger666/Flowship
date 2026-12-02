/**
 * advance_next 工具 handler（flowship-tools.ts）：登记前的状态闸（授权由 AI 按提示词自己判断，不核对原话）。
 *
 * 真实 task-fs（临时数据目录）+ 真实事件落盘；不起 agent、不碰飞书、不调 advanceTask
 * （触发侧见 advance-chain-runner.test.ts）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskMetaV06 } from "@/lib/server/task-fs-core";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-advance-next-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const { writeMeta } = await import("@/lib/server/task-fs-core");
const { setChatTaskActionHandler } = await import("@/lib/server/chat-pending");
const { flowShipTools } = await import("@/lib/server/flowship-tools");
const customActionFs = await import("@/lib/server/custom-action-fs");
const { writeEventAndPublish, getTaskOpGeneration, revokeTaskOps } = await import(
  "@/lib/server/task-stream"
);
const { getTaskWithTailEvents } = await import("@/lib/server/task-fs");
const chain = await import("@/lib/server/advance-chain");
const runner = await import("@/lib/server/advance-chain-runner");
const { NON_OWNER_TURN_ALLOWED_TOOLS } = await import("@/lib/group-non-owner-prompt");

// 先把「启动恢复」跑掉：它会把盘上没人持有的 running action 收成 error，首个用例会被它误伤
await getTaskWithTailEvents("t-boot-recovery-warmup", 1);

const def = flowShipTools.find((t) => t.name === "advance_next");
if (!def) throw new Error("advance_next tool missing");

// 每个用例一个新任务：事件落盘在临时目录里会累积，复用同一个任务会让上一条用例的残留串进这一条
let TASK = "";
let seq = 0;
const TOK = "tok-adv-next";

const mkAction = (over: Record<string, unknown>) => ({
  id: "a1",
  n: 1,
  type: "build",
  status: "running",
  userInstruction: "",
  artifactPath: "actions/1-build.md",
  startedAt: Date.now(),
  endedAt: null,
  ...over,
});

const setupTask = async (over: Record<string, unknown> = {}) => {
  await writeMeta({
    id: TASK,
    title: "advance-next",
    mode: "task",
    repoStatus: "developing",
    runStatus: "running",
    currentActionId: "a1",
    actions: [mkAction({})],
    mrs: [],
    repoPaths: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as unknown as TaskMetaV06);
};

/** 换一个全新任务（同一任务反复 writeMeta 会撞读缓存，覆盖场景一律另起任务） */
const freshTask = async (over: Record<string, unknown> = {}) => {
  setChatTaskActionHandler(TASK, null);
  TASK = `t-adv-next-${++seq}`;
  setChatTaskActionHandler(TASK, (async () => {}) as never, TOK);
  await setupTask(over);
};

const userSays = (text: string, meta?: Record<string, unknown>) =>
  writeEventAndPublish(TASK, {
    kind: "user_reply",
    text,
    ...(meta ? { meta } : {}),
  });

const call = async (args: Record<string, unknown>, token: string | undefined | null = TOK) => {
  const r = await def.handler({ task_id: TASK, ...args }, token ?? undefined);
  return JSON.parse((r.content[0] as { text: string }).text) as {
    ok: boolean;
    error?: string;
    hint?: string;
  };
};

beforeEach(async () => {
  chain.__resetAdvanceChainStateForTest();
  TASK = `t-adv-next-${++seq}`;
  setChatTaskActionHandler(TASK, (async () => {}) as never, TOK);
  await setupTask();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setChatTaskActionHandler(TASK, null);
});

afterAll(() => {
  runner.__uninstallAdvanceChainConsumerForTest();
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("advance_next：登记成功路径", () => {
  it("用户在输入条说过 → 登记；记下 from action / opGen / 目标，装好订阅，落一条「已记下」提示", async () => {
    await userSays("这块先改一下，改完直接复核一遍，不用再问我");
    const r = await call({
      action: "review",
      user_words: "改完直接复核一遍",
      instruction: "重点看登录页",
    });
    expect(r.ok).toBe(true);
    expect(r.hint).toContain("结束本轮");

    const c = chain.peekAdvanceChain(TASK);
    expect(c).toMatchObject({
      taskId: TASK,
      fromActionId: "a1",
      actionType: "review",
      instruction: "重点看登录页",
      userWords: "改完直接复核一遍",
      opGen: getTaskOpGeneration(TASK),
    });
    expect(runner.__isAdvanceChainConsumerInstalledForTest()).toBe(true);

    const t = await getTaskWithTailEvents(TASK, 50);
    const note = t!.events.find((e) => e.meta?.subkind === "auto_advance");
    expect(note?.kind).toBe("info");
    expect(note?.actionId).toBe("a1");
    expect(note?.text).toContain("AI 称依据：「改完直接复核一遍」");
    expect(note?.text).toContain("复核");
  });

  it("opGen 取登记当时的 admission token（停止过的任务不是 0）：之后再停一次它就对不上、链不会触发", async () => {
    revokeTaskOps(TASK);
    const gen = getTaskOpGeneration(TASK);
    expect(gen).toBeGreaterThan(0);
    await userSays("做完直接复核");
    expect((await call({ action: "review", user_words: "做完直接复核" })).ok).toBe(true);
    expect(chain.peekAdvanceChain(TASK)?.opGen).toBe(gen);
  });

  it("当前 action 已交卷（awaiting_ack）时登记也行（交卷在先、登记在后是推荐顺序）", async () => {
    await freshTask({ actions: [mkAction({ status: "awaiting_ack" })] });
    await userSays("做完直接复核");
    expect((await call({ action: "review", user_words: "做完直接复核" })).ok).toBe(true);
  });

  it("聊天里登记：任务当前没有 action（还没推进过）→ 照样登记，起点记为 null；提示事件不挂 action、说「这一轮说完后」", async () => {
    await freshTask({ currentActionId: null, actions: [], runStatus: "running" });
    const r = await call({ action: "plan", instruction: "先出个方案" });
    expect(r.ok).toBe(true);
    expect(r.hint).toContain("没有就直接说完收尾");

    expect(chain.peekAdvanceChain(TASK)).toMatchObject({
      taskId: TASK,
      fromActionId: null,
      actionType: "plan",
      instruction: "先出个方案",
      opGen: getTaskOpGeneration(TASK),
    });
    expect(runner.__isAdvanceChainConsumerInstalledForTest()).toBe(true);

    const t = await getTaskWithTailEvents(TASK, 50);
    const note = t!.events.find((e) => e.meta?.subkind === "auto_advance");
    expect(note?.kind).toBe("info");
    expect(note?.actionId).toBeUndefined();
    expect(note?.text).toContain("这一轮说完后");
    expect(note?.text).toContain("AI 判断你需要这一步");
  });

  it("聊天里登记：上一个 action 已完结（completed，用户 ack 过）→ 也行，起点就是它", async () => {
    await freshTask({ actions: [mkAction({ status: "completed" })] });
    expect((await call({ action: "build", instruction: "按方案实现" })).ok).toBe(true);
    expect(chain.peekAdvanceChain(TASK)).toMatchObject({ fromActionId: "a1", actionType: "build" });
  });

  it("重复登记 → 覆盖旧的，hint 里说明", async () => {
    await userSays("改完直接复核，有问题就自己改");
    expect((await call({ action: "review", user_words: "改完直接复核" })).ok).toBe(true);
    const r = await call({ action: "build", user_words: "有问题就自己改" });
    expect(r.ok).toBe(true);
    expect(r.hint).toContain("覆盖");
    expect(chain.peekAdvanceChain(TASK)?.actionType).toBe("build");
  });

  it("dev 带了 dev_push_mode → 记进链里", async () => {
    await userSays("做完联调直推");
    expect(
      (await call({ action: "dev", user_words: "做完联调直推", dev_push_mode: "direct" })).ok,
    ).toBe(true);
    expect(chain.peekAdvanceChain(TASK)).toMatchObject({ actionType: "dev", devPushMode: "direct" });
  });

  it("user_words 可选：不带也能登记；提示事件如实说是 AI 判断的，不编造用户原话", async () => {
    const r = await call({ action: "review" });
    expect(r.ok).toBe(true);
    expect(chain.peekAdvanceChain(TASK)).toMatchObject({ actionType: "review", userWords: "" });

    const t = await getTaskWithTailEvents(TASK, 50);
    const note = t!.events.find((e) => e.meta?.subkind === "auto_advance");
    expect(note?.text).toContain("AI 判断你需要这一步");
    expect(note?.text).not.toContain("按你的话");
  });

  it("不再核对原话（第一期取舍：授权由 AI 按提示词自己判断）：转述 / 只有群里说过，ship 也照样登记", async () => {
    await userSays("改完直接提测", { source: "feishu_group", groupSenderOpenId: "ou_x" });
    const r = await call({ action: "ship", user_words: "用户希望完成后自动提测" });
    expect(r.ok).toBe(true);
    expect(chain.peekAdvanceChain(TASK)).toMatchObject({
      actionType: "ship",
      userWords: "用户希望完成后自动提测",
    });
  });
});

describe("advance_next：拒绝路径（都不登记）", () => {
  const expectNotRegistered = () => expect(chain.peekAdvanceChain(TASK)).toBeNull();

  it("caller 对不上 → JSON {ok:false}（不是纯文本）", async () => {
    await userSays("改完直接复核");
    const r = await call({ action: "review", user_words: "改完直接复核" }, "wrong-tok");
    expect(r.ok).toBe(false);
    expectNotRegistered();
    expect((await call({ action: "review", user_words: "改完直接复核" }, null)).ok).toBe(false);
  });

  it("user_words 超长 → 拒绝（只写依据的那一句，不要整段粘贴）", async () => {
    const r = await call({
      action: "review",
      user_words: "字".repeat(chain.ADVANCE_CHAIN_WORDS_MAX + 1),
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("user_words");
    expectNotRegistered();
  });

  it("入参不合规：dev 缺 dev_push_mode / custom 缺 id / 非法 action", async () => {
    await userSays("做完联调，做完走自定义流程");
    expect((await call({ action: "dev", user_words: "做完联调" })).ok).toBe(false);
    expect((await call({ action: "custom", user_words: "做完走自定义流程" })).ok).toBe(false);
    expect((await call({ action: "nope", user_words: "做完联调" })).ok).toBe(false);
    expect((await call({})).ok).toBe(false);
    expectNotRegistered();
  });

  it("自定义 action 定义不存在 / 是旧格式 → 拒绝", async () => {
    await userSays("做完走自定义流程");
    const missing = await call({
      action: "custom",
      custom_action_id: "ca_missing",
      user_words: "做完走自定义流程",
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("不存在");

    vi.spyOn(customActionFs, "getCustomAction").mockResolvedValue({
      id: "ca_old",
      label: "老流程",
      legacyPlaybook: true,
    } as never);
    const legacy = await call({
      action: "custom",
      custom_action_id: "ca_old",
      user_words: "做完走自定义流程",
    });
    expect(legacy.ok).toBe(false);
    expect(legacy.error).toContain("旧格式");
    expectNotRegistered();
  });

  it("自定义 action 正常 → 登记，提示事件里用定义的 label", async () => {
    await userSays("做完走自定义流程");
    vi.spyOn(customActionFs, "getCustomAction").mockResolvedValue({
      id: "ca_1",
      label: "我的提测流",
    } as never);
    const r = await call({
      action: "custom",
      custom_action_id: "ca_1",
      user_words: "做完走自定义流程",
    });
    expect(r.ok).toBe(true);
    const t = await getTaskWithTailEvents(TASK, 50);
    expect(t!.events.some((e) => e.text.includes("我的提测流"))).toBe(true);
  });

  describe("custom_action_id 宽松解析：用户嘴里的名字 / skill 名也能对上（用户说「上线审查一下」那次，模型只知道名字、没推起来）", () => {
    const releaseReview = {
      id: "app:release-review",
      label: "上线审查",
      skill: "release-review",
    };

    it("填 label → 对上、登记的是规范 id，提示事件用 label", async () => {
      await userSays("https://x.feishu.cn/wiki/abc\n上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([releaseReview] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "上线审查",
        user_words: "上线审查一下",
        instruction: "https://x.feishu.cn/wiki/abc",
      });
      expect(r.ok).toBe(true);
      expect(chain.peekAdvanceChain(TASK)).toMatchObject({
        actionType: "custom",
        customActionId: "app:release-review",
        instruction: "https://x.feishu.cn/wiki/abc",
      });
      const t = await getTaskWithTailEvents(TASK, 50);
      expect(t!.events.some((e) => e.text.includes("上线审查"))).toBe(true);
    });

    it("填 skill 名 → 对上；skill 名优先于 label（同一个词既是某 skill 名又是别家 label 时不串）", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([
        releaseReview,
        { id: "app:other", label: "release-review", skill: "other" },
      ] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "release-review",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(true);
      expect(chain.peekAdvanceChain(TASK)?.customActionId).toBe("app:release-review");
    });

    it("同名对上多个 → 不替它挑，报歧义并列出完整 id，不登记", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([
        releaseReview,
        { id: "team:release-review-2", label: "上线审查", skill: "release-review-2" },
      ] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "上线审查",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("app:release-review");
      expect(r.error).toContain("team:release-review-2");
      expectNotRegistered();
    });

    it("旧格式（legacyPlaybook）不参与按名字匹配；对不上 → 「不存在」", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([
        { id: "ca_old", label: "上线审查", skill: "", legacyPlaybook: "旧正文" },
      ] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "上线审查",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("不存在");
      expectNotRegistered();
    });

    it("完整 id 直接命中时不查列表（原行为不变）", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "getCustomAction").mockResolvedValue(releaseReview as never);
      const listSpy = vi.spyOn(customActionFs, "listCustomActions");
      const r = await call({
        action: "custom",
        custom_action_id: "app:release-review",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(true);
      expect(listSpy).not.toHaveBeenCalled();
    });
  });

  describe("对不上 / 漏填 custom_action_id：报错附当前可推进的清单（模型只知道用户嘴里的名字，光说「不存在」它只会放弃）", () => {
    const fixBug = { id: "app:fix-bug", label: "改bug", skill: "fix-bug" };
    const releaseReview = {
      id: "app:release-review",
      label: "上线审查",
      skill: "release-review",
    };
    const legacy = { id: "ca_old", label: "老流程", skill: "", legacyPlaybook: "旧正文" };

    it("名字对不上（「改 bug」≠「改bug」）→ 报错列出清单（label + 完整 id）和「重试一次」指引；旧格式不在清单里；不登记", async () => {
      await userSays("改 bug 一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([
        fixBug,
        releaseReview,
        legacy,
      ] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "改 bug",
        user_words: "改 bug 一下",
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("不存在");
      expect(r.error).toContain("「改bug」(app:fix-bug)");
      expect(r.error).toContain("「上线审查」(app:release-review)");
      expect(r.error).toContain("重试一次");
      expect(r.error).not.toContain("老流程");
      expectNotRegistered();
    });

    it("照清单里的 id 重试一次 → 登记成功（报错 → 重试 的完整闭环）", async () => {
      await userSays("改 bug 一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([fixBug, releaseReview] as never);
      vi.spyOn(customActionFs, "getCustomAction").mockImplementation((async (id: string) =>
        id === fixBug.id ? fixBug : null) as never);
      const first = await call({
        action: "custom",
        custom_action_id: "改 bug",
        user_words: "改 bug 一下",
      });
      expect(first.ok).toBe(false);
      expectNotRegistered();

      const second = await call({
        action: "custom",
        custom_action_id: "app:fix-bug",
        user_words: "改 bug 一下",
      });
      expect(second.ok).toBe(true);
      expect(chain.peekAdvanceChain(TASK)?.customActionId).toBe("app:fix-bug");
    });

    it("清单是空的 → 明说当前没有可推进的自定义 action、让它别再试", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([legacy] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "上线审查",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("当前没有可推进的自定义 action");
      expect(r.error).toContain("不用重试");
      expectNotRegistered();
    });

    it("清单读不出来（读盘失败）→ 只给原话，绝不说「当前没有」（不能把读盘故障说成没配置）", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockRejectedValue(new Error("EIO"));
      const r = await call({
        action: "custom",
        custom_action_id: "上线审查",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(false);
      expect(r.error).toBe("自定义 action 定义不存在：上线审查");
      expectNotRegistered();
    });

    it("action=custom 漏填 custom_action_id → 报错同样附清单", async () => {
      await userSays("跑一下自定义流程");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([fixBug, releaseReview] as never);
      const r = await call({ action: "custom", user_words: "跑一下自定义流程" });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("custom_action_id");
      expect(r.error).toContain("「改bug」(app:fix-bug)");
      expect(r.error).toContain("「上线审查」(app:release-review)");
      expectNotRegistered();
    });

    it("别的入参错误（即便 action=custom 也没填 id）不附清单：只有「漏填 id」那条报错才附", async () => {
      await userSays("跑一下自定义流程");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([fixBug] as never);
      const r = await call({ action: "custom", user_words: "x".repeat(301) });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("user_words");
      expect(r.error).not.toContain("当前可推进的自定义 action");
      expectNotRegistered();
    });

    it("命中多个（歧义）的报错保持原样、不附清单（它已经列了候选 id）", async () => {
      await userSays("上线审查一下");
      vi.spyOn(customActionFs, "listCustomActions").mockResolvedValue([
        releaseReview,
        { id: "team:release-review-2", label: "上线审查", skill: "release-review-2" },
      ] as never);
      const r = await call({
        action: "custom",
        custom_action_id: "上线审查",
        user_words: "上线审查一下",
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("对上了多个");
      expect(r.error).not.toContain("当前可推进的自定义 action");
      expectNotRegistered();
    });
  });

  it("对话型任务 / 当前 action 出错或被取消 → 拒绝；用户话已备好，确认是状态闸在拦", async () => {
    const reject = async (over: Record<string, unknown>) => {
      await freshTask(over);
      await userSays("做完直接复核");
      const r = await call({ action: "review", user_words: "做完直接复核" });
      expectNotRegistered();
      return r;
    };
    expect((await reject({ mode: "chat" })).error).toContain("对话型");
    expect((await reject({ actions: [mkAction({ status: "error" })] })).error).toContain("没有进行中");
    expect((await reject({ actions: [mkAction({ status: "cancelled" })] })).error).toContain("没有进行中");
  });

  it("任务不存在 → 拒绝（caller 已登记但任务读不到）", async () => {
    setChatTaskActionHandler("t-no-such", (async () => {}) as never, TOK);
    try {
      const r = await def.handler(
        { task_id: "t-no-such", action: "review", user_words: "做完直接复核" },
        TOK,
      );
      const body = JSON.parse((r.content[0] as { text: string }).text);
      expect(body.ok).toBe(false);
      expect(body.error).toContain("任务不存在");
      expect(chain.peekAdvanceChain("t-no-such")).toBeNull();
    } finally {
      setChatTaskActionHandler("t-no-such", null);
    }
  });

  it("连续自动推进已达上限 → 登记时就拒，告诉它让用户自己推进", async () => {
    await userSays("做完直接复核");
    for (let i = 0; i < chain.ADVANCE_CHAIN_MAX_AUTO_STEPS; i++) chain.bumpAutoAdvanceSteps(TASK);
    const r = await call({ action: "review", user_words: "做完直接复核" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("自己推进");
    expectNotRegistered();
    // 人手推进清零后恢复
    chain.resetAutoAdvanceSteps(TASK);
    expect((await call({ action: "review", user_words: "做完直接复核" })).ok).toBe(true);
  });
});

describe("advance_next：工具面", () => {
  it("非属主轮次的白名单里没有它（群里非属主一轮不可能登记自动推进）", () => {
    expect(NON_OWNER_TURN_ALLOWED_TOOLS).not.toContain("advance_next");
  });

  it("描述把规矩讲清：外部动作明说才直接登记、依据可选不核对、不在本轮里自己跑下一步、上限", () => {
    expect(def.description).toContain("外部动作");
    expect(def.description).toContain("用户明说才直接登记");
    expect(def.description).toContain("user_words（可选）");
    expect(def.description).toContain("不要自己去跑下一步");
    expect(def.description).toContain(String(chain.ADVANCE_CHAIN_MAX_AUTO_STEPS));
    // 旧版「逐字引用 / 没说过就不要用」的硬要求已撤
    expect(def.description).not.toContain("逐字引用");
    expect(def.description).not.toContain("用户没说过就不要用");
  });

  it("schema：user_words 不是必填，task_id / action 是", () => {
    const required = (def.parameters as { required?: string[] }).required ?? [];
    expect(required).toContain("task_id");
    expect(required).toContain("action");
    expect(required).not.toContain("user_words");
  });

  it("失败回包是 {ok:false} JSON：tool-result-persist 据此判失败、不亮绿勾", async () => {
    const { resolveToolResultStatus } = await import("@/lib/server/tool-result-persist");
    const bad = await def.handler({ task_id: TASK, action: "nope" }, TOK);
    expect(resolveToolResultStatus("done", "advance_next", bad)).toBe("error");
    expect(
      resolveToolResultStatus("done", "mcp:custom-user-tools:advance_next", {
        status: "ok",
        value: { content: [{ text: { text: JSON.stringify({ ok: false, error: "x" }) } }] },
      }),
    ).toBe("error");
  });
});
