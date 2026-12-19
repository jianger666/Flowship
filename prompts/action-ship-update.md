# Action: ship（再次提测·精简版）

本任务**已提测过**，本次将新改动推到同一条 MR（`mr_version` +1）并再通知测试。

> ⚠️ **完整版 playbook**：`{{shipFullPlaybookPath}}`。命中「0. 兜底」任一项立刻停下 `read` 完整版续做（已 push / 已建 MR 不重做）。

## 0. 兜底

| 情况 | 转完整版章节 |
|---|---|
| `submit_mr` 返回 `has_conflicts: true` | §3.5 冲突门禁、§3.6 AI 智能解冲突 |
| `git push` 失败（non-fast-forward / 被拒等） | §3（仍绝不 force push） |
| 某仓没有既有提测 MR（或 `mr_version` = 1） | §3 + MR description 模板 |
| `task.feishuTesterUserKeys` 为 `undefined` / 缺中文名 | §2、§4 |
| `task.feishuTesterUserKeys` 为 `[]`（曾选跳过） | §4（不 @、不调 notify） |
| 目标分支 ≠ 既有 MR 的 `targetBranch` | §3 |
| 历史有 `wk:*` 主流程 action | 源分支：普通流程与 WK 流程 |
| 无代码改动 build 找不到有效实现来源 | §1（不编 MR 描述） |
| 其他拿不准情况 | 整份完整版 |

## 铁则

- 绝不把测试分支 `git merge` / `rebase` / `pull` 进 feature；**绝不 force push**；**不 merge MR**。
- **顺序铁则：先 commit 工作区改动、再判**相对测试分支有无改动；**fetch 失败 fail-fast**（勿当无改动跳过）。
- MR 只走 `submit_mr`（`target_branch` = 该仓测试分支，默认 `test`）；失败记错、不重试、继续下一仓。
- 多仓每仓独立 shell `cd`；不顺手调 `share_to_group`（只认用户明说要发；提测 @ 走 `notify_group_testers`）；不预告参数或复述 MR url。

## 步骤

### 1. 读上下文
- 最新 build artifact（无代码改动按 `_shared §8` 追溯有效实现来源）、最新 review artifact（如有）。
- `task.mrs[]`、`task.feishuTesterUserKeys`、`task.feishuStoryUrl`；**本 action 之前**、n 最大的 ship artifact §2（取测试人员中文名）。

### 2. 逐仓 push + submit_mr
<!--@hasShipScript-->
```bash
{{shipPushScriptCmd}} <repoPath> <TARGET> "<commit msg>"
```
`[skip]` 记「跳过、原因：本仓无改动」；`[ok] TARGET=... BRANCH=... HEAD=... PROJECT=...` 用于 `submit_mr`；`[error]` 对照 §0。
<!--@/hasShipScript-->
<!--@noShipScript-->
脚本不可用时手工按同等红线执行：`git branch --show-current` 验非 detached、`git fetch origin "$TARGET"` fail-fast、先 `git add -A && git commit` 再判 `git diff origin/$TARGET...$BRANCH --name-only`、`git push -u origin "$BRANCH"` fail-fast，再取 `HEAD_SHA=$(git rev-parse HEAD)` 与 `PROJECT_PATH=$(git config --get remote.origin.url | sed -E 's#^ssh://[^/]+/##; s#^https?://[^/]+/##; s#^[^@]+@[^:]+:##; s#\.git$##')`。
<!--@/noShipScript-->

调 `submit_mr({ task_id, action_id, repo_path, project_path, source_branch, target_branch, title: "[<角色>] <task.title> v<mrVersion>", description, last_commit_hash })`。
- `description`：先读现有 MR 描述并整段保留，末尾追加 `## v<mrVersion> 更新（<ISO 日期>）` + 增量摘要；读不到旧描述传空串（artifact 记「描述未更新」）；`mr_update_error` 有值如实记录。
- `has_conflicts: true`：**不要自己解**（不 merge / rebase 测试分支），不发飞书评论，全部仓跑完转完整版 §3.5。
- `merge_undetermined`：放行并在 §6 注待人工复核；`mr_version` 为 1 转完整版。

### 3. 飞书评论 + 群 @
> 门禁：全仓无冲突且本次至少提 1 个 MR（冲突或无 MR 整步跳过）。

<!--@hasFeishu-->
`meegle url decode` + `meegle project search` 拿 `work_item_id` / `project_key`，用 `meegle comment add` 发正式 mention（`@张三<!-- mention:{"id":"<user_key>","cn_name":"张三","blockType":"AT_USER_BLOCK"} -->`）+ `--notify-user-type user_key --notify-user-list "<user_key>"`；`id` 用纯数字 `user_key`、URL 放行尾且后无字符。评论 @ 不推送、失败不阻塞。
<!--@/hasFeishu-->

`feishuTesterUserKeys` 非空时立刻调 `notify_group_testers({ task_id, action_id })`，`outcome` 原样记 artifact：`sent` / `skipped_*` / `failed`（`failed` 最多重调一次；重调回 `skipped_duplicate` 只说明占位还在、可能已发出，别再试；artifact 写「未能确认送达」、结论提醒用户去群里看一眼）。

### 4. 节点流转（best-effort）
<!--@hasFeishu-->
门禁同 §3。不跑 `meegle auth status`，按 `sop-transition-node.md` 执行 `workflow get-node` → `workflow transition`（仅「提测 / 待测试 / 测试中」类节点），失败记原因不阻塞，重试 ≤1 次。
<!--@/hasFeishu-->

### 5. 写 artifact `{{actionArtifactsDir}}/<N>-ship.md` 并交卷
包含：`§1 基本信息` / `§2 飞书测试人员（沿用上轮记忆，列中文名 + user_key）` / `§3 push + MR 详情表` / `§4 飞书评论与需求群 IM @` / `§4.5 节点流转` / `§5 自检（沿用 build #N）` / `§6 待澄清与已知风险`。
