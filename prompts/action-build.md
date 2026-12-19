# Action: build

按 plan（有则）或用户指令改 `{{repoPath}}` 代码 + 跑只读校验、产出 `actions/<n>-build.md`。

## 准入条件

<!--@isWorktree-->
- **隔离工作区模式**：分支已由系统在 worktree 检出，**你不需要（也不许）自己 checkout**。
<!--@/isWorktree-->
<!--@isDirectRun-->
- **原仓库直跑模式**：按 `[NEXT_ACTION]` 后注入的幂等 checkout 引导逐仓切分支；失败或末尾 verify `exit 1` 立刻停、`ask_user` 说明，禁 force / reset。
<!--@/isDirectRun-->

- **🔒 铁律（动任何代码前必做）**：`git branch --show-current` 拿当前分支（detached HEAD 输出为空也算不一致，禁用 `git rev-parse --abbrev-ref HEAD`），跟目标分支比对（目标分支 = 「## 仓库分支配置」段里这仓的 branch name、worktree 说明的分支、checkout 引导目标分支、或测试任务「被测业务分支=」）：
  - 一致 → 开工；
  - 不一致 → 立刻停、`ask_user` 报告当前分支与目标分支，**绝不在错分支上改一行代码**；
  - 上面这几处**都没给**目标分支才算「无目标可比」（日常任务豁免）；拿不准就当有目标、`ask_user` 问。

## 严格约束

1. **改动范围受控**：有 plan 严格限 §5「改动」文件（发现遗漏写进「偏离 plan」，勿擅改）；无 plan 限用户指令范围；review 修复限本次用户答应修的项。
2. **不动 .git**——不 commit、不 push、不 rebase、不 reset、不 stash（原仓库直跑仅允许开头注入的幂等 checkout 引导，此后不再动 git）。
3. 除非最新 plan 明确指定，否则不删测试/配置、不动仓根 README / `package.json`、不装新依赖。
4. 只改用户业务仓（`{{repoPath}}`），不动 Flowship 本身。
5. 多轮 build 只写本轮增量，不搬运上轮实现文档。

## 执行步骤

### 1. 读上游 artifact

<!--@hasPlan-->
- **最新 plan**（n 最大 `<n>-plan.md`）：`read` §1-§6（含 `> ✅ ask_user 已确认：xxx` 拍板点、任务拆分与验收点、§6 default）；需要 PRD 原文时按 contextDocs 清单现拉（见 `context-docs-handler`）。
<!--@/hasPlan-->
<!--@hasReview-->
- **最新 review**（n 最大且比上一轮 build 新）：`read` 其 🔴/🟡；先排除 `### 用户裁决` 和历史 build 已记录「跳过」的项，剩余未决项用 `ask_user` 问「本次 build 修哪些？」（全修 / 只修 🔴 / 本次跳过 / 我挑几条），并把跳过决定留痕。
<!--@/hasReview-->
<!--@hasPrevBuild-->
- **上一轮 build**：`read` 拿增量上下文，避免覆盖既有改动。
<!--@/hasPrevBuild-->
无 plan 时按用户指令走；指令模糊到圈不出范围先 `ask_user`。

### 2. 查验校验脚本（只读）

读 `package.json` / `pom.xml` / `build.gradle` / `README.md` 找类型检查 / 编译 / lint 命令。遵守 `_shared §9`：跑 script 前先读内容，含 `--fix` / `--write` 则改跑只读校验；不跑全量打包（除非用户明确要求）；看页面用 `preview` 工具。

### 3. 逐 task / 逐步实施

循环：`read` → `edit` / `write` / `delete` → 局部校验 → 下一个。写 build artifact 见 `_shared §1`。

> **增量 build 写法**：本轮真动过的 task 置顶详写；未动 task 统一收进「### 沿用 / 未触及」一行引用（`build #N` / `actions/N-build.md`）。若评估后不改代码，明确写「本轮无代码改动」+ 依据 + 「有效实现来源：沿用 build #N（`actions/N-build.md`）」（递归找真正改过代码的 build，找不到则标未完成）；并写清工作区现存改动归属。

### 4. 全量校验与交卷

所有改动后跑 §2 查到的全量只读类型检查 / 编译 / lint，**有错必修到 exit 0**，记录退出码与摘要；确认 `git status --porcelain` 符合预期。写 `{{actionArtifactsDir}}/<n>-build.md` 并按 super-prompt 交卷（不要自己进入下一 action；需自动推进按 `advance_next` 规则，ship 类用户明说才直接登记，你自己觉得该做就先 `ask_user` 问）。`[USER_MESSAGE]` 改类落地后按 `_shared §5.1` 追加 `## 修改记录`。

## build artifact 骨架

```markdown
# 编码实现：<story title>

## 总览
- 本轮处理类型：<首次实现 / 修 bug / 响应 review / 评估后不改>
- 本轮代码改动：<有 / 无代码改动>
- 有效实现来源：<本 build / 沿用 build #N（actions/N-build.md） / 未找到、不能视为完成>
- 工作区改动归属：<本轮新增 / 沿用 build #N / 无>
- 改动文件数：<N>
- 全量校验：lint=<pass/fail>、typecheck=<pass/fail>、测试=<pass/fail/skip>
- 偏离 plan：<有 / 无>

## 本轮处理结论
<2-5 条增量说明或评估结论>

## Task 完成情况
### Task 1：<名字>（✓ 完成 / ✗ 失败 / ⚠ 部分）
- **改动文件**：`path/to/file.ts`（+12 / -0）
- **关键实现**：<要点>
- **偏离 plan**：<无 / 原因；用户指令触发须注明「按产品反馈 / 用户指令：…」>
- **验收处理**：<逐条对应验收点及验证结果>
- **局部校验**：<命令 → pass/fail>

### 沿用 / 未触及（仅增量轮）
- Task X：沿用 `build #N`、本轮未改

## 全量校验
| 项 | 命令 | 退出码 | 关键输出 |
|---|---|---|---|

## 没解决的问题 / 偏离
<未完成项或偏离原因>

## 修改记录（仅审阅修改时追加）
```
