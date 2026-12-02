# 对话核心：chat / task 共用的「对话层」

> 2026-12-01 用户拍板：「我发现现在 task 和 chat 的事件流有太多不一致了，明明其实都是一样的功能。task 也只是多一点点功能……不然每次 chat 加了功能结果 task 没有，我希望他们保持一致」→「两边事件流尽可能把相似的通用的提出来，作为基类，然后两边再各自有自己的独特功能。我不介意重构，我需要你把它做到非常好」。
>
> 本文是这次重构的设计说明：**哪些东西是共享的、差异怎么登记、加功能该怎么走**。改对话相关代码前先读「怎么加一个对话功能」一节；改完要同步改的东西在最后。

## 1. 结论先行

- chat 与 task 的**对话层**（事件流怎么画、底部输入区、排队 / 立即发送、停止、重发 / 引用 / 放回输入框、思考 / 正文 / shell 的实时态、用户消息的文本拼装）是**同一套代码**；
- 两个页面（`ChatView`、任务详情页）只是两个**容器**：负责各自的数据来源和页面级布局，再把「独有的那几项」经插槽 / 回调交给共享层；
- 选了**组合 + 能力登记表**，没有选类继承（React 里没有「基类」可继承，硬套只会得到一棵到处 `if (kind)` 的组件树）。「基类」的角色由三样东西分担：共享的 hook / 组件（行为的唯一实现）、`ConversationChannel`（两边链路不同的那一小截，由容器注入）、**能力登记表**（功能「有没有」的唯一来源）；
- 防漂移靠**结构 + 机器检查**，不靠自觉：共享层里不允许出现「按会话形态决定有没有某功能」的分支，新差异只能登记（带理由）。机器守两道——登记表的「差异清单」棘轮（`tests/conversation-capabilities.test.ts`，拦登记表**内**的增减），以及 `tests/conversation-no-kind-branches.test.ts`（用 AST 扫共享层，拦**绕过登记表**直接写 `if (kind === "chat")` 之类的**直写形式**；确有合理的形态分支只能进它的白名单、必须写理由，白名单只能往下走：多 / 少一条都红）。**它不是防绕行的闸**——换个写法（先赋给变量再比、`?? "chat"`、解构别名）扫不到，边界见 §8。

## 2. 分层

```
 ┌ 容器（各自的数据来源 + 页面级布局 + 独有功能）──────────────────────────────┐
 │  ChatView（单列）                       任务详情页 page.tsx（三栏，右栏是对话层）  │
 │   供应方选择器 / 目录 / 分支 / MCP        ActionTimeline / ArtifactPanel / 推进 …    │
 │   回退（rewind）/ 排队气泡直改直删        重新推进（onReadvance）/ 终态只读          │
 └───────────────┬───────────────────────────────────────────────────────────┘
                 │ 只传：live / channel / streamActions / 少量独有插槽
 ┌───────────────▼───────────────────────────────────────────────────────────┐
 │ ConversationPane  ← 事件流 + 输入区的唯一装配点（形态由 task 推：conversationKindOf） │
 │  ├ SmoothEventStream → EventStream   只管「流」，没有输入框，没有会话形态布尔       │
 │  └ ConversationDock                  输入区：草稿 / 附件 / 提交 / 停止键 / 排队条槽 │
 └───────────────┬───────────────────────────────────────────────────────────┘
                 │
 ┌───────────────▼───────────────────────────────────────────────────────────┐
 │ 共享逻辑层（hook + 纯函数，行为级单测）                                            │
 │  useConversationLive      SSE 订阅 + 运行态 latch + 实时态（正文/思考/shell）      │
 │  useConversationComposer  草稿所有权 / 乐观提交 / 失败恢复 / 插入桥 / ⌘J           │
 │  useReplyActions          重发 / 重新生成 / 重试 / 引用 / 放回输入框 / 原地编辑      │
 │  useStopControl           停止 + 提交窗口内的「点过停止」兑现                      │
 │  ConversationChannel      { precheck?, send, submitting, stop, stopping }        │
 │                            ← chat：chat-view 里按 ledger 建；task：hooks/use-task-channel │
 │  QueueBanner（面板）      适配器：chat-queue-banner（拉取）/ talk-queue-banner（快照）│
 │  capabilitiesOf(kind)     能力登记表（功能有没有的唯一来源）                        │
 └───────────────┬───────────────────────────────────────────────────────────┘
                 │ HTTP / SSE
 ┌───────────────▼───────────────────────────────────────────────────────────┐
 │ 服务端：各自的 runner / 注入链（chat-inject / task-question-inject）独立，        │
 │ 共享 user-turn.composeUserTurnText（技能指令 + 正文 + 上下文的拼装）               │
 └───────────────────────────────────────────────────────────────────────────┘
```

## 3. 差异的三种合法形态

事件流 / Dock / Pane / 共享 hook 里**没有** `isChat`、`variant="log"`、`mode === "chat"` 这类判断（`tests/conversation-no-kind-branches.test.ts` 用 AST 扫着；仅有的几处例外是带理由的白名单——错误卡的三处见 §5 债务 4、`stop-copy` 的两处纯文案见 §5 债务 8；按形态取值的**表**（`Record<ConversationKind, …>`）不在这个扫描的视野里，同见债务 8）。任何「两边不一样」只能是下面三种之一：

| 形态 | 写法 | 例子 |
|---|---|---|
| **功能有无** | 登记表 `{ chat, task, why }`，共享层读 `capabilitiesOf(kind)` | `rewind`（回退）、`sendNowSteer`（立即发送能不能插话） |
| **数据驱动** | 事件在就画、容器给了回调就出按钮；不看会话形态 | 后台子代理条（SSE 帧带清单才画）、分享到群（`hasRequirementGroupEntry(task)`）、action 归属标（事件带 action 才画） |
| **跟着页面形态走的呈现** | `StreamLayout = "centered" \| "panel"`（栏宽 / 字号 / 浮动搜索 / 轮次胶囊 / 标题栏，以及下面「版式也管的几件事」）、`ConversationDockLayout = "island" \| "footer"` | chat 居中宽列 vs task 右栏通栏；输入岛 vs 栏底条 |

**版式也管的几件事（不是纯视觉，这里如实写出来）**：

- 输入区自动聚焦：`ConversationDock` 里 `autoFocus: layout === "island"`——单列页里输入岛是主交互（agent 答完立刻能接着打字），task 右栏的栏底条是次要入口、不抢焦点（这是行为，不是视觉）；
- panel 版式（task 右栏）下，AI 回复多一行元信息头（action 归属标 + 时间）并可手动折叠、流式中显示「AI 回复中…」头，用户消息气泡上方也多一行元信息；字号档 14px / 24px，centered 是 15px / 28px（`rows.tsx` 的 `isPanel = layout === "panel"`）；
- 同一类事件两种版式画法不同：`ask_user_reply`（答题回执）在 centered 走过程行（带图时下挂缩略图），在 panel 保留「卡」的形态（`action_ack` 里程碑 / `awaitingAck` / `notice` 指引同为卡，它们只在 task 里出现）。

这几处**没有进登记表**：登记表只管「用户在对话里能不能用到某功能」，而它们是「同一功能在不同页面形态下的呈现」。但它们仍是潜在漂移点——新增类似分支前先问「这是 action 体系决定的呈现差异，还是『忘了接』」，是后者就别写；版式不准用来决定「有没有某个功能」。

**登记表的理由只收两类**：① 由 task 的 action 体系决定（action / ack / advance / 隔离 worktree / 旁路群答疑）；② 服务端当前只为一边实现，且有明确的工程 / 语义原因（写清卡在哪、什么条件下可以补）。**「历史上只给 chat 接了 / 忘了接」不是理由——那是要补的洞，不是要登记的差异。**

## 4. 现存的有意差异

登记表（`src/lib/conversation-capabilities.ts`）目前 3 项：`thinkingLive`（思考实时态）**两边一样**（`{ both: true }`——登记它是为了让事件流 / 状态行读表、而不是读 `isChat`，所以不算差异）；下面两项是**真差异**（`tests/conversation-capabilities.test.ts` 的「差异清单」会在多 / 少一项时变红）：

| 能力 | chat | task | 为什么 |
|---|---|---|---|
| `rewind`：回退到某条用户消息（含原地编辑） | 有 | 无 | 回退靠 chat 每条用户消息前的 git tree 文件检查点 + `/rewind` 路由（服务端只接 chat）；task 有 action 链和隔离 worktree，「回到某条消息」回到哪个 action、已交卷的产物怎么办，语义没定 |
| `sendNowSteer`：排队消息「立即发送」能不能插话 | 能（Cursor 本地 run；其余 provider 退回打断重发） | 只有打断重发 | task-runner 没有 `run.steer` 登记表与收下回执；action 状态机与插话的交互没有现成语义（见 `task-talk-queue-send-now`） |

不属于对话能力、由容器自己负责的结构性差异（不登记）：task 的 ActionTimeline / ArtifactPanel / 推进弹窗 / ack / 「重新推进」/ 终态（已合入 / 已放弃）只读隐藏输入条 / 「跟 AI 说」的模型覆盖（`TaskTalkLeading`）；chat 的提供方 + 模型选择器 / 工作目录 / 分支 / MCP 选择 / 浏览器分栏。

另一条不算差异的差异：「后台结果让位于用户排队消息」（R14 B3-3）是 **chat 独有的机制**（`chat-runner.drainBackgroundResults`）——task-runner 没有「后台结果回灌主 agent」这条路径，无从让位；以后 task 若接上，要同步补。

## 5. 尚未收敛的差异（债务，**不是设计**）

这几项两边确实不一样，但不是有意的、也没有登记成能力——只是这次没做完，留给后续：

1. **task 的排队消息没有流内气泡**：chat 把排队中的消息画成事件流尾部的「排队中」气泡（可直改直删，数据来自本地 ledger）；task 的排队只在输入区上方的排队条里（数据来自 SSE `talk_queue` 快照，快照里 `preview` 只有 ≤120 字，直改要另取全文）。补的话要给气泡行加「这一条能不能编辑」的逐行开关。
2. **立即发送的服务端编排骨架**没合：chat（steer 或 stop + 重发）与 task（只有 stop + 重发）各一份。
3. **启动阶段进度的生产者**：chat 服务端推送分阶段的启动进度（`boot-progress`，ephemeral 的 `bootStage` info，隐藏闸藏它、由底部「准备环境…」进度行表达）；task 没有这个生产者。task 落盘的启动 `info`（`meta.subkind === "boot"`：「正在准备工作区…」「正在启动 agent…」等）**不会被隐藏闸藏起来**——它们进事件流、被折进「工作过程」组（`isBootInfoItem`），流尾只剩这种组时底部状态行 / 进度行照常说话（`isBootOnlyWorkGroup`）。所以两边界面**不完全一致**：chat 是分阶段进度行，task 是较粗的「准备环境…」+ 折叠起来的启动提示。
4. **错误卡按会话形态给文案 / 入口**（`conversation-no-kind-branches` 白名单里的三处）：上下文超长时，「开新对话」入口只给 chat（task 没有「新对话」）、提示文案 chat / task 各一句（`error-classify.ts`）；回扫不到触发源（窗口被截过）时，只有 task 退到「重新推进」（`chat-turns.ts`）。它们是 task 的 action 体系（理由①）决定的真差异，但现在是纯函数的 `opts.mode` 入参、不是登记表能力。收敛方向：把「错误恢复入口」提成登记表能力，纯函数改读 `capabilitiesOf(kind)`，白名单随之清空。
5. **版式承担了少量行为**：见 §3「版式也管的几件事」（输入区自动聚焦、panel 的回复折叠头 / 元信息、`ask_user_reply` 两种画法）。它们不是视觉，也没有登记；留着是因为各有合理的页面形态理由，但每一条都是漂移点。
6. **旧事件不迁移**：仅带附件的 task 消息以前把占位句「(用户附了图片 / 文件提问)」写进了落盘的 `user_reply.text`；现在新消息落盘为空（缩略图 / chip 即内容），**已落盘的旧事件不迁移**，历史气泡里仍会显示那句占位。纯展示，不影响 agent。
7. **排队的容量与过期两边不一样，也没登记**：chat 上限 5（`CHAT_QUEUE_MAX`，计入 in-flight）、没有过期；task 上限 10（`TALK_QUEUE_MAX`；群里非属主另有每人 2 条的小上限）、排队超过 30 分钟未送达会被丢弃并写一条 info（`TALK_QUEUE_TTL_MS`）。各有来由（task 的队列里混着群里别人的消息，需要 TTL 不让它们无限躺着；chat 只有本人输入），但它们不是能力有无、也没进登记表，只是两边的数字不同。
8. **按形态取值的文案 / 配置不在守卫的视野里**：`stop-copy.ts` 的 `resumeHintFor` / `stopNoticeText`（chat 没有「推进」、只说「可继续发消息」——纯文案，已进 `conversation-no-kind-branches` 白名单）；以及 `Record<ConversationKind, …>` 形式的表——`STREAM_EMPTY_HINT`、`COMPOSER_COPY`、`COMPOSER_DRAFT_SCOPE`（今天只装文案 / 草稿作用域，各有理由；但往里加功能开关不会红）。`ErrorCard` 的 `mode` 以前默认 `"chat"`、漏传会静默变成 chat 行为，现已改成必传（漏传是 tsc 错误）。

## 6. 怎么加一个对话功能

1. **先问：用户在对话里能用到它吗？**（事件流怎么画 / 输入区 / 排队 / 停止 / 重发 / 实时态）是 → 它属于对话层，写在共享层；否 → 是页面功能，写在容器里。
2. **实现只写一份**，写在共享组件 / hook / 纯函数里。不要在 `chat-view.tsx` 和 `page.tsx` 各接一遍。
3. **两边都有就什么都别加**——不加分支、不加登记。
4. **真有差异**才走登记：
   - 在 `CAPABILITY_SPECS` 里加 `{ chat, task, why }`（`why` 写清是哪一类理由 + 什么条件下可以补齐）；
   - 让共享层读 `capabilitiesOf(kind)` 决定有没有（不要在共享层写 `kind === "chat"`）；
   - 改 `tests/conversation-capabilities.test.ts` 的差异清单（棘轮）+ 加一条该能力取值的断言；
   - 在本文第 4 节补一行。
5. **跟着页面形态走的呈现**走 `StreamLayout` / `ConversationDockLayout`；不准用它们决定「有没有某个功能」（现有的几处例外见 §3「版式也管的几件事」）。确有合理的形态分支（极少）：进 `tests/conversation-no-kind-branches.test.ts` 的 `ALLOWED` 白名单、写理由，并在 §5 登记为债务。
6. **后端**：用户消息文本拼装只走 `src/lib/server/user-turn.ts`（`composeUserTurnText`）；chat / task 的注入链各自调它，不要再各写一份内联拼装。
7. 新增共享层文件：同时补三处——`tests/conversation-no-kind-branches.test.ts` 的 `SHARED_LAYER`、`.cursor/rules/conversation-parity.mdc` 的 globs（改它时才会加载守则）、本文 §7 文件地图。（漏补时，文件里只要已经有形态判断，同一个测试的「兜底」反查会红、逼你二选一：补进 `SHARED_LAYER`，或在 `NON_SHARED_BRANCH_FILES` 登记并写理由；登记的**处数**要和现状恰好相等，登记过的文件里又加了分叉也会红。「对账」一组两个方向都拦：`SHARED_LAYER` 展开后的每个文件都得被 globs 命中、写进 §7；往 globs 里加文件同理——展开后的每个文件都得在 `SHARED_LAYER` / `NON_SHARED_BRANCH_FILES` / `PARITY_GLOB_NOT_SHARED` 三者之一；globs 里的每一条还得至少命中一个文件。**唯一不会红的**是：文件（新建的，或本来就在、却从没被登记过的）既没进 `SHARED_LAYER`、也没进 globs、里面又还没有形态判断——这种要自己想起来补。第 41 轮评审就是这么漏出来的：`chat-stream-display.ts` / `use-stream-follow.ts` / `scroll-follow.ts` / `event-stream-search.ts` / `stream-outline-rail.tsx` 五个事件流共享件，调用方都在 EventStream 内部，却从没进过任何一份清单，机器全程不红、靠人工评审才发现，现已三处补齐。判据：grep 它的调用方，看是不是事件流 / 输入区的共享件（EventStream、Dock、共享 hook）在用它——是就属于对话层、要进清单（chat 与 task 同走一份是常态；只给一边接的功能走登记表，承载它的代码也算，如回退的 `edit-rewind-flow.ts`：调用方只有 `chat-view.tsx`，仍在 `SHARED_LAYER` 里受扫）；只被 `chat-view.tsx` 或任务页自己用的页面功能（选择器、ActionTimeline 之类）才是各自容器的独有件。名字里带 chat 不算依据——`chat-stream-display.ts` 就是 task 事件流同用的。）
8. 做完用真页面**两边各看一眼**（chat 对话页 + task 详情页右栏）。

## 7. 文件地图

这张表是**主干地图，不是传递闭包**：只被这里的文件使用的叶子（如 `subagent-detail.tsx`、`earlier-events.ts`、`use-smooth-streaming.ts`）多数没有列，它们里面有没有形态判断，机器看不到（见 §6 第 7 条与 §8）。新建事件流 / 输入区的文件时，按 §6 第 7 条的判据自己想一下该不该进清单。

| 层 | 文件 |
|---|---|
| 能力登记表 | `src/lib/conversation-capabilities.ts`（`CAPABILITY_SPECS` / `capabilitiesOf` / `conversationKindOf` / `listCapabilityDiffs`） |
| 装配 | `src/components/conversation-pane.tsx`（事件流 + 输入区）、`src/components/tasks/smooth-event-stream.tsx`（逐帧实时态圈在这一层，V11-07 性能）、`src/components/conversation-dock.tsx` |
| 实时层 | `src/hooks/use-conversation-live.ts`、`src/lib/conversation-live.ts`（`buildLiveWatchCallbacks`、`LiveStreamControls`）、`src/lib/owner-run-signal.ts`（属主 run 信号：`isSideRunEvent` / `shouldClearStreamingOnEvent` / `shouldClearThinkingOnEvent` / `planDoneFrame`）、`src/hooks/use-stream-event-append.ts`（SSE 事件落进 task state 的唯一一份追加 / 重同步） |
| 输入区 | `src/hooks/use-conversation-composer.ts`、`src/components/conversation-composer.tsx`、`src/lib/conversation-composer.ts`（文案表）、`src/lib/composer-api.ts`、`src/components/composer-session.tsx` |
| 发送 / 停止 | `src/lib/conversation-channel.ts`、`src/hooks/use-task-channel.ts`、`src/hooks/use-stop-control.ts`、`src/lib/stop-copy.ts`（`resumeHintFor` / `stopNoticeText`：「停止后怎么继续」文案的单一来源，客户端与服务端共用）、`src/lib/advance-guard.ts`（`planAdvanceBlock` / `planFixBugDeepLink`：「现在能不能推进」的唯一判定） |
| task 独有的输入区件 | `src/components/tasks/task-talk-leading.tsx`（footer 左侧的模型选择，经 `leading` 插槽）、`src/hooks/use-talk-model.ts`（「跟 AI 说」的粘住模型覆盖） |
| 行内动作 | `src/hooks/use-reply-actions.ts`、`src/components/tasks/event-stream/stream-actions.tsx`、`src/lib/edit-rewind-flow.ts` |
| 事件流 | `src/components/tasks/event-stream.tsx`（+ `event-stream/*`）、`src/lib/stream-layout.ts`、`src/lib/event-stream-hidden.ts`（隐藏闸，无形态参数）、`src/lib/chat-pending-display.ts`（占位气泡分类 / 「已等待」锚点 / 状态槽） |
| 事件流的纯逻辑 | `src/lib/event-stream-rhythm.ts`（回合节奏：每条上方留多少空白，两种版式共用一套间距数值，只有列表首尾的留白按版式区分）、`src/lib/chat-turns.ts`（`groupChatRenderItems` 工作过程分组 / `deriveActiveStatus` 粘性状态行 / `resolveErrorRecovery` 错误卡恢复入口的单点判定）、`src/lib/error-classify.ts`（错误卡按失败类型给说明 + 入口）、`src/lib/stream-pending.ts`（流式回复与本地占位的尾部排序）、`src/lib/stream-handoff.ts`（流式 → 定稿事件接管同一个 Virtuoso key 的判定）、`src/lib/chat-stream-display.ts`（`user_reply` 的展示文本与来源判定〔定时触发 / 飞书群 / 机器人〕、「未送达」卡的取文本、超长用户消息折叠、轮次分割线与粘顶轮次头、启动进度行〔boot stage〕判定——名字带 chat，但 task 的事件流同一份在用；服务端 chat-runner / chat-reclaim / advance-chain 也复用其中的 `isScheduleBoilerplateText`） |
| 事件流的导航 / 播报 | `src/lib/stream-outline.ts`（左侧「提问时间线」：服务端扫盘与前端合并同一份口径）、`src/lib/stream-search-follow.ts`（搜索与「跟随最新」的配合）、`src/lib/stream-announce.ts`（关键事件读屏播报的纯函数）、`src/hooks/use-stream-announcement.ts`、`src/components/tasks/stream-announcer.tsx`（列表外的 sr-only 播报区）、`src/components/tasks/stream-outline-rail.tsx`（「提问时间线」的把手 + 展开面板，EventStream 无条件挂载，`anchor` 随版式：centered 贴居中内容列左缘外侧、panel 贴最左缘）、`src/lib/event-stream-search.ts`（事件流内联搜索的纯函数：按实际渲染条目建命中索引、命中集合变化后按身份找回当前命中、「仅搜索已加载的最近 N 条」范围提示） |
| 事件流的滚动 / 跟随 | `src/hooks/use-stream-follow.ts`（「贴底跟随」控制器：DOM 手势接线 + 跟随态托管，`useStreamFollow` / `useIsFollowing` / `useIsAwayFromBottom` / `StreamFollowContext`；EventStream、工作过程组、子代理抽屉共用）、`src/lib/scroll-follow.ts`（跟随态状态机 `nextFollowing` / 「N 条新内容」计数 / 「回到最新」缓动 / 工作过程组自动折叠的钉住判定，纯函数） |
| 排队 | `src/components/tasks/queue-banner.tsx`（面板）、`chat-queue-banner.tsx` / `talk-queue-banner.tsx`（适配器）、`src/lib/queue-banner.ts`（纯逻辑 + `sendNowCopyFor`）、`src/lib/talk-queue.ts` |
| 后端共享点 | `src/lib/server/user-turn.ts`（`composeUserTurnText` / `attachmentOnlyFallback`）；两条注入链 `chat-inject.ts` / `task-question-inject.ts` 各自调它 |
| 守护 | `tests/conversation-no-kind-branches.test.ts`（不许按形态分叉）、`tests/conversation-capabilities.test.ts`（登记表）、`tests/conversation-wiring-contract.test.ts`（接线 AST 契约）；规则 `.cursor/rules/conversation-parity.mdc` |

## 8. 守护它的测试

- **机器守「不许分叉」**：`conversation-no-kind-branches`（AST 扫共享层的**直写形式**——操作数以 kind / mode 结尾、直接与 `"chat"` / `"task"` 字面量比较、`isChat`、`variant="log"`——白名单棘轮；**拦不住**先赋给变量再比、`(t.mode ?? "chat") === "chat"`、`task["mode"]`、解构别名、改名；`SHARED_LAYER` 是手写清单，新增共享文件要自己补（有一道「兜底」反查：整个客户端层里有形态判断的文件必须落在 `SHARED_LAYER` 或登记过的 `NON_SHARED_BRANCH_FILES`，新文件两边都不在就红——只抓得到「新文件里已经写了判断」，没有判断的新共享文件漏补不会红，之后往里加分叉也就没人扫；登记的文件里形态判断的**处数**钉死、多一处就红；另有「对账」——`conversation-parity.mdc` 的 globs 展开后每个文件都得在 `SHARED_LAYER` / `NON_SHARED_BRANCH_FILES` / `PARITY_GLOB_NOT_SHARED`（各自的容器 / 通道适配器 / 服务端注入链）三者之一；反过来 `SHARED_LAYER` 展开后的每个文件也都得被 globs 命中、写进 §7 文件地图，globs 里每一条还得至少命中一个文件；但对账只拿「已经在某一份清单里的文件」去对另几份，**四份清单**（globs / `SHARED_LAYER` / `NON_SHARED_BRANCH_FILES` / `PARITY_GLOB_NOT_SHARED`）里都没有、自己又没有形态判断的文件，机器同样发现不了——第 41 轮评审的 5 个事件流共享件就是这样漏的，现已补齐，实例与判据见 §6 第 7 条；服务端整体不在反查范围内〔按形态分叉在那里是常态：两条注入链 `chat-inject.ts` / `task-question-inject.ts` 各有一处入口处的 `task.mode` 判断，不红也不登记〕，只有 `user-turn.ts` 在 `SHARED_LAYER` 里）；按形态取值的表 `STREAM_EMPTY_HINT` / `COMPOSER_COPY` / `COMPOSER_DRAFT_SCOPE` 不在它的视野里——它是防手滑的棘轮，不是防绕行的闸）、`conversation-capabilities`（形状 / 理由 / 解析 / 差异清单棘轮）。
- **接线契约（AST，不依赖写法 / 格式）**：`conversation-wiring-contract`——装配只经 Pane、能力接线跟登记表走、运行态都接 `live.mainRunActive`、发送通道 / 停止键 / 编辑回退 / SSE 追加的接线、必填 prop 不能变可选、`ScheduleChip` 只由 Dock 挂、推进判定单一来源。
- **行为级**：`conversation-live` + `use-conversation-live`、`use-conversation-composer`、`conversation-composer`、`use-reply-actions`（含「task 形态容器误传 `editRewind` 也不越权」）、`use-task-channel`（含认领占位去重与开发期 StrictMode 双挂）、`use-stop-control`、`use-stream-event-append`、`watch-stable-connection`（含 StrictMode）、`queue-banner`（含 `sendNowCopyFor`）、`talk-queue-banner-adapter`（task 排队条外壳）、`user-turn`（与旧 chat 内联公式的穷举等价）+ `task-question-inject-attachment-only`（task 注入链侧）、`event-stream-hidden`、`chat-pending-display`、`stream-announce`、整树渲染 `conversation-pane-render`。hook 测试靠 `tests/helpers/react-hook-stub.ts`（两段式 effect、memo 记忆化、`strictRemount()` 模拟开发期 StrictMode；自检见 `react-hook-stub.test.ts`）。
- **仍有的源码文本钉子（如实说明，不是「没有」）**：`task-queue-chat-parity` 对共用面板 `queue-banner.tsx` 与 chat 外壳仍读源码（面板的交互 effect 在无 jsdom 的 node 环境跑不起来；task 外壳那一半已换成上面的行为测试）。仓库里另有大量历史遗留的源码文本钉子（`event-stream-*-contract`、`error-card-recovery` 等旧契约测试，没有逐个清点）。**新增接线约束写成 AST / 行为测试，不要再加读源码文本的 `toContain` 钉子。**

## 9. 这次重构有意统一的用户可见行为

（此前两边不一致、现在都按 chat 的口径或更合理的一边收齐；排在这里是为了以后有人问「为什么 task 变了」）

- 有未答的 `ask_user` 时，输入区不再被当成「在跑」；⌘/Ctrl + J 在 chat 也可用；停止键在「提交窗口」（已按发送、服务端还没受理）两边都生效。
- 隐藏闸无形态参数：ephemeral 的启动阶段进度（`bootStage`）/ 旧「Chat 任务启动」噪声两边都不进事件流，改由底部「准备环境…」进度行表达。（task 落盘的 `subkind: "boot"` 启动提示不在此列——它们仍进事件流、折进「工作过程」组，见 §5 债务 3。）task 启动期的「准备环境…」进度行与状态行的「正在启动…」二选一，不同时出现。
- task 的「立即发送途中」与 chat 同一分类（正式气泡 + 底部进度行）；排队发送（202）在 task 不放占位气泡，只有排队条。
- task 的「已等待」从最近一条 `user_reply` 或 `action_start` 起算（推进 action 后冷启动也计时）。
- 仅带附件的消息：两边气泡都不放占位文案（缩略图 / chip 本身就是内容；旧事件里已落盘的占位句不迁移，见 §5 债务 6）；喂给 agent 的占位句两边同一句（`(用户附了图片 / 文件)`，`user-turn.ts`）；「附件 + 上下文」的拼装两边同一份。全空消息（无正文、无附件、只有上下文 / 前缀）时 agent 文本由调用方按需兜底，不叠占位句。
- 分享到需求群：两边都按 `hasRequirementGroupEntry(task)` 判（有飞书需求群入口才出）。
- 队列条在 Dock 里只有一个 `queue` 插槽：island 在输入卡片内，footer 在输入条上方。
- task 新增行内「重发 / 重新生成 / 引用 / 放回输入框」（chat 原有，现在两边同一份动作，经 `useReplyActions`）；「回退到这里 / 原地编辑回退」仍只有 chat（登记表 `rewind`）。
- 子代理详情抽屉里的回复行**不带**「分享到需求群」（`SubagentReplyRow` 刻意比主流的 AI 回复行轻：不挂分享 / 重新生成 / 引用等主流才有的操作；`tests/subagent-detail.test.ts`「子代理回复行比主流的 AI 回复行轻」钉着，`.cursor/rules/ui-conventions.mdc` 子代理详情一条同样禁止）。`hasRequirementGroupEntry(task)` 只管事件流里的 AI 回复行（`event-stream/rows.tsx`）——抽屉不是 task / chat 的差异点，别把它当缺口去补（第 38 轮评审 P2-1：此处曾写成「现在也出」，与代码相反）。
- chat 的状态行从输入岛上方挪到了事件流底部（与 task 同一个状态槽）。
- chat 运行中的输入框 placeholder 变成排队键位提示（`getRunningQueuePlaceholder`，原先只有 task 有，跟个人提交快捷键走）；提问已无人接（run 出错 / action 停摆，`isConversationHalted`）时两边都不再指路答题卡。
- task 的注入链补上「不许越过已排队消息」（与 chat 同口径）：`task-question-inject` 在忙判断之后、直送之前看 `hasTalkQueueAhead`——待送达队列里已有人在排、或队首正在重放时，新消息排到队尾、不越过（run 刚结束、1 秒一拍的 drain 还没放行队首的窗口里，新消息不再抢先起新 run）。有待答提问时不排：那条话是「答 / 跳过」，agent 正阻塞在它上面，排到队尾会互相等死。
- **定时到点 / 浏览器「交还给 AI」也不许越过排队的消息**（第 37 轮，`scheduledTrigger`）：它们不带 `queueIfBusy`（不占用户的排队名额、不收 202），所以在这一道上的做法是**回 409 `task_busy`**、由调度器 / 交还按「忙」下个 tick 再送——agent 在跑回 409，空闲但属主一方（`app` 来源）的队列非空（run 刚结束、drain 还没放行队首的窗口）也回 409，否则定时消息起新 run、先排的反而排在它后面。chat 侧（`chat-inject`）本来就是这个口径（会话在跑或队列非空一律 409）；task 现在对齐。队里只有群里非属主（`group_other`）时不必等（drain 本来就让他们垫后）；有待答提问 / 只答疑旁路时不查这一道。
- 属主本人在飞书群里发的消息不再追加「路径提醒」。
