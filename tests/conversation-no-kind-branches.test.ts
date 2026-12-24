/**
 * 共享对话层里不许按会话形态分叉（第三十六轮 review P2-6：「各条『禁止』没有机制守着」）。
 *
 * `docs/conversation-core.md` §1 / §3 立了一条规矩：事件流 / Dock / Pane / 共享 hook 里没有 `isChat`、
 * `variant="log"`、`kind === "chat"` / `mode === "chat"` 这类判断——两边不一样的地方只能是
 * 「登记表（功能有无）」「数据驱动」「版式（StreamLayout / DockLayout）」三种形态之一。
 * 登记表自带的棘轮（`conversation-capabilities.test.ts` 的差异清单）只拦**登记表内**的增减，
 * 拦不住有人绕过它、直接在共享层写 `if (kind === "chat")`。这个测试补上这一层：
 *
 *   用 TypeScript AST 扫共享层的文件，找出所有「拿会话形态（kind / mode）跟 "chat" / "task" 比」的判断，
 *   以及 `isChat` / `variant="log"` 这类旧标记；结果必须**恰好等于**下面的白名单。
 *   多一处（新分叉）→ 红：要么走登记表 / 数据驱动 / 版式，要么在白名单里补一行并写清为什么；
 *   少一处（债务还掉了）→ 也红：把白名单那行删掉（棘轮只能往下走）。
 *
 * 白名单分两类：① 「形态本身的定义 / 映射」（合法的唯一出口）；② 「已知的未登记差异」（债务，
 * 在 docs/conversation-core.md §5 有对应条目）。
 *
 * ⚠ 范围：只扫「共享层」。容器（chat-view / 任务页）与各自独有的组件（ActionTimeline、chat 的选择器等）
 * 本来就该按自己的形态写，不在此列。
 *
 * ⚠ 它**只拦直写形式**——防手滑的棘轮，不是防绕行的闸。拦的是：操作数文本以 kind / mode / conversationKind 结尾、
 * 且直接与 "chat" / "task" 字面量比较（含 switch case）、`isChat` 标识符、`variant="log"`。扫不到的写法（如实列在这里）：
 *  - 先赋给别的变量再比：`const k = task.mode; k === "chat"`；
 *  - 带兜底 / 取值表达式：`(t.mode ?? "chat") === "chat"`、`task["mode"] === "chat"`；
 *  - 解构别名、改了名字的标识符；
 *  - `SHARED_LAYER` 是**手写清单**：新增共享文件不补进来就不扫——下面「兜底」一组再按整个客户端层反查一遍：
 *    有形态判断的文件必须落在 SHARED_LAYER（受白名单棘轮管）或 NON_SHARED_BRANCH_FILES（登记过的容器 / 列表 / task 专属逻辑），
 *    新文件两边都不在就红。它只能抓「新共享文件里**写了**形态判断」，抓不到「新共享文件里没有判断、之后才加」——后者要补进 SHARED_LAYER 才受管。
 *    补上这个洞的一半：`conversation-parity.mdc` 的 globs（改这些文件时加载一致性守则）展开后的每个文件，必须在 SHARED_LAYER /
 *    NON_SHARED_BRANCH_FILES / PARITY_GLOB_NOT_SHARED 三者之一——往 globs 里加了文件、却没想过它共不共享，就会红（下面「对账」一组；
 *    第 39 轮评审 P3-8：`owner-run-signal.ts` 与 5 个 `stream-*.ts` 就是在 globs 里、却漏在 SHARED_LAYER 外面的）。
 *    「对账」一组还补了反方向与文档那一头（第 40 轮评审 P3-6）：SHARED_LAYER 展开后的每个文件也必须被 globs 命中（脱离 globs = 改它时守则不会被加载；
 *    `event-stream-rhythm.ts` / `stop-copy.ts` 就是在 SHARED_LAYER、却漏在 globs 外面的）；globs 里的每一条必须至少命中一个文件
 *    （glob 写错 / 点名的文件改名后，规则会悄悄失效——Cursor 不会报错）；SHARED_LAYER 展开后的每个文件都要写进 docs/conversation-core.md §7 文件地图；
 *    **对账的盲区**（第 41 轮评审 新发现 1）：它只拿「已经在某一份清单里的文件」去对另外几份——一个文件在四份清单（globs / SHARED_LAYER /
 *    NON_SHARED_BRANCH_FILES / PARITY_GLOB_NOT_SHARED）里都没有、自己又没有形态判断，机器照样发现不了。`chat-stream-display.ts` / `use-stream-follow.ts` /
 *    `scroll-follow.ts` / `event-stream-search.ts` / `stream-outline-rail.tsx` 五个事件流共享件就是这样漏的（调用方都在 EventStream 内部、却没人把它们写进任何一处），
 *    靠人工评审才发现，现已三处补齐。新建 / 拆出事件流、输入区的文件时要自己问一句「事件流 / 输入区的共享件是不是在用它」（grep 调用方；名字里带 chat 不算依据）；
 *  - 服务端（`src/lib/server`、`src/app/api`）整体**不在**兜底反查范围内：按形态分叉在那里是常态（各自的注入链 / runner / 路由，实扫 33 个文件有这类判断），
 *    纳进来只会逼出一大批没有信息量的登记。规则点名的服务端共享件放进了 SHARED_LAYER：`src/lib/server/user-turn.ts`（两条注入链共用的文本拼装）、
 *    `src/lib/server/steer-race.ts`（「立即发送」插话的竞速内核，chat-runner 与 task-steer 共用）；
 *    两条注入链本身（chat-inject / task-question-inject）也在这个「不扫」里：它们各有一处入口处的 `task.mode` 判断（走错路由就 409），不红、也不登记；
 *  - 按形态取值的表（`Record<ConversationKind, …>`：`STREAM_EMPTY_HINT`、`COMPOSER_COPY`、`COMPOSER_DRAFT_SCOPE`）不在它的视野里——
 *    它们是「形态本身的映射」，今天只装文案 / 草稿作用域，往里塞功能开关不会红，靠评审与 conversation-core.md §3 的约定守。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

/** 共享层：文件或目录（目录递归）。新增共享文件要记得补进来，并同步 conversation-parity.mdc 的 globs 与 conversation-core.md §7 文件地图（下面「对账」一组两头都拦） */
const SHARED_LAYER: readonly string[] = [
  // 装配 / 输入区
  "src/components/conversation-pane.tsx",
  "src/components/conversation-dock.tsx",
  "src/components/conversation-composer.tsx",
  "src/components/composer-session.tsx",
  "src/hooks/use-conversation-live.ts",
  "src/hooks/use-conversation-composer.ts",
  "src/hooks/use-reply-actions.ts",
  "src/hooks/use-stop-control.ts",
  "src/hooks/use-stream-event-append.ts",
  "src/hooks/use-stream-announcement.ts",
  "src/lib/conversation-live.ts",
  "src/lib/conversation-composer.ts",
  "src/lib/conversation-channel.ts",
  "src/lib/composer-api.ts",
  "src/lib/edit-rewind-flow.ts",
  // 事件流
  "src/components/tasks/event-stream.tsx",
  "src/components/tasks/event-stream",
  "src/components/tasks/smooth-event-stream.tsx",
  "src/components/tasks/stream-announcer.tsx",
  "src/lib/stream-layout.ts",
  "src/lib/stream-announce.ts",
  "src/lib/stream-handoff.ts",
  "src/lib/stream-outline.ts",
  "src/lib/stream-pending.ts",
  "src/lib/stream-search-follow.ts",
  "src/lib/event-stream-hidden.ts",
  "src/lib/event-stream-rhythm.ts",
  "src/lib/chat-pending-display.ts",
  "src/lib/chat-turns.ts",
  "src/lib/error-classify.ts",
  "src/lib/stop-copy.ts",
  // 事件流的滚动 / 搜索 / 展示（第 41 轮评审 新发现 1 补入）：这 5 个曾经既不在规则 globs、也不在本清单、§7 也没写，
  // 文件里又没有形态判断，所以「兜底」与几道对账都不红，靠人工评审才发现。判定依据 = 调用方都在共享事件流 EventStream 内部
  // （chat 与 task 同走 ConversationPane → SmoothEventStream → EventStream）：stream-outline-rail / event-stream-search 的唯一调用方就是 event-stream.tsx，
  // use-stream-follow / scroll-follow 另有 work-group.tsx 与子代理抽屉用，chat-stream-display 还被 chat-turns / event-stream-hidden / composer-api 等共享纯函数引用。
  // 名字里带 chat 的 chat-stream-display 不是 chat 独有：里面是 user_reply / info 事件的展示判定，task 的事件流同一份在用。
  "src/components/tasks/stream-outline-rail.tsx",
  "src/hooks/use-stream-follow.ts",
  "src/lib/scroll-follow.ts",
  "src/lib/event-stream-search.ts",
  "src/lib/chat-stream-display.ts",
  // 排队
  "src/components/tasks/queue-banner.tsx",
  "src/lib/queue-banner.ts",
  // 属主 run 信号：task 页 onEvent / onDone 共用的纯判定（第 39 轮评审 P3-8：在规则 globs 里、却漏在清单外）
  "src/lib/owner-run-signal.ts",
  // 服务端里的共享件（注入链 / runner 本身各自按形态写、不在此列）：
  // - user-turn.ts：chat-inject / task-question-inject 两条注入链共用的用户消息拼装
  // - steer-race.ts：「立即发送」插话的竞速内核，chat-runner 与 task-steer 共用（两边落定后的善后各写各的，见 conversation-core.md §5 债务 2）
  "src/lib/server/user-turn.ts",
  "src/lib/server/steer-race.ts",
];

/**
 * 白名单：`文件 :: 命中的判断文本`。同一文件同一文本出现几次就写几行。
 * 每行的理由写在后面——「为什么这里允许」。
 */
const ALLOWED: ReadonlyArray<readonly [site: string, why: string]> = [
  // ① 形态本身的定义 / 映射（合法出口）
  [
    "src/lib/stream-layout.ts :: kind === \"chat\"",
    "形态 → 版式的唯一映射（StreamLayout：chat 居中宽列 / task 右栏通栏）；版式以呈现为主、也带少量行为面（conversation-core.md §3），映射本身只此一处",
  ],
  // ② 已知的未登记差异（债务，docs/conversation-core.md §5「错误卡按形态给文案 / 入口」）
  [
    "src/lib/error-classify.ts :: opts.mode === \"task\"",
    "上下文超长的提示文案 chat / task 各一句（task 建议换模型、chat 建议开新对话）",
  ],
  [
    "src/lib/error-classify.ts :: opts.mode === \"chat\"",
    "「开新对话」入口只给 chat 的上下文超长（task 没有「新对话」这个概念）",
  ],
  [
    "src/lib/stop-copy.ts :: mode === \"chat\"",
    "「怎么继续」短句：chat 没有「推进」按钮、只说「可继续发消息」（task 的 action 体系，理由①）——纯文案的形态分叉（docs/conversation-core.md §5 债务 8）",
  ],
  [
    "src/lib/stop-copy.ts :: opts.mode === \"chat\"",
    "停止后写进事件流的 info：chat 无 action、文案走「对话」语境（同上，纯文案分叉）",
  ],
  [
    "src/lib/chat-turns.ts :: opts.mode === \"task\"",
    "错误卡的恢复入口：窗口被截过、回扫不到触发源时，只有 task 有「重新推进」可退（action 体系，理由①）；chat 没有安全入口",
  ],
];

/**
 * 共享层**之外**、允许直接判会话形态的客户端文件：会话列表 / 导航 / 统计 / 通知 / 页面容器 / task 专属逻辑 / 形态本身的定义。
 * 它们不是共享的对话层，按自己的形态写判断是本来的写法。登记它的意义**不是批准里面的每一处判断**，而是让「有形态判断的文件」有个清单：
 * 新增一个这样的文件时，必须在 SHARED_LAYER（共享的就补进去）和这里（不共享的就登记并写理由）二选一——否则新共享文件里的分叉没人扫得到。
 * `count` = 这个文件里**现在有几处**形态判断，测试要求恰好相等（第 39 轮评审 P3-8：此前只要求「至少还有一处」，登记过的文件里再加分叉不会红）：
 * 多了 = 有人往这个非共享文件里又加了判断，确认它该留在这里（容器 / 列表 / task 专属）再把数字改大；少了 = 判断删了，把数字改小。
 * 棘轮只往下走：登记的文件里判断删光了，就把那行删掉。
 */
const NON_SHARED_BRANCH_FILES: ReadonlyArray<readonly [file: string, count: number, why: string]> = [
  ["src/app/sessions/page.tsx", 8, "会话列表页：chat / task 分组、筛选、跳转路径"],
  ["src/app/tasks/[id]/page.tsx", 5, "页面容器：按形态选 chat 视图 / task 视图、摆各自独有的头部与面板（容器本来就该按自己的形态写）"],
  ["src/components/app-sidebar.tsx", 12, "侧栏：chat 与 task 分组、图标、路由与 chat 专属行菜单（重命名/无记忆切换）"],
  ["src/components/mr-inbox/mr-inbox-panel.tsx", 1, "MR 收件箱只关心 task（chat 没有 MR / 工作项）"],
  ["src/components/search-dialog.tsx", 1, "搜索结果按形态分组 / 跳转"],
  ["src/components/task-attention-watcher.tsx", 1, "完成通知的文案按形态（chat：「AI 已回复」）"],
  ["src/components/tasks/task-changes-panel.tsx", 1, "改动面板：chat 的工作目录来自 repoPaths[0]、task 来自工作区（入口条件不同）"],
  ["src/components/tasks/task-list-item.tsx", 5, "列表项：图标 / 跳转 / 状态点与 chat 专属无记忆菜单项按形态"],
  ["src/hooks/use-app-mode.ts", 1, "应用模式推导：当前会话是 chat 还是 work"],
  ["src/lib/advance-guard.ts", 1, "推进只对 task 有意义（chat 没有 action）"],
  ["src/lib/agent-provider.ts", 3, "提供方能不能切：chat 只看是否在跑，task 还要看仓库状态 / 当前 action"],
  ["src/lib/conversation-capabilities.ts", 1, "形态本身的定义（conversationKindOf：只有 mode === \"chat\" 才是 chat，其余含缺省都是 task）"],
  ["src/lib/lightweight-task.ts", 2, "hasRequirementGroupEntry：分享到需求群的数据驱动判定（conversation-core.md §3「数据驱动」）——共享层只调它、不自己判形态"],
  ["src/lib/resume-interrupted-action.ts", 1, "恢复被打断的 action：chat 没有 action"],
  ["src/lib/running-tasks.ts", 2, "运行中统计：hasTask / hasChat 分开算"],
  ["src/lib/sessions-filter.ts", 1, "会话筛选：chat 的陈旧判定"],
  ["src/lib/task-display.ts", 2, "列表展示：未使用草稿 chat 的判定、chat 分组"],
  ["src/lib/task-stage-line.ts", 1, "阶段行只对 task"],
  ["src/lib/workitem-link.ts", 1, "关联飞书工作项只对 task"],
  ["src/lib/worktree-report.ts", 1, "worktree 报告里「回到哪个列表」：chat → /chats、task → /"],
];

/**
 * `conversation-parity.mdc` 的 globs 里、**不是共享层**的文件：chat / task 各自的容器、通道适配器、服务端注入链——本来就按自己的形态写，
 * 不该进 SHARED_LAYER。分两种情况（第 40 轮评审 P3-6：此前统称「没有形态判断」，对服务端那两条不成立）：
 *  - **客户端**那几个（容器 / 排队条适配器 / 通道适配器 / task 专属 hook）里面**没有**形态判断，所以也无从登记进 NON_SHARED_BRANCH_FILES
 *    （那边要求里面至少有一处判断）。这一点是机器守着的：它们哪天写了判断，「兜底」反查会因为「既不在 SHARED_LAYER 也没登记」而红；
 *  - **服务端**两条注入链**有**形态判断：`chat-inject.ts` 路由入口的 `task.mode !== "chat"`、`task-question-inject.ts` 入口的 `task.mode === "chat"`，
 *    各一处「走错路由就 409」的守卫。只是服务端整体不在「兜底」反查范围内，所以不红、也不登记（不为此把服务端纳入扫描：
 *    按形态分叉在服务端是常态，纳进来只会逼出一批没有信息量的登记）。
 * 它们在 globs 里是因为改它们时要想起一致性守则；这里登记是为了让「globs 里的每个文件都有去处」能被机器对账（见下面「对账」一组）。
 * 棘轮只往下走：文件删了 / 不在 globs 里了，就把那行删掉。
 */
const PARITY_GLOB_NOT_SHARED: ReadonlyArray<readonly [file: string, why: string]> = [
  ["src/app/tasks/[id]/error.tsx", "任务/对话详情页的 Next.js 路由级错误边界兜底，不含会话形态分叉逻辑"],
  ["src/components/tasks/chat-view.tsx", "chat 容器：只装配 ConversationPane、摆 chat 独有的头部与面板（容器本来就该按自己的形态写）"],
  ["src/components/tasks/chat-queue-banner.tsx", "chat 排队条的数据来源与动作（面板本体在共享的 queue-banner）"],
  ["src/components/tasks/talk-queue-banner.tsx", "task「待送达」队列条的数据来源与动作（面板本体在共享的 queue-banner）"],
  ["src/components/tasks/task-talk-leading.tsx", "task 经 leading 插槽塞进输入条的提供方 + 模型选择器（chat 塞的是语义不同的 ChatProviderModelPicker）"],
  ["src/hooks/use-talk-model.ts", "task「单条提问覆盖」的模型状态（chat 的选择器改的是对话本身的模型、语义不同）"],
  ["src/hooks/use-task-channel.ts", "task 的发送通道适配器（ConversationChannel 的 task 实现：[USER_MESSAGE] 通道 + 待送达队列，与 chat 的 operation ledger 是两条真不同的链路）"],
  ["src/lib/talk-queue.ts", "task「待送达」队列的类型与小工具（来源含群里属主 / 回执 / 提问，chat 没有这套）"],
  ["src/lib/server/chat-inject.ts", "chat 的服务端注入链（状态机各自独立；与 task 只共用 user-turn.ts 的文本拼装）"],
  ["src/lib/server/task-question-inject.ts", "task 的服务端注入链（action 状态机内务；与 chat-inject 只共用 user-turn.ts 的文本拼装）"],
];

// ───────────────────────── 扫描 ─────────────────────────

const listSources = (rel: string): string[] => {
  const abs = path.join(ROOT, rel);
  if (!statSync(abs).isDirectory()) return [rel];
  return readdirSync(abs).flatMap((name) => {
    const child = path.posix.join(rel, name);
    if (statSync(path.join(ROOT, child)).isDirectory()) return listSources(child);
    return /\.(ts|tsx)$/.test(name) ? [child] : [];
  });
};

const KIND_LIKE = /(^|\.)(kind|mode|conversationKind)$/;
const isKindOperand = (text: string): boolean =>
  KIND_LIKE.test(text) || /^conversationKindOf\(/.test(text);
const isFormLiteral = (n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
  (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
  (n.text === "chat" || n.text === "task");

const COMPARE_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** 一个源文件里所有「按会话形态分叉」的判断，返回 `命中的判断文本`（空白已压缩） */
const findBranchesInSource = (sf: ts.SourceFile): string[] => {
  const hits: string[] = [];
  const text = (n: ts.Node) => n.getText(sf).replace(/\s+/g, " ");
  const visit = (n: ts.Node): void => {
    // 1. kind / mode 与 "chat" / "task" 比较（字面量在哪一边都算）
    if (ts.isBinaryExpression(n) && COMPARE_OPS.has(n.operatorToken.kind)) {
      const sides: Array<[ts.Node, ts.Node]> = [
        [n.left, n.right],
        [n.right, n.left],
      ];
      for (const [lit, other] of sides) {
        if (isFormLiteral(lit) && isKindOperand(text(other))) hits.push(text(n));
      }
    }
    // 2. switch (kind) { case "chat": … }
    if (ts.isSwitchStatement(n) && isKindOperand(text(n.expression))) {
      for (const clause of n.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && isFormLiteral(clause.expression)) {
          hits.push(`switch (${text(n.expression)}) case ${text(clause.expression)}`);
        }
      }
    }
    // 3. 旧标记：isChat / isChatMode 标识符，variant="log"（旧的事件流形态 prop）
    if (ts.isIdentifier(n) && (n.text === "isChat" || n.text === "isChatMode")) {
      hits.push(`identifier ${n.text}`);
    }
    if (
      ts.isJsxAttribute(n) &&
      n.name.getText(sf) === "variant" &&
      n.initializer &&
      ts.isStringLiteral(n.initializer) &&
      ["log", "chat", "task"].includes(n.initializer.text)
    ) {
      hits.push(`variant="${n.initializer.text}"`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
};

const parseSource = (name: string, code: string): ts.SourceFile =>
  ts.createSourceFile(
    name,
    code,
    ts.ScriptTarget.Latest,
    true,
    name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const findBranches = (rel: string): string[] =>
  findBranchesInSource(parseSource(rel, readFileSync(path.join(ROOT, rel), "utf8")));

const scanAll = (): string[] =>
  SHARED_LAYER.flatMap(listSources)
    .flatMap((rel) => findBranches(rel).map((hit) => `${rel} :: ${hit}`))
    .sort();

/**
 * 有形态判断、却既不在共享层也没登记的文件（纯函数：「兜底」的真实反查与它的探测自检共用这一条判定路径——
 * 自检若自己重写一遍判定条件，反查这头瞎了它也照样绿；第 39 轮评审 P3-8）。
 * 入参 `hitsByFile` 只含「有判断的文件」。
 */
const findStrays = (
  hitsByFile: ReadonlyMap<string, readonly string[]>,
  shared: ReadonlySet<string>,
  registered: ReadonlySet<string>,
): string[] => [...hitsByFile.keys()].filter((rel) => !shared.has(rel) && !registered.has(rel));

const PARITY_RULE = ".cursor/rules/conversation-parity.mdc";
const CORE_DOC = "docs/conversation-core.md";

/** 规则文件 frontmatter 里的 `globs:`（Cursor 的写法：一行、逗号分隔） */
const parityGlobs = (): string[] => {
  const head = readFileSync(path.join(ROOT, PARITY_RULE), "utf8").split(/^---\s*$/m)[1] ?? "";
  const line = head.split("\n").find((l) => l.startsWith("globs:")) ?? "";
  return line
    .slice("globs:".length)
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
};

/** 只认 `**`（跨目录）与 `*`（不跨目录）；其余字符按字面（点号不当通配） */
const globToRegExp = (glob: string): RegExp => {
  const body = glob
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((seg) => seg.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${body}$`);
};

/** src 下全部 ts / tsx（只列目录、不解析 AST；记一次、「对账」几条用例共用） */
let srcFilesCache: string[] | null = null;
const srcFiles = (): string[] => {
  if (!srcFilesCache) srcFilesCache = listSources("src");
  return srcFilesCache;
};

/** globs 展开成 src 下实际存在的 ts / tsx 文件（含服务端——规则点名了 user-turn / 两条注入链） */
const parityGlobFiles = (): string[] => {
  const res = parityGlobs().map(globToRegExp);
  return srcFiles().filter((rel) => res.some((re) => re.test(rel)));
};

/**
 * 没被任何一条 glob 命中的文件——反向对账的判定：SHARED_LAYER 里的文件脱离了 globs，改它时一致性守则就不会被加载。
 * 真实对账与探测自检共用这一条判定路径（自检若自己重写一遍判定，这头瞎了它也照样绿；同 `findStrays` 的做法，第 40 轮评审 P3-6）。
 */
const findUnmatchedByGlobs = (files: Iterable<string>, globs: readonly string[]): string[] => {
  const res = globs.map(globToRegExp);
  return [...files].filter((rel) => !res.some((re) => re.test(rel)));
};

/**
 * 一个文件都没命中的 glob：写错了，或点名的文件改名 / 删了——规则会悄悄失效（globs 只是「命中才加载」，写错了 Cursor 不报任何错）。
 * `files` 传 src 下全部 ts / tsx（规则的 globs 只指向这些）。真实校验与探测自检共用这一条判定路径。
 */
const findDeadGlobs = (globs: readonly string[], files: readonly string[]): string[] =>
  globs.filter((glob) => {
    const re = globToRegExp(glob);
    return !files.some((rel) => re.test(rel));
  });

/** docs/conversation-core.md §7「文件地图」一节里所有反引号包住的片段：全路径、`chat-queue-banner.tsx` 这类相对简写、`event-stream/*` 这类目录 */
const fileMapSpans = (): string[] => {
  const md = readFileSync(path.join(ROOT, CORE_DOC), "utf8");
  // 按标题文字找、不认编号：文档里插一节、§7 变成 §8，解析不会悄悄变空
  const section = md.split(/^## \d+\.\s*文件地图[^\n]*$/m)[1]?.split(/^## /m)[0] ?? "";
  return [...section.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
};

/**
 * §7 有没有提到这个文件：片段等于它的全路径、是它路径的「目录边界后缀」（相对简写）、或是它所在目录的 `dir/*`。
 * 不认子串撞上：`queue-banner.ts` 不算提到 `chat-queue-banner.tsx`、`not-event-stream/` 不算提到 `event-stream/`。
 */
const fileMapMentions = (rel: string, spans: readonly string[]): boolean =>
  spans.some((s) => {
    const dir = /^([\w.-]+(?:\/[\w.-]+)*)\/\*$/.exec(s)?.[1];
    if (dir) return `/${rel}`.includes(`/${dir}/`);
    return rel === s || rel.endsWith(`/${s}`);
  });

describe("共享对话层里没有按会话形态分叉的判断（白名单 = 唯一出口，棘轮只能往下走）", () => {
  it("扫描范围里的文件都存在、且确实扫到了东西（白名单本身不是空转）", () => {
    const files = SHARED_LAYER.flatMap(listSources);
    expect(files.length).toBeGreaterThan(25);
    // 白名单里的每个文件都在扫描范围内
    for (const [site] of ALLOWED) {
      const file = site.split(" :: ")[0]!;
      expect(files, `${file} 不在扫描范围内`).toContain(file);
    }
  });

  it("命中的判断恰好等于白名单：多了 = 新分叉（走登记表 / 数据驱动 / 版式，或在白名单补一行写清理由）；少了 = 债务还掉了（删掉那行）", () => {
    const expected = ALLOWED.map(([site]) => site).sort();
    expect(scanAll()).toEqual(expected);
  });

  it("白名单每行都写了理由", () => {
    for (const [site, why] of ALLOWED) {
      expect(why.trim().length, `${site} 缺理由`).toBeGreaterThan(8);
    }
  });
});

describe("兜底：SHARED_LAYER 是手写清单、新文件不登记就漏扫——再按整个客户端层反查一遍「谁有形态判断」", () => {
  /** 客户端层 = components / hooks / lib / app 去掉服务端（lib/server、app/api）：服务端按形态分叉是常态，不在「共享对话层」的讨论里（只有规则点名的 user-turn.ts / steer-race.ts 放进了 SHARED_LAYER） */
  const CLIENT_ROOTS = ["src/components", "src/hooks", "src/lib", "src/app"];
  /**
   * 每个根目录至少扫到多少个文件（实扫：components 279 / hooks 54 / lib 312 / app 11，下限约 80%）：
   * 只看总数的话，整个丢掉一个小根目录（比如 app）发现不了。文件数只涨不跌、正常增删不会误红；真缩水了再改这里。
   */
  const ROOT_MIN: Readonly<Record<string, number>> = {
    "src/components": 220,
    "src/hooks": 40,
    "src/lib": 250,
    "src/app": 8,
  };
  const isServerSide = (rel: string) => rel.startsWith("src/lib/server/") || rel.startsWith("src/app/api/");
  const clientFiles = (): string[] => CLIENT_ROOTS.flatMap(listSources).filter((rel) => !isServerSide(rel));
  // 扫几百个文件要几秒：记一次、几条用例共用；单条超时放宽（全量并发时 CPU 紧，默认 5 秒会随机红）
  let hitsByFile: Map<string, string[]> | null = null;
  const clientHits = (): Map<string, string[]> => {
    if (!hitsByFile) {
      hitsByFile = new Map();
      for (const rel of clientFiles()) {
        const hits = findBranches(rel);
        if (hits.length > 0) hitsByFile.set(rel, hits);
      }
    }
    return hitsByFile;
  };
  const TIMEOUT = 60_000;

  it(
    "有形态判断的文件 = 共享层里的（受上面白名单管）∪ 已登记的非共享文件：两边都不在 = 新文件——共享的补进 SHARED_LAYER，容器 / 列表 / task 专属的登记并写理由",
    () => {
      const shared = new Set(SHARED_LAYER.flatMap(listSources));
      const registered = new Set(NON_SHARED_BRANCH_FILES.map(([file]) => file));
      expect(findStrays(clientHits(), shared, registered), "这些文件里有按会话形态分叉的判断、却不在 SHARED_LAYER 也没登记").toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "登记的非共享文件都存在、形态判断的处数**恰好等于**登记的数字（多了 = 登记过的文件里又加了分叉；少了 = 把数字改小，删光了就删行：棘轮只往下走）、且不与共享层重叠",
    () => {
      const shared = new Set(SHARED_LAYER.flatMap(listSources));
      const hits = clientHits();
      for (const [file, count] of NON_SHARED_BRANCH_FILES) {
        expect(existsSync(path.join(ROOT, file)), `${file} 不存在了`).toBe(true);
        expect(shared.has(file), `${file} 已经在 SHARED_LAYER 里，别重复登记`).toBe(false);
        const n = hits.get(file)?.length ?? 0;
        expect(n, `${file} 里已经没有形态判断了，从 NON_SHARED_BRANCH_FILES 里删掉`).toBeGreaterThan(0);
        expect(
          n,
          `${file} 里的形态判断现在是 ${n} 处、登记的是 ${count} 处：多了 = 又加了判断（确认它该留在这个非共享文件里——容器 / 列表 / task 专属——再把登记的数字改大）；少了 = 判断删了（把数字改小）`,
        ).toBe(count);
      }
      expect(new Set(NON_SHARED_BRANCH_FILES.map(([file]) => file)).size, "登记里有重复的文件").toBe(NON_SHARED_BRANCH_FILES.length);
    },
    TIMEOUT,
  );

  it("每行登记都写了理由、数字是正整数；反查确实扫了几百个文件、而且每个根目录都扫到了（不是空转）", () => {
    for (const [file, count, why] of NON_SHARED_BRANCH_FILES) {
      expect(why.trim().length, `${file} 缺理由`).toBeGreaterThan(8);
      expect(Number.isInteger(count) && count > 0, `${file} 的处数 ${count} 不是正整数`).toBe(true);
    }
    const files = clientFiles();
    for (const [root, min] of Object.entries(ROOT_MIN)) {
      const n = files.filter((rel) => rel.startsWith(`${root}/`)).length;
      expect(n, `${root} 只扫到 ${n} 个文件（下限 ${min}）：目录改名了？还是 listSources 漏了东西`).toBeGreaterThanOrEqual(min);
    }
    expect(files.length).toBeGreaterThan(500);
  });

  it("探测自检：往清单外的位置放一个有形态判断的新共享文件，**真实反查用的同一个 findStrays** 认得出它（否则上面的『零漏网』可能只是探测瞎了）", () => {
    const shared = new Set(SHARED_LAYER.flatMap(listSources));
    const registered = new Set(NON_SHARED_BRANCH_FILES.map(([file]) => file));
    const fake = "src/components/tasks/brand-new-shared-thing.tsx";
    const hits = findBranchesInSource(parseSource(fake, 'export const A = (kind: string) => (kind === "chat" ? 1 : 2);'));
    expect(hits).toContain('kind === "chat"');
    const seen = new Map([[fake, hits]]);
    // 清单外的新文件 → 被抓出来
    expect(findStrays(seen, shared, registered)).toEqual([fake]);
    // 补进 SHARED_LAYER 或登记之后 → 不再算漏网（反查没有「永远报红」的毛病）
    expect(findStrays(seen, new Set([...shared, fake]), registered)).toEqual([]);
    expect(findStrays(seen, shared, new Set([...registered, fake]))).toEqual([]);
    // 没有判断的文件不算漏网
    expect(findStrays(new Map(), shared, registered)).toEqual([]);
  });
});

describe("对账：conversation-parity.mdc 的 globs（改这些文件时会加载一致性守则）、上面几份清单、conversation-core.md §7 文件地图，两两不脱节", () => {
  const TIMEOUT = 60_000;
  const sets = () => ({
    shared: new Set(SHARED_LAYER.flatMap(listSources)),
    registered: new Set(NON_SHARED_BRANCH_FILES.map(([file]) => file)),
    notShared: new Set(PARITY_GLOB_NOT_SHARED.map(([file]) => file)),
  });

  it("规则文件里确实读到了 globs（不是空转）", () => {
    const globs = parityGlobs();
    expect(globs.length).toBeGreaterThan(25);
    expect(globs).toContain("src/components/conversation-*.tsx");
    expect(globs).toContain("src/lib/owner-run-signal.ts");
  });

  it(
    "globs 展开后的每个文件都有去处：SHARED_LAYER / NON_SHARED_BRANCH_FILES / PARITY_GLOB_NOT_SHARED 三者之一——共享的补进 SHARED_LAYER，各自按形态写的登记并写理由",
    () => {
      const { shared, registered, notShared } = sets();
      const files = parityGlobFiles();
      expect(files.length, "globs 展开几乎是空的——解析坏了？").toBeGreaterThan(40);
      const orphans = files.filter((rel) => !shared.has(rel) && !registered.has(rel) && !notShared.has(rel));
      expect(orphans, "这些文件在 parity 规则的 globs 里、却没人说它们共不共享").toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "PARITY_GLOB_NOT_SHARED：每行都存在、都还在 globs 里、不与另两份清单重叠、都写了理由（棘轮只往下走）",
    () => {
      const { shared, registered } = sets();
      const inGlobs = new Set(parityGlobFiles());
      for (const [file, why] of PARITY_GLOB_NOT_SHARED) {
        expect(existsSync(path.join(ROOT, file)), `${file} 不存在了`).toBe(true);
        expect(inGlobs.has(file), `${file} 已经不在 parity 规则的 globs 里了，从 PARITY_GLOB_NOT_SHARED 里删掉`).toBe(true);
        expect(shared.has(file) || registered.has(file), `${file} 已经在 SHARED_LAYER / NON_SHARED_BRANCH_FILES 里，别重复登记`).toBe(false);
        expect(why.trim().length, `${file} 缺理由`).toBeGreaterThan(8);
      }
      expect(new Set(PARITY_GLOB_NOT_SHARED.map(([file]) => file)).size, "登记里有重复的文件").toBe(PARITY_GLOB_NOT_SHARED.length);
    },
    TIMEOUT,
  );

  it("globs 解析器自检：** 跨目录、* 不跨目录、点号不当通配", () => {
    const m = (glob: string, rel: string) => globToRegExp(glob).test(rel);
    expect(m("src/a/**", "src/a/b/c.ts")).toBe(true);
    expect(m("src/a/*.ts", "src/a/c.ts")).toBe(true);
    expect(m("src/a/*.ts", "src/a/b/c.ts")).toBe(false);
    expect(m("src/a/conversation-*.ts", "src/a/conversation-live.ts")).toBe(true);
    expect(m("src/a/x.ts", "src/a/xyts")).toBe(false);
    expect(m("src/a/x.ts", "src/a/x.tsx")).toBe(false);
  });

  // ── 反方向与文档那一头（第 40 轮评审 P3-6）：上面是「globs → 清单」，这里补「SHARED_LAYER → globs」「每条 glob 有人命中」「SHARED_LAYER → §7」 ──

  it(
    "反向对账：SHARED_LAYER 展开后的每个文件都被 globs 命中——脱离 globs = 改它时一致性守则不会被加载（补进 .cursor/rules/conversation-parity.mdc 的 globs）",
    () => {
      const { shared } = sets();
      expect(
        findUnmatchedByGlobs(shared, parityGlobs()),
        "这些共享层文件不在 parity 规则的 globs 里：改它们时守则不会被加载",
      ).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "globs 里的每一条都至少命中一个 src 下的文件（glob 写错 / 点名的文件改名后，规则会悄悄失效——Cursor 不会报错）",
    () => {
      expect(
        findDeadGlobs(parityGlobs(), srcFiles()),
        "这些 glob 一个文件都没命中：写错了？还是点名的文件改名 / 删了",
      ).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "SHARED_LAYER 展开后的每个文件都写进了 docs/conversation-core.md §7 文件地图（新增共享文件要同步文档）",
    () => {
      const { shared } = sets();
      const spans = fileMapSpans();
      expect(spans.length, "§7 文件地图读到的反引号片段几乎是空的——标题改了？解析坏了？").toBeGreaterThan(30);
      expect(spans, "§7 文件地图里应当有登记表那一行").toContain("src/lib/conversation-capabilities.ts");
      const unmapped = [...shared].filter((rel) => !fileMapMentions(rel, spans));
      expect(unmapped, "这些共享层文件没写进 docs/conversation-core.md §7 文件地图").toEqual([]);
    },
    TIMEOUT,
  );

  it("探测自检（反向对账）：共享文件脱离 globs，真实对账用的同一个 findUnmatchedByGlobs 认得出来；被通配 / 点名命中则不算", () => {
    const orphan = "src/lib/some-shared.ts";
    expect(findUnmatchedByGlobs([orphan], ["src/lib/stream-*.ts"])).toEqual([orphan]);
    expect(findUnmatchedByGlobs([orphan], ["src/lib/stream-*.ts", orphan])).toEqual([]);
    expect(findUnmatchedByGlobs([orphan], ["src/lib/*.ts"])).toEqual([]);
    expect(findUnmatchedByGlobs([orphan], ["src/lib/**"])).toEqual([]);
    // * 不跨目录：换到子目录里就不再被 src/lib/*.ts 命中
    expect(findUnmatchedByGlobs(["src/lib/sub/x.ts"], ["src/lib/*.ts"])).toEqual(["src/lib/sub/x.ts"]);
    expect(findUnmatchedByGlobs([], ["src/lib/stream-*.ts"])).toEqual([]);
  });

  it("探测自检（每条 glob 至少命中一个文件）：必不命中的假 glob / 点名文件改名后的旧名，真实校验用的同一个 findDeadGlobs 认得出来；命中的不被连坐", () => {
    // 只用合成数据 + src 里任一真实文件：不依赖规则文件当前写了什么，规则文件红时这条不跟着红
    const files = srcFiles();
    const real = files[0]!;
    const fake = "src/lib/__no-such-file__-*.ts";
    expect(findDeadGlobs([fake], files)).toEqual([fake]);
    // 夹在命中的 glob 中间：只抓假的，不连坐
    expect(findDeadGlobs([real, "src/**", fake], files)).toEqual([fake]);
    // 点名文件改名后（旧名不存在）→ 死 glob；还在的那条不受影响
    expect(findDeadGlobs([real, `${real}.renamed`], files)).toEqual([`${real}.renamed`]);
    // 通配也要有命中：目录对、文件名前缀拼错 → 死 glob
    expect(findDeadGlobs(["src/lib/strem-*.ts"], files)).toEqual(["src/lib/strem-*.ts"]);
    expect(findDeadGlobs([], files)).toEqual([]);
  });

  it("探测自检（§7 文件地图）：认得出全路径 / 相对简写 / 目录三种写法，认得出漏写，且不被子串撞上骗过", () => {
    const spans = ["src/lib/a.ts", "chat-queue-banner.tsx", "event-stream/*"];
    expect(fileMapMentions("src/lib/a.ts", spans)).toBe(true);
    expect(fileMapMentions("src/components/tasks/chat-queue-banner.tsx", spans)).toBe(true);
    expect(fileMapMentions("src/components/tasks/event-stream/rows.tsx", spans)).toBe(true);
    // 漏写
    expect(fileMapMentions("src/lib/b.ts", spans)).toBe(false);
    // 子串撞上：简写要落在目录边界上，目录名也一样；过宽的 `/*` 不算通配一切
    expect(fileMapMentions("src/lib/queue-banner.ts", ["queue-banner.tsx"])).toBe(false);
    expect(fileMapMentions("src/lib/xchat-queue-banner.tsx", spans)).toBe(false);
    expect(fileMapMentions("src/lib/not-event-stream/rows.tsx", spans)).toBe(false);
    expect(fileMapMentions("src/lib/a.ts", ["/*"])).toBe(false);
  });
});

describe("扫描器自检：它真的认得出各种写法的分叉（否则上面的『零命中』可能只是扫描器瞎了）", () => {
  const scanSnippet = (code: string): string[] =>
    findBranchesInSource(parseSource("snippet.tsx", code));

  it.each([
    ['const a = kind === "chat" ? 1 : 2;', 'kind === "chat"'],
    ['const a = task.mode !== "chat";', 'task.mode !== "chat"'],
    ['const a = "task" === kind;', '"task" === kind'],
    ["const a = conversationKindOf(t) === 'chat';", "conversationKindOf(t) === 'chat'"],
    ['const a = opts.mode == "task";', 'opts.mode == "task"'],
    ['switch (kind) { case "chat": break; default: break; }', 'switch (kind) case "chat"'],
    ["const isChat = true;", "identifier isChat"],
    ['const el = <EventStream variant="log" />;', 'variant="log"'],
  ])("认得出：%s", (code, hit) => {
    expect(scanSnippet(code)).toContain(hit);
  });

  it.each([
    'const a = kind === "other";', // 不是会话形态字面量
    'const a = status === "chat";', // 左边不是 kind / mode
    'const a = capabilitiesOf(kind).rewind;', // 读登记表是合法路径
    'const layout = STREAM_LAYOUT[kind];', // 映射表合法
    'const el = <Button variant="outline" />;', // 别的组件的 variant
  ])("不误伤：%s", (code) => {
    expect(scanSnippet(code)).toEqual([]);
  });
});
