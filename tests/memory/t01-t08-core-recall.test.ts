/**
 * Flowship Global Memory System — Acceptance Tests T01–T08
 * Core Recall, Multi-Hop, Semantic/Synonym, Explicit Commands,
 * Session Rebuild, Privacy/Temporary/Excluded, Project Scope & Feishu Isolation
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-t01-08-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, writeMeta, appendEventLine } = await import("@/lib/server/task-fs-core");
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { indexTaskIncremental: indexTaskEvents } = await import("@/lib/server/memory/observe");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

const TEST_RECIPIENT = "cursor@default";

async function seedChatWindow(opts: {
  id: string;
  title: string;
  repoPaths?: string[];
  memoryPrivate?: boolean;
  memoryExcluded?: boolean;
  memoryTemporary?: boolean;
  feishuGroupChatId?: string;
  messages: Array<{ id: string; role: "user" | "assistant"; text: string; ts: number }>;
}): Promise<void> {
  await writeMeta({
    id: opts.id,
    title: opts.title,
    mode: "chat",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: opts.repoPaths ?? [],
    memoryPrivate: opts.memoryPrivate,
    memoryExcluded: opts.memoryExcluded,
    memoryTemporary: opts.memoryTemporary,
    feishuGroupChatId: opts.feishuGroupChatId,
    createdAt: opts.messages[0]?.ts ?? Date.now() - 60_000,
    updatedAt: opts.messages[opts.messages.length - 1]?.ts ?? Date.now(),
  });
  for (const m of opts.messages) {
    await appendEventLine(opts.id, {
      id: m.id,
      kind: m.role === "user" ? "user_reply" : "assistant_message",
      ts: m.ts,
      text: m.text,
    });
  }
}

async function enableMemory(extra: Record<string, unknown> = {}): Promise<void> {
  await memoryStore.updatePolicy({
    patch: {
      enabled: true,
      useSaved: true,
      useHistory: true,
      includeLegacyBeforeEnable: true,
      semanticEnabled: true,
      allowedRecipients: [
        {
          recipientKey: TEST_RECIPIENT,
          providerId: "cursor",
          label: "Cursor",
          allowedAt: Date.now(),
        },
      ],
      ...extra,
    },
  });
}

beforeAll(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
});

beforeEach(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(path.join(TMP_ROOT, "memory"), { recursive: true, force: true });
  await fs.rm(DATA_DIR, { recursive: true, force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
  await enableMemory();
});

afterAll(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("T01–T08: 全局记忆核心召回与隔离验收", () => {
  it("T01: 换新窗口后自动召回历史项目架构决策并附带可核验引用", async () => {
    const repo = ["/workspace/alpha-pay"];
    const baseTs = Date.now() - 10 * 86400_000;
    await seedChatWindow({
      id: "win_old_arch",
      title: "支付网关存储选型",
      repoPaths: repo,
      messages: [
        {
          id: "ev_arch_1",
          role: "user",
          text: "支付网关对账流水表我们最后决定用 PostgreSQL 分区表而不是 MongoDB，因为需要强事务一致性。",
          ts: baseTs,
        },
        {
          id: "ev_arch_2",
          role: "assistant",
          text: "明白，对账流水采用 PostgreSQL 按月分区表以保证 ACID 事务。",
          ts: baseTs + 5000,
        },
      ],
    });
    await indexTaskEvents("win_old_arch", { dataRoot: TMP_ROOT });

    await seedChatWindow({
      id: "win_new_arch",
      title: "新对话",
      repoPaths: repo,
      messages: [],
    });

    const plan = await memoryService.prepare(
      {
        taskId: "win_new_arch",
        turnId: "turn_t01",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前我们支付网关对账流水表为什么选 PostgreSQL？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );

    expect(plan.status).toBe("ready");
    expect(plan.sources.length).toBeGreaterThan(0);
    expect(plan.renderedBlock).toContain("PostgreSQL");
    expect(plan.sources.some((s) => s.taskId === "win_old_arch")).toBe(true);
  });

  it("T02: 两跳实体召回（先查代号定义再关联第二窗口讨论）", async () => {
    const repo = ["/workspace/multi-hop"];
    const baseTs = Date.now() - 20 * 86400_000;
    await seedChatWindow({
      id: "win_hop_1",
      title: "代号立项",
      repoPaths: repo,
      messages: [
        {
          id: "ev_hop_1",
          role: "user",
          text: "我们把清结算引擎重构项目命名为「北极星」，负责人是架构组。",
          ts: baseTs,
        },
      ],
    });
    await seedChatWindow({
      id: "win_hop_2",
      title: "缓存压测",
      repoPaths: repo,
      messages: [
        {
          id: "ev_hop_2",
          role: "user",
          text: "「北极星」的分布式锁最终采用 Redisson 看门狗机制，超时时间设为 30 秒。",
          ts: baseTs + 86400_000,
        },
      ],
    });
    await indexTaskEvents("win_hop_1", { dataRoot: TMP_ROOT });
    await indexTaskEvents("win_hop_2", { dataRoot: TMP_ROOT });

    await seedChatWindow({
      id: "win_hop_query",
      title: "查询窗口",
      repoPaths: repo,
      messages: [],
    });

    const plan = await memoryService.prepare(
      {
        taskId: "win_hop_query",
        turnId: "turn_t02",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前清结算引擎重构项目的分布式锁超时时间怎么定的？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );

    expect(plan.status).toBe("ready");
    const taskIds = new Set(plan.sources.map((s) => s.taskId));
    expect(taskIds.has("win_hop_2")).toBe(true);
    expect(plan.renderedBlock).toContain("Redisson");
  });

  it("T03: 开启本地语义增强后不同措辞仍能通过混合检索召回", async () => {
    const repo = ["/workspace/semantic-app"];
    const baseTs = Date.now() - 5 * 86400_000;
    await seedChatWindow({
      id: "win_sem_1",
      title: "令牌续期讨论",
      repoPaths: repo,
      messages: [
        {
          id: "ev_sem_1",
          role: "user",
          text: "客户端鉴权令牌快到期时采用双令牌静默续期方案，RefreshToken 有效期 14 天。",
          ts: baseTs,
        },
      ],
    });
    await indexTaskEvents("win_sem_1", { dataRoot: TMP_ROOT });

    await seedChatWindow({
      id: "win_sem_q",
      title: "新问",
      repoPaths: repo,
      messages: [],
    });

    const plan = await memoryService.prepare(
      {
        taskId: "win_sem_q",
        turnId: "turn_t03",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前登录态令牌续期方案 RefreshToken 有效期怎么定的？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );

    expect(plan.status).toBe("ready");
    expect(plan.renderedBlock).toContain("RefreshToken");
  });

  it("T04: 明确「记住 / 改用」生效，一次性临时要求不覆盖长期偏好", async () => {
    await seedChatWindow({ id: "win_pref", title: "偏好测试", messages: [] });

    const r1 = await memoryService.handleExplicitCommand({
      taskId: "win_pref",
      eventId: "ev_cmd_1",
      text: "请记住：以后回答问题都先给结论再给步骤",
      dataRoot: TMP_ROOT,
    });
    expect(r1.handled).toBe(true);
    expect(r1.action).toBe("saved");

    // 一次性覆盖不应被当作长期偏好保存
    const rOneTime = await memoryService.handleExplicitCommand({
      taskId: "win_pref",
      eventId: "ev_cmd_2",
      text: "仅这次先用英文回复我",
      dataRoot: TMP_ROOT,
    });
    expect(rOneTime.handled).toBe(false);

    // 明确更新同一 slot
    const r2 = await memoryService.handleExplicitCommand({
      taskId: "win_pref",
      eventId: "ev_cmd_3",
      text: "以后改用 pnpm 而不是 yarn 来管理依赖",
      dataRoot: TMP_ROOT,
    });
    expect(r2.handled).toBe(true);
    expect(r2.action).toBe("updated");

    const list = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(list.items.some((i) => i.body.includes("先给结论"))).toBe(true);
    expect(list.items.some((i) => i.body.includes("pnpm"))).toBe(true);
    expect(list.items.some((i) => i.body.includes("仅这次"))).toBe(false);
  });

  it("T05: 遗忘记忆后已暴露该记忆的活跃会话在发送前触发 restart 重建", async () => {
    await seedChatWindow({ id: "win_sess", title: "长会话", messages: [] });
    const scope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    const created = await memoryStore.createSaved(
      {
        scopeId: scope.id,
        kind: "preference",
        slot: "reply.style",
        body: "回复始终保持极其简短，不超过三行",
        origin: "manual",
        state: "active",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(created.item).toBeDefined();

    const plan = await memoryService.prepare(
      {
        taskId: "win_sess",
        turnId: "turn_t05_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我总结一下这段日志",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(plan.status).toBe("ready");

    const instanceKey = "inst_t05_a";
    await memoryService.reserveExposure(plan, instanceKey, { dataRoot: TMP_ROOT });
    expect(memoryService.checkBeforeSend(plan, instanceKey, TMP_ROOT)).toBe("allow");
    memoryService.settle(plan.turnId, "delivered", instanceKey, TMP_ROOT);

    // 遗忘这条记忆
    const preview = await memoryStore.previewForget(
      { mode: "saved", savedId: created.item!.id },
      { dataRoot: TMP_ROOT },
    );
    await memoryStore.commitForget(
      { confirmToken: preview.confirmToken },
      { dataRoot: TMP_ROOT },
    );

    // 原会话实例在 checkBeforeSend 必须返回 restart，触发干净会话重建
    expect(memoryService.checkBeforeSend(plan, instanceKey, TMP_ROOT)).toBe("restart");
  });

  it("T06: 排除窗口与无记忆窗口绝不被读取或索引；仅本机私有窗口允许本机使用且阻断外部桥接", async () => {
    const repo = ["/workspace/secret-proj"];
    const now = Date.now();
    await seedChatWindow({
      id: "win_excluded",
      title: "排除财务讨论",
      repoPaths: repo,
      memoryExcluded: true,
      messages: [
        {
          id: "ev_excl_1",
          role: "user",
          text: "排除代号「暗影九号」预算为 880 万。",
          ts: now - 10_000,
        },
      ],
    });
    await seedChatWindow({
      id: "win_temp",
      title: "临时无记忆窗口",
      repoPaths: repo,
      memoryTemporary: true,
      messages: [
        {
          id: "ev_temp_1",
          role: "user",
          text: "临时测试代号「幻影七号」配置。",
          ts: now - 9_000,
        },
      ],
    });
    await seedChatWindow({
      id: "win_private",
      title: "仅本机对话",
      repoPaths: repo,
      memoryPrivate: true,
      messages: [
        {
          id: "ev_priv_1",
          role: "user",
          text: "仅本机代号「青龙一号」内部协议版本为 v3。",
          ts: now - 8_000,
        },
      ],
    });
    await indexTaskEvents("win_excluded", { dataRoot: TMP_ROOT });
    await indexTaskEvents("win_temp", { dataRoot: TMP_ROOT });
    await indexTaskEvents("win_private", { dataRoot: TMP_ROOT });

    await seedChatWindow({
      id: "win_normal",
      title: "普通窗口",
      repoPaths: repo,
      messages: [],
    });

    // 普通窗口无法查到排除/临时窗口内容
    const planNormal = await memoryService.prepare(
      {
        taskId: "win_normal",
        turnId: "turn_t06_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前暗影九号和幻影七号的配置是什么？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planNormal.renderedBlock ?? "").not.toContain("暗影九号");
    expect(planNormal.renderedBlock ?? "").not.toContain("幻影七号");

    // 排除窗口与临时窗口自身均被拒绝读取记忆
    const planExcluded = await memoryService.prepare(
      {
        taskId: "win_excluded",
        turnId: "turn_t06_excl",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前有什么约定？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planExcluded.status).toBe("denied");

    const planTemp = await memoryService.prepare(
      {
        taskId: "win_temp",
        turnId: "turn_t06_2",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前有什么约定？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planTemp.status).toBe("denied");

    // 仅本机私有窗口（memoryPrivate）允许本机用户召回，但拒绝 bridge 外部触发
    const planPrivateLocal = await memoryService.prepare(
      {
        taskId: "win_private",
        turnId: "turn_t06_priv_local",
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我查一下之前的配置",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planPrivateLocal.status).not.toBe("denied");

    const planPrivateBridge = await memoryService.prepare(
      {
        taskId: "win_private",
        turnId: "turn_t06_priv_bridge",
        channel: "chat",
        trigger: "bridge",
        originalText: "青龙一号协议版本是多少？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planPrivateBridge.status).toBe("denied");
  });

  it("T07: 项目级作用域严格隔离（项目 A 的讨论绝不泄露到项目 B）", async () => {
    const now = Date.now();
    await seedChatWindow({
      id: "win_proj_a",
      title: "项目 A 数据库",
      repoPaths: ["/workspace/project-a"],
      messages: [
        {
          id: "ev_pa_1",
          role: "user",
          text: "项目 A 的订单服务采用 ClickHouse 做实时分析，端口 9000。",
          ts: now - 5000,
        },
      ],
    });
    await indexTaskEvents("win_proj_a", { dataRoot: TMP_ROOT });

    await seedChatWindow({
      id: "win_proj_b",
      title: "项目 B 提问",
      repoPaths: ["/workspace/project-b"],
      messages: [],
    });

    const planB = await memoryService.prepare(
      {
        taskId: "win_proj_b",
        turnId: "turn_t07",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前订单服务用 ClickHouse 的端口是多少？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );

    expect(planB.renderedBlock ?? "").not.toContain("ClickHouse");
    expect(planB.sources.every((s) => s.taskId !== "win_proj_a")).toBe(true);
  });

  it("T08: 飞书群聊、外部触发、定时触发与非本人消息绝不读取也绝不入库", async () => {
    const repo = ["/workspace/feishu-iso"];
    await seedChatWindow({
      id: "win_group",
      title: "飞书群聊窗口",
      repoPaths: repo,
      feishuGroupChatId: "oc_group_12345",
      messages: [
        {
          id: "ev_grp_1",
          role: "user",
          text: "群里同事说密码规则代号「群聊机密XYZ」",
          ts: Date.now() - 3000,
        },
      ],
    });
    await indexTaskEvents("win_group", { dataRoot: TMP_ROOT });

    await seedChatWindow({
      id: "win_owner",
      title: "本人窗口",
      repoPaths: repo,
      messages: [],
    });

    // 1. 飞书群聊内容绝不进入本人窗口召回
    const planOwner = await memoryService.prepare(
      {
        taskId: "win_owner",
        turnId: "turn_t08_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前群聊机密XYZ怎么定的？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planOwner.renderedBlock ?? "").not.toContain("群聊机密XYZ");

    // 2. 非 local-user 触发全部被硬门禁拒绝
    for (const trigger of ["bridge", "scheduled", "foreign", "internal"] as const) {
      const denied = await memoryService.prepare(
        {
          taskId: "win_owner",
          turnId: `turn_t08_${trigger}`,
          channel: "chat",
          trigger,
          originalText: "帮我查一下之前的偏好",
          recipientKey: TEST_RECIPIENT,
        },
        { dataRoot: TMP_ROOT },
      );
      expect(denied.status).toBe("denied");
    }

    // 3. 绑定飞书群的窗口即使 local-user 也拒绝读取记忆
    const groupRead = await memoryService.prepare(
      {
        taskId: "win_group",
        turnId: "turn_t08_grp",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前有什么偏好？",
        recipientKey: TEST_RECIPIENT,
      },
      { dataRoot: TMP_ROOT },
    );
    expect(groupRead.status).toBe("denied");
  });
});
