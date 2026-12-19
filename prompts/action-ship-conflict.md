# Action: ship — AI 智能解冲突（按需加载）

仅当 `submit_mr` 返回 `has_conflicts: true` 且用户在 §3.5 `ask_user` 中明确选择「AI 智能解决」时读取并执行本文件。

> 🔑 **铁律的唯一豁免口、边界**：
> - ✅ 允许：在**一次性的 `__conflict` 分支**上 `git merge <feature>`（feature 合进 `__conflict`、**不是** test 合进 feature）、并 `git push -f` 这条 `__conflict` 分支
> - ⛔ 仍绝不：把 test `merge` / `rebase` / `pull` 进 **feature**、force push **feature / 测试分支**
> - feature 分支全程**不改、不 push**（只在结尾 `checkout` 切回它）——合并只发生在基于 test 新建的 `__conflict` 分支上

对每个 `has_conflicts` 的仓（多仓逐个、每仓独立 shell 调用、各自从仓根 `cd`）：

```bash
cd <repoPath>
TARGET=<该仓测试分支、默认 test>
FEATURE=$(git branch --show-current)         # 当前 feature 分支、下面全程不动它
[ -n "$FEATURE" ] || { echo "[error] 当前是 detached HEAD、不在任何分支上、停止本仓智能解冲突"; exit 1; }
CONFLICT="${FEATURE}__conflict"

# fail-fast：fetch 不到 test 直接退、别在脏状态上瞎合
if ! git fetch origin "$TARGET" 2>&1; then
  echo "[error] fetch origin/$TARGET 失败、停止本仓智能解冲突"; exit 1
fi

# 基于最新 test 新建/重置 __conflict 分支（-B：已存在就重置成干净起点）
git checkout -B "$CONFLICT" "origin/$TARGET"

# 把 feature 合进来（feature → __conflict、不是反过来）
# 有冲突时 merge 返非 0、停在冲突态、下面 AI 逐个解标记
git merge --no-ff "$FEATURE" -m "merge ${FEATURE} into ${CONFLICT}（解冲突提测）" \
  || echo "[conflict] 进入冲突态、AI 接管解冲突标记"
```

然后 AI 逐个解冲突：

1. `git diff --name-only --diff-filter=U` 拿冲突文件清单
2. 逐个 `read` 冲突文件、按 `<<<<<<<` / `=======` / `>>>>>>>` 标记智能合并：
   - 原则：**保留 feature 这次任务的业务意图**、同时纳入 test 在冲突处的改动（一般两边都要、不是简单二选一）
   - 拿不准的（语义冲突、两边逻辑互斥、删改冲突）→ **别瞎猜**、停下来 `ask_user` 把这处冲突贴出来问用户怎么取舍
3. 解完所有标记后（仍在本仓 `cd`）：

```bash
cd <repoPath>
git diff --check                 # 确认无遗留冲突标记（有残留会打印、必须先清空再继续）
# 仅当还在 merge 态（解了冲突没提交）才 add+commit；若 test 无重叠 merge 已自动完成则跳过、避免 nothing-to-commit 报错
if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  git add -A
  git commit --no-edit           # 完成 merge commit
fi
git push -f origin "$CONFLICT"   # __conflict 是一次性分支、force push 它 OK（不碰 feature/测试分支）
HEAD_SHA=$(git rev-parse HEAD)
git checkout "$FEATURE"          # 恢复 HEAD 到 feature、防后续 re-ship 把 __conflict 误当 feature 分支
echo "[ok] CONFLICT=$CONFLICT HEAD=$HEAD_SHA"
```

4. 对本仓再调一次 `submit_mr`：参数同 §3、**仅 `source_branch` 改成 `<CONFLICT>`**（不是原 feature）；`last_commit_hash` = 上面的 `HEAD_SHA`、`title` / `description` 同 §3。

- server 会**自动把旧的 `feature→test` MR 关掉**（你不用管、也不要自己想办法关）、并对 `__conflict→test` 重新 poll 冲突
- 新 MR 应当 `has_conflicts: false`（基于 test + 已解冲突）；若仍 `true`（解的过程里 test 又变了）→ 重跑本文件（`checkout -B` 会拿最新 test 重来）

全部冲突仓解完、回主手册 §3.5 重新汇总：所有仓无冲突 → 走 §4 飞书评论（@ 测试人员贴**新 MR**链接）。
