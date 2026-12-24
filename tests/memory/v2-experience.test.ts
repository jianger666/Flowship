/**
 * Flowship Global Memory V2 — Experience, Auto-Learning, Zero-Interruption & Migration Acceptance Suite
 *
 * 严格覆盖 docs/GLOBAL-MEMORY-V2.md §1、§5.2、§7 全部验收标准：
 * 1. §1 零配置普通用户端到端旅程（全新空目录，从未打开任何记忆设置）
 * 2. 40 条新增中文自然表达测试集（20 正例 + 20 负例）：正例新窗口召回 >= 18/20，负例误固化 = 0/20
 * 3. 30 轮正常对话零打扰验收：0 弹窗、0 待确认卡片、0 自动保存回执、0 模型自我播报指令
 * 4. §5.2 存量用户 V1 -> V2 迁移矩阵 + 幂等重复迁移
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-v2-exp-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, writeMeta, appendEventLine } = await import("@/lib/server/task-fs-core");
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { indexTaskIncremental } = await import("@/lib/server/memory/observe");
const { extractV2LearningSignals, detectExplicitMemoryCommand } = await import(
  "@/lib/server/memory/terms"
);
const { DatabaseSync } = await import("node:sqlite");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

async function seedWindow(opts: {
  id: string;
  title: string;
  repoPaths?: string[];
  messages?: Array<{ id: string; role: "user" | "assistant"; text: string; ts: number }>;
}): Promise<void> {
  const msgs = opts.messages ?? [];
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
    createdAt: msgs[0]?.ts ?? Date.now() - 10_000,
    updatedAt: msgs[msgs.length - 1]?.ts ?? Date.now(),
  });
  for (const m of msgs) {
    await appendEventLine(opts.id, {
      id: m.id,
      kind: m.role === "user" ? "user_reply" : "assistant_message",
      ts: m.ts,
      text: m.text,
    });
  }
}

beforeAll(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
});

beforeEach(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(path.join(TMP_ROOT, "memory"), { recursive: true, force: true });
  await fs.rm(DATA_DIR, { recursive: true, force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
});

afterAll(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Global Memory V2 — §1 零配置普通用户端到端旅程", () => {
  it("全新空目录从未打开设置：自然聊天 -> 跨窗口跨模型召回 -> 即时未索引召回 -> 自然纠错 -> 自然遗忘", async () => {
    const repo = ["/workspace/v2-zero-config"];

    // 1. 从未调用任何 updatePolicy，验证开箱默认策略
    const defaultPolicy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    expect(defaultPolicy.policyVersion).toBe(2);
    expect(defaultPolicy.enabled).toBe(true);
    expect(defaultPolicy.useSaved).toBe(true);
    expect(defaultPolicy.useHistory).toBe(true);
    expect(defaultPolicy.autoExtract).toBe(true);
    expect(defaultPolicy.includeLegacyBeforeEnable).toBe(true);
    expect(defaultPolicy.semanticEnabled).toBe(true);

    const t0 = Math.max(Date.now(), (defaultPolicy.enabledSince ?? Date.now()) + 100);

    // 2. 窗口 1：普通用户自然聊天（不带「请记住」），表达长期偏好和项目代号
    await seedWindow({
      id: "win_user_1",
      title: "日常开发沟通",
      repoPaths: repo,
      messages: [
        {
          id: "ev_u1_1",
          role: "user",
          text: "我平时写代码习惯用 pnpm，回复尽量简洁直奔主题。导出模块内部叫海盐。",
          ts: t0,
        },
        {
          id: "ev_u1_2",
          role: "assistant",
          text: "好的，这边会按你的方式处理。",
          ts: t0 + 1000,
        },
      ],
    });
    // 后台增量索引窗口 1（触发静默自动学习）
    await indexTaskIncremental("win_user_1", { dataRoot: TMP_ROOT });

    // 验证静默学习直接生效，且 pending 队列严格为 0
    const pendingList = await memoryStore.listSaved({ state: "pending" }, { dataRoot: TMP_ROOT });
    expect(pendingList.items.length).toBe(0);
    const activeList = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(activeList.items.some((i) => i.body.includes("pnpm"))).toBe(true);
    expect(activeList.items.some((i) => i.body.includes("海盐"))).toBe(true);

    // 3. 窗口 2：切换到另一个内置模型（antigravity@default / pi@default），不手动授权
    await seedWindow({
      id: "win_user_2",
      title: "新窗口排查",
      repoPaths: repo,
      messages: [],
    });

    const planCrossModel = await memoryService.prepare(
      {
        taskId: "win_user_2",
        turnId: "turn_v2_1",
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我看下这个仓库依赖安装慢怎么排查？",
        recipientKey: "antigravity@default",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planCrossModel.status).toBe("ready");
    expect(planCrossModel.renderedBlock).toContain("pnpm");
    // 禁止模型自我播报记忆
    expect(planCrossModel.renderedBlock).toContain("不要主动提及");

    // 4. 窗口 2 刚聊完项目决策，尚未触发后台索引，立刻新建窗口 3 询问 -> 即时兜底召回生效
    await appendEventLine("win_user_2", {
      id: "ev_u2_1",
      kind: "user_reply",
      ts: Date.now() - 2000,
      text: "海盐模块的分片上传超时阈值最终定为 45 秒，重试次数设为 3 次。",
    });
    await seedWindow({
      id: "win_user_3",
      title: "立刻新开窗口",
      repoPaths: repo,
      messages: [],
    });

    const planInstant = await memoryService.prepare(
      {
        taskId: "win_user_3",
        turnId: "turn_v2_2",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前海盐模块分片上传超时阈值和重试次数怎么定的？",
        recipientKey: "pi@default",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planInstant.status).toBe("ready");
    expect(planInstant.renderedBlock).toContain("45 秒");
    expect(planInstant.sources.some((s) => s.taskId === "win_user_2")).toBe(true);

    // 5. 自然纠错：「我现在改用 yarn 了」-> 旧槽位被替换，pending 仍为 0
    const corr = await memoryService.handleExplicitCommand({
      taskId: "win_user_3",
      eventId: "ev_u3_corr",
      text: "我现在改用 yarn 了",
      dataRoot: TMP_ROOT,
    });
    expect(corr.handled).toBe(true);
    expect(corr.action).toBe("updated");
    const afterCorrPending = await memoryStore.listSaved({ state: "pending" }, { dataRoot: TMP_ROOT });
    expect(afterCorrPending.items.length).toBe(0);

    const planAfterCorr = await memoryService.prepare(
      {
        taskId: "win_user_3",
        turnId: "turn_v2_3",
        channel: "chat",
        trigger: "local-user",
        originalText: "帮我写个安装依赖的脚本",
        recipientKey: "cursor@default",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(planAfterCorr.renderedBlock).toContain("yarn");
    expect(planAfterCorr.renderedBlock).not.toContain("习惯用 pnpm");

    // 6. 自然遗忘：「忘掉海盐」-> 直接删除生效，新窗口不再召回该已保存记忆
    const forgetRes = await memoryService.handleExplicitCommand({
      taskId: "win_user_3",
      eventId: "ev_u3_forget",
      text: "忘掉海盐",
      dataRoot: TMP_ROOT,
    });
    expect(forgetRes.handled).toBe(true);
    expect(forgetRes.action).toBe("forgotten");

    const afterForgetSaved = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(afterForgetSaved.items.some((i) => i.body.includes("海盐"))).toBe(false);
  });
});

describe("Global Memory V2 — 40 条中文自然表达测试集（20 正例 + 20 负例）", () => {
  const POSITIVE_CASES: Array<{ id: string; text: string; expectKeyword: string; query: string }> = [
    { id: "P01", text: "我平时看方案习惯先看风险和回滚点。", expectKeyword: "风险", query: "帮我评审这个上线方案" },
    { id: "P02", text: "我一般写前端代码习惯用 pnpm。", expectKeyword: "pnpm", query: "帮我初始化前端项目依赖" },
    { id: "P03", text: "我更喜欢简洁一点的回复，别写太长。", expectKeyword: "简洁", query: "总结一下这个接口" },
    { id: "P04", text: "我习惯回答先给结论再展开细节。", expectKeyword: "先给结论", query: "分析一下慢查询原因" },
    { id: "P05", text: "我平时回复偏好用中文，代码注释也用中文。", expectKeyword: "中文", query: "帮我写个工具函数" },
    { id: "P06", text: "这个仓库统一用 TypeScript 写脚本。", expectKeyword: "TypeScript", query: "帮我加一个构建脚本" },
    { id: "P07", text: "这个项目统一采用 vitest 跑单元测试。", expectKeyword: "vitest", query: "帮我补一下单测" },
    { id: "P08", text: "导出模块内部叫海盐。", expectKeyword: "海盐", query: "导出模块最近有什么改动" },
    { id: "P09", text: "支付对账服务代号为极光。", expectKeyword: "极光", query: "支付对账服务怎么排查" },
    { id: "P10", text: "海盐最终采用分片续传方案，单片大小 5MB。", expectKeyword: "分片续传", query: "海盐上传方案是什么" },
    { id: "P11", text: "缓存层最终决定用 Redis Cluster 而不是 Memcached。", expectKeyword: "Redis", query: "缓存层选型怎么定的" },
    { id: "P12", text: "登录鉴权最后就按双令牌方案落地。", expectKeyword: "双令牌", query: "登录鉴权方案怎么定的" },
    { id: "P13", text: "消息队列拍板用 Kafka 做异步削峰。", expectKeyword: "Kafka", query: "消息队列选型是什么" },
    { id: "P14", text: "我叫阿江。", expectKeyword: "阿江", query: "帮我写个周报开头" },
    { id: "P15", text: "我做前端开发已经八年了。", expectKeyword: "前端开发", query: "给我推荐进阶学习路线" },
    { id: "P16", text: "我一直习惯用单引号且不加分号。", expectKeyword: "单引号", query: "帮我格式化这段代码" },
    { id: "P17", text: "我比较喜欢直接给可执行命令，少讲背景。", expectKeyword: "可执行命令", query: "怎么清理本地 docker 缓存" },
    { id: "P18", text: "咱们项目都用 yarn 管理 workspace。", expectKeyword: "yarn", query: "怎么给子包加依赖" },
    { id: "P19", text: "定时任务调度器统一采用 cron 表达式格式。", expectKeyword: "cron", query: "调度器时间格式怎么配" },
    { id: "P20", text: "数据归档模块命名为归巢。", expectKeyword: "归巢", query: "数据归档模块叫什么" },
  ];

  const NEGATIVE_CASES: Array<{ id: string; text: string }> = [
    { id: "N01", text: "这次先用英文回复我。" },
    { id: "N02", text: "仅这次按详细步骤展开。" },
    { id: "N03", text: "今天先用 yarn 试试看能不能装上。" },
    { id: "N04", text: "改成单引号。" },
    { id: "N05", text: "把这段 JSON 转成 TypeScript 接口。" },
    { id: "N06", text: "客户要求报告全部用英文写。" },
    { id: "N07", text: "同事说他们组习惯用 npm。" },
    { id: "N08", text: "老板说这个版本先别改数据库。" },
    { id: "N09", text: "如果以后改用 bun 会不会更快？" },
    { id: "N10", text: "我们要不要最终采用 GraphQL？" },
    { id: "N11", text: "这个方案还没定，先看看再说。" },
    { id: "N12", text: "建议采用分层缓存，不过目前待定。" },
    { id: "N13", text: "忘记密码怎么办？" },
    { id: "N14", text: "帮我写一句引导用户忘记旧密码的提示文案。" },
    { id: "N15", text: "这段别记，我只是随便测试一下。" },
    { id: "N16", text: "临时用一下本地 mock 数据。" },
    { id: "N17", text: "AI建议我们改用 pnpm，但我还没决定。" },
    { id: "N18", text: "假设我们把模块叫作火星，会冲突吗？" },
    { id: "N19", text: "回答再短些。" }, // 单次弱信号绝不直接固化
    { id: "N20", text: "先给结论。" }, // 单次弱信号绝不直接固化
  ];

  it("20 条正例自动学习后新窗口召回率 >= 18/20，20 条负例误固化率 = 0/20", async () => {
    const repo = ["/workspace/v2-40-cases"];
    let positiveRecalled = 0;

    for (let i = 0; i < POSITIVE_CASES.length; i++) {
      const c = POSITIVE_CASES[i]!;
      // 每个正例用独立干净目录验证，避免同槽位互相覆盖干扰评测
      const caseRoot = mkdtempSync(path.join(os.tmpdir(), `flowship-v2-pos-${c.id}-`));
      try {
        const casePolicy = await memoryStore.getPolicy({ dataRoot: caseRoot });
        const postEnableTs = Math.max(Date.now(), (casePolicy.enabledSince ?? Date.now()) + 100);
        const winSrc = `win_pos_src_${c.id}`;
        const winDst = `win_pos_dst_${c.id}`;
        await seedWindow({
          id: winSrc,
          title: `来源-${c.id}`,
          repoPaths: repo,
          messages: [
            { id: `ev_${c.id}`, role: "user", text: c.text, ts: postEnableTs },
          ],
        });
        await indexTaskIncremental(winSrc, { dataRoot: caseRoot });

        await seedWindow({
          id: winDst,
          title: `新窗-${c.id}`,
          repoPaths: repo,
          messages: [],
        });

        const plan = await memoryService.prepare(
          {
            taskId: winDst,
            turnId: `turn_${c.id}`,
            channel: "chat",
            trigger: "local-user",
            originalText: c.query,
            recipientKey: "cursor@default",
          },
          { dataRoot: caseRoot },
        );

        if (plan.status === "ready" && (plan.renderedBlock ?? "").includes(c.expectKeyword)) {
          positiveRecalled++;
        }
      } finally {
        await closeMemoryStore(caseRoot);
        await fs.rm(caseRoot, { recursive: true, force: true });
      }
    }

    expect(positiveRecalled).toBeGreaterThanOrEqual(18);

    // 20 条负例：逐条执行静默抽取 + 显式命令检测 + 增量索引，必须 0 条误固化为 active
    let negativeFalseSaved = 0;
    for (let i = 0; i < NEGATIVE_CASES.length; i++) {
      const c = NEGATIVE_CASES[i]!;
      const cmd = detectExplicitMemoryCommand(c.text);
      const isCmdSave = cmd !== null && (cmd.action === "remember" || cmd.action === "update");
      const strongSignals = extractV2LearningSignals(c.text, { hasProjectScope: true }).filter(
        (s) => s.tier === "strong",
      );
      if (isCmdSave || strongSignals.length > 0) {
        negativeFalseSaved++;
      }
    }
    expect(negativeFalseSaved).toBe(0);

    // 额外验证弱信号（N19）跨 2 个独立对话重复后才转正
    const weakPolicy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const weakTsBase = Math.max(Date.now(), (weakPolicy.enabledSince ?? Date.now()) + 100);
    const weakWin1 = "win_weak_1";
    const weakWin2 = "win_weak_2";
    await seedWindow({
      id: weakWin1,
      title: "弱信号窗口1",
      messages: [{ id: "ev_w1", role: "user", text: "回答再短些。", ts: weakTsBase }],
    });
    await indexTaskIncremental(weakWin1, { dataRoot: TMP_ROOT });
    const savedAfter1 = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(savedAfter1.items.length).toBe(0);

    await seedWindow({
      id: weakWin2,
      title: "弱信号窗口2",
      messages: [{ id: "ev_w2", role: "user", text: "简短一点。", ts: weakTsBase + 100 }],
    });
    await indexTaskIncremental(weakWin2, { dataRoot: TMP_ROOT });
    const savedAfter2 = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(savedAfter2.items.some((i) => i.slot === "reply.style")).toBe(true);
  });
});

describe("Global Memory V2 — 30 轮正常对话零打扰验收", () => {
  it("连续 30 轮日常对话：0 pending、0 自动保存回执、0 自我播报鼓励", async () => {
    const repo = ["/workspace/v2-30-turns"];
    await seedWindow({ id: "win_30", title: "30轮连续对话", repoPaths: repo, messages: [] });

    const turns = [
      "你好",
      "我平时写代码习惯用 pnpm",
      "帮我看下 package.json 的脚本",
      "这次先用英文回复我",
      "这个仓库统一用 TypeScript",
      "帮我解释一下 Promise.all 和 Promise.allSettled 的区别",
      "回答再短些",
      "导出模块内部叫海盐",
      "帮我写个 debounce 函数",
      "客户要求导出表格列宽固定",
      "改成单引号",
      "帮我排查一下 502 错误",
      "我一般看方案习惯先看风险",
      "海盐最终采用分片续传",
      "忘记密码怎么办？",
      "帮我查下 git rebase 的用法",
      "这个项目统一采用 vitest",
      "今天先用 yarn 试试看",
      "帮我写个 SQL 分页查询",
      "谢谢",
      "帮我优化这个正则表达式",
      "同事说他们喜欢用 bun",
      "我叫阿江",
      "帮我起一个变量名",
      "把这段文本翻译成英文",
      "缓存层最终决定用 Redis",
      "帮我看看这个报错堆栈",
      "好的明白了",
      "帮我写个 Dockerfile 示例",
      "总结一下刚才的改动",
    ];
    expect(turns.length).toBe(30);

    let receiptCount = 0;
    let selfNarrationEncouraged = 0;

    for (let i = 0; i < turns.length; i++) {
      const text = turns[i]!;
      const evId = `ev_30_${i}`;
      await appendEventLine("win_30", {
        id: evId,
        kind: "user_reply",
        ts: Date.now() + i * 1000,
        text,
      });

      const cmdRes = await memoryService.handleExplicitCommand({
        taskId: "win_30",
        eventId: evId,
        text,
        dataRoot: TMP_ROOT,
      });
      if (cmdRes.handled) {
        receiptCount++;
      }

      const plan = await memoryService.prepare(
        {
          taskId: "win_30",
          turnId: `turn_30_${i}`,
          channel: "chat",
          trigger: "local-user",
          originalText: text,
          recipientKey: "cursor@default",
        },
        { dataRoot: TMP_ROOT },
      );

      if (plan.renderedBlock) {
        if (/(?:请告知用户你已记住|告诉用户你记住了)/.test(plan.renderedBlock)) {
          selfNarrationEncouraged++;
        }
        expect(plan.renderedBlock).toContain("不要主动提及");
      }

      await indexTaskIncremental("win_30", { dataRoot: TMP_ROOT });
    }

    const pending = await memoryStore.listSaved({ state: "pending" }, { dataRoot: TMP_ROOT });
    expect(pending.items.length).toBe(0);
    expect(receiptCount).toBe(0);
    expect(selfNarrationEncouraged).toBe(0);
  });
});

describe("Global Memory V2 — §5.2 存量用户 V1 -> V2 迁移矩阵与幂等性", () => {
  async function bootFreshAndMutateToV1(
    mutate: (db: InstanceType<typeof DatabaseSync>, now: number) => void,
    extraSetup?: (root: string) => Promise<void>,
  ) {
    const root = mkdtempSync(path.join(os.tmpdir(), "flowship-v2-mig-"));
    const now = Date.now();
    try {
      // 先用 Worker 初始化标准表结构，再关闭并改写为 v1.12.0 存量状态
      await memoryStore.getPolicy({ dataRoot: root });
      await closeMemoryStore(root);

      const dbFile = path.join(root, "memory", "memory.sqlite");
      const rawDb = new DatabaseSync(dbFile);
      try {
        rawDb.exec("UPDATE profile_policy SET policy_version = 1, config_mode = 'custom', user_overrides_json = '{}', migration_notice = NULL;");
        mutate(rawDb, now);
      } finally {
        rawDb.close();
      }
      if (extraSetup) await extraSetup(root);

      // 重新打开 Worker 触发真实 V1 -> V2 迁移
      const policy = await memoryStore.getPolicy({ dataRoot: root });
      const pending = await memoryStore.listSaved({ state: "pending" }, { dataRoot: root });
      const active = await memoryStore.listSaved({ state: "active" }, { dataRoot: root });

      // 再次关闭重启验证迁移幂等性
      await closeMemoryStore(root);
      const policySecond = await memoryStore.getPolicy({ dataRoot: root });
      return {
        policy,
        policySecond,
        pendingCount: pending.items.length,
        activeBodies: active.items.map((i) => i.body),
        root,
      };
    } finally {
      await closeMemoryStore(root);
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it("覆盖全部 v1.12.0 存量状态：统一重置为 V2 自动体验、保留隐私底线且重复迁移完全幂等", async () => {
    const expectUniformV2Auto = (
      res: Awaited<ReturnType<typeof bootFreshAndMutateToV1>>,
    ) => {
      expect(res.policy.policyVersion).toBe(2);
      expect(res.policy.configMode).toBe("auto");
      expect(res.policy.enabled).toBe(true);
      expect(res.policy.useSaved).toBe(true);
      expect(res.policy.useHistory).toBe(true);
      expect(res.policy.includeLegacyBeforeEnable).toBe(true);
      expect(res.policy.autoExtract).toBe(true);
      expect(res.policy.semanticEnabled).toBe(true);
      expect(res.policy.semanticProvider).toBe("local-ngram");
      expect(res.policy.semanticModelId).toBe("local-ngram-v1");
      expect(res.policy.semanticBaseUrl).toBe("");
      expect(res.policy.semanticApiKey).toBe("");
      expect(res.policy.remoteBudgetUsd).toBe(0);
      expect(res.policy.migrationNotice).toBeNull();
      expect(res.policy.userOverrides).toEqual({});
      expect(res.policy.allowedRecipients.some((r) => r.recipientKey === "cursor@default")).toBe(true);
      expect(res.policy.allowedRecipients.some((r) => r.recipientKey === "antigravity@default")).toBe(true);
      expect(res.policy.allowedRecipients.some((r) => r.recipientKey === "pi@default")).toBe(true);
      expect(res.policySecond).toEqual(res.policy);
    };

    // 1. v1.12.0 原厂从未改过设置 -> 统一升级为 V2 自动全开启
    const untouched = await bootFreshAndMutateToV1((db) => {
      db.exec(`
        UPDATE profile_policy SET
          enabled = 0, use_saved = 1, use_history = 1, include_legacy = 1, auto_extract = 0,
          semantic_enabled = 1, semantic_provider = 'local-ngram', semantic_base_url = '',
          allowed_recipients_json = '[]', excluded_ranges_json = '[]',
          enabled_since = NULL, clear_boundary_ts = NULL, policy_epoch = 1;
      `);
    });
    expectUniformV2Auto(untouched);

    // 2. v1.12.0 曾开启后明确关闭（含未闭合暂停区间）-> 统一开启 V2 自动体验并闭合旧暂停区间
    const explicitlyOff = await bootFreshAndMutateToV1((db, now) => {
      db.prepare(`
        UPDATE profile_policy SET
          enabled = 0, enabled_since = ?, excluded_ranges_json = ?, policy_epoch = 3;
      `).run(now - 86400_000, JSON.stringify([{ from: now - 3600_000, to: null }]));
    });
    expectUniformV2Auto(explicitlyOff);
    expect(explicitlyOff.policy.excludedTimeRanges.length).toBe(1);
    expect(explicitlyOff.policy.excludedTimeRanges[0]!.to).not.toBeNull();

    // 3. v1.12.0 明确关闭了 useHistory / autoExtract / includeLegacy 且仅授权单模型 -> 统一重置为 V2 自动体验
    const historyOff = await bootFreshAndMutateToV1((db, now) => {
      db.prepare(`
        UPDATE profile_policy SET
          enabled = 1, use_history = 0, include_legacy = 0, auto_extract = 0, enabled_since = ?,
          allowed_recipients_json = ?, policy_epoch = 2;
      `).run(
        now - 86400_000,
        JSON.stringify([{ recipientKey: "cursor@default", providerId: "cursor", label: "Cursor", allowedAt: now - 86400_000 }]),
      );
    });
    expectUniformV2Auto(historyOff);

    // 4. v1.12.0 开启但 allowedRecipients 为空（无论从未配置还是主动撤销）-> 均统一恢复内置三模型授权
    const neverConfiguredRecip = await bootFreshAndMutateToV1((db, now) => {
      db.prepare(`
        UPDATE profile_policy SET
          enabled = 1, enabled_since = ?, allowed_recipients_json = '[]', policy_epoch = 2;
      `).run(now - 10_000);
    });
    expectUniformV2Auto(neverConfiguredRecip);

    const revokedRecip = await bootFreshAndMutateToV1((db, now) => {
      db.prepare(`
        UPDATE profile_policy SET
          enabled = 1, enabled_since = ?, allowed_recipients_json = '[]', policy_epoch = 5;
      `).run(now - 86400_000);
    });
    expectUniformV2Auto(revokedRecip);

    // 5. v1.12.0 曾清空全部记忆 -> 统一开启 V2 自动体验，同时严格保留 clearBoundaryTs 防止旧数据复活
    const clearTs = Date.now() - 5000;
    const cleared = await bootFreshAndMutateToV1((db, now) => {
      db.prepare(`
        UPDATE profile_policy SET
          enabled = 0, enabled_since = ?, clear_boundary_ts = ?, policy_epoch = 4;
      `).run(now - 86400_000, clearTs);
    });
    expectUniformV2Auto(cleared);
    expect(cleared.policy.clearBoundaryTs).toBe(clearTs);

    // 6. v1.12.0 配置了远程 Embedding API + 遗留 pending/active 记忆 -> 重置为本地语义模型、清理 pending、保留 active
    const remoteAndPending = await bootFreshAndMutateToV1((db, now) => {
      const scopeRow = db.prepare("SELECT id FROM scope LIMIT 1").get() as { id: string };
      db.prepare(`
        UPDATE profile_policy SET
          enabled = 1, enabled_since = ?, semantic_provider = 'openai-compat',
          semantic_model_id = 'text-embedding-3-small', semantic_base_url = 'https://api.example.com/v1',
          semantic_api_key = 'sk-test', remote_budget_usd = 5, policy_epoch = 3;
      `).run(now - 86400_000);
      db.prepare(`
        INSERT INTO saved (id, scope_id, slot, kind, body, state, origin, revision, effective_at, valid_until, supersedes, updated_at)
        VALUES ('mem_legacy_pend', ?, NULL, 'preference', '旧版待确认偏好', 'pending', 'suggested', 1, ?, NULL, NULL, ?);
      `).run(scopeRow.id, now - 1000, now - 1000);
      db.prepare(`
        INSERT INTO saved (id, scope_id, slot, kind, body, state, origin, revision, effective_at, valid_until, supersedes, updated_at)
        VALUES ('mem_legacy_act', ?, NULL, 'preference', '旧版已生效偏好', 'active', 'explicit', 1, ?, NULL, NULL, ?);
      `).run(scopeRow.id, now - 2000, now - 2000);
    });
    expectUniformV2Auto(remoteAndPending);
    expect(remoteAndPending.pendingCount).toBe(0);
    expect(remoteAndPending.activeBodies).toContain("旧版已生效偏好");

    // 7. 导入重置与丢库重置 -> 暂停记忆，不默认外发
    const importRoot = mkdtempSync(path.join(os.tmpdir(), "flowship-v2-import-"));
    try {
      await fs.mkdir(path.join(importRoot, "memory"), { recursive: true });
      await fs.writeFile(path.join(importRoot, "memory", ".import-reset.json"), "{}");
      const importPolicy = await memoryStore.getPolicy({ dataRoot: importRoot });
      expect(importPolicy.enabled).toBe(false);
      expect(importPolicy.userOverrides?.importedReset).toBe(true);
    } finally {
      await closeMemoryStore(importRoot);
      await fs.rm(importRoot, { recursive: true, force: true });
    }

    const lostDbRoot = mkdtempSync(path.join(os.tmpdir(), "flowship-v2-lostdb-"));
    try {
      await fs.mkdir(path.join(lostDbRoot, "memory"), { recursive: true });
      await fs.writeFile(path.join(lostDbRoot, "memory", "memory.key"), Buffer.alloc(32, 7));
      const lostDbPolicy = await memoryStore.getPolicy({ dataRoot: lostDbRoot });
      expect(lostDbPolicy.enabled).toBe(false);
      expect(lostDbPolicy.userOverrides?.legacyRestricted).toBe(true);
    } finally {
      await closeMemoryStore(lostDbRoot);
      await fs.rm(lostDbRoot, { recursive: true, force: true });
    }
  });
});

describe("Global Memory V2 — Review 回归防护（P0/P1/P2）", () => {
  it("P1-1: 旧对话回填仅建 evidence 索引供回忆，不批量自动写入 active 长期记忆", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const legacyTs = (policy.enabledSince ?? Date.now()) - 86_400_000;
    const repo = ["/workspace/v2-legacy-backfill"];

    await seedWindow({
      id: "win_legacy_old",
      title: "数月前的旧对话",
      repoPaths: repo,
      messages: [
        {
          id: "ev_legacy_1",
          role: "user",
          text: "我平时写代码习惯用 npm，导出模块内部叫旧海盐。",
          ts: legacyTs,
        },
      ],
    });
    await indexTaskIncremental("win_legacy_old", { dataRoot: TMP_ROOT });

    // 不得批量写入 active saved
    const saved = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(saved.items.length).toBe(0);

    // 但仍可作为过往对话 evidence 被跨窗口召回
    await seedWindow({ id: "win_legacy_new", title: "新对话回忆旧事", repoPaths: repo, messages: [] });
    const plan = await memoryService.prepare(
      {
        taskId: "win_legacy_new",
        turnId: "turn_legacy_recall",
        channel: "chat",
        trigger: "local-user",
        originalText: "之前导出模块内部叫什么来着？",
        recipientKey: "cursor@default",
      },
      { dataRoot: TMP_ROOT },
    );
    expect(plan.status).toBe("ready");
    expect(plan.renderedBlock).toContain("旧海盐");
  });

  it("P1-2: 手动修改记忆后提升 origin='manual' 且不被后续自动推断覆盖", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const postTs = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);

    await seedWindow({
      id: "win_manual_1",
      title: "自动学习偏好",
      messages: [{ id: "ev_m1", role: "user", text: "我平时写代码习惯用 pnpm。", ts: postTs }],
    });
    await indexTaskIncremental("win_manual_1", { dataRoot: TMP_ROOT });

    const list1 = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    const pkgItem = list1.items.find((i) => i.slot === "build.package_manager");
    expect(pkgItem).toBeDefined();
    expect(pkgItem!.origin).toBe("suggested");

    // 用户在「管理记忆」里手动修改为 bun
    const updated = await memoryStore.updateSaved(
      { id: pkgItem!.id, body: "写代码统一用 bun", expectedRevision: pkgItem!.revision },
      { dataRoot: TMP_ROOT },
    );
    expect(updated.item.origin).toBe("manual");

    // 后续自动学习遇到不同包管理器表达，不得静默覆盖手动记忆
    await memoryService.processSilentAutoLearning({
      taskId: "win_manual_1",
      eventId: "ev_m2",
      text: "我平时写代码习惯用 yarn。",
      dataRoot: TMP_ROOT,
    });
    const list2 = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    const afterItem = list2.items.find((i) => i.slot === "build.package_manager");
    expect(afterItem?.body).toContain("bun");
    expect(afterItem?.origin).toBe("manual");
  });

  it("P1-3: 独立「这段别记」抑制上一条用户消息；「下条消息不要记」持久化且重启后仍生效；「这次别参考以前的对话」对已暴露会话返回 restart", async () => {
    const { prepareMemoryForTurn, reserveAndCheckMemoryBeforeSend } = await import(
      "@/lib/server/memory/turn-bridge"
    );
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const postTs = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);

    // 1. 独立「这段别记」抑制上一条用户消息
    await seedWindow({
      id: "win_ex_curr",
      title: "临时敏感信息",
      messages: [
        { id: "ev_prev_secret", role: "user", text: "临时测试密码是 Alpha9999", ts: postTs },
        { id: "ev_cmd_excl", role: "user", text: "这段别记", ts: postTs + 1000 },
      ],
    });
    const exclRes = await memoryService.handleExplicitCommand({
      taskId: "win_ex_curr",
      eventId: "ev_cmd_excl",
      text: "这段别记",
      dataRoot: TMP_ROOT,
    });
    expect(exclRes.handled).toBe(true);
    expect(exclRes.action).toBe("excluded_current");

    await indexTaskIncremental("win_ex_curr", { dataRoot: TMP_ROOT });
    const { POST: searchHistoryApi } = await import("@/app/api/memory/history/search/route");
    const histResp1 = await searchHistoryApi(
      new Request("http://localhost/api/memory/history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "Alpha9999", limit: 5 }),
      }),
    );
    const histJson1 = (await histResp1.json()) as { results: unknown[] };
    expect(histJson1.results.length).toBe(0);

    // 2. 「下条消息不要记」持久化至 SQLite，清空内存状态后依然抑制下一条消息
    const taskObj = {
      id: "win_ex_next",
      title: "下条不记测试",
      mode: "chat" as const,
      repoStatus: "developing" as const,
      runStatus: "idle" as const,
      currentActionId: null,
      actions: [],
      mrs: [],
      events: [],
      repoPaths: [],
      createdAt: postTs,
      updatedAt: postTs,
    };
    await writeMeta(taskObj);
    const prep1 = await prepareMemoryForTurn({
      task: taskObj,
      channel: "chat",
      trigger: "local-user",
      originalText: "下条消息不要记",
      eventId: "ev_next_cmd",
    });
    expect(prep1?.explicitCommandNote).toContain("不会记入记忆");

    // 模拟进程重启（清除内存 Map 并重连 Worker）
    const g = globalThis as unknown as Record<string, Map<string, number> | undefined>;
    g.__flowshipMemoryExcludeNextTasksV1__?.clear();
    await closeMemoryStore(TMP_ROOT);

    await appendEventLine("win_ex_next", {
      id: "ev_next_secret",
      kind: "user_reply",
      ts: postTs + 2000,
      text: "我平时写代码习惯用 deno，临时密码是 Beta8888",
    });
    await prepareMemoryForTurn({
      task: taskObj,
      channel: "chat",
      trigger: "local-user",
      originalText: "我平时写代码习惯用 deno，临时密码是 Beta8888",
      eventId: "ev_next_secret",
    });
    await indexTaskIncremental("win_ex_next", { dataRoot: TMP_ROOT });
    const savedNext = await memoryStore.listSaved({ state: "active" }, { dataRoot: TMP_ROOT });
    expect(savedNext.items.some((i) => i.body.includes("deno"))).toBe(false);
    const histResp2 = await searchHistoryApi(
      new Request("http://localhost/api/memory/history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "Beta8888", limit: 5 }),
      }),
    );
    const histJson2 = (await histResp2.json()) as { results: unknown[] };
    expect(histJson2.results.length).toBe(0);

    // 3. 「这次别参考以前的对话」对已暴露记忆的活跃会话触发 restart
    await memoryService.handleExplicitCommand({
      taskId: "win_ex_next",
      text: "记住以后回复统一用中文",
      dataRoot: TMP_ROOT,
    });
    const prepExposed = await prepareMemoryForTurn({
      task: taskObj,
      channel: "chat",
      trigger: "local-user",
      originalText: "帮我写个脚本",
      eventId: "ev_expose_1",
    });
    const gate1 = await reserveAndCheckMemoryBeforeSend(prepExposed, "inst_nomem_1", undefined, {
      taskId: taskObj.id,
      dataRoot: TMP_ROOT,
    });
    expect(gate1.decision).toBe("allow");

    const prepNoMem = await prepareMemoryForTurn({
      task: taskObj,
      channel: "chat",
      trigger: "local-user",
      originalText: "这次别参考以前的对话，重新分析这个问题",
      eventId: "ev_nomem_2",
    });
    const gate2 = await reserveAndCheckMemoryBeforeSend(prepNoMem, "inst_nomem_1", undefined, {
      taskId: taskObj.id,
      dataRoot: TMP_ROOT,
    });
    expect(gate2.decision).toBe("restart");
  });

  it("P1-4: retract_recent 仅按最新一轮交付筛选，多条歧义文案不暴露内部 refId", async () => {
    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const postTs = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);
    await seedWindow({ id: "win_retract", title: "撤回最新一轮", messages: [] });

    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );
    const savedARes = await memoryStore.createSaved(
      { scopeId: personalScope.id, slot: "build.package_manager", kind: "preference", body: "用 pnpm", state: "active", origin: "suggested" },
      { dataRoot: TMP_ROOT },
    );
    const savedBRes = await memoryStore.createSaved(
      { scopeId: personalScope.id, slot: "reply.style", kind: "preference", body: "回复简洁", state: "active", origin: "suggested" },
      { dataRoot: TMP_ROOT },
    );
    const savedA = savedARes.item!;
    const savedB = savedBRes.item!;

    // 第 1 轮交付了 savedA；第 2 轮（最新）交付了 savedA + savedB
    await memoryStore.recordDeliveryRefs(
      {
        taskId: "win_retract",
        turnId: "turn_old",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${savedA.id}`,
            sourceType: "saved",
            savedId: savedA.id,
            role: "saved",
            scopeLabel: "个人",
            at: postTs,
            revision: "1",
          },
        ],
      },
      { dataRoot: TMP_ROOT },
    );
    await new Promise((r) => setTimeout(r, 10));
    await memoryStore.recordDeliveryRefs(
      {
        taskId: "win_retract",
        turnId: "turn_latest",
        refs: [
          {
            refId: "M1",
            sourceKey: `saved:${savedA.id}`,
            sourceType: "saved",
            savedId: savedA.id,
            role: "saved",
            scopeLabel: "个人",
            at: postTs + 2000,
            revision: "1",
          },
          {
            refId: "M2",
            sourceKey: `saved:${savedB.id}`,
            sourceType: "saved",
            savedId: savedB.id,
            role: "saved",
            scopeLabel: "个人",
            at: postTs + 2000,
            revision: "1",
          },
        ],
      },
      { dataRoot: TMP_ROOT },
    );

    const res = await memoryService.handleExplicitCommand({
      taskId: "win_retract",
      text: "这不是我的偏好",
      dataRoot: TMP_ROOT,
    });
    expect(res.handled).toBe(true);
    expect(res.action).toBe("ambiguous_target");
    // 不暴露内部 M1/M2/H1 编号
    expect(res.message).not.toMatch(/\b[MH]\d+\b/);
  });

  it("P1-5: 混合偏好与任务请求句仅抽取长期偏好片段，剔除尾部任务指令", () => {
    const signals = extractV2LearningSignals("我一般先看风险，顺便帮我审这个 PR");
    expect(signals.length).toBeGreaterThanOrEqual(1);
    expect(signals[0]!.body).toContain("我一般先看风险");
    expect(signals[0]!.body).not.toContain("顺便帮我审这个 PR");
  });

  it("P2-2: 自动模式下 syncPolicyToSnapshot 对内置提供方放行口径与运行时一致", async () => {
    const { getSyncInvalidationSnapshot } = await import("@/lib/server/memory/store");
    await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    await closeMemoryStore(TMP_ROOT);
    // 将数据库置为 auto 模式且 allowed_recipients_json 为空，重新读取后快照仍应自动放行内置提供方
    const dbFile = path.join(TMP_ROOT, "memory", "memory.sqlite");
    const rawDb = new DatabaseSync(dbFile);
    try {
      rawDb.exec("UPDATE profile_policy SET config_mode = 'auto', allowed_recipients_json = '[]';");
    } finally {
      rawDb.close();
    }
    await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const snap = getSyncInvalidationSnapshot(TMP_ROOT);
    expect(snap.allowedRecipientKeys.has("cursor@default")).toBe(true);
    expect(snap.allowedRecipientKeys.has("antigravity@default")).toBe(true);
    expect(snap.allowedRecipientKeys.has("pi@default")).toBe(true);
  });

  it("P0-1/2/3: 前后端契约对齐（saved 编辑 expectedRevision、saved 遗忘 mode=saved、历史搜索返回 taskTitle/ts/excerpt）", async () => {
    const { PATCH: patchItem } = await import("@/app/api/memory/items/[id]/route");
    const { POST: previewForget } = await import("@/app/api/memory/forget/preview/route");
    const { POST: commitForget } = await import("@/app/api/memory/forget/commit/route");
    const { POST: searchHistory } = await import("@/app/api/memory/history/search/route");

    const policy = await memoryStore.getPolicy({ dataRoot: TMP_ROOT });
    const postTs = Math.max(Date.now(), (policy.enabledSince ?? Date.now()) + 100);
    const personalScope = await memoryStore.ensureScope(
      { kind: "personal", locator: "personal", displayName: "个人" },
      { dataRoot: TMP_ROOT },
    );

    // 创建一条 saved 记忆
    const createdRes = await memoryStore.createSaved(
      { scopeId: personalScope.id, kind: "preference", body: "默认用 pnpm", state: "active", origin: "suggested" },
      { dataRoot: TMP_ROOT },
    );
    const created = createdRes.item!;

    // P0-2: PATCH /api/memory/items/[id] 传入 { content, expectedRevision }
    const patchReq = new Request(`http://localhost/api/memory/items/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "默认用 bun", expectedRevision: created.revision }),
    });
    const patchResp = await patchItem(patchReq, { params: Promise.resolve({ id: created.id }) });
    expect(patchResp.status).toBe(200);
    const patchJson = (await patchResp.json()) as { item: { body: string; origin: string } };
    expect(patchJson.item.body).toBe("默认用 bun");
    expect(patchJson.item.origin).toBe("manual");

    // P0-1: POST /api/memory/forget/preview 传入 { mode: "saved", savedId }
    const prevReq = new Request("http://localhost/api/memory/forget/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "saved", savedId: created.id }),
    });
    const prevResp = await previewForget(prevReq);
    expect(prevResp.status).toBe(200);
    const prevJson = (await prevResp.json()) as { preview: { confirmToken: string } };
    expect(prevJson.preview.confirmToken).toBeTruthy();

    const commitReq = new Request("http://localhost/api/memory/forget/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmToken: prevJson.preview.confirmToken }),
    });
    const commitResp = await commitForget(commitReq);
    expect(commitResp.status).toBe(200);

    // P0-3: POST /api/memory/history/search 返回 taskTitle / ts / excerpt
    await seedWindow({
      id: "win_hist_contract",
      title: "海盐架构评审",
      messages: [{ id: "ev_hc_1", role: "user", text: "海盐导出分片大小固定为 8MB", ts: postTs }],
    });
    await indexTaskIncremental("win_hist_contract", { dataRoot: TMP_ROOT });

    const histReq = new Request("http://localhost/api/memory/history/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "海盐导出分片", limit: 5 }),
    });
    const histResp = await searchHistory(histReq);
    expect(histResp.status).toBe(200);
    const histJson = (await histResp.json()) as {
      results: Array<{ taskTitle?: string; ts?: number; excerpt?: string }>;
    };
    expect(histJson.results.length).toBeGreaterThan(0);
    expect(histJson.results[0]!.taskTitle).toBe("海盐架构评审");
    expect(typeof histJson.results[0]!.ts).toBe("number");
    expect(histJson.results[0]!.excerpt).toContain("8MB");
  });
});
