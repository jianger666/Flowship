/**
 * feishu-group：幂等查群 / 建群 bind（含按注册表拉人拉 bot）/ 并发双建收敛 /
 * bot 不在群引导。全部 mock 外部调用——禁止真调飞书建群 / 发消息。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLarkPlatformForTest, type LarkAuthStatus } from "@/lib/server/feishu-bridge/lark-api";
import { LarkApiError } from "@/lib/server/feishu-bridge/types";
import { MeegleError } from "@/lib/server/meegle-cli";
import type { Task } from "@/lib/types";
import {
  __resetUnpersistedGroupsForTest,
  __setFeishuGroupDepsForTest,
  atEmailTag,
  NO_BOUND_GROUP_TOOL_MESSAGE,
  buildShareCardJson,
  buildShareDocFilename,
  ensureRequirementGroup,
  FeishuGroupError,
  type FeishuGroupDeps,
  isBotNotInGroupSendError,
  resolveBotDisplayLabel,
  resolveShareAts,
  shareToRequirementGroup,
  truncateShareContent,
} from "@/lib/server/feishu-group";
import {
  buildSelectionShareInput,
  prepareShareContent,
} from "@/lib/share-to-group";
import {
  emptyGroupMemberRegistry,
  GROUP_MEMBERS_VERSION,
  type GroupMemberRegistry,
} from "@/lib/server/feishu-group-registry";
import {
  AUTH_STATUS_BOT_UNAVAILABLE,
  type CardCliReply,
  type FakeCardCli,
  installFakeCardCli,
  type SpawnErrorCode,
} from "./helpers/fake-lark-card-cli";

// ensureRequirementGroup 建群成功后会动态 import group-route（它连着 task-runner，模块图很重）去清群反查缓存。
// 冷导入在整机高负载时（全量并行跑 / 别的任务占着 CPU，实测 load 50 上下）能超过单条用例默认的 5 秒，
// 表现为「建群那几条偶发 Test timed out」——先在 beforeAll 里热好（给足时间），用例本身只测逻辑。
beforeAll(async () => {
  await import("@/lib/server/feishu-bridge/group-route");
}, 120_000);

afterEach(() => {
  __setFeishuGroupDepsForTest(null);
  __resetUnpersistedGroupsForTest();
});

/**
 * 建群路径的注册表相关依赖默认桩：无角色成员 + 空注册表 = 老行为（只拉发起人）。
 * 不桩的话默认实现会真去打 meegle。
 */
const noRegistryDeps = {
  fetchRoleMemberEmails: async () => [],
  readMemberRegistry: async () => emptyGroupMemberRegistry(),
  scheduleSelfRegister: () => {},
};

const registryOf = (
  members: GroupMemberRegistry["members"],
): GroupMemberRegistry => ({ version: GROUP_MEMBERS_VERSION, members });

/**
 * kind=artifact 会在卡片之后再发一条 md 文件消息——不桩的话默认实现会真去落临时盘 +
 * 起 lark-cli。凡是分享整份产物的用例都要带上这个桩。
 */
const stubDoc = () =>
  vi.fn().mockResolvedValue({ chat_id: "oc_x", message_id: "om_doc" });

type CardElement = Record<string, unknown> & { tag?: string };

/** 取卡片 body.elements（断言 element_id / 按钮结构用） */
const collectElements = (card: Record<string, unknown>): CardElement[] =>
  ((card.body as { elements?: CardElement[] })?.elements ?? []);

const baseTask = (over: Partial<Task> = {}): Task =>
  ({
    id: "t1",
    title: "登录优化",
    repoStatus: "in_progress",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: ["/tmp/repo"],
    feishuStoryUrl: "https://project.feishu.cn/space/story/detail/10001",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  }) as Task;

describe("ensureRequirementGroup", () => {
  it("幂等查群：项目群 bind group_id → 直接返回（只读不写）", async () => {
    const fetchGroupType = vi.fn().mockResolvedValue({
      value: "bind",
      groupId: "oc_exist",
    });
    const createChat = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType,
      createChat,
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
    });

    const r = await ensureRequirementGroup(baseTask());
    expect(r).toEqual({ chatId: "oc_exist", created: false, source: "project" });
    expect(createChat).not.toHaveBeenCalled();
  });

  describe("日常任务（没有飞书链接）", () => {
    const daily = (over: Partial<Task> = {}): Task =>
      baseTask({ feishuStoryUrl: undefined, title: "修登录页", ...over });

    it("没有本地关联：群名用任务标题、只拉本人，不读工作项（项目群回落 / 工作项名 / 角色成员都不碰），新群记本任务本地", async () => {
      const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_daily" });
      const persistLocalGroup = vi.fn().mockResolvedValue(undefined);
      const fetchGroupType = vi.fn();
      const fetchWorkitemName = vi.fn();
      const fetchRoleMemberEmails = vi.fn();
      const decodeUrl = vi.fn();
      __setFeishuGroupDepsForTest({
        ...noRegistryDeps,
        fetchRoleMemberEmails,
        fetchGroupType,
        fetchWorkitemName,
        decodeUrl,
        createChat,
        getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      });

      const r = await ensureRequirementGroup(daily(), { persistLocalGroup });

      expect(r).toEqual({ chatId: "oc_daily", created: true, source: "task", chatName: "修登录页需求群" });
      expect(createChat).toHaveBeenCalledWith({ name: "修登录页需求群", userIdList: ["ou_me"] });
      expect(persistLocalGroup).toHaveBeenCalledWith("oc_daily", "修登录页需求群");
      expect(fetchGroupType).not.toHaveBeenCalled();
      expect(fetchWorkitemName).not.toHaveBeenCalled();
      expect(fetchRoleMemberEmails).not.toHaveBeenCalled();
      expect(decodeUrl).not.toHaveBeenCalled();
    });

    it("已有本地关联：直接复用，不建群", async () => {
      const createChat = vi.fn();
      __setFeishuGroupDepsForTest({ ...noRegistryDeps, createChat, fetchGroupType: vi.fn() });
      const r = await ensureRequirementGroup(
        daily({ feishuGroupChatId: "oc_have", feishuGroupChatName: "已有群" }),
        { persistLocalGroup: async () => undefined },
      );
      expect(r).toMatchObject({ chatId: "oc_have", created: false, source: "task", chatName: "已有群" });
      expect(createChat).not.toHaveBeenCalled();
    });

    it("没群且不许建（allowCreate:false，自动播报 / 提测 @）→ no_group，仍不建群", async () => {
      const createChat = vi.fn();
      __setFeishuGroupDepsForTest({ ...noRegistryDeps, createChat });
      await expect(
        ensureRequirementGroup(daily(), { allowCreate: false, persistLocalGroup: async () => undefined }),
      ).rejects.toMatchObject({ code: "no_group" });
      expect(createChat).not.toHaveBeenCalled();
    });

    it("标题也是空的 → 群名退到任务 id（不会建出一个光杆「需求群」）", async () => {
      const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_x" });
      __setFeishuGroupDepsForTest({
        ...noRegistryDeps,
        createChat,
        getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      });
      await ensureRequirementGroup(daily({ title: "  ", id: "t_abc" }), {
        persistLocalGroup: async () => undefined,
      });
      expect(createChat).toHaveBeenCalledWith({ name: "t_abc需求群", userIdList: ["ou_me"] });
    });
  });

  it("注册表没人命中：建群只拉发起人本人、不带 bot_id_list", async () => {
    const warnings: string[] = [];
    // 新语义只读工作项一次（无 bind、无回读）；多余的 once 值留着无害
    const fetchGroupType = vi.fn().mockResolvedValueOnce({ value: "disabled" });
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_mine" });
    const persistLocalGroup = vi.fn().mockResolvedValue(undefined);
    const fetchWorkitemName = vi.fn().mockResolvedValue("登录优化");

    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType,
      createChat,
      fetchWorkitemName,
      warn: (m) => warnings.push(m),
      getBotInfo: async () => ({
        appId: "cli_self",
        ownerOpenId: "ou_me",
        appName: "我的Bot",
      }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
    });

    const r = await ensureRequirementGroup(baseTask(), { persistLocalGroup });
    expect(r).toEqual({
      chatId: "oc_mine",
      created: true,
      source: "task",
      // 新建群的名字是本机拼的 → 回执直接带上，不用再查一次
      chatName: "登录优化需求群",
    });
    // 没人命中注册表 → 不塞空的 bot_id_list（载荷保持干净）
    expect(createChat).toHaveBeenCalledWith({
      name: "登录优化需求群",
      userIdList: ["ou_me"],
    });
    // 新群只记本任务本地，工作项碰都不碰
    expect(persistLocalGroup).toHaveBeenCalledWith("oc_mine", "登录优化需求群");
    expect(warnings).toEqual([]);
  });

  // 免审 scope 下 open_id 换不出来 → 只能靠「每人自动注册 email→open_id/app_id」这张
  // 共享表；建群是唯一能带人 / 带 bot 的时机，命中的必须一次带齐
  it("注册表命中：同应用成员的 open_id 进名单、跨应用成员只加 bot 并留痕", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_team" });
    const warnings: string[] = [];
    const fetchRoleMemberEmails = vi
      .fn()
      .mockResolvedValue(["dev@x.com", "QA@x.com", "pm@x.com"]);

    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchRoleMemberEmails,
      readMemberRegistry: async () =>
        registryOf({
          "dev@x.com": { openId: "ou_dev", botAppId: "cli_dev", updatedAt: 1 },
          // qa 与发起人同应用（cli_self）→ open_id 可进 user_id_list
          "qa@x.com": { openId: "ou_qa", botAppId: "cli_self", updatedAt: 1 },
          // pm 没配 bot、无法确认 open_id 所属应用 → 跳过本人
          "pm@x.com": { openId: "ou_pm", botAppId: "", updatedAt: 1 },
        }),
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      warn: (m) => warnings.push(m),
    });

    await ensureRequirementGroup(baseTask(), {
      persistLocalGroup: async () => undefined,
    });
    expect(fetchRoleMemberEmails).toHaveBeenCalledWith("10001", "space");
    expect(createChat).toHaveBeenCalledWith({
      name: "登录优化需求群",
      // 发起人首位 + 同应用 qa；dev / pm 跨应用 / 无法确认 → 只加 bot 或不加
      userIdList: ["ou_me", "ou_qa"],
      // 本机 bot 建群自动入群、不占 ≤5 额度
      botIdList: ["cli_dev"],
    });
    expect(warnings.some((w) => w.includes("跨应用"))).toBe(true);
  });

  it("注册表部分未命中：未注册的跳过留痕；跨应用的只加 bot 不拉本人（不报错）", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_part" });
    const warnings: string[] = [];

    const persistLocalGroup = vi.fn().mockResolvedValue(undefined);
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchRoleMemberEmails: async () => ["dev@x.com", "stranger@x.com"],
      readMemberRegistry: async () =>
        registryOf({
          "dev@x.com": { openId: "ou_dev", botAppId: "cli_dev", updatedAt: 1 },
        }),
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      warn: (m) => warnings.push(m),
    });

    const r = await ensureRequirementGroup(baseTask(), { persistLocalGroup });
    expect(r.created).toBe(true);
    expect(createChat).toHaveBeenCalledWith({
      name: "登录优化需求群",
      // dev 的 open_id 属于 cli_dev（≠ cli_self）→ 跨应用跳过本人
      userIdList: ["ou_me"],
      botIdList: ["cli_dev"],
    });
    expect(warnings.some((w) => w.includes("stranger@x.com"))).toBe(true);
    expect(warnings.some((w) => w.includes("跨应用"))).toBe(true);
  });

  it("角色查询挂 / 注册表读不出 → 降级只拉发起人，绝不挡住建群", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_degraded" });
    const warnings: string[] = [];

    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchRoleMemberEmails: async () => {
        throw new Error("meegle CLI 未安装");
      },
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      warn: (m) => warnings.push(m),
    });

    const r = await ensureRequirementGroup(baseTask(), {
      persistLocalGroup: async () => undefined,
    });
    expect(r).toEqual({
      chatId: "oc_degraded",
      created: true,
      source: "task",
      chatName: "登录优化需求群",
    });
    expect(createChat).toHaveBeenCalledWith({
      name: "登录优化需求群",
      userIdList: ["ou_me"],
    });
    expect(warnings.some((w) => w.includes("只拉发起人"))).toBe(true);
  });

  it("用到群协作就后台自动注册本机身份（fire-and-forget、不阻塞）", async () => {
    const scheduleSelfRegister = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      scheduleSelfRegister,
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    await ensureRequirementGroup(baseTask());
    expect(scheduleSelfRegister).toHaveBeenCalled();
  });

  // 新群只记本任务本地：persist 落盘失败 = 没关联上，必须抛、不吞。
  // 吞了用户会看到「分享成功」→ 下次又建一个 → 攒的全是没人进得去的孤儿群。
  it("persist 落盘失败：直接抛错（不吞、不谎报成功）", async () => {
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat: async () => ({ chat_id: "oc_mine" }),
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    await expect(
      ensureRequirementGroup(baseTask(), {
        persistLocalGroup: async () => {
          throw new Error("meta.json 写盘失败");
        },
      }),
    ).rejects.toThrow("meta.json 写盘失败");
  });

  // 没传 persist = 工具路径：产品语义是不自建群 → 可行动的 no_group，不是「内部错误」
  it("没传 persist 走到建群 → 抛 no_group 可行动文案（不是内部错误、不建群）", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_mine" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    const err = await ensureRequirementGroup(baseTask()).catch((e) => e);
    expect(err).toBeInstanceOf(FeishuGroupError);
    expect(err.code).toBe("no_group");
    expect(err.message).toBe(NO_BOUND_GROUP_TOOL_MESSAGE);
    expect(err.message).toContain("任务页的飞书协作入口");
    expect(err.message).not.toContain("内部错误");
    // 先校验后建群：校验失败时一个群都不能建（否则每次重试都多一个孤儿群）
    expect(createChat).not.toHaveBeenCalled();
  });

  // S09-01：agent 工具路径（flowship-tools.share_to_group）不传 persistLocalGroup，
  // 任务又没有已绑定群——重复调用也不能真建群
  it("工具路径无 persist 且无已绑定群：重复分享 N 次 create-chat 调用数恒为 0", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_orphan" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    for (let i = 0; i < 3; i += 1) {
      await expect(
        shareToRequirementGroup(
          baseTask(),
          { kind: "message", content: "hi" },
          { verifyOwnerMembership: true },
        ),
      ).rejects.toMatchObject({
        name: "FeishuGroupError",
        code: "no_group",
        message: NO_BOUND_GROUP_TOOL_MESSAGE,
      });
    }
    expect(createChat).toHaveBeenCalledTimes(0);
  });

  // R3-03：建群成功但落盘失败 → 错误带 chat_id；同一任务重试复用该群、不再建第二个
  describe("建群成功但落盘失败的补偿", () => {
    const stubCreateDeps = (
      createChat: (opts: {
        name: string;
        userIdList?: string[];
        botIdList?: string[];
      }) => Promise<{ chat_id: string }>,
    ) => {
      const warnings: string[] = [];
      __setFeishuGroupDepsForTest({
        ...noRegistryDeps,
        fetchGroupType: async () => ({ value: "disabled" }),
        createChat,
        fetchWorkitemName: async () => "登录优化",
        getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
        decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
        warn: (m) => warnings.push(m),
      });
      return warnings;
    };

    it("落盘失败：错误信息 + 日志都带 chat_id，且不吞错", async () => {
      const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_orphan1" });
      const warnings = stubCreateDeps(createChat);

      const err = await ensureRequirementGroup(baseTask(), {
        persistLocalGroup: async () => {
          throw new Error("meta.json 写盘失败");
        },
      }).catch((e) => e);

      expect(err).toBeInstanceOf(FeishuGroupError);
      expect(err.message).toContain("oc_orphan1");
      expect(err.message).toContain("meta.json 写盘失败");
      expect(err.chatId).toBe("oc_orphan1");
      expect(warnings.some((w) => w.includes("oc_orphan1"))).toBe(true);
    });

    it("同一任务重试：复用已建的群补落盘，createChat 总共只调 1 次", async () => {
      const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_orphan1" });
      stubCreateDeps(createChat);

      await expect(
        ensureRequirementGroup(baseTask(), {
          persistLocalGroup: async () => {
            throw new Error("写盘失败");
          },
        }),
      ).rejects.toThrow("写盘失败");
      expect(createChat).toHaveBeenCalledTimes(1);

      const persistLocalGroup = vi.fn().mockResolvedValue(undefined);
      const r = await ensureRequirementGroup(baseTask(), { persistLocalGroup });

      expect(createChat).toHaveBeenCalledTimes(1); // 没有第二个群
      expect(persistLocalGroup).toHaveBeenCalledWith(
        "oc_orphan1",
        "登录优化需求群",
      );
      expect(r).toMatchObject({
        chatId: "oc_orphan1",
        created: true,
        source: "task",
        chatName: "登录优化需求群",
      });

      // 落盘成功后补偿表已清：再来一个没有绑定的同任务，会正常新建
      createChat.mockResolvedValueOnce({ chat_id: "oc_new2" });
      const r2 = await ensureRequirementGroup(baseTask(), {
        persistLocalGroup: async () => undefined,
      });
      expect(r2.chatId).toBe("oc_new2");
      expect(createChat).toHaveBeenCalledTimes(2);
    });

    it("重试时落盘又失败：仍保留补偿记录，下一次继续复用同一个群", async () => {
      const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_orphan1" });
      stubCreateDeps(createChat);
      const failing = async () => {
        throw new Error("写盘失败");
      };

      await expect(
        ensureRequirementGroup(baseTask(), { persistLocalGroup: failing }),
      ).rejects.toThrow();
      await expect(
        ensureRequirementGroup(baseTask(), { persistLocalGroup: failing }),
      ).rejects.toThrow("oc_orphan1");
      const r = await ensureRequirementGroup(baseTask(), {
        persistLocalGroup: async () => undefined,
      });

      expect(r.chatId).toBe("oc_orphan1");
      expect(createChat).toHaveBeenCalledTimes(1);
    });

    it("别的任务不会误用这个已建未落盘的群", async () => {
      const createChat = vi
        .fn()
        .mockResolvedValueOnce({ chat_id: "oc_orphan1" })
        .mockResolvedValueOnce({ chat_id: "oc_other" });
      stubCreateDeps(createChat);

      await expect(
        ensureRequirementGroup(baseTask({ id: "t1" }), {
          persistLocalGroup: async () => {
            throw new Error("写盘失败");
          },
        }),
      ).rejects.toThrow();
      const r = await ensureRequirementGroup(baseTask({ id: "t2" }), {
        persistLocalGroup: async () => undefined,
      });

      expect(r.chatId).toBe("oc_other");
      expect(createChat).toHaveBeenCalledTimes(2);
    });
  });

  // 自动播报的准入闸第二半：预筛之后、真建群之前群可能已被解绑（TOCTOU）
  it("allowCreate=false + 没群 → 抛 no_group、绝不 createChat", async () => {
    const createChat = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "disabled" }),
      createChat,
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    await expect(
      ensureRequirementGroup(baseTask(), { allowCreate: false }),
    ).rejects.toMatchObject({ code: "no_group" });
    expect(createChat).not.toHaveBeenCalled();
  });

  it("allowCreate=false + 已有群 → 照常返回（只是不建新的）", async () => {
    const createChat = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      createChat,
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    expect(
      await ensureRequirementGroup(baseTask(), { allowCreate: false }),
    ).toEqual({ chatId: "oc_exist", created: false, source: "project" });
    expect(createChat).not.toHaveBeenCalled();
  });

  // 新语义没有共享写：关联只记本任务本地，不存在“别人抢先 bind 要收敛”的情况。
  // 建的新群记本地后，下一次直接复用本地，连工作项都不再读。
  it("新建群记本地后：下一次直接复用本地关联", async () => {
    const fetchGroupType = vi.fn().mockResolvedValueOnce({ value: "disabled" });
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_mine" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType,
      createChat,
      fetchWorkitemName: async () => "需求A",
      getBotInfo: async () => ({
        appId: "cli_self",
        ownerOpenId: "ou_me",
      }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
    });

    const t = baseTask();
    const first = await ensureRequirementGroup(t, {
      persistLocalGroup: async (chatId, chatName) => {
        t.feishuGroupChatId = chatId;
        if (chatName) t.feishuGroupChatName = chatName;
      },
    });
    expect(first).toMatchObject({ chatId: "oc_mine", created: true, source: "task" });

    const second = await ensureRequirementGroup(t);
    expect(second).toMatchObject({
      chatId: "oc_mine",
      created: false,
      source: "task",
      chatName: "需求A需求群",
    });
    // 第二次连工作项都没读（一次创建 + 一次本地复用 = 总共只读一次）
    expect(fetchGroupType).toHaveBeenCalledTimes(1);
    expect(createChat).toHaveBeenCalledTimes(1);
  });

  it("拿不到发起人 open_id → 人也不带、照样建群（不因此挡住分享）", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_solo" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => "Solo",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "" }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
    });

    const r = await ensureRequirementGroup(baseTask(), {
      persistLocalGroup: async () => undefined,
    });
    expect(r.created).toBe(true);
    expect(createChat).toHaveBeenCalledWith({
      name: "Solo需求群",
      userIdList: [],
    });
  });

  it("工作项名取不到 → 群名回落 task.title", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_t" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat,
      fetchWorkitemName: async () => undefined,
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
    });

    await ensureRequirementGroup(baseTask(), {
      persistLocalGroup: async () => undefined,
    });
    expect(createChat).toHaveBeenCalledWith({
      name: "登录优化需求群",
      userIdList: ["ou_me"],
    });
  });
});

// 真实 P0（2026-07-28 用户实测）：用户退了那个需求群，工作项上的 bind 还指着它、
// bot 也还在里面 → 卡片发得出去 → 前端提示「分享成功」→ 用户什么都看不到。
// 事后判定在这里失效（发送成功恰恰是症状），所以复用绑定前必须先问一句「我还在不在」。
describe("死绑定检测（本人已不在需求群）", () => {
  /** 已绑定 oc_dead 的工作项 + 一套够跑完分享的桩 */
  const boundDeps = (over: Partial<FeishuGroupDeps> = {}) => {
    const sendCard = vi.fn().mockResolvedValue({
      chat_id: "oc_dead",
      message_id: "om_1",
      card_id: "c1",
    });
    const createChat = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendDoc: stubDoc(),
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_dead" }),
      fetchWorkitemName: async () => "登录优化",
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      resolveSenderName: async () => "测试用户",
      createChat,
      sendCard,
      ...over,
    });
    return { sendCard, createChat };
  };

  const shareOnce = () =>
    shareToRequirementGroup(
      baseTask(),
      { kind: "message", content: "正文" },
      { verifyOwnerMembership: true },
    );

  it("本人已退群 → owner_not_in_group（带群名和 chatId），且一张卡都不发", async () => {
    const { sendCard } = boundDeps({
      fetchChatInfo: async () => ({ chatId: "oc_dead", name: "测试需求需求群" }),
      probeSelfInChat: async () => false,
    });

    await expect(shareOnce()).rejects.toMatchObject({
      name: "FeishuGroupError",
      code: "owner_not_in_group",
      chatId: "oc_dead",
      chatName: "测试需求需求群",
    });
    // 关键：绝不能「照发 + 报成功」——那正是用户撞到的 P0
    expect(sendCard).not.toHaveBeenCalled();
  });

  it("本人还在群 → 照常发，回执带真实群名", async () => {
    const { sendCard } = boundDeps({
      fetchChatInfo: async () => ({ chatId: "oc_dead", name: "登录优化需求群" }),
      probeSelfInChat: async () => true,
    });

    await expect(shareOnce()).resolves.toMatchObject({
      chatId: "oc_dead",
      chatName: "登录优化需求群",
      created: false,
    });
    expect(sendCard).toHaveBeenCalled();
  });

  // 免审 scope 下这两个接口能不能用还没有实测结论 → 查不出来时**不猜**：
  // 照常发（绝不因为查不了就把正常分享挡掉），只把不确定性透到回执 + 日志
  it("查不出本人在不在群 → 照常发 + membershipUnknown + 留痕", async () => {
    const warnings: string[] = [];
    const { sendCard } = boundDeps({
      fetchChatInfo: async () => ({ chatId: "oc_dead", name: "登录优化需求群" }),
      probeSelfInChat: async () => {
        throw new LarkApiError("Access denied", { code: 99991672 });
      },
      warn: (m) => warnings.push(m),
    });

    await expect(shareOnce()).resolves.toMatchObject({
      chatId: "oc_dead",
      membershipUnknown: true,
    });
    expect(sendCard).toHaveBeenCalled();
    expect(warnings.some((w) => w.includes("没查出本人"))).toBe(true);
  });

  // 群内推进回执 / 自动播报的读者是**群里的人**，属主在不在不影响该不该发；
  // 而且它们跑在热路径 / 后台，不该白付两次 CLI 往返
  it("不开 verifyOwnerMembership（播报 / 群内推进）→ 探针一次都不调", async () => {
    const fetchChatInfo = vi.fn();
    const probeSelfInChat = vi.fn();
    boundDeps({ fetchChatInfo, probeSelfInChat });

    await expect(
      shareToRequirementGroup(baseTask(), { kind: "message", content: "正文" }),
    ).resolves.toMatchObject({ chatId: "oc_dead" });
    expect(fetchChatInfo).not.toHaveBeenCalled();
    expect(probeSelfInChat).not.toHaveBeenCalled();
  });

  it("群已解散（飞书明说这个群不存在）→ group_unreachable", async () => {
    boundDeps({
      fetchChatInfo: async () => {
        throw new LarkApiError("chat not found");
      },
      probeSelfInChat: async () => true,
    });

    await expect(shareOnce()).rejects.toMatchObject({
      code: "group_unreachable",
      chatId: "oc_dead",
    });
  });

  // 读群名失败的原因还有缺 scope / 网络抖——误判成「群没了」就是诱导用户白建一个群
  it.each([
    [
      "缺 scope",
      new LarkApiError("Access denied", {
        code: 99991672,
        permissionViolations: ["im:chat:readonly"],
      }),
    ],
    ["网络抖", new LarkApiError("Command failed", { raw: { stderr: "EOF" } })],
  ])("读群名失败（%s）→ 不判死，照常发、只是回执少个群名", async (_label, err) => {
    const { sendCard } = boundDeps({
      fetchChatInfo: async () => {
        throw err;
      },
      probeSelfInChat: async () => true,
    });

    const r = await shareOnce();
    expect(r.chatName).toBeUndefined();
    expect(sendCard).toHaveBeenCalled();
  });
});

// 用户现在完全卡死：死绑定会让每次分享都静默发进他看不见的群，必须有重建出口
describe("重建需求群（recreateFrom）", () => {
  it("确认重建 → 跳过本任务失效关联、建新群记本地（工作项碰都不碰）", async () => {
    const warnings: string[] = [];
    const fetchGroupType = vi.fn();
    const createChat = vi.fn().mockResolvedValue({ chat_id: "oc_fresh" });
    const persistLocalGroup = vi.fn().mockResolvedValue(undefined);
    const probeSelfInChat = vi.fn();

    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType,
      createChat,
      probeSelfInChat,
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      warn: (m) => warnings.push(m),
    });

    const r = await ensureRequirementGroup(
      baseTask({ feishuGroupChatId: "oc_dead" }),
      {
        verifyOwnerMembership: true,
        recreateFrom: "oc_dead",
        persistLocalGroup,
      },
    );

    expect(r).toEqual({
      chatId: "oc_fresh",
      created: true,
      source: "task",
      chatName: "登录优化需求群",
    });
    expect(persistLocalGroup).toHaveBeenCalledWith("oc_fresh", "登录优化需求群");
    // 用户已经确认过了，别再问一遍「你在不在那个群」
    expect(probeSelfInChat).not.toHaveBeenCalled();
    expect(warnings.some((w) => w.includes("按用户确认重建"))).toBe(true);
  });

  // 别人在这期间换了群 → 那是一条**新**绑定，该正常校验复用，不该白建一个
  it("绑定已被换成别的群（recreateFrom 对不上）→ 不重建、走正常校验", async () => {
    const createChat = vi.fn();
    const probeSelfInChat = vi.fn().mockResolvedValue(true);
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_other" }),
      createChat,
      probeSelfInChat,
      fetchChatInfo: async () => ({ chatId: "oc_other", name: "新需求群" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    const r = await ensureRequirementGroup(baseTask(), {
      verifyOwnerMembership: true,
      recreateFrom: "oc_dead",
    });

    expect(r).toEqual({
      chatId: "oc_other",
      created: false,
      source: "project",
      chatName: "新需求群",
    });
    expect(createChat).not.toHaveBeenCalled();
    expect(probeSelfInChat).toHaveBeenCalledWith("oc_other");
  });

  // 本任务关联失效 + 项目群也没有可用绑定 → 建新群记本地；工作项只读一次确认回落路径
  it("重建：本任务失效且项目群无绑定 → 建新群记本地", async () => {
    const fetchGroupType = vi.fn().mockResolvedValueOnce({ value: "disabled" });
    const persistLocalGroup = vi.fn().mockResolvedValue(undefined);
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType,
      createChat: async () => ({ chat_id: "oc_fresh" }),
      fetchWorkitemName: async () => "登录优化",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    });

    const r = await ensureRequirementGroup(
      baseTask({ feishuGroupChatId: "oc_dead" }),
      {
        verifyOwnerMembership: true,
        recreateFrom: "oc_dead",
        persistLocalGroup,
      },
    );
    expect(r).toMatchObject({ chatId: "oc_fresh", created: true, source: "task" });
    expect(persistLocalGroup).toHaveBeenCalledWith("oc_fresh", "登录优化需求群");
    expect(fetchGroupType).toHaveBeenCalledTimes(1);
  });
});

describe("bot 不在群判定 / shareToRequirementGroup", () => {
  it("isBotNotInGroupSendError：230002 一族错误码命中、报文关键词兜底、无关错误不命中", () => {
    // 码优先：number / string 形态都认
    expect(
      isBotNotInGroupSendError(new LarkApiError("x", { code: 230002 })),
    ).toBe(true);
    expect(
      isBotNotInGroupSendError(new LarkApiError("x", { code: "230035" })),
    ).toBe(true);
    // CLI 偶尔丢 code → 按官方报文关键词兜底
    expect(
      isBotNotInGroupSendError(
        new LarkApiError("The bot can not be outside the group"),
      ),
    ).toBe(true);
    // 无关错误码（如消息体超长 230025）不误判
    expect(
      isBotNotInGroupSendError(
        new LarkApiError("message too long", { code: 230025 }),
      ),
    ).toBe(false);
    // 非 LarkApiError 一律 false
    expect(isBotNotInGroupSendError(new Error("boom"))).toBe(false);
  });

  it("后来者 bot 不在群：发卡报 230002 → bot_not_in_group 带 bot/v3/info 的准确名字", async () => {
    __setFeishuGroupDepsForTest({
      fetchGroupType: async () => ({
        value: "bind",
        groupId: "oc_exist",
      }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      // 有真名时就不该退 app_id
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      getBotName: async () => "Flowship·甲",
      sendCard: vi.fn().mockRejectedValue(
        new LarkApiError("The bot can not be outside the group", {
          code: 230002,
        }),
      ),
    });

    await expect(
      shareToRequirementGroup(baseTask(), {
        kind: "message",
        content: "hello",
      }),
    ).rejects.toMatchObject({
      code: "bot_not_in_group",
      message: expect.stringContaining("Flowship·甲"),
      botLabel: "Flowship·甲",
      chatId: "oc_exist",
    });
  });

  // 2026-07-27：分享挂在「field validation failed」上、服务端不留痕、toast 也只有这一句，
  // 完全没法定位是哪次调用哪个字段——错误必须把 code / 命令 / log_id 一起带出来
  it("飞书报错把 code / 命令 / log_id 一起透给前端", async () => {
    __setFeishuGroupDepsForTest({
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      sendCard: vi.fn().mockRejectedValue(
        new LarkApiError("field validation failed", {
          code: 99992402,
          api: "api GET /open-apis/im/v1/chats/oc_exist/members",
          fieldViolations: [{ field: "member_id_type" }],
          logId: "20260727150651E0B86CE612204C29D019",
        }),
      ),
    });

    await expect(
      shareToRequirementGroup(baseTask(), { kind: "message", content: "x" }),
    ).rejects.toMatchObject({
      code: "lark_error",
      message: expect.stringContaining("99992402"),
    });
  });

  it("发卡挂在无关错误上 → 照旧 lark_error、不误导用户去加 bot", async () => {
    __setFeishuGroupDepsForTest({
      fetchGroupType: async () => ({
        value: "bind",
        groupId: "oc_exist",
      }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      sendCard: vi
        .fn()
        .mockRejectedValue(
          new LarkApiError("消息体长度超出限制", { code: 230025 }),
        ),
    });

    await expect(
      shareToRequirementGroup(baseTask(), {
        kind: "message",
        content: "hello",
      }),
    ).rejects.toMatchObject({
      code: "lark_error",
      message: expect.stringContaining("消息体长度超出限制"),
    });
  });

  // 真名的降级链本身在 lark-api.getBotDisplayName（另有单测）；
  // 这里只验名字彻底拿不到时的最后两级
  it("bot 名降级：拿不到真名 → 退 app_id → 再退泛称", async () => {
    // 名字这一级抛错也不能把引导弹窗拖挂：退 app_id
    __setFeishuGroupDepsForTest({
      getBotName: async () => {
        throw new Error("bot/v3/info 500");
      },
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
    });
    await expect(resolveBotDisplayLabel()).resolves.toBe("cli_self");

    // 名字为空同理 → app_id（搜不到人、但能在开放平台对上号）
    __setFeishuGroupDepsForTest({
      getBotName: async () => null,
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
    });
    await expect(resolveBotDisplayLabel()).resolves.toBe("cli_self");

    // 全挂：只能给泛称
    __setFeishuGroupDepsForTest({
      getBotName: async () => null,
      getBotInfo: async () => {
        throw new Error("lark-cli 未登录");
      },
    });
    await expect(resolveBotDisplayLabel()).resolves.toBe("你的机器人");
  });

  it("建群人分享直接发卡（无任何事前 bot 检测）", async () => {
    const sendCard = vi.fn().mockResolvedValue({
      chat_id: "oc_new",
      message_id: "om_1",
      card_id: "c1",
    });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendDoc: stubDoc(),
      fetchGroupType: vi.fn().mockResolvedValueOnce({ value: "disabled" }),
      createChat: async () => ({ chat_id: "oc_new" }),
      fetchWorkitemName: async () => "需求B",
      getBotInfo: async () => ({
        appId: "cli_self",
        ownerOpenId: "ou_me",
        appName: "Bot",
      }),
      decodeUrl: async () => ({
        workItemId: "10001",
        simpleName: "space",
      }),
      sendCard,
      resolveSenderName: async () => "测试用户",
    });

    const r = await shareToRequirementGroup(
      baseTask(),
      {
        kind: "artifact",
        title: "方案",
        content: "正文内容",
        links: [{ label: "MR", url: "https://example.com/mr/1" }],
      },
      { persistLocalGroup: async () => undefined },
    );
    expect(r).toEqual({
      chatId: "oc_new",
      messageId: "om_1",
      created: true,
      source: "task",
      // 回执带群名：前端 toast 说清「发到哪个群了」
      chatName: "需求B需求群",
      // artifact 分享同时发了正文 md 文件
      docMessageId: "om_doc",
    });
    expect(sendCard).toHaveBeenCalled();
    const cardArg = sendCard.mock.calls[0]![1] as Record<string, unknown>;
    expect(JSON.stringify(cardArg)).toContain("测试用户");
    expect(JSON.stringify(cardArg)).not.toContain("查看工作项");
  });

  it("日常任务（没有飞书链接）：分享照常走本任务本地群，需求名 = 任务标题，一次工作项都不读", async () => {
    const sendCard = vi.fn().mockResolvedValue({ chat_id: "oc_daily", message_id: "om_d", card_id: "c" });
    const fetchGroupType = vi.fn();
    const fetchWorkitemName = vi.fn();
    const decodeUrl = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendCard,
      sendDoc: stubDoc(),
      fetchGroupType,
      fetchWorkitemName,
      decodeUrl,
      resolveSenderName: async () => "测试用户",
    });
    const r = await shareToRequirementGroup(
      baseTask({ feishuStoryUrl: undefined, feishuGroupChatId: "oc_daily", feishuGroupChatName: "日常群", title: "修登录页" }),
      { kind: "message", content: "进展" },
    );
    expect(r).toMatchObject({ chatId: "oc_daily", messageId: "om_d", created: false, source: "task" });
    expect(JSON.stringify(sendCard.mock.calls[0]![1])).toContain("修登录页");
    expect(fetchGroupType).not.toHaveBeenCalled();
    expect(fetchWorkitemName).not.toHaveBeenCalled();
    expect(decodeUrl).not.toHaveBeenCalled();
  });

  it("日常任务带 @：没有工作项角色可比，只靠注册表 / user search，不会去读角色", async () => {
    const fetchRoleMembersFull = vi.fn();
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendCard: vi.fn().mockResolvedValue({ chat_id: "oc_daily", message_id: "om_d", card_id: "c" }),
      fetchRoleMembersFull,
      readMemberRegistry: async () =>
        registryOf({ "li@example.com": { openId: "ou_li", botAppId: "cli_x", name: "李四", updatedAt: 1 } }),
      searchUsers: vi.fn(async () => []),
      parseSearchMap: async () => ({}),
      resolveSenderName: async () => "测试用户",
    });
    const r = await shareToRequirementGroup(
      baseTask({ feishuStoryUrl: undefined, feishuGroupChatId: "oc_daily" }),
      { kind: "message", content: "看一下", at: ["李四"] },
    );
    expect(r.at).toEqual({ notified: ["李四"], unresolved: [] });
    expect(fetchRoleMembersFull).not.toHaveBeenCalled();
  });

  it("飞书链接写坏了（非空却解析不出工作项）→ 仍抛 no_story，不悄悄当成日常任务", async () => {
    __setFeishuGroupDepsForTest({ ...noRegistryDeps, decodeUrl: async () => null });
    await expect(
      shareToRequirementGroup(baseTask({ feishuStoryUrl: "not-a-story-link" }), {
        kind: "message",
        content: "x",
      }),
    ).rejects.toMatchObject({ code: "no_story" });
  });
});

// 2026-07-27 用户拍板的内容形态：整份产物 = 瘦卡片（身份信息）+ 一条 md 文件（全文）
describe("整份产物：卡片 + md 文件两条消息", () => {
  /** 已有群的分享路径公共桩；调用方只补 sendCard / sendDoc */
  const sharedGroupDeps = (): Partial<FeishuGroupDeps> => ({
    fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
    decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
    fetchWorkitemName: async () => "登录优化",
    resolveSenderName: async () => "测试用户",
    getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
    scheduleSelfRegister: () => {},
  });

  it("先卡片后文件：文件名 = 需求名-标题.md、正文全文不截断", async () => {
    // 调用顺序要能断言——卡片先到位（群里先有上下文），文件紧随其后
    const order: string[] = [];
    const sendCard = vi.fn().mockImplementation(async () => {
      order.push("card");
      return { chat_id: "oc_exist", message_id: "om_card", card_id: "c1" };
    });
    const sendDoc = vi.fn().mockImplementation(async () => {
      order.push("doc");
      return { chat_id: "oc_exist", message_id: "om_doc" };
    });
    // 远超卡片 2000 字上限：文件里必须是原样全文
    const content = `# 方案\n\n${"细节".repeat(3000)}`;

    __setFeishuGroupDepsForTest({ ...sharedGroupDeps(), sendCard, sendDoc });

    const r = await shareToRequirementGroup(baseTask(), {
      kind: "artifact",
      title: "方案 (Plan)",
      content,
    });

    expect(order).toEqual(["card", "doc"]);
    expect(r).toEqual({
      chatId: "oc_exist",
      messageId: "om_card",
      created: false,
      source: "project",
      docMessageId: "om_doc",
    });
    expect(sendDoc).toHaveBeenCalledWith(
      "oc_exist",
      "登录优化-方案 (Plan).md",
      content,
    );
  });

  it("卡片不放正文：只剩需求名 / 标题 / 链接按钮 / 署名", async () => {
    const sendCard = vi
      .fn()
      .mockResolvedValue({ chat_id: "oc_exist", message_id: "om_1", card_id: "c1" });
    __setFeishuGroupDepsForTest({
      ...sharedGroupDeps(),
      sendCard,
      sendDoc: stubDoc(),
    });

    await shareToRequirementGroup(baseTask(), {
      kind: "artifact",
      title: "方案",
      content: "只应出现在 md 文件里的正文",
    });

    const card = sendCard.mock.calls[0]![1] as Record<string, unknown>;
    const s = JSON.stringify(card);
    expect(s).not.toContain("只应出现在 md 文件里的正文");
    expect(s).toContain("登录优化 · 方案");
    expect(s).toContain("来自 测试用户 · Flowship");
    expect(s).not.toContain("查看工作项");
  });

  // 卡片已经在群里了，再抛错会让用户以为没发出去、重复点分享攒重复卡
  it("md 文件发失败：只降级 warn，卡片仍算发出去（整体成功、无 docMessageId）", async () => {
    const warnings: string[] = [];
    __setFeishuGroupDepsForTest({
      ...sharedGroupDeps(),
      sendCard: async () => ({
        chat_id: "oc_exist",
        message_id: "om_card",
        card_id: "c1",
      }),
      sendDoc: vi.fn().mockRejectedValue(new LarkApiError("文件上传失败")),
      warn: (m) => warnings.push(m),
    });

    const r = await shareToRequirementGroup(baseTask(), {
      kind: "artifact",
      title: "方案",
      content: "正文",
    });

    expect(r).toEqual({
      chatId: "oc_exist",
      messageId: "om_card",
      created: false,
      source: "project",
    });
    expect(r.docMessageId).toBeUndefined();
    expect(warnings.some((w) => w.includes("完整产物发送失败"))).toBe(true);
  });

  it("选中段分享（kind=message）只发卡片、不发文件", async () => {
    const sendDoc = stubDoc();
    const sendCard = vi
      .fn()
      .mockResolvedValue({ chat_id: "oc_exist", message_id: "om_1", card_id: "c1" });
    __setFeishuGroupDepsForTest({ ...sharedGroupDeps(), sendCard, sendDoc });

    const r = await shareToRequirementGroup(baseTask(), {
      kind: "message",
      title: "方案 (Plan)",
      content: "用户选中的那一段",
    });

    expect(sendDoc).not.toHaveBeenCalled();
    expect(r.docMessageId).toBeUndefined();
    // 短内容照旧进卡片正文
    expect(JSON.stringify(sendCard.mock.calls[0]![1])).toContain(
      "用户选中的那一段",
    );
  });
});

/**
 * 2026-07-27 线上：应用信息接口间歇性 `EOF`、取 tenant_access_token 的报文也带 token
 * 字样——老的关键词正则（含一个裸 `token`）把这些一律判成「飞书机器人未登录」，
 * 用户照着提示反复重新授权也修不好（auth status 里 bot 明明 ready）。
 */
describe("未登录判定以 auth status 实况为准", () => {
  /** 群已存在、发卡按用例给的错误挂掉——只为把错误送进 mapExternalError */
  const shareFailingWith = (
    sendError: unknown,
    over: Partial<FeishuGroupDeps>,
  ): void => {
    __setFeishuGroupDepsForTest({
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      sendCard: vi.fn().mockRejectedValue(sendError),
      ...over,
    });
  };

  const authStatus = (over: Partial<LarkAuthStatus> = {}) =>
    async (): Promise<LarkAuthStatus> => ({
      appId: "cli_self",
      userOpenId: "ou_me",
      botAvailable: true,
      ...over,
    });

  const share = () =>
    shareToRequirementGroup(baseTask(), { kind: "message", content: "x" });

  it("bot ready 时报文带 token 字样也不算未登录 → 报真实原因", async () => {
    shareFailingWith(
      new LarkApiError(
        'API call failed: Get "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal": EOF',
        { api: "api GET /open-apis/application/v6/applications/cli_self" },
      ),
      { probeAuthStatus: authStatus() },
    );
    await expect(share()).rejects.toMatchObject({
      code: "lark_error",
      message: expect.stringContaining("EOF"),
    });
  });

  it("auth status 说 bot 不可用 → 这才是 lark_not_authed", async () => {
    shareFailingWith(new LarkApiError("boom"), {
      probeAuthStatus: authStatus({ botAvailable: false, userOpenId: "" }),
    });
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed" });
  });

  it("auth status 读不到时退关键词：明说未登录才判", async () => {
    shareFailingWith(
      new LarkApiError("identity missing: run `lark-cli auth login` first"),
      { probeAuthStatus: async () => null },
    );
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed" });
  });

  it("auth status 读不到时退关键词：只是带 token 字样的不判", async () => {
    shareFailingWith(
      new LarkApiError("failed to refresh tenant_access_token: EOF"),
      { probeAuthStatus: async () => null },
    );
    await expect(share()).rejects.toMatchObject({ code: "lark_error" });
  });
});

describe("卡片纯函数", () => {
  it("truncateShareContent 截断 2000", () => {
    expect(truncateShareContent("短")).toBe("短");
    const long = "a".repeat(2005);
    const t = truncateShareContent(long);
    expect(t.length).toBe(2000);
    expect(t.endsWith("…")).toBe(true);
  });

  it("artifact 卡片不渲染正文（正文改由 md 文件承载）", () => {
    const card = buildShareCardJson({
      requirementName: "需求X",
      kind: "artifact",
      title: "提测",
      content: "这段正文不该出现在卡片里",
      storyUrl: "https://project.feishu.cn/x/story/detail/1",
      senderName: "小明",
    });
    const elements = collectElements(card);
    expect(elements.some((e) => e.element_id === "md_body")).toBe(false);
    // 徽标行也去掉：header subtitle 已经写着「产物」、再来一行纯属重复占版面
    expect(elements.some((e) => e.element_id === "md_kind")).toBe(false);
    expect(JSON.stringify(card)).not.toContain("这段正文不该出现在卡片里");
    // 身份信息照旧：标题行 + 链接按钮 + 署名
    expect((card.header as { title: { content: string } }).title.content).toBe(
      "需求X · 提测",
    );
    expect(JSON.stringify(card)).not.toContain("查看工作项");
    expect(JSON.stringify(card)).toContain("来自 小明 · Flowship");
  });

  it("message / question 卡片照旧带正文、且截断 2000", () => {
    const card = buildShareCardJson({
      requirementName: "需求X",
      kind: "message",
      content: "a".repeat(2500),
      senderName: "小明",
    });
    const body = collectElements(card).find((e) => e.element_id === "md_body");
    expect(body).toBeDefined();
    expect((body!.content as string).length).toBe(2000);
  });

  it("buildShareDocFilename：拼需求名 + 标题、洗掉非法字符、兜底不为空", () => {
    expect(
      buildShareDocFilename({ requirementName: "登录优化", title: "方案 (Plan)" }),
    ).toBe("登录优化-方案 (Plan).md");
    // 路径分隔符 / 换行 / 冒号会拼出非法文件名——一律洗掉
    expect(
      buildShareDocFilename({
        requirementName: "a/b\\c:d",
        title: "标题\n换行",
      }),
    ).toBe("a-b-c-d-标题 换行.md");
    // 无标题只留需求名；两段都空退兜底名
    expect(buildShareDocFilename({ requirementName: "需求X" })).toBe("需求X.md");
    expect(buildShareDocFilename({ requirementName: "  ", title: "" })).toBe(
      "产物.md",
    );
    // 超长截断（含 .md 后缀）
    const long = buildShareDocFilename({ requirementName: "长".repeat(200) });
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.endsWith(".md")).toBe(true);
  });

  it("buildShareCardJson 含 kind / footer、不带工作项按钮", () => {
    const card = buildShareCardJson({
      requirementName: "需求X",
      kind: "question",
      content: "有个疑问",
      storyUrl: "https://project.feishu.cn/x/story/detail/1",
      senderName: "小明",
    });
    const s = JSON.stringify(card);
    expect(s).toContain("疑问");
    expect(s).toContain("来自 小明 · Flowship");
    // 2026-09-03：需求群内都知道工作项，storyUrl 传了也忽略
    expect(s).not.toContain("查看工作项");
    expect((card.header as { template: string }).template).toBe("orange");
  });

  it("open_url 只给 default_url：不塞空串平台字段", () => {
    const card = buildShareCardJson({
      requirementName: "需求X",
      kind: "artifact",
      content: "正文",
      links: [{ label: "MR", url: "https://project.feishu.cn/x/story/detail/1" }],
      senderName: "小明",
    });
    const btn = collectElements(card).find((e) => e.tag === "button");
    expect(btn?.behaviors).toEqual([
      { type: "open_url", default_url: "https://project.feishu.cn/x/story/detail/1" },
    ]);
  });

  // 飞书硬约束（真机实测 300301）：字母开头、只允许字母数字下划线、≤20 字符、不许重复
  it("所有 element_id 合法且不重复（含多链接场景）", () => {
    const card = buildShareCardJson({
      requirementName: "需求X",
      kind: "artifact",
      title: "提测",
      content: "正文",
      links: Array.from({ length: 12 }, (_, i) => ({
        label: `MR ${i + 1}`,
        url: `https://git.example.com/g/r/-/merge_requests/${i + 1}`,
      })),
      storyUrl: "https://project.feishu.cn/x/story/detail/1",
      senderName: "小明",
    });
    const ids = collectElements(card).map((e) => e.element_id as string);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z][A-Za-z0-9_]{0,19}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("链接按钮封顶 10 条、不再带工作项按钮", () => {
    const card = buildShareCardJson({
      requirementName: "需求X",
      kind: "artifact",
      content: "正文",
      links: Array.from({ length: 12 }, (_, i) => ({
        label: `MR ${i + 1}`,
        url: `https://git.example.com/g/r/-/merge_requests/${i + 1}`,
      })),
      storyUrl: "https://project.feishu.cn/x/story/detail/1",
      senderName: "小明",
    });
    const buttons = collectElements(card).filter((e) => e.tag === "button");
    expect(buttons.length).toBe(10);
    expect(JSON.stringify(card)).not.toContain("查看工作项");
  });
});

// 通用 @：名字 → 邮箱现查现拼，精确才 @，换不出只报不挡
//（提测 @ 是 user_key 直连的老路，不走这里；口径都是卡片 `<at email>`）
describe("通用 @（at 参数）", () => {
  const atLookupDeps = (over: Record<string, unknown> = {}) => ({
    fetchRoleMembersFull: async () => [],
    readMemberRegistry: async () => emptyGroupMemberRegistry(),
    searchUsers: vi.fn(async () => []),
    parseSearchMap: async () => ({}),
    ...over,
  });

  const story = { workItemId: "10001", projectKey: "space" };

  it("角色精确命中：拼标签 + 回执 notified", async () => {
    __setFeishuGroupDepsForTest(
      atLookupDeps({
        fetchRoleMembersFull: async () => [
          { email: "zhang@example.com", name: "张三" },
        ],
      }),
    );
    const r = await resolveShareAts(["张三"], story);
    expect(r.emails).toEqual(["zhang@example.com"]);
    expect(r.notified).toEqual(["张三"]);
    expect(r.unresolved).toEqual([]);
    expect(atEmailTag("zhang@example.com")).toBe("<at email=zhang@example.com></at>");
  });

  it("传的就是邮箱：直接用，一次外部查询都不打", async () => {
    const searchUsers = vi.fn(async () => []);
    const fetchRoleMembersFull = vi.fn(async () => []);
    __setFeishuGroupDepsForTest(
      atLookupDeps({ searchUsers, fetchRoleMembersFull }),
    );
    const r = await resolveShareAts(["zhang@example.com"], story);
    expect(r.emails).toEqual(["zhang@example.com"]);
    expect(r.notified).toEqual(["zhang@example.com"]);
    expect(fetchRoleMembersFull).not.toHaveBeenCalled();
    expect(searchUsers).not.toHaveBeenCalled();
  });

  it("角色没有 → 注册表反查命中", async () => {
    __setFeishuGroupDepsForTest(
      atLookupDeps({
        readMemberRegistry: async () =>
          registryOf({
            "li@example.com": {
              openId: "ou_li",
              botAppId: "cli_x",
              name: "李四",
              updatedAt: 1,
            },
          }),
      }),
    );
    const r = await resolveShareAts(["李四"], story);
    expect(r.emails).toEqual(["li@example.com"]);
    expect(r.notified).toEqual(["李四"]);
  });

  it("角色/注册表都没有 → 打包调一次 user search 兜底", async () => {
    const searchUsers = vi.fn(async () => [
      { user_key: "uk_w", email: "w@example.com", name: "王五" },
    ]);
    __setFeishuGroupDepsForTest(
      atLookupDeps({
        searchUsers,
        parseSearchMap: async () => ({
          uk_w: { email: "w@example.com", name: "王五" },
        }),
      }),
    );
    const r = await resolveShareAts(["王五"], story);
    expect(searchUsers).toHaveBeenCalledTimes(1);
    expect(searchUsers.mock.calls[0]).toEqual([["王五"]]);
    expect(r.emails).toEqual(["w@example.com"]);
  });

  it("25 个名字：按 20 切片串调两次再合并，全 @ 上", async () => {
    const searchUsers = vi.fn(async (qs: string[]) => qs);
    __setFeishuGroupDepsForTest(
      atLookupDeps({
        searchUsers,
        parseSearchMap: async (resp: unknown) =>
          Object.fromEntries(
            (resp as string[]).map((n) => [n, { email: `${n}@x.com`, name: n }]),
          ),
      }),
    );
    const names = Array.from({ length: 25 }, (_, i) => `人${i}`);
    const r = await resolveShareAts(names, story);
    expect(searchUsers).toHaveBeenCalledTimes(2);
    expect(searchUsers.mock.calls[0]?.[0]).toHaveLength(20);
    expect(searchUsers.mock.calls[1]?.[0]).toHaveLength(5);
    expect(r.notified).toEqual(names);
    expect(r.unresolved).toEqual([]);
  });

  it("重名 ambiguous / 查无 not_found：不@、只报、不挡别人", async () => {
    __setFeishuGroupDepsForTest(
      atLookupDeps({
        fetchRoleMembersFull: async () => [
          { email: "a@x.com", name: "同" },
          { email: "b@x.com", name: "同" },
          { email: "ok@x.com", name: "好的" },
        ],
      }),
    );
    const r = await resolveShareAts(["同", "没这个人", "好的"], story);
    expect(r.emails).toEqual(["ok@x.com"]);
    expect(r.notified).toEqual(["好的"]);
    expect(r.unresolved).toEqual([
      { name: "同", reason: "ambiguous" },
      { name: "没这个人", reason: "not_found" },
    ]);
  });

  it("同一个人两个名字：标签只拼一次，两个原名都算 notified", async () => {
    __setFeishuGroupDepsForTest(
      atLookupDeps({
        fetchRoleMembersFull: async () => [
          { email: "zhang@example.com", name: "张三" },
        ],
        parseSearchMap: async () => ({}),
      }),
    );
    const r = await resolveShareAts(["张三", "zhang@example.com"], story);
    expect(r.emails).toEqual(["zhang@example.com"]);
    // 直传的邮箱先收、名字后解析，顺序不定，按集合断言
    expect(new Set(r.notified)).toEqual(new Set(["张三", "zhang@example.com"]));
  });

  it("分享卡自动拼 @ 标签：正文最前 + 回执 at", async () => {
    const sendCard = vi.fn().mockResolvedValue({ message_id: "om_1", card_id: "c1" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      fetchRoleMembersFull: async () => [{ email: "zhang@example.com", name: "张三" }],
      searchUsers: async () => [],
      parseSearchMap: async () => ({}),
      sendCard,
    });
    const r = await shareToRequirementGroup(baseTask(), {
      kind: "message",
      content: "方案看了",
      at: ["张三", "没这个人"],
    });
    expect(r.at).toEqual({
      notified: ["张三"],
      unresolved: [{ name: "没这个人", reason: "not_found" }],
    });
    const cardArg = sendCard.mock.calls[0]![1] as Record<string, unknown>;
    const body = collectElements(cardArg).find((e) => e.element_id === "md_body")!;
    expect(body.content as string).toContain("<at email=zhang@example.com></at>");
    expect(body.content as string).toContain("方案看了");
  });

  it("artifact + at：无正文渲染不出来，全进 unsupported、不查", async () => {
    const searchUsers = vi.fn(async () => []);
    const fetchRoleMembersFull = vi.fn(async () => []);
    const sendCard = vi.fn().mockResolvedValue({ message_id: "om_1", card_id: "c1" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      fetchRoleMembersFull,
      searchUsers,
      parseSearchMap: async () => ({}),
      sendCard,
      sendDoc: stubDoc(),
    });
    const r = await shareToRequirementGroup(baseTask(), {
      kind: "artifact",
      title: "方案",
      content: "全文",
      at: ["张三"],
    });
    expect(r.at).toEqual({
      notified: [],
      unresolved: [{ name: "张三", reason: "unsupported" }],
    });
    expect(fetchRoleMembersFull).not.toHaveBeenCalled();
    expect(searchUsers).not.toHaveBeenCalled();
    const cardArg = sendCard.mock.calls[0]![1] as Record<string, unknown>;
    expect(JSON.stringify(cardArg)).not.toContain("<at email=");
  });

  it("超长正文 + @：先拼标签再截断，@签 intact、正文截到 2000", async () => {
    const sendCard = vi.fn().mockResolvedValue({ message_id: "om_1", card_id: "c1" });
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      fetchRoleMembersFull: async () => [{ email: "zhang@example.com", name: "张三" }],
      searchUsers: async () => [],
      parseSearchMap: async () => ({}),
      sendCard,
    });
    const r = await shareToRequirementGroup(baseTask(), {
      kind: "message",
      content: "正文".repeat(2000),
      at: ["张三"],
    });
    expect(r.at?.notified).toEqual(["张三"]);
    const cardArg = sendCard.mock.calls[0]![1] as Record<string, unknown>;
    const body = collectElements(cardArg).find((e) => e.element_id === "md_body")!;
    const text = body.content as string;
    // 标签在最前、截断不断 @ 签；总长封顶 2000
    expect(text.startsWith("<at email=zhang@example.com></at>\n")).toBe(true);
    expect(text.length).toBe(2000);
  });
});

// 客户端出站口径（lib/share-to-group）：整份产物不截断、选中段进卡片
describe("分享正文口径 / 选中段载荷", () => {
  it("prepareShareContent：artifact 原样、message 截 4000", () => {
    const long = "a".repeat(5000);
    expect(prepareShareContent("artifact", long)).toBe(long);
    const cut = prepareShareContent("message", long);
    expect(cut.length).toBe(4001); // 4000 + 省略号
    expect(cut.endsWith("…")).toBe(true);
  });

  it("buildSelectionShareInput：kind=message + action 标题、空选区返 null", () => {
    expect(
      buildSelectionShareInput("  选中的一段  ", "方案 (Plan)"),
    ).toEqual({
      kind: "message",
      title: "方案 (Plan)",
      content: "选中的一段",
    });
    // 没标题就不塞空 title；超长按 4000 截
    expect(buildSelectionShareInput("一段", "  ")).toEqual({
      kind: "message",
      content: "一段",
    });
    expect(buildSelectionShareInput("b".repeat(5000))!.content.length).toBe(4001);
    expect(buildSelectionShareInput("   \n  ")).toBeNull();
  });
});

/**
 * 第 39 轮评审 P3-2：提测 @ 的「外层超时之后才抛的错能不能退防重占位」要知道卡片有没有可能已落群。
 * 以前靠错误码白名单（漏掉 `meegle_*` / `lark_permission`，还把「发卡片之前读群信息失败的 `lark_error`」一刀切成结果不明）；
 * 现在 `shareToRequirementGroup` 自己按「错误出自哪一步」给抛出的错误标 `maybeDelivered`，提测侧直接用。
 */
describe("shareToRequirementGroup 抛出的错误带 maybeDelivered：按「错误出自哪一步」标，不看错误码", () => {
  const authOk = async (): Promise<LarkAuthStatus> => ({ appId: "cli_self", userOpenId: "ou_me", botAvailable: true });
  /** 已绑群的标准桩；用例只覆盖它要弄坏的那一步 */
  const wire = (over: Partial<FeishuGroupDeps> = {}) =>
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendDoc: stubDoc(),
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      probeAuthStatus: authOk,
      sendCard: vi.fn().mockResolvedValue({ chat_id: "oc_exist", message_id: "om_1", card_id: "c1" }),
      ...over,
    });
  const share = () => shareToRequirementGroup(baseTask(), { kind: "message", content: "x" }, { allowCreate: false });

  it.each<[string, Partial<FeishuGroupDeps>, FeishuGroupError["code"]]>([
    ["读群类型时 meegle 没装", { fetchGroupType: async () => { throw new MeegleError("not_installed", "x"); } }, "meegle_not_installed"],
    ["读群类型时 meegle 没登录", { fetchGroupType: async () => { throw new MeegleError("not_authed", "x"); } }, "meegle_not_authed"],
    ["读群类型时 meegle 报错", { fetchGroupType: async () => { throw new MeegleError("error", "boom"); } }, "meegle_error"],
    ["没绑群且不许建群", { fetchGroupType: async () => ({ value: "disabled" }) }, "no_group"],
    // 同一个 lark_error：发卡片之前读发送人名字挂了——一定没发出去，不能被「lark_error = 结果不明」一刀切
    ["拼卡片前取发送人名字挂了（普通 Error → lark_error）", { resolveSenderName: async () => { throw new Error("lark-cli exploded"); } }, "lark_error"],
  ])("发卡片之前就失败——%s → maybeDelivered === false（一定没发出去），sendCard 没被调", async (_label, over, code) => {
    const sendCard = vi.fn();
    wire({ ...over, sendCard });
    const err = await share().then(
      () => null,
      (e: unknown) => e as FeishuGroupError,
    );
    expect(err).toBeInstanceOf(FeishuGroupError);
    expect(err!.code).toBe(code);
    expect(err!.maybeDelivered).toBe(false);
    expect(sendCard).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["lark-cli 子进程超时 / 回执丢了（普通 Error）", new Error("lark-cli timed out")],
    // 传输层错误证明不了没发：请求可能已经到了飞书、只是回执没回来
    ["请求发出之后连接被掐断（EOF：飞书可能已经收下）", new LarkApiError('API call failed: Post "https://open.feishu.cn/open-apis/im/v1/messages": EOF')],
    // 官方错误码表里的 230049「消息正在发送中」：同一请求撞上了在途那条，消息很可能马上落群——
    // 业务码不等于「一定没发」，所以不能一刀切成「带 code 的错 = 拒收」（第 40 轮评审 P3-2：只认明确拒收的 230025）
    ["飞书回「消息正在发送中」（230049，在途那条随后会落群）", new LarkApiError("The message is being sent", { code: 230049 })],
    // 没被点名、也没有真机样例的业务码：拿不准 = 保守（宁可挡一次重调，也不双 @）
    ["飞书回了一个没收进拒收清单的业务码（230099）", new LarkApiError("Failed to create card content", { code: 230099 })],
    ["发成功但回执缺 message_id", new LarkApiError("send ok but no message_id in response")],
    // 只认结构化的 `code`，不从 message 文本里抠数字：文本里带 230025 的普通 Error 证明不了任何事
    ["普通 Error，message 里碰巧写着 230025", new Error("lark-cli exited: code 230025 (maybe)")],
  ])("发卡片那一步结果不明——%s → lark_error + maybeDelivered === true（卡片可能已落群）", async (_label, sendError) => {
    wire({ sendCard: vi.fn().mockRejectedValue(sendError) });
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: true });
  });

  // 第 40 轮评审 P3-2：以前这条被钉成「可能已发出」。230025 是飞书发消息接口的请求校验失败（HTTP 400，消息体超长：文本 150 KB / 卡片·富文本 30 KB），
  // 消息一条都没创建——和 bot 不在群 / 权限不足同属「明确拒收」。lark-cli 的 JSON 里 code 可能是数字也可能是字符串，两种都要认。
  it.each<[string, number | string]>([
    ["数字 230025", 230025],
    ["字符串 \"230025\"", "230025"],
  ])("发卡片被飞书对请求体明确拒收——消息体超长（%s，HTTP 400 请求校验失败、消息没创建）→ lark_error + maybeDelivered === false", async (_label, code) => {
    const sendCard = vi.fn().mockRejectedValue(new LarkApiError("The length of the message content reaches its limit", { code }));
    wire({ sendCard });
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: false });
    // 确实走进了发卡片那一步（不是「发之前就挂」得来的 false）：拒收是 sendCard 抛的
    expect(sendCard).toHaveBeenCalledTimes(1);
  });

  it("发卡片被飞书明确拒收——bot 不在群（230002）/ 权限不足 / bot 没登录 → maybeDelivered === false（没落群）", async () => {
    wire({ sendCard: vi.fn().mockRejectedValue(new LarkApiError("The bot can not be outside the group", { code: 230002 })) });
    await expect(share()).rejects.toMatchObject({ code: "bot_not_in_group", maybeDelivered: false });

    wire({ sendCard: vi.fn().mockRejectedValue(new LarkApiError("Access denied", { code: 99991672, permissionViolations: ["im:message"] })) });
    await expect(share()).rejects.toMatchObject({ code: "lark_permission", maybeDelivered: false });

    // bot 没登录要「错误本身就明说没登录」（lark-cli 的措辞）才算明确拒收。以前这里用 `new LarkApiError("boom")` + auth status 说 bot 不可用也断言 false——
    // 那恰是第 41 轮评审 (c) 指出的缺陷（仅凭事后查出来的「没登录」证明不了发送那一刻的事），见下面「lark_not_authed 的证据来源」那组用例
    wire({
      sendCard: vi.fn().mockRejectedValue(new LarkApiError("not logged in: run `lark-cli auth login` first")),
      probeAuthStatus: async () => ({ appId: "cli_self", userOpenId: "", botAvailable: false }),
    });
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: false });
  });

  // 第 41 轮评审 (c)：事后查 auth status 才判出来的 lark_not_authed（错误本身只是个认不出的失败），证明不了发送那一刻的事——码照给（用户仍看到「去授权」），但结果不明
  it("注入的 sendCard 抛了个认不出的错（boom）、事后 auth status 说 bot 不可用 → 码仍是 lark_not_authed，但 maybeDelivered === true（不能当明确拒收）", async () => {
    wire({
      sendCard: vi.fn().mockRejectedValue(new LarkApiError("boom")),
      probeAuthStatus: async () => ({ appId: "cli_self", userOpenId: "", botAvailable: false }),
    });
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: true });
  });

  it("成功时不抛、返回值里也没有这个标记（它只挂在错误上）", async () => {
    wire();
    const r = await share();
    expect(r.messageId).toBe("om_1");
    expect(r).not.toHaveProperty("maybeDelivered");
  });

  it("内容为空在入口就被拒（invalid_input）：不经 try，标记留空——调用方按错误码兜底", async () => {
    wire();
    await expect(shareToRequirementGroup(baseTask(), { kind: "message", content: "  " })).rejects.toMatchObject({ code: "invalid_input" });
    const err = await shareToRequirementGroup(baseTask(), { kind: "message", content: "" }).then(
      () => null,
      (e: unknown) => e as FeishuGroupError,
    );
    expect(err).toBeInstanceOf(FeishuGroupError);
    expect(err!.maybeDelivered).toBeUndefined();
  });
});

/**
 * 第 40 轮评审 P3-2：默认 sendCard = 「建卡实体 → 发消息」两步。建卡那一步只产出 card_id、不往任何群里落消息——它失败 = 一定没发；
 * 发消息那一步失败才是结果不明。以前 `sendStarted` 在整个 sendCard 调用前就置位：建卡失败、win32 命令行预检（ARGV_TOO_LONG）也被一并标成
 * 「可能已发出」，提测 @ 外层超时之后重调会被占位挡成 skipped_duplicate，而实际一条没发。
 *
 * 这里**不注入 sendCard**、走真的默认实现，只把 lark-cli 子进程换成假的（tests/helpers/fake-lark-card-cli.ts），按「哪条命令、第几次」编排
 * 成功 / 拒收 / 超时——验的是整条链：默认实现给建卡阶段的错打了记号 → shareToRequirementGroup 认得出 → maybeDelivered 标对；
 * 而不是各自注入一个整体 reject 的 sendCard（那样分不出错出在哪一步）。
 */
describe("默认 sendCard（真 lark-api + 假 lark-cli）：按「建卡 / 发消息」两步标 maybeDelivered（第 40 轮评审 P3-2）", () => {
  let cli: FakeCardCli | undefined;
  afterEach(() => {
    cli?.restore();
    cli = undefined;
  });

  /** 已绑群的标准桩，**不**桩 sendCard——走 defaultDeps 里真的那条 */
  const wireDefaultSend = () =>
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendDoc: stubDoc(),
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
      probeAuthStatus: async (): Promise<LarkAuthStatus> => ({ appId: "cli_self", userOpenId: "ou_me", botAvailable: true }),
    });
  const share = () => shareToRequirementGroup(baseTask(), { kind: "message", content: "x" }, { allowCreate: false });

  it("两步都成功：先建卡、再发消息，回执带 message_id，没有 maybeDelivered", async () => {
    cli = await installFakeCardCli();
    wireDefaultSend();
    const r = await share();
    expect(r.messageId).toBe("om_fake_1");
    expect(r).not.toHaveProperty("maybeDelivered");
    expect(cli.calls).toEqual(["create", "send"]);
  });

  it.each<[string, CardCliReply]>([
    ["lark-cli 超时被杀", { kind: "killed" }],
    ["飞书拒收卡片（200860 卡片内容超限）", { kind: "reject", error: { code: 200860, message: "card content exceeds limit" } }],
    ["建卡「成功」但回包缺 card_id", { kind: "ok", data: {} }],
  ])("建卡那一步失败——%s → lark_error + maybeDelivered === false（建卡不落消息），发消息那一步根本没发生", async (_label, reply) => {
    cli = await installFakeCardCli({ create: [reply] });
    wireDefaultSend();
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: false });
    expect(cli.calls).toEqual(["create"]);
  });

  it("win32 命令行预检拒收（卡片太大，ARGV_TOO_LONG）→ lark_error + maybeDelivered === false：lark-cli 连起都没起", async () => {
    cli = await installFakeCardCli();
    __setLarkPlatformForTest("win32");
    wireDefaultSend();
    // 链接按钮封顶 10 个、label 截 20 字，但 URL 不截：10 条各 4000 字的长链接 → 整张卡 JSON 远超 Windows 命令行上限
    const links = Array.from({ length: 10 }, (_, i) => ({ label: `MR ${i + 1}`, url: `https://gitlab.example.com/mr/${i}?${"q".repeat(4000)}` }));
    const err = await shareToRequirementGroup(baseTask(), { kind: "message", content: "x", links }, { allowCreate: false }).then(
      () => null,
      (e: unknown) => e as FeishuGroupError,
    );
    expect(err).toBeInstanceOf(FeishuGroupError);
    expect(err!.code).toBe("lark_error");
    expect(err!.maybeDelivered).toBe(false);
    expect(cli.calls).toEqual([]);
  });

  it.each<[string, CardCliReply]>([
    ["lark-cli 超时（回执丢了，消息可能已落群）", { kind: "killed" }],
    ["发成功但回包缺 message_id", { kind: "ok", data: { chat_id: "oc_exist" } }],
    // 同一张错误码表里的 230049「消息正在发送中」——业务码不等于没发出去
    ["飞书回「消息正在发送中」（230049）", { kind: "reject", error: { code: 230049, message: "The message is being sent" } }],
  ])("发消息那一步失败——%s → lark_error + maybeDelivered === true；建卡那一步已经成功", async (_label, reply) => {
    cli = await installFakeCardCli({ send: [reply] });
    wireDefaultSend();
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: true });
    expect(cli.calls).toEqual(["create", "send"]);
  });

  it("发消息那一步被飞书明确拒收（bot 不在群 230002）→ bot_not_in_group + maybeDelivered === false（原有口径不变）", async () => {
    cli = await installFakeCardCli({ send: [{ kind: "reject", error: { code: 230002, message: "The bot can not be outside the group" } }] });
    wireDefaultSend();
    await expect(share()).rejects.toMatchObject({ code: "bot_not_in_group", maybeDelivered: false });
    expect(cli.calls).toEqual(["create", "send"]);
  });

  // 第 41 轮评审（b）：230025 以前只通过「注入的 sendCard」测——这里走真的 lark-api 链：假 lark-cli 在发消息那一步返回业务码 →
  // 真 `runLark` 归一错误 → 真 `sendInteractiveCardToChat`（发消息一步不打阶段记号）→ 真 `shareToRequirementGroup` 的 `provesNotDelivered`。
  // 它的对照 230049「消息正在发送中」的真链用例就是上面那组 it.each 里的一行（与超时 / 缺 message_id 并列、断言 true）。
  // lark-cli 的 JSON 里 code 可能是数字也可能是字符串，两种都要认。
  it.each<[string, number | string]>([
    ["数字 230025", 230025],
    ["字符串 \"230025\"", "230025"],
  ])("发消息那一步被飞书对请求体明确拒收（消息体超长，%s）→ lark_error + maybeDelivered === false；建卡那一步已经成功", async (_label, code) => {
    cli = await installFakeCardCli({ send: [{ kind: "reject", error: { code, message: "The length of the message content reaches its limit" } }] });
    wireDefaultSend();
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: false });
    // 确实走进了发消息那一步（建卡已成功、消息被拒收）：这个 false 不是「发之前就挂」得来的
    expect(cli.calls).toEqual(["create", "send"]);
    expect(cli.invocations[1]!.args).toEqual(expect.arrayContaining(["--chat-id", "oc_exist", "--msg-type", "interactive"]));
  });

  // 第 41 轮评审（b）：lark-cli 起不来（二进制不存在 / 没有执行权限）。夹具的错取自 Node 实测形状（message `spawn <bin> ENOENT`、code 是字符串、无 killed）。
  // 建卡那一步起不来 = 一条消息都没发；发消息那一步起不来 = 保守，与超时同口径（结果不明）——不因「进程没起来」就放宽成「一定没发」（见 lark-api-card-stage.test.ts 的说明）。
  const SPAWN_CASES: Array<[string, SpawnErrorCode]> = [
    ["二进制不存在", "ENOENT"],
    ["没有执行权限", "EACCES"],
  ];

  it.each(SPAWN_CASES)("建卡那一步 lark-cli 起不来（%s，spawn %s）→ lark_error + maybeDelivered === false；发消息那一步根本没发生", async (_label, code) => {
    cli = await installFakeCardCli({ create: [{ kind: "spawn_error", code }] });
    wireDefaultSend();
    const err = await share().then(
      () => null,
      (e: unknown) => e as FeishuGroupError,
    );
    expect(err).toBeInstanceOf(FeishuGroupError);
    expect(err!.code).toBe("lark_error");
    expect(err!.maybeDelivered).toBe(false);
    // 报错里带得出原因（用户照着装 lark-cli / 给执行权限）
    expect(err!.message).toContain(code);
    expect(cli.calls).toEqual(["create"]);
  });

  it.each(SPAWN_CASES)("发消息那一步 lark-cli 起不来（%s，spawn %s）→ lark_error + maybeDelivered === true（保守，与超时同口径）；建卡那一步已经成功", async (_label, code) => {
    cli = await installFakeCardCli({ send: [{ kind: "spawn_error", code }] });
    wireDefaultSend();
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: true });
    expect(cli.calls).toEqual(["create", "send"]);
  });

  it("阶段记号跟着错误对象走、不是全局状态：同一进程里先后两次分享各判各的", async () => {
    cli = await installFakeCardCli({ create: [{ kind: "killed" }], send: [{ kind: "killed" }] });
    wireDefaultSend();
    await expect(share()).rejects.toMatchObject({ maybeDelivered: false }); // 第一次：建卡就超时
    await expect(share()).rejects.toMatchObject({ maybeDelivered: true }); // 第二次：建卡成功、发消息超时
    expect(cli.calls).toEqual(["create", "create", "send"]);
  });
});

/**
 * 第 41 轮评审 (c)：`lark_not_authed` 的证据来源——只有「错误本身就是拒收」才算没落群。
 *
 * `mapExternalError` 对**任何** `LarkApiError`（不分哪一步、不看错误是什么）都会先**事后**去查一次 `auth status`（本机凭据快照）：
 * bot 不可用 → 一律映射成 `lark_not_authed`。而 `lark_not_authed` 在 `SEND_REFUSED_CODES` 里（= 飞书明确拒收、没落群）。于是：
 * 发消息那一步超时 / 回执丢了（结果不明，卡片可能已经落群）、而这时本机凭据恰好失效 → 被判成「明确拒收」→ `maybeDelivered=false` →
 * 提测 @ 退防重占位 → agent 重调 → 若那条其实已落群，群里就是两条 @（窗口极窄，但从第 39 轮起就在）。
 *
 * 修法：`lark_not_authed` 只有**错误本身**就是明确拒收（措辞明说没登录 / 带权限违规字段）才算没落群；仅凭事后查 auth status 判出来的，
 * 发送那一步的结果仍然不明，保守按 `maybeDelivered=true`。**码不变**（仍是 `lark_not_authed`）——用户照样看到「飞书机器人未登录，去授权」的提示，只是不再据此放行重调。
 *
 * 这里走真链：不注入 `sendCard`、也不注入 `probeAuthStatus`——默认 sendCard（真 `sendInteractiveCardToChat`）+ 事后查凭据走真 `probeLarkAuthStatus` → 真 `runLark` →
 * 假 lark-cli（tests/helpers/fake-lark-card-cli.ts 的 `auth_status` 剧本）。`cli.calls` 里 `auth_status` 排在失败的那一步**之后**，即「错误之后再去查」的时序证据。
 * 全程不起真子进程、不联网（夹具 restore 之后 lark-api 的默认 exec 是 deny 闸）。
 */
describe("lark_not_authed 的证据来源：只有错误本身就是拒收才算「没落群」（第 41 轮评审 (c)）", () => {
  let cli: FakeCardCli | undefined;
  afterEach(() => {
    cli?.restore();
    cli = undefined;
  });

  /** 已绑群的标准桩；`sendCard` / `probeAuthStatus` 都不桩——走 defaultDeps 里真的那两条 */
  const wireRealProbe = () =>
    __setFeishuGroupDepsForTest({
      ...noRegistryDeps,
      sendDoc: stubDoc(),
      fetchGroupType: async () => ({ value: "bind", groupId: "oc_exist" }),
      decodeUrl: async () => ({ workItemId: "10001", simpleName: "space" }),
      fetchWorkitemName: async () => "登录优化",
      resolveSenderName: async () => "测试用户",
      getBotInfo: async () => ({ appId: "cli_self", ownerOpenId: "ou_me" }),
    });
  const share = () => shareToRequirementGroup(baseTask(), { kind: "message", content: "x" }, { allowCreate: false });

  /** 本机凭据恰好失效：事后查 auth status 读到 bot 不可用 */
  const botGone: CardCliReply = { kind: "ok", data: AUTH_STATUS_BOT_UNAVAILABLE };
  /** lark-cli 明说没登录（错误**本身**就是认证失败） */
  const notLoggedIn: CardCliReply = { kind: "reject", error: { message: "not logged in: run `lark-cli auth login` first" } };

  it.each<[string, CardCliReply]>([
    ["lark-cli 超时（回执丢了，消息可能已落群）", { kind: "killed" }],
    ["发成功但回包缺 message_id", { kind: "ok", data: { chat_id: "oc_exist" } }],
    ["飞书回「消息正在发送中」（230049，在途那条随后会落群）", { kind: "reject", error: { code: 230049, message: "The message is being sent" } }],
  ])("发消息那一步结果不明（%s）、事后查出 bot 不可用 → 码仍是 lark_not_authed，但 maybeDelivered === true（不能当明确拒收）", async (_label, reply) => {
    cli = await installFakeCardCli({ send: [reply], auth_status: [botGone] });
    wireRealProbe();
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: true });
    // 「错误之后再去查」：auth status 排在失败的发消息那一步之后；建卡那一步是成功的
    expect(cli.calls).toEqual(["create", "send", "auth_status"]);
  });

  it("对照：bot 可用时发消息那一步超时 → lark_error + maybeDelivered === true（bot 可用就一定不是未登录；与改前一致）", async () => {
    cli = await installFakeCardCli({ send: [{ kind: "killed" }], auth_status: [] });
    wireRealProbe();
    await expect(share()).rejects.toMatchObject({ code: "lark_error", maybeDelivered: true });
    expect(cli.calls).toEqual(["create", "send", "auth_status"]);
  });

  it("错误本身明说没登录、auth status 也说 bot 不可用（双证据）→ lark_not_authed + maybeDelivered === false（明确拒收，没落群）", async () => {
    cli = await installFakeCardCli({ send: [notLoggedIn], auth_status: [botGone] });
    wireRealProbe();
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: false });
    expect(cli.calls).toEqual(["create", "send", "auth_status"]);
  });

  it("错误本身明说没登录、auth status 读不到（退关键词）→ lark_not_authed + maybeDelivered === false", async () => {
    // 读不到用 reject（非瞬时、不会被 lark-api 当幂等命令重试成功）：auth status 失败 → probeLarkAuthStatus 返回 null → 退措辞判断
    cli = await installFakeCardCli({
      send: [notLoggedIn],
      auth_status: [{ kind: "reject", error: { message: "auth status: credential store unreadable" } }],
    });
    wireRealProbe();
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: false });
    expect(cli.calls).toEqual(["create", "send", "auth_status"]);
  });

  // 同一个错误（飞书以权限违规拒收）不该因为事后查到的凭据状态不同，就在「落没落群」上给出两种答案：
  // bot 可用时它是 lark_permission（明确拒收 → false，已有用例）；bot 恰好不可用时码被盖成 lark_not_authed，但错误本身仍是明确拒收 → 照样 false
  it("错误自带权限违规（飞书明确拒收）、auth status 恰好也说 bot 不可用 → lark_not_authed + maybeDelivered === false（不退化）", async () => {
    cli = await installFakeCardCli({
      send: [{ kind: "reject", error: { code: 99991672, message: "Access denied", permission_violations: [{ subject: "im:message" }] } }],
      auth_status: [botGone],
    });
    wireRealProbe();
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: false });
    expect(cli.calls).toEqual(["create", "send", "auth_status"]);
  });

  it("建卡那一步失败（一定没发出）、事后查出 bot 不可用 → lark_not_authed + maybeDelivered === false：与事后探测无关，发消息那一步根本没发生", async () => {
    cli = await installFakeCardCli({ create: [{ kind: "killed" }], auth_status: [botGone] });
    wireRealProbe();
    await expect(share()).rejects.toMatchObject({ code: "lark_not_authed", maybeDelivered: false });
    expect(cli.calls).toEqual(["create", "auth_status"]);
  });
});
