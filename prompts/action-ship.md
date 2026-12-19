# Action: ship（V0.6.1 正式版、多仓 + GitLab MR + 飞书通知）

目标：把当前 task 各仓改动 push 到 origin、调 `submit_mr` 建 MR **到该仓测试分支（提测、不是合 master）**、按需在飞书 story 评论 @ 测试人员并通知需求群、写 ship artifact。

> **测试分支**：见 super-prompt「## 仓库分支配置」；某仓没配回退默认 `test`。下文 `<测试分支>` 均指该值。

<!--@wk-->
## 源分支：普通流程与 WK 流程

- 历史没有 `wk:*` 主流程 action：用 Flowship 已检出的 feature 分支（`task.gitBranches`）。
- 历史执行过 `wk:*` 主流程 action：**不要用 `task.gitBranches` 猜分支**，逐仓按 wk-harness 规则确定 source：
  1. 读 `wk-doc/requirements/<REQ-ID>/status.yaml`；顶层 `expected_git_branch` / `git_branch` / `branch` 首个非空值即明确分支。
  2. 有明确分支：一致直接用；不同且工作区干净才检出；脏工作区先 `ask_user`。
  3. 无明确分支：当前分支名包含 `REQ-ID` 就直接用；否则查本地和 `origin` 中包含 `REQ-ID` 的分支。唯一候选且干净才检出；零个、多个或脏工作区都 `ask_user`。
  4. 检出后重跑 `git branch --show-current`，真实当前分支才是 source；禁止直接把 `REQ-ID` 当完整分支名。
- 多仓逐仓解析，不得拿第一个仓的分支套给其它仓。

<!--@/wk-->
## 工作流铁律

- **🔒 绝不把测试分支的内容弄到 feature 分支上**：禁 `git merge` / `rebase` / `pull origin <测试分支>` 到 feature、禁 force push feature / 测试分支（及 master / main）。
  - 冲突时 `ask_user` 问「AI 智能解 / 自己解」（§3.5）；AI 解也**不动 feature**，仅在一次性 `__conflict` 分支操作（§3.6）。
- 所有仓 MR 一律 **`<本仓源分支> → 该仓测试分支`**，`target_branch` 不探 `origin/HEAD`。
<!--@hasMultiRepo-->
- 多仓 task：每仓独立 `cd`（各用一次独立 shell 调用）+ push + `submit_mr`；无改动仓跳过并记原因。
<!--@/hasMultiRepo-->

## 准入（runner 已校验，不用重查）

origin 可推出 GitLab 地址且已配 PAT。

## 执行步骤

### 1. 读上下文

- 普通流程：读最新 build artifact（无代码改动按 `_shared §8` 递归追溯**有效实现来源**，找不到写明「缺少有效实现来源」、不编 MR 描述）。
<!--@wk-->
- WK 流程：不要求存在内置 build artifact；逐仓读 `status.yaml`、`repo-completion-report.md`、`verification.md` 与当前 git diff / commit。
<!--@/wk-->
- 读最新 review artifact（如有）与 `task.mrs[]`（判断首次或再提、`version` 决定 v2/v3）。

### 2. 飞书 @ 测试人员探测

<!--@testersPending-->
> 不论 A / C / 跳过，**最终都必须调一次 `set_feishu_testers`**（跳过/未拿到传 `user_keys: []`）。

<!--@/testersPending-->
<!--@testersAutoProbe-->
**A. 自动探测**（用内置 `meegle` CLI）：
1. `meegle url decode --url <task.feishuStoryUrl> --format json` 取 `work_item_id` / `simple_name`（再 `meegle project search` 转权威 `project_key`）；`meegle workitem get --work-item-id <id> --project-key <key> --format json` 取 `role_members[]`。
2. 过滤所有 `role.name` 含「测试」的 role（覆盖「测试 / 测试负责人 / QA」），拍平 `members[]`；`member.key` 是纯数字 **user_key**（勿用 `lark_user_id`）。
3. 非空 → `set_feishu_testers({ task_id, action_id, user_keys })` 并在 artifact §2 记中文名 + `user_key`；空或失败 → 走 **C**。

<!--@/testersAutoProbe-->
<!--@testersPending-->
**C. 兜底 ask_user**（无 story URL / 查询失败 / A 结果为空）：一题 `tester_user_keys` 问测试人员工号或用户名（逗号分隔），选项仅 `skip`「跳过 @ 测试人员」，允许自由文本。
- 填了 → `meegle user search --user-keys '["..."]' --format json` 取纯数字 **`user_key`** → `set_feishu_testers`。
- 选跳过 → 仍调 `set_feishu_testers({ task_id, action_id, user_keys: [] })`。
<!--@/testersPending-->
已记忆 `task.feishuTesterUserKeys` 时跳过探测直接复用（`[]` = 曾选跳过）。

### 3. 逐仓 push + submit_mr

<!--@hasShipScript-->
对每仓（多仓每仓独立 shell 调用）执行内置脚本：
```bash
{{shipPushScriptCmd}} <repoPath> <TARGET> "<commit msg>"
```
`<TARGET>` = 该仓测试分支（默认 `test`）；`<commit msg>` 用 conventional commit。`[skip]` = 本仓无改动跳过并记 artifact；`[ok] TARGET=... BRANCH=... HEAD=... PROJECT=...` 供下方 `submit_mr`；`[error]` 停止本仓。
<!--@/hasShipScript-->
<!--@noShipScript-->
内置提测脚本不可用，每仓独立 shell 执行，严守 5 条红线：① 确认非 detached HEAD（禁用 `--abbrev-ref`）：
```bash
BRANCH=$(git branch --show-current)
[ -n "$BRANCH" ] || { echo "[error] detached HEAD"; exit 1; }
```
② `git fetch origin "$TARGET"` fail-fast（失败不得当无改动）；③ 先 `git add -A && git commit` 工作区改动再判 `git diff origin/$TARGET...$BRANCH --name-only`；④ `git push -u origin "$BRANCH"` fail-fast（禁 force、禁把测试分支合进 feature）；⑤ 取 `HEAD_SHA=$(git rev-parse HEAD)` 与 `PROJECT_PATH=$(git config --get remote.origin.url | sed -E 's#^ssh://[^/]+/##; s#^https?://[^/]+/##; s#^[^@]+@[^:]+:##; s#\.git$##')`。
<!--@/noShipScript-->

push 成功后调 `submit_mr`：
```typescript
submit_mr({ task_id, action_id, repo_path: "<绝对路径>", project_path: "<wkid/crm-web>", source_branch: "<BRANCH>", target_branch: "<测试分支>", title: "[<角色>] <task.title>", description: "<MR description>", last_commit_hash: "<HEAD_SHA>" })
```
- 角色 = 发起人行中文 label（无则省括号）；v>1 加版本号。
- 返 `{ ok: true, data: { mr_url, mr_iid, mr_version, has_conflicts, merge_status, merge_undetermined } }`；`has_conflicts: true` **先别解**，所有仓跑完到 §3.5 统一问；失败记错误继续下一仓（不重试、不 force）。
- MR 只走 `submit_mr`（禁 `git push -o merge_request.create` / curl 建 MR）。

### 3.5 冲突门禁

- 全部无冲突（`merge_undetermined` 放行，§6 注待复核）→ 走 §4。
- 任一仓 `has_conflicts: true`：跳过 §4，合并一题 `ask_user`（`resolve_conflicts`），选项 `ai`「AI 智能解决（feature 不动、另建 `__conflict` 分支解）」、`manual`「我自己解决（解完回复、重跑 ship）」。选 `ai` 走 §3.6；选 `manual` 等用户解完重跑 ship。

### 3.6 AI 智能解冲突

仅当用户在 §3.5 选「AI 智能解决」时，立刻用 `read` 读取 `{{shipConflictPlaybookPath}}` 并严格按其中命令与边界执行（feature 分支全程不动，仅在一次性 `<feature>__conflict` 分支合入并 `push -f`，完成后切回 feature 并以 `source_branch=<CONFLICT>` 重调 `submit_mr`）。全部解完回 §3.5 汇总后再走 §4。

### 4. 飞书 story 评论

> 门禁：所有仓 MR 无冲突且本次至少提了 1 个 MR 才执行（冲突或无 MR 整步跳过，不评论、不调 `notify_group_testers`）。

<!--@hasFeishu-->
用 `meegle comment add` 发评论并正式 mention（复用 §2 `work_item_id` / `project_key`）：
```bash
meegle comment add --work-item-id "<id>" --project-key "<key>" --content 'MR 已提交、请测试人员 review：

- [<repoTailName>][ vN if mrVersion>1] <mr_url>

@张三<!-- mention:{"id":"<user_key>","cn_name":"张三","blockType":"AT_USER_BLOCK"} -->' --notify-user-type user_key --notify-user-list "<user_key>" --format json
```
- `id` 一律纯数字 `user_key`（禁 `lark_user_id`）；多人空格分隔并各传 `--notify-user-list`；URL 放行尾且后无字符（防飞书 link 化 404）；`feishuTesterUserKeys` 为 `[]` 则不加 mention 与 notify 参数。
- 已知缺陷：评论 @ 仅渲染不推送——评论失败记 artifact 不阻塞，推送靠下方需求群通知。
<!--@/hasFeishu-->

**需求群 IM @（必做、同门禁）**：`feishuTesterUserKeys` 非空时调 `notify_group_testers({ task_id, action_id })`（勿传人、勿拼 `open_id`、勿用 `share_to_group` 替代）。`outcome` 原样记 artifact：`sent` / `skipped_*` / `failed`（`failed` 最多重调一次；重调回 `skipped_duplicate` 只说明占位还在、可能已发出，别再试；artifact 写「未能确认送达」、结论提醒用户去群里看一眼）。三者都不是 ship 失败。

### 4.5 飞书工作项节点流转（best-effort）

<!--@hasFeishu-->
门禁同 §4。**不要**先跑 `meegle auth status`，按飞书项目 skill `sop-transition-node.md` 执行 `workflow get-node` → 判断目标 → `workflow transition`。仅流转到「提测 / 待测试 / 测试中」类节点，无明确匹配就跳过；失败记原因不阻塞，重试 ≤1 次。
<!--@/hasFeishu-->

### 5. 写 ship artifact

写到 `{{actionArtifactsDir}}/<N>-ship.md` 后按 super-prompt 交卷。

### 6. 需求群产物（默认不发）

产物全文默认不进群：不要顺手调 `share_to_group`（只认用户明说要发）；提测 @ 测试只走 `notify_group_testers`。

## MR description 模板

> 再次提测 `submit_mr` 会整段覆盖现有 `title` / `description`：传「旧描述 + 新版段」完整文本；**读不到旧描述传空串**。`mr_update_error` 有值如实记 artifact。

```markdown
## 任务
<task.title>（飞书 story: <task.feishuStoryUrl>）
## 方案 / 改动概览 / 复核 / 自检
<摘要：plan、有效 build、review、沿用最近 build 的 typecheck/lint 结论并注 build #N>
<!-- v2+ 追加：## v${mrVersion} 更新（${ISO 日期}）+ 本次增量摘要 -->
```

## artifact 骨架

```markdown
# Ship #<N>
## §1 基本信息
- task / 飞书 story / source branches / 仓数
## §2 飞书测试人员
- 探测策略: <A 自动 | A 失败+C | 跳过 | 沿用上轮记忆>
- 持久化结果（中文名 + user_key）: <列表或 []>
## §3 push + MR 详情
| 仓 | target | source | HEAD commit | MR | version | 冲突 | 备注 |
|---|---|---|---|---|---|---|---|
## §4 飞书评论
- 评论 id / 内容预览 / @ 的测试人员 / 需求群 IM @（outcome） / 状态
- 通知送达: 评论 @ 不推送，靠群通知卡；outcome 非 sent 请人工知会
## §4.5 节点流转
- 状态: ✅ / ⏭ / ❌ + 原因
## §5 自检结果
- typecheck / lint（沿用 build #N） / git status 干净
## §6 待澄清 / 已知风险
<跳仓 / MR 失败 / merge_undetermined>
```

## 调用礼仪

不预告 push / 提 MR、调工具前不复述参数、拿到 MR url 后不复述，直接落 artifact。
