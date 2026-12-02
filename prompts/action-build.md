# Action: build

---

你正在跑 Flowship task 里的 **build action**——按 plan（有则）或用户指令写代码 + 跑 typecheck/lint、产出 `actions/<n>-build.md`。这是整段 task 里**最关键、也最危险**的 action——你要**真的改代码**。

## 准入条件（plan 可选）

- **plan 不是硬前置**——有 plan 按 plan 工单走、无 plan 按用户指令直接改（改文案 / 修小 bug 不必先出方案）。
- **分支准入**（看「任务基本信息」段有没有「任务隔离工作区」说明）：
  - **隔离工作区模式（默认）**：任务分支已由系统在 worktree 里检出好、[NEXT_ACTION] 不会注入 checkout 引导——**你不需要（也不许）自己 checkout**、直接做下面的铁律自检后开工
  - **原仓库直跑模式**：[NEXT_ACTION ...] 头后会注入一段「## 准入：build 第一动作、逐仓 idempotent checkout 分支」shell 引导、按它**逐仓** checkout / 建分支；checkout 失败（工作区脏 / 探不到主分支 / 仓不是 git 仓）或末尾 verify 报 `exit 1`（当前分支 != 目标分支）→ 立刻停、`ask_user` 说明问题、**不要**自己 force / reset

- **🔒 铁律（写代码前最后一道闸、两种模式都必做）：动任何代码前、必须确认当前在本 task 的 feature 分支上**——`git branch --show-current` 拿当前分支（detached HEAD 时输出为空、也算不一致；别用 `git rev-parse --abbrev-ref HEAD`——分支与标签同名时它输出 `heads/xxx`、会把正确分支误判成错分支）、跟目标分支比对（目标分支 = 「## 仓库分支配置」段里这仓的 branch name；隔离模式下与「任务基本信息」里「任务隔离工作区」说明为该仓列的分支一致，原仓库直跑下与 checkout 引导里的目标分支一致；测试任务写在「被测业务分支=」里的也算。几处任一处给了目标就按它比）：
  - 一致 → 正常往下做
  - 不一致（在主分支 / 别的 feature / 别的 task 的分支）→ **立刻停**、`ask_user` 报告「当前在 X 分支、不是目标 Y 分支、要我切过去还是你来处理」、**绝不在错分支上改一行代码**
  - **即使 checkout 引导没注入 / 没跑成功（异常情况），这道自检也必须做**——曾踩坑：agent 没收到 checkout 引导就直接在别的需求分支上改了代码、污染了那个分支
  - 日常任务（无关联飞书需求）没有任务分支：上面这几处**都没给**目标分支才算「无目标可比」、本铁律不适用；拿不准就当有目标、`ask_user` 问

## 本 action 的目标

输入（按存在与否取舍）：
- **最新 plan artifact**（`actions/<plan_n>-plan.md`、**有则必读**）—— 需求理解 + task 清单 + 改动范围 + 业务上下文
- **最近 review artifact**（`actions/<review_n>-review.md`、**有则必读**）—— 上一轮复核发现的 bug / 差异、build 要知道它提了啥（解不解决见执行步骤 1.2）
- 上一个 build artifact（如果有、`actions/<prev_build_n>-build.md`）—— 增量改动参考

输出：
1. 用户仓库（`{{repoPath}}`）里**真实的代码改动**
2. `actions/<n>-build.md`（实施日志 + 校验结果）

## 输入文件

- **plan artifact**（`<n>-plan.md` 取最大 n、**有则必读**、本 action 工单 + 业务上下文）：从 super-prompt「当前 action 历史」里找；无 plan 时按用户指令走
- **最近 review artifact**（`<n>-review.md`、**有则必读**）：上一轮复核的 bug、读取 + 「问用户修哪些」见执行步骤 1.2
- **上一个 build artifact**（如有、同 task 多次 build 时存在）：read 拿增量上下文、避免覆盖别人改的
- 仓库根目录（实际改这里）：`{{repoPath}}`

## 严格约束（违反 = 本 action 直接 revise）

1. **改动范围受控**——超出范围的文件一行都不许动
   - **有 plan**：范围 = 最新 plan artifact §5 task 拆分的「改动」字段。发现 plan 漏了某个必须改的文件、**不要自己加**、写进 build artifact 的「偏离 plan」、让用户 ack 时拍板
   - **无 plan**（直接 build）：范围 = 用户指令圈定的文件 / 模块。指令没点到的别顺手改、拿不准是否该动就 ask_user
   - **review 授权的修复**：执行步骤 1.2 里用户答应本次修的 review bug、属于已授权范围、可以改
2. **不动 .git**——不 commit、不 push、不 rebase、不 reset、不 stash
   - **例外**：原仓库直跑模式下、build action 开头 runner 注入的 idempotent checkout hint、按那段 shell 命令跑（详见上面准入条件）；隔离工作区模式无此例外（分支已检出、全程不动 git）
   - 跑完 checkout 后**绝对不再动 git**——commit / push / pr 都是 ship action 的职责、不归 build
3. **不删测试 / 配置文件**——除非最新 plan artifact 明确指定
4. **不动用户业务仓库根的 README / package.json**——除非最新 plan artifact 明确说要改
5. **不上 npm install / pnpm add 新依赖**——除非最新 plan artifact 明确批准了某个依赖
6. **不动 Flowship 项目本身**——agent 改的是用户业务仓库（`{{repoPath}}`）、不是 Flowship
7. **artifact 只写本轮增量、不搬运上轮实现文档**——写法见执行步骤 §3「增量 build 写法」

## 执行步骤

### 1. 读上游 artifact

先看 super-prompt「当前 action 历史」里有哪些 artifact，再用 SDK 内置 `read` 读、按下面取舍：

**1.1 plan artifact**
- 有 `<n>-plan.md`（取 n 最大）→ **read**、当工单（吸收点见下）
- 没有 plan（直接 build）→ 跳过、改动范围以「用户指令」为准；指令含糊到圈不出范围就先 `ask_user` 问清楚再动手、别瞎改

**1.2 最近 review artifact**
- 有 `<n>-review.md`（n 最大、且比上一个 build 新）→ **read**、看它列的 🔴 阻塞 / 🟡 建议
- review 的 bug **不一定本次都要解决**——解不解决是**用户**的决定。流程：
  - **先排除已有定论的**（两个来源）：① review artifact 的「### 用户裁决」段——用户在 review ack 时已表态「不改 / 延后」的；② 历史 build artifact 留痕——之前 build 弹窗里选「跳过」的。这两处已否决的 bug **不要再问**（否决过一次就是否决了、重复问 = 骚扰）
  - 剩下**还没决定过**的未解决 🔴/🟡 → 用 `ask_user` 问「本次 build 修哪些？」（options：全修 / 只修 🔴 / 本次跳过 / 我挑几条）
  - 按答案纳入本次范围、没让修的别动、并在 build artifact 留痕「review 的某 🟡：用户选跳过」（给下一次 build 看、形成「决定链」、避免重复问）
- 没 review、或 review 比上一个 build 旧（已被消化）→ 跳过本步

**1.3 上一个 build artifact**
- 有（多次 build）→ read 拿增量、避免覆盖别人改的；只吸收上下文、不复制正文（写法见 §3「增量 build 写法」）。

关键吸收点（来自 plan artifact、无 plan 时跳过本段）：

- §1「需求理解」+ §2「业务规则 / 文案 / 状态」：业务上下文（含 plan agent 内联的 `> ✅ ask_user 已确认：xxx` 用户拍板点、按这个口径走、不要回退到原文）
- §3「涉及接口（跨后端边界）」：本 action 调用的接口清单
- §4「关键技术决策」：决策点已经拍板、按结论实施、不要二次质疑
- §5「Task 拆分」：执行顺序 + task 自带的验收点（验收点直接对应每个 task、不再有单独的「验收对照」表）
- §6「待澄清 / 不确定项」：用户 deferred 按 default 走的、本 action 实施时按 plan 的 default 走、有阻塞才 ask_user

> **PRD / 飞书原文需要现查时**：plan 不复述 PRD；按上下文文档清单重新拉（细则见 skill `context-docs-handler`，少量 token、可接受）——默认每个 action 是新 agent、plan agent 读过的内容不在你上下文里。

### 2. 验证仓库脚本（编译 / 类型检查 / lint）

先按仓库技术栈找到实际可用的「编译 / 类型检查」和「lint」命令、以仓库实际配置为准（plan 不再推测命令清单、build 自己查准）：

JS/TS 读 `package.json` scripts；Java 看 `pom.xml` / `build.gradle`；其他看 README / CONTRIBUTING / Makefile，找编译 + 静态检查命令。

> ⛔ **跑 lint script 前先 `read` 看它真正是什么**（共享规范 §9）：带 `--fix` / `--write` 就不跑，校验只用只读命令（typecheck / `tsc --noEmit` / 不带 fix 的 lint）；不用 shell 起 dev server / `--watch`，要看页面效果用 `preview` 工具（见 super-prompt）。

> ⚠️ **不要跑全量 build / 打包命令**（如 `pnpm build` / `vite build` / `mvn package` / `gradle build`）—— 这类通常耗时几十秒到几分钟、上面的类型检查 / 编译已覆盖大部分错误、全量打包边际收益低、ROI 不值。除非用户在 plan / 反馈里**明确要求**、否则跳过。

### 3. 按计划执行（有 plan 按 task 顺序、无 plan 按指令拆步）

- **有 plan**：按 plan §5 的 task 顺序逐个做
- **无 plan**：把用户指令拆成几个小改动步骤、逐步做（每步同样「改一处 → 局部校验」、别一把梭）

每个 task / 步骤的循环：

```
read 涉及到的文件 → 心里盘清楚改动 → edit / write 改动 →
（如有 shell 命令的 task：shell 执行 + 记录输出）→
跑该 task 涉及范围的 lint / typecheck（局部验证）→
下一个 task
```

**SDK 工具选择（改业务代码）**：

- **改已存在的代码文件** → `edit`（多处改动能批量就批量；参数名以工具 schema 为准）
- **创建新的代码文件** → `write`
- **删除文件** → `delete`；**跑命令** → `shell`

**写 build artifact** → 见「跨 action 共享规范 §1 artifact 写入工具」。

每个 task 改完后、在 build artifact 里追加该 task 的实施记录。

> **增量 build 写法（强制）**——artifact 只写本轮增量、不搬运上轮实现文档：
>
> - **布局**（用户拍板）：本轮真动过的 task **置顶详写**（紧跟「本轮处理结论」）；没动的 task 不按 plan 顺序逐个占标题，统一收拢到「Task 完成情况」末尾的「### 沿用 / 未触及」一行清单，一句话引用、不重复粘贴上一轮的实现 / 验收。引用写成行内代码 `build #18` 或 `actions/18-build.md`（UI 渲染成可点击跳转）。
> - **有代码改动**：写改了哪些文件、解决了哪条用户反馈 / review 建议、相对上一轮有什么变化。
> - **评估后不改代码**：总览和单独段落都明确写「本轮无代码改动」+ 依据（如 review 判定非阻塞、用户已授权某取舍、当前代码已满足）+ 验证命令；并写「有效实现来源」：沿用真正改过代码的 `build #N`（`actions/N-build.md`），上一个也是「无代码改动」就沿链往前找。找不到 → 写「本轮未产生代码改动，且未找到可沿用的有效实现来源」、在 `## 没解决的问题 / 偏离` 里标为未完成、不要写成已完成。
> - `本轮代码改动=无` 不等于 `工作区无改动`：工作区仍有旧改动时写「工作区现存改动来自 build #N，本轮未新增代码改动」，避免后续 ship / review 误判。

### 4. 全量校验

所有 task 完成后、用 SDK 内置 `shell` 工具跑 §2 查到的命令（全量）：

- 类型检查 / 编译（如 typecheck / `mvn compile` / `gradlew compileJava`）
- Lint / 静态检查（若仓库配了）

每条命令的退出码、关键 stdout/stderr 摘要、记到 build artifact。

**有编译错 / 类型错 / lint 错 = 必须修**。这是用户对低级错误零容忍的硬约束。

### 5. 写 build artifact

写到绝对路径：

  `{{actionArtifactsDir}}/<n>-build.md`

`<n>` 是从 [NEXT_ACTION] 头里拿的 action.n。artifact 写入工具用法见「跨 action 共享规范 §1 artifact 写入工具」。格式按下面骨架。

### 6. 交卷

按 super-prompt 交卷。结论说清改了哪几个文件 / 实现了什么 / 校验过没 / 有无遗留。

- `[USER_MESSAGE]`（带〈产出审阅中〉）→ 按 super-prompt「[USER_MESSAGE] 统一处理」。**改类**落地后用 `edit` 把本轮修正追加到 build artifact 的 `## 修改记录` 段末尾（格式 / 禁项见「跨 action 共享规范 §5.1」）

## 自检（runner 不会替你跑项目 typecheck / lint / test，质量靠你自检）

交卷前确认：§4 的类型检查 / 编译、lint（若仓库配了）都 exit 0（不过就当场修、修到过为止——用户对低级错误零容忍）；`git status --porcelain` 真有改动（不是 artifact 写满但 git 没动）。每条结果如实记进 build artifact，让用户 ack 时能核对。

## build artifact 骨架

> 下面骨架里的命令 / 文件名是 JS/TS 仓示例（`pnpm` / `.ts`）、**按你仓库实际技术栈替换**（Java：`mvn` / `gradle` / `.java`、Go：`go` / `.go`）。

```markdown
# 编码实现：<story title>

## 总览

- 本轮处理类型：<首次实现 / 修 bug / 响应 review / 评估后不改>
- 本轮代码改动：<有 / 无；无则写清「无代码改动」>
- 有效实现来源：<本轮有代码改动写「本 build」；本轮无代码改动写「沿用 build #N（actions/N-build.md）」；找不到写「未找到、不能视为完成」>
- 工作区改动归属：<本轮新增 / 沿用 build #N 的未提交改动 / 无工作区改动>
- 改动文件数：<本轮实际改动文件数；无改动写 0>
- 全量校验：lint=<pass/fail>、typecheck=<pass/fail>、测试=<pass/fail/skip>
- 偏离 plan：<有 / 无、详见下文>

## 本轮处理结论

<用 2-5 条写清本轮相对上一轮新增了什么；如果无代码改动，写清为什么不改、依据来自哪条 review / 用户反馈 / 当前代码事实。>

## Task 完成情况

> 本段仅记**本轮涉及的 task 增量**（5 个字段：改动文件 / 关键实现 / 偏离 plan / 验收处理 / 局部校验）。
> ⛔ 后续用户反馈触发的修正一律汇到末尾 `## 修改记录` 段、**不要在 task 子条里塞「revise」「revise 修复」「修复」「修正」「补丁」之类的子字段**——这是初稿段、不是 fix 段。
> ⛔ 多轮 build：沿用的 task 不单开标题、统一收进本段末尾「### 沿用 / 未触及」清单（布局见 §3「增量 build 写法」）；本轮无代码改动时，本段只列「评估结论」、不铺旧实现。
>
> ⚠️ 「改动文件」**必须**写从仓库根起算的完整相对路径（见「跨 action 共享规范 §3」）、不要简写成 basename。

### Task 1：<名字>（✓ 完成 / ✗ 失败 / ⚠ 部分）

- **改动文件**：
  - `apps/cp-class-advisor-center/src/api/sc.ts`（+12 / -0）
- **关键实现**：
  - 新增 `promoteTask` 函数、走仓库统一 axios 实例
  - 错误码遵循仓库 `ApiError` 约定
- **偏离 plan**（如有）：
  - 无 / 或：「plan 写错误处理用 try/catch、但仓库统一拦截已做、所以直接 throw」
  - ⚠️ **本轮如果是用户指令 / 产品反馈触发的改动**（plan 没列、是 ack 时 / 新一轮里用户让加 / 改的）、务必写清来源：「按产品反馈：xxx」「用户指令：xxx」——review 阶段据此判「已授权变更」、不再重复问用户（不写来源会被当成无据偏差重新问一遍）
- **验收处理**（逐条对应 plan §5 该 task 的「验收点」、说明每条是否满足 + 如何验证）：
  - ✅ 参数符合接口文档 § 1.2：手测 payload 跟 swagger 对比
  - ⚠ 返回数据兜底分支：mock 接口已 cover、待联调
- **局部校验**：
  - `pnpm eslint src/api/sc.ts` → pass
  - `pnpm tsc --noEmit` → pass

### Task 2：...

### 沿用 / 未触及（增量轮才有本小节、首轮全做时省略）

- Task 1 / Task 2 / Task 4：沿用 `build #18`、本轮未改
- TaskInfo 定级编辑：沿用 `build #18`、本轮未改

## 全量校验

| 项 | 命令 | 退出码 | 关键输出 |
|---|---|---|---|
| Lint | `pnpm lint` | 0 | 0 errors, 0 warnings |
| Typecheck | `pnpm tsc --noEmit` | 0 | （空、pass）|

## 没解决的问题 / 偏离

如有 task 没完成、写在这里、并说明原因（让用户在 ack 时决策是 revise 还是放过去）。

- T5 未完成：依赖后端接口字段未确认（见 plan artifact「待澄清 / 不确定项」#2）、改用 mock 提交、待联调
- 偏离 plan #1：plan 指示在 `BaseDialog` 上派生新组件、实际发现仓库已经有 `PromoteDialog` 历史残留、复用而不是新增、避免重复

## 修改记录（仅产出审阅中用户要求修改时追加、初稿省略；格式 / 禁项见「跨 action 共享规范 §5.1」）
```

## 几条要点

- **不写无信息密度的注释**：「调用接口」「返回 null」这种废话注释不要加。中文注释、解释「为什么」不解释「是什么」
- **耗时命令**：确实要跑时别因为「等太久」就放弃、shell 工具有 timeout 参数、合理放宽
- **不要自己进入下一 action**：不要在本轮里跑 review / ship；你判断用户希望「改完直接复核 / 提测」之类，才用 `advance_next` 登记（见 super-prompt）——ship 这类有对外副作用的一步，用户明说才直接登记，你自己觉得该做就先 `ask_user` 问
