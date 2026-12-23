/**
 * Flowship Global Memory System — Scale Performance & Chinese Semantic Recall Benchmarks
 *
 * 1. 大规模历史数据性能基准：1,000 窗口 / 100,000 条消息写入索引后，
 *    测量热路径检索 p50 / p95 / p99、SQLite 磁盘占用、进程 RSS 增长。
 * 2. 200+ 中文语义召回准确率评测集：
 *    - 明确回查 Hit@5（目标 >= 90%）
 *    - 多跳实体召回完整度（目标 >= 85%）
 *    - 同义改写语义召回 Hit@5（目标 >= 80%）
 *    - 无关/闲聊误注入率（目标 <= 2%）
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-mem-bench-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { DATA_DIR, writeMeta, appendEventLine } = await import("@/lib/server/task-fs-core");
const { memoryStore, closeMemoryStore } = await import("@/lib/server/memory/store");
const { memoryService } = await import("@/lib/server/memory/service");
const { indexTaskIncremental: indexTaskEvents } = await import("@/lib/server/memory/observe");
const { buildFtsTermsString, buildSafeFtsMatchQuery, tokenizeText } = await import(
  "@/lib/server/memory/terms"
);
const { getActiveEmbedder } = await import("@/lib/server/memory/semantic/embedder");

if (!DATA_DIR.startsWith(TMP_ROOT)) {
  throw new Error(`DATA_DIR not isolated: ${DATA_DIR}`);
}

const TEST_RECIPIENT = "cursor@default";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

beforeAll(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
});

afterAll(async () => {
  await closeMemoryStore(TMP_ROOT);
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Benchmark 1: 1,000 窗口 / 100,000 条历史消息性能与资源基准", () => {
  it("写入 100,000 条证据并验证热查询延迟 p95 <= 80ms 与磁盘/内存占用", async () => {
    await memoryStore.updatePolicy({
      patch: {
        enabled: true,
        useSaved: true,
        useHistory: true,
        includeLegacyBeforeEnable: true,
        semanticEnabled: false,
        allowedRecipients: [
          {
            recipientKey: TEST_RECIPIENT,
            providerId: "cursor",
            label: "Cursor",
            allowedAt: Date.now(),
          },
        ],
      },
    });

    const scope = await memoryStore.ensureScope(
      { kind: "project", locator: "/workspace/scale-bench", displayName: "scale-bench" },
      { dataRoot: TMP_ROOT },
    );

    const rssBefore = process.memoryUsage().rss;
    const subsystems = [
      "订单中心", "支付网关", "风控引擎", "会员账户", "营销活动",
      "库存履约", "物流调度", "客服工单", "财务对账", "消息推送",
      "内容审核", "搜索推荐", "数据看板", "权限治理", "开放平台",
      "移动端核心", "前端脚手架", "网关代理", "日志采集", "发布流水线",
    ];
    const topics = [
      "幂等校验采用 Redis 分布式锁与数据库唯一索引双保险",
      "构建产物优化使用 Rollup 分包与 TreeShaking 减少首屏体积",
      "链路追踪接入 OpenTelemetry 并上报 ClickHouse 存储",
      "鉴权中心升级双令牌静默续期机制防止长会话掉线",
      "数据库连接池最大连接数调整为 64 并开启慢查询阈值 200ms",
      "消息队列消费端开启死信队列告警与指数退避自动重试策略",
      "离线缓存采用 IndexedDB 分片存储与增量同步协议",
      "灰度发布流量切分基于用户哈希取模并支持秒级熔断回滚",
      "倒排索引引入中文二元分词与同义词扩展提升召回率",
      "定时对账任务改为分布式分片执行并在异常时发送企微告警",
    ];

    // 1,000 个窗口 × 每窗口 100 条消息 = 100,000 条证据（200 种真实子系统×主题组合）
    const TOTAL_WINDOWS = 1000;
    const MSGS_PER_WINDOW = 100;
    const baseTs = Date.now() - 180 * 86400_000;
    const seedStart = performance.now();

    for (let w = 0; w < TOTAL_WINDOWS; w++) {
      const taskId = `scale_win_${w}`;
      const sub = subsystems[w % subsystems.length]!;
      const items = [];
      for (let m = 0; m < MSGS_PER_WINDOW; m++) {
        const topic = topics[(w + m) % topics.length]!;
        const text = `${sub}（窗口${w}消息${m}）：${topic}，工单号 TICKET-${w}-${m}。`;
        items.push({
          eventId: `ev_${w}_${m}`,
          part: 0,
          role: (m % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
          ts: baseTs + w * 100_000 + m * 1000,
          byteStart: m * 120,
          byteEnd: m * 120 + 100,
          sanitizedText: text,
          terms: buildFtsTermsString(text),
        });
      }
      await memoryStore.upsertEvidenceBatch(
        {
          taskId,
          scopeId: scope.id,
          generation: 1,
          isLegacy: true,
          items,
        },
        { dataRoot: TMP_ROOT },
      );
      await memoryStore.publishTaskGeneration(
        { taskId, generation: 1, scanState: { status: "done", indexedEvents: MSGS_PER_WINDOW } },
        { dataRoot: TMP_ROOT },
      );
    }
    const seedMs = performance.now() - seedStart;

    const counts = await memoryStore.getStatusCounts({ dataRoot: TMP_ROOT });
    expect(counts.evidenceChunks).toBe(TOTAL_WINDOWS * MSGS_PER_WINDOW);

    // 预热
    for (let i = 0; i < 5; i++) {
      const q = buildSafeFtsMatchQuery(tokenizeText("支付网关 Redis 分布式锁", { forQuery: true }).effectiveTerms)!;
      await memoryStore.searchEvidenceFts({ matchQuery: q, scopeId: scope.id, limit: 20 }, { dataRoot: TMP_ROOT });
    }

    // 测量 40 次热查询延迟
    const queries = [
      "支付网关 Redis 分布式锁",
      "Rollup 分包 首屏体积",
      "OpenTelemetry ClickHouse 链路追踪",
      "TICKET-512-42",
      "数据库连接池 慢查询 200ms",
      "灰度发布 熔断回滚",
      "IndexedDB 离线缓存 增量同步",
      "死信队列 指数退避",
    ];
    const latencies: number[] = [];
    for (let i = 0; i < 40; i++) {
      const qText = queries[i % queries.length]!;
      const tok = tokenizeText(qText, { forQuery: true });
      const mq = buildSafeFtsMatchQuery(tok.effectiveTerms.length ? tok.effectiveTerms : tok.terms)!;
      const t0 = performance.now();
      const hits = await memoryStore.searchEvidenceFts(
        { matchQuery: mq, scopeId: scope.id, limit: 20 },
        { dataRoot: TMP_ROOT },
      );
      latencies.push(performance.now() - t0);
      expect(hits.length).toBeGreaterThan(0);
    }
    latencies.sort((a, b) => a - b);
    const p50 = percentile(latencies, 0.5);
    const p95 = percentile(latencies, 0.95);
    const p99 = percentile(latencies, 0.99);

    const dbStat = await fs.stat(path.join(TMP_ROOT, "memory", "memory.sqlite"));
    const dbSizeMb = dbStat.size / (1024 * 1024);
    const rssDeltaMb = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);

    console.log(
      `[BENCH-SCALE] 1,000 windows / 100,000 msgs | seed=${(seedMs / 1000).toFixed(2)}s | ` +
        `warm FTS p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms p99=${p99.toFixed(2)}ms | ` +
        `dbSize=${dbSizeMb.toFixed(2)}MB | rssDelta=${rssDeltaMb.toFixed(2)}MB`,
    );

    expect(p95).toBeLessThanOrEqual(80);
  }, 180_000);
});

describe("Benchmark 2: 200+ 中文语义召回准确率评测集", () => {
  it("210 条中文评测样本达成 §13.2 全部准确率门槛", async () => {
    await closeMemoryStore(TMP_ROOT);
    await fs.rm(path.join(TMP_ROOT, "memory"), { recursive: true, force: true });
    await fs.rm(DATA_DIR, { recursive: true, force: true });
    await fs.mkdir(DATA_DIR, { recursive: true });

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
      },
    });

    const repo = ["/workspace/cn-accuracy-eval"];
    const baseTs = Date.now() - 60 * 86400_000;

    // 构造 60 个真实中文技术/业务主题历史窗口
    const domains = [
      { id: "auth", kw: "双令牌静默续期", detail: "鉴权系统采用 AccessToken 15分钟 + RefreshToken 14天静默续期", syn: "登录态过期自动刷新令牌有效期" },
      { id: "pay", kw: "支付对账分区表", detail: "对账流水采用 PostgreSQL 按月分区表保证强事务一致", syn: "资金流水账单数据库分表事务一致性" },
      { id: "cache", kw: "布隆过滤器防穿透", detail: "热点商品查询前置布隆过滤器拦截无效键防缓存穿透", syn: "防止恶意不存在ID击穿缓存的过滤方案" },
      { id: "mq", kw: "死信队列指数退避", detail: "异步订单消费失败后按指数退避重试三次进死信队列告警", syn: "消息消费异常延迟重试与失败兜底队列" },
      { id: "ci", kw: "灰度发布熔断回滚", detail: "上线灰度从百分之五流量起步，错误率超百分之一自动熔断回滚", syn: "小流量验证发版故障自动切回旧版本" },
      { id: "fe", kw: "虚拟列表长表格", detail: "十万行日志表格采用虚拟滚动与分片渲染保持六十帧流畅", syn: "大数据量前端列表渲染卡顿优化方案" },
      { id: "db", kw: "读写分离主从延迟", detail: "刚写入订单立即查询强制走主库避免主从复制延迟读到旧数据", syn: "写后立刻读数据不一致强制路由主节点" },
      { id: "sec", kw: "接口限流令牌桶", detail: "开放平台网关按租户配置令牌桶限流，突发流量上限两百每秒", syn: "防止API被刷爆的速率控制与流控算法" },
      { id: "obs", kw: "全链路追踪采样", detail: "高并发入口采用头部百分之一采样，异常请求百分之百全量采集", syn: "分布式调用链日志采集比例与报错全收" },
      { id: "i18n", kw: "多语言文案热更新", detail: "国际化词条打包为 JSON 推到对象存储支持客户端无需发版热更新", syn: "海外多语种翻译文案动态下发不重发包" },
      { id: "oss", kw: "大文件分片断点续传", detail: "视频上传按五兆分片并校验 MD5 支持弱网环境下断点续传", syn: "超大附件切片上传网络中断后继续传" },
      { id: "rtc", kw: "音视频弱网抗丢包", detail: "实时通话开启前向纠错 FEC 与动态码率自适应应对弱网丢包", syn: "视频会议网络抖动花屏卡顿的抗弱网策略" },
      { id: "k8s", kw: "容器优雅停机探针", detail: "滚动发布设置 preStop 等待十五秒确保在途 HTTP 请求处理完毕", syn: "发版重启服务不断开正在处理的线上请求" },
      { id: "search", kw: "倒排索引中文分词", detail: "商品搜索结合二元分词与同义词词典解决长尾词零结果问题", syn: "站内检索搜不到近义词的分词召回优化" },
      { id: "sync", kw: "离线优先冲突合并", detail: "移动端笔记离线编辑同步时基于逻辑时钟做字段级三方合并", syn: "断网修改文档恢复联网后的版本冲突解决" },
      { id: "etl", kw: "数仓增量拉链表", detail: "用户维度表采用缓慢变化维拉链表保留每日历史状态快照", syn: "数据仓库保留历史变更轨迹的增量同步表" },
      { id: "ml", kw: "特征存储低延迟", detail: "推荐排序在线特征从 Redis 集群读取，单次特征拉取控制在八毫秒内", syn: "模型在线推理快速获取实时特征的存储方案" },
      { id: "bill", kw: "阶梯计费防重扣", detail: "按量计费每小时出账单并携带全局幂等键防止重复扣费", syn: "用量账单结算防重复扣款的幂等设计" },
      { id: "pdf", kw: "无头浏览器生成报表", detail: "月度财务对账单通过队列异步调度 Playwright 渲染导出 PDF", syn: "后台批量异步导出复杂样式PDF文档方案" },
      { id: "ws", kw: "长连接心跳保活", detail: "WebSocket 网关每三十秒双向心跳探测，连续两次超时主动清理连接", syn: "实时推送通道断线检测与僵尸连接回收" },
    ];

    for (let i = 0; i < domains.length; i++) {
      const d = domains[i]!;
      const winId = `eval_win_${d.id}`;
      await writeMeta({
        id: winId,
        title: `主题-${d.kw}`,
        mode: "chat",
        repoStatus: "developing",
        runStatus: "idle",
        currentActionId: null,
        actions: [],
        mrs: [],
        repoPaths: repo,
        createdAt: baseTs + i * 86400_000,
        updatedAt: baseTs + i * 86400_000 + 60_000,
      });
      await appendEventLine(winId, {
        id: `ev_${d.id}_1`,
        kind: "user_reply",
        ts: baseTs + i * 86400_000,
        text: `关于「${d.kw}」我们最终定稿：${d.detail}。`,
      });
      await indexTaskEvents(winId, { dataRoot: TMP_ROOT });
    }

    // 构造 10 组两跳实体窗口（20 个窗口）
    const hopPairs = Array.from({ length: 10 }, (_, idx) => ({
      code: `星云${idx + 1}号`,
      proj: `子系统模块${idx + 1}`,
      tech: `专属协议 PROTO-${100 + idx}`,
    }));
    for (let i = 0; i < hopPairs.length; i++) {
      const hp = hopPairs[i]!;
      const w1 = `eval_hop_a_${i}`;
      const w2 = `eval_hop_b_${i}`;
      await writeMeta({
        id: w1,
        title: `立项-${hp.proj}`,
        mode: "chat",
        repoStatus: "developing",
        runStatus: "idle",
        currentActionId: null,
        actions: [],
        mrs: [],
        repoPaths: repo,
        createdAt: baseTs + i * 1000,
        updatedAt: baseTs + i * 1000,
      });
      await appendEventLine(w1, {
        id: `ev_ha_${i}`,
        kind: "user_reply",
        ts: baseTs + i * 1000,
        text: `我们把${hp.proj}命名为「${hp.code}」。`,
      });
      await indexTaskEvents(w1, { dataRoot: TMP_ROOT });

      await writeMeta({
        id: w2,
        title: `协议-${hp.code}`,
        mode: "chat",
        repoStatus: "developing",
        runStatus: "idle",
        currentActionId: null,
        actions: [],
        mrs: [],
        repoPaths: repo,
        createdAt: baseTs + i * 1000 + 500,
        updatedAt: baseTs + i * 1000 + 500,
      });
      await appendEventLine(w2, {
        id: `ev_hb_${i}`,
        kind: "user_reply",
        ts: baseTs + i * 1000 + 500,
        text: `「${hp.code}」底层通信统一采用 ${hp.tech}。`,
      });
      await indexTaskEvents(w2, { dataRoot: TMP_ROOT });
    }

    // 查询窗口
    await writeMeta({
      id: "eval_query_win",
      title: "评测查询窗",
      mode: "chat",
      repoStatus: "developing",
      runStatus: "idle",
      currentActionId: null,
      actions: [],
      mrs: [],
      repoPaths: repo,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // 1. 明确回查：80 题（20 主题 × 4 问法）
    let explicitHits = 0;
    const explicitTotal = 80;
    const explicitTemplates = [
      (kw: string) => `之前我们「${kw}」具体怎么定的？`,
      (kw: string) => `上次讨论的${kw}最终方案是什么？`,
      (kw: string) => `记得之前聊过${kw}，当时拍板了什么结论？`,
      (kw: string) => `帮我回查一下以前关于${kw}的决定`,
    ];
    for (let i = 0; i < domains.length; i++) {
      const d = domains[i]!;
      for (let t = 0; t < 4; t++) {
        const plan = await memoryService.prepare(
          {
            taskId: "eval_query_win",
            turnId: `eval_exp_${i}_${t}`,
            channel: "chat",
            trigger: "local-user",
            originalText: explicitTemplates[t]!(d.kw),
            recipientKey: TEST_RECIPIENT,
          },
          { dataRoot: TMP_ROOT },
        );
        if (plan.sources.some((s) => s.taskId === `eval_win_${d.id}`)) {
          explicitHits++;
        }
      }
    }

    // 2. 多跳实体召回：30 题（10 组 × 3 问法）
    // 查询中绝不出现第二跳文档的专有词（如「底层通信」「协议」「PROTO」），确保必须先命中第一跳抽出代号「星云X号」才能找到第二跳
    let hopHits = 0;
    const hopTotal = 30;
    const hopTemplates = [
      (p: string) => `之前${p}具体怎么定稿的？`,
      (p: string) => `上次${p}的最终选型结果还记得吗？`,
      (p: string) => `帮我回查一下以前${p}相关的历史记录`,
    ];
    for (let i = 0; i < hopPairs.length; i++) {
      const hp = hopPairs[i]!;
      for (let t = 0; t < 3; t++) {
        const plan = await memoryService.prepare(
          {
            taskId: "eval_query_win",
            turnId: `eval_hop_${i}_${t}`,
            channel: "chat",
            trigger: "local-user",
            originalText: hopTemplates[t]!(hp.proj),
            recipientKey: TEST_RECIPIENT,
          },
          { dataRoot: TMP_ROOT },
        );
        const hitTasks = new Set(plan.sources.map((s) => s.taskId));
        // 严格多跳验收：必须同时命中第一跳实体命名窗口与第二跳协议定稿窗口
        if (hitTasks.has(`eval_hop_a_${i}`) && hitTasks.has(`eval_hop_b_${i}`)) {
          hopHits++;
        }
      }
    }

    // 3. 同义改写语义召回（增强模式）：40 题（20 主题 × 2 改写）
    const embedder = getActiveEmbedder();
    expect(embedder.isLocal).toBe(true);
    let synHits = 0;
    const synTotal = 40;
    for (let i = 0; i < domains.length; i++) {
      const d = domains[i]!;
      const synQueries = [
        `之前关于${d.syn}是怎么设计的？`,
        `上次聊的${d.syn}方案细节是什么？`,
      ];
      for (let t = 0; t < 2; t++) {
        const plan = await memoryService.prepare(
          {
            taskId: "eval_query_win",
            turnId: `eval_syn_${i}_${t}`,
            channel: "chat",
            trigger: "local-user",
            originalText: synQueries[t]!,
            recipientKey: TEST_RECIPIENT,
          },
          { dataRoot: TMP_ROOT },
        );
        if (plan.sources.some((s) => s.taskId === `eval_win_${d.id}`)) {
          synHits++;
        }
      }
    }

    // 4. 无关/闲聊/一次性纯转换：60 条互不重复的独立样本（验证误注入率 <= 2%）
    const irrelevantQueries = [
      "你好",
      "您好",
      "hi",
      "hello",
      "hey",
      "谢谢",
      "非常感谢",
      "好的",
      "收到",
      "明白了",
      "ok",
      "OK",
      "在吗",
      "早安",
      "晚上好",
      "没问题",
      "辛苦了",
      "太棒了",
      "继续",
      "下一题",
      "把这段文本转成 json 格式",
      "把下面内容翻译成英文",
      "将这段数据格式化为 yaml",
      "把这段日志改成 csv 表格",
      "把下面段落转成 markdown",
      "把这段英文翻译成中文",
      "帮我把这段 JSON 压缩成一行",
      "把下面的列表按字母排序",
      "把这段文字改成更正式的语气",
      "帮我检查下面这句话的语法",
      "将这份名单去重后输出",
      "把这段时间字符串转成 ISO 格式",
      "帮我统计下面段落的字数",
      "把这段 SQL 关键词改成大写",
      "将下面的驼峰命名转成下划线",
      "把这段中文标点替换成英文标点",
      "帮我把下面两行合并成一行",
      "把这段 HTML 标签都去掉只留纯文本",
      "将这段数字加上千分位逗号",
      "帮我给下面三个要点加上编号",
      "把这段注释翻译成日文",
      "将这份表格转成 HTML table",
      "帮我把这段报错信息润色成用户提示",
      "把下面的 URL 参数解析成键值对",
      "将这段 Base64 字符串解码一下",
      "帮我把下面这句话缩写到二十字以内",
      "把这段 Markdown 标题降一级",
      "将下面数组元素用逗号拼接",
      "帮我把这段英文全部转成小写",
      "把这段文本里的空行都删掉",
      "123 乘以 456 等于多少",
      "2 的 16 次方是多少",
      "把摄氏 25 度换算成华氏度",
      "一公里等于多少英里",
      "一年有多少个小时",
      "圆周率小数点后六位是什么",
      "写一句简短的生日祝福",
      "给我起三个好听的猫咪名字",
      "红绿蓝三原色混合是什么颜色",
      "今天天气不错",
    ];
    expect(new Set(irrelevantQueries).size).toBe(60);
    let falseInjections = 0;
    const irrelevantTotal = irrelevantQueries.length;
    for (let i = 0; i < irrelevantTotal; i++) {
      const q = irrelevantQueries[i]!;
      const plan = await memoryService.prepare(
        {
          taskId: "eval_query_win",
          turnId: `eval_irr_${i}`,
          channel: "chat",
          trigger: "local-user",
          originalText: q,
          recipientKey: TEST_RECIPIENT,
        },
        { dataRoot: TMP_ROOT },
      );
      if (plan.sources.length > 0) {
        falseInjections++;
      }
    }

    const explicitRate = (explicitHits / explicitTotal) * 100;
    const hopRate = (hopHits / hopTotal) * 100;
    const synRate = (synHits / synTotal) * 100;
    const irrRate = (falseInjections / irrelevantTotal) * 100;

    console.log(
      `[BENCH-CN-EVAL] total=${explicitTotal + hopTotal + synTotal + irrelevantTotal} | ` +
        `explicitHit@5=${explicitRate.toFixed(1)}% (${explicitHits}/${explicitTotal}) | ` +
        `multiHop=${hopRate.toFixed(1)}% (${hopHits}/${hopTotal}) | ` +
        `synonymHit@5=${synRate.toFixed(1)}% (${synHits}/${synTotal}) | ` +
        `irrelevantInject=${irrRate.toFixed(1)}% (${falseInjections}/${irrelevantTotal})`,
    );

    expect(explicitRate).toBeGreaterThanOrEqual(90);
    expect(hopRate).toBeGreaterThanOrEqual(85);
    expect(synRate).toBeGreaterThanOrEqual(80);
    expect(irrRate).toBeLessThanOrEqual(2);
  }, 120_000);
});
