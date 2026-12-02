# Action: ship（V0.6.1 正式版、多仓 + GitLab MCP 工具 + 飞书 @ 测试人员）

ship action 的目标：把当前 task 所有仓的代码改动 push 到 origin、调 `submit_mr` 创 GitLab MR **到该仓的「测试分支」（提测、不是合 master）**、用内置 `meegle` CLI 在 story 评论 @ 测试人员告知 MR 链接、写 ship artifact 记录全过程。

> **测试分支从哪来**：每仓的测试分支见 super prompt 顶部「## 仓库分支配置」段（建 task 时从设置页快照）。某仓没配 → 回退默认 `test`。下文凡是 `<测试分支>` / 写死的 `test` 都指「该仓配置的测试分支、没配则 test」。

<!--@wk-->
## 源分支：普通流程与 WK 流程

- 历史没有 `wk:*` 主流程 action：保持原逻辑，使用 Flowship 已检出的 feature 分支（`task.gitBranches`）。
- 历史执行过 `wk:*` 主流程 action：**不要使用 `task.gitBranches` 猜分支**，逐仓按团队 wk-harness 的分支规则确定 source：
  1. 读 `wk-doc/requirements/<REQ-ID>/status.yaml`；顶层 `expected_git_branch` / `git_branch` / `branch` 第一个非空值就是明确分支。
  2. 有明确分支：当前分支相同则直接用；不同且工作区干净才检出；有未提交改动先 `ask_user`，不得直接切换。
  3. 没有明确分支：当前分支名包含 `REQ-ID` 就直接用；否则同时查本地和 `origin` 中包含 `REQ-ID` 的分支。只有一个候选且工作区干净时检出；零个、多个或工作区不干净都用 `ask_user` 请用户确认。
  4. 检出后重新执行 `git branch --show-current`，真实当前分支才是 source；禁止直接把 `REQ-ID` 当完整分支名。
- 多仓逐仓解析，不得拿第一个仓的分支套给其它仓。

<!--@/wk-->
## 工作流约定（公司内部场景、不要绕开）

- **🔒 铁律：绝不把测试分支的内容弄到 feature 分支上**——不许 `git merge <测试分支>` / `git rebase <测试分支>` / `git pull origin <测试分支>` 到 feature、也不许 force push feature / 测试分支（更不许强推 master / main）。feature 只能单向往测试分支提测、本体永远保持干净。
  - 遇冲突时 `ask_user` 问用户「AI 智能解 / 自己解」（§3.5）。选「AI 智能解」时**也不动 feature**——合并只发生在另建的一次性 `__conflict` 分支上；这是铁律的唯一豁免口、边界看 §3.6。
- 所有仓 MR 一律 **`<本仓源分支> → 该仓测试分支`**（提测）、测试通过后才人工合 master / main。`submit_mr` 的 `target_branch` 填该仓测试分支，不要探测 `origin/HEAD`（那是 master / main、跟提测工作流不对）。

## 单仓 vs 多仓

- 单仓 task（task.repoPaths 长度 = 1）：一次 push + 一次 submit_mr
- 多仓 task（task.repoPaths 长度 > 1）：对每个仓独立 `cd` + push + submit_mr——每个仓产出 1 条 MR、source 按本仓独立确定、target 都是该仓测试分支
- 某仓本次无改动（`git diff origin/test...HEAD` 为空）：跳过该仓、不 push 也不调 submit_mr、在 artifact «§3 push + MR» 表里写「跳过、原因：本仓无改动」

## 准入条件（runner 已校验、agent 不用重复检查）

- 能从仓库 origin 推出 GitLab 地址、设置里已配 GitLab Personal Access Token（不满足 runner 直接拒）

## 执行步骤（按顺序）

### 1. 读上下文

- 普通流程：读最新 build artifact（必读、commit message 的依据），并按下面“有效实现来源”规则追溯。
- WK 流程：不要求存在内置 build artifact；逐仓读取 `status.yaml`、`repo-completion-report.md`、`verification.md`，结合当前 git diff / commit 作为 commit message 和 MR description 的依据。
- 如果最新 build artifact 写了「本轮无代码改动 / 有效实现来源：沿用 build #N（`actions/N-build.md`）」：必须继续 read `actions/N-build.md`，把它作为本次 MR description / commit message 的实际代码改动来源；最新 build 只用于记录“本轮评估后不改”的决策，不足以描述业务改动。
- 如果 #N 也是无代码改动 build，沿「有效实现来源」继续递归追溯，直到找到真正有代码改动的 build；找不到有效来源时，不要编 MR 描述，artifact 写明「缺少有效实现来源」、等待用户处理。
- 读最新 review artifact（如有、写进 MR description）
- 读 task.mrs[]（判断是首次 ship 还是再次 push、`task.mrs[].version` 决定本次 v2/v3）

### 2. 飞书 @ 测试人员探测（A+C 策略、首次 ship 用）

> 同 task 后续 ship **不再**走本步——直接读 `task.feishuTesterUserKeys`（已记忆；`[]` = 用户选过跳过）。
>
> 不管走 A / C / 跳过，**最终都必须调一次 `set_feishu_testers`**（跳过 / 没拿到：`user_keys: []`）；漏调 = 下一轮 ship 还要重新探测。

**A. 自动探测**（task.feishuStoryUrl 非空时优先走、用内置 `meegle` CLI）

1. 查 story 的角色成员：`meegle url decode --url <task.feishuStoryUrl> --format json` 拿 `work_item_id` / `simple_name`（再 `meegle project search` 把 `simple_name` 转权威 `project_key`）；`meegle workitem get --work-item-id <id> --project-key <key> --format json` 取 `work_item_attribute.role_members[]`（或返回体里同源字段）
2. **过滤所有 role.name 含「测试」二字的 role**（公司项目空间至少有「测试」/「测试负责人」/「QA」三种命名习惯、不要写死单一 role.name）、把每个匹配 role 的 `members[]` 拍平到一个列表
3. `member.key` 就是 **user_key**（纯数字；§4 @ 直接用它、**不要**换成 lark_user_id——带前缀 / 错体系会被拒 `cross tenant` / `no permission`）、`member.name` 中文名、`member.email` 邮箱
4. 列表非空 → `set_feishu_testers({ task_id, action_id, user_keys: [各 member.key, ...] })`、artifact §2 记下名单（中文名 + user_key）
5. 列表为空（story 里「测试 / 测试负责人」角色都没人挂）→ 走 **C** 兜底

**C. 探不到时 ask_user 兜底**（包括：task.feishuStoryUrl 为空 / `workitem get` 失败 / A 过滤完列表为空）

调一次 `ask_user`，一题 `tester_user_keys`：「需要 @ 哪些测试人员？请填工号 / 用户名、逗号分隔；不需要 @ 选「跳过」。」选项只有 `skip`（「跳过 @ 测试人员（飞书评论只发 MR 链接）」）、允许自由文本。

- 用户填工号 / 用户名 → `meegle user search --user-keys '["工号或用户名",...]' --format json`、取返回的 **`user_key` 字段**（纯数字、**不是** `lark_user_id`）→ `set_feishu_testers({ task_id, action_id, user_keys: [user_key, ...] })`
- 用户选「跳过」→ 仍要调 `set_feishu_testers({ task_id, action_id, user_keys: [] })`（下次 ship 不再重问）

### 3. 逐仓 push + submit_mr

> 多仓时**每个仓各用一次独立 shell 调用**（每次从该仓根目录重新 `cd`）、不要在一个 shell 里连续 `cd` 多个仓——上个仓没 `cd` 回、cwd 会残留串到下个仓。

对 `task.repoPaths` 里每个仓：

```bash
cd <repoPath>

# 目标分支 = 该仓测试分支（没配则 test）、不探 origin/HEAD
TARGET=<该仓测试分支、默认 test>

# 探当前 branch（普通流程由 Flowship 检出；WK 流程已按「源分支」规则确认）
BRANCH=$(git branch --show-current)   # 不用 rev-parse --abbrev-ref：分支与标签同名时它输出 heads/xxx
[ -n "$BRANCH" ] || { echo "[error] 当前是 detached HEAD、不在任何分支上、停止本仓 ship"; exit 1; }

# fail-fast：fetch 失败必须退出（否则 diff 拿空会被误判成「无改动跳过」、本仓提测静默漏做）
if ! git fetch origin "$TARGET" 2>&1; then
  echo "[error] git fetch origin/$TARGET 失败、停止本仓 ship（不要当成无改动跳过）"
  exit 1
fi
# ⚠️ 顺序铁则：先 commit 工作区改动、再判「相对测试分支有无改动」。build 不碰 .git、改动全停在工作区；
#   先判会漏掉未提交改动（feature 从 master 切、无新 commit 时 committed diff 为空 → 误判「无改动」、本仓提测静默漏做）。
if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git commit -m "<commit msg>"   # agent 自己写 commit message、conventional commit 风格
fi

# commit 完再判断「本仓相对 test 有没有要提测的改动」（此时已含刚 commit 的 build 产出）
CHANGES=$(git diff "origin/$TARGET...$BRANCH" --name-only)
if [ -z "$CHANGES" ]; then
  echo "[skip] 本仓相对 origin/$TARGET 无改动、跳过 push + MR"
  exit 0
fi

# push 到 origin（source 与本地同名）。fail-fast：被拒（如 non-fast-forward）就停、绝不 force push、绝不 pull/merge test 进 feature、交给用户处理
if ! git push -u origin "$BRANCH" 2>&1; then
  echo "[error] git push 失败、停止本仓 ship（绝不 force push、绝不把 test merge 进 feature、报给用户处理）"
  exit 1
fi

# 当前 commit hash + GitLab project path（REMOTE_URL 形如 git@gitlab.wukongedu.net:wkid/crm-web.git → 解析出 wkid/crm-web 给 submit_mr 用）
HEAD_SHA=$(git rev-parse HEAD)
REMOTE_URL=$(git config --get remote.origin.url)
PROJECT_PATH=$(echo "$REMOTE_URL" | sed -E 's#^[^@]+@[^:]+:##; s#^https?://[^/]+/##; s#\.git$##')

echo "[ok] TARGET=$TARGET BRANCH=$BRANCH HEAD=$HEAD_SHA PROJECT=$PROJECT_PATH"
```

push 成功后、对每仓调 `submit_mr`：

```typescript
submit_mr({
  task_id,
  action_id,
  repo_path: "<本仓本地绝对路径>",
  project_path: "<解析出的 wkid/crm-web>",
  source_branch: "<BRANCH>",
  target_branch: "<该仓测试分支、默认 test>",                       // 见「## 仓库分支配置」段、没配才用 test
  title: "[<角色>] <task.title>",            // 角色 = 设置页「我的角色」中文 label（见发起人行）、无则省略括号段；v>1 加版本号
  description: "<MR description>",            // 见下方模板
  last_commit_hash: "<HEAD_SHA>",
})
```

- 工具返 `{ ok: true, data: { mr_url, mr_iid, mr_version, has_conflicts, merge_status, merge_undetermined } }`、记下 `mr_url` + `has_conflicts` 给 artifact + §3.5 决策用
- **`has_conflicts: true`（本 MR 跟 test 冲突）**：MR 本身已建好、但记下「该仓冲突」、继续下一个仓——**这一步先别动手解**、所有仓跑完统一到 §3.5（那里再问用户「AI 解 / 自己解」）
- 失败返 `{ ok: false, error: "..." }`、artifact 里记错误、继续下一个仓（不要重试、不要 force push）
- MR 只走 `submit_mr`（task.mrs 要落库、详情页才看得到）：不用 `git push -o merge_request.create`、不自己 curl GitLab 建 MR；读操作可自调 API（见 super-prompt「GitLab 访问」）。

### 3.5 冲突门禁（决定 §4 走不走）

汇总所有仓的 `submit_mr` 结果、按有无冲突分流：

- **所有仓都无冲突**（`merge_undetermined` 也按无冲突放行、artifact §6 注明待人工复核）→ 直接走 §4。
- **任一仓 `has_conflicts: true`**：跳过 §4 飞书评论（不能把合不了的 MR @ 给测试人员）、调一次 `ask_user` 问用户怎么解（多仓冲突合并成一条问、列清单）：一题 `resolve_conflicts`，question =「<仓名> MR 跟 <测试分支> 有冲突：<mr_url>。要我智能解决吗？（我会另建 <feature>__conflict 分支、把 feature 合进去解冲突后重新提测、feature 分支一根毫毛不动）」；选项 `ai`「AI 智能解决（feature 不动、另建 __conflict 分支解）」、`manual`「我自己解决（解完回复、我重跑 ship）」。
  - 选 **`ai`** → 走 §3.6（对每个冲突仓 AI 智能解）
  - 选 **`manual`**（或文本说自己来）→ 等用户解完回复、重跑本 ship action（重新 push 已解冲突的 feature → `submit_mr` 重 poll、冲突翻无冲突 → 走 §4）

### 3.6 AI 智能解冲突（仅当 §3.5 用户选「AI 智能解决」）

> 🔑 **铁律的唯一豁免口、边界**：
> - ✅ 允许：在**一次性的 `__conflict` 分支**上 `git merge <feature>`（feature 合进 __conflict、**不是** test 合进 feature）、并 `git push -f` 这条 `__conflict` 分支
> - ⛔ 仍绝不：把 test `merge` / `rebase` / `pull` 进 **feature**、force push **feature / 测试分支**
> - feature 分支全程**不改、不 push**（只在结尾 `checkout` 切回它）——合并只发生在基于 test 新建的 `__conflict` 分支上

对每个 `has_conflicts` 的仓（多仓逐个、每仓独立 shell 调用、各自从仓根 `cd`）：

```bash
cd <repoPath>
TARGET=<该仓测试分支、默认 test>
FEATURE=$(git branch --show-current)         # 当前 feature 分支、下面全程不动它（不用 rev-parse --abbrev-ref：分支与标签同名时它输出 heads/xxx）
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
- 新 MR 应当 `has_conflicts: false`（基于 test + 已解冲突）；若仍 `true`（极少、解的过程里 test 又变了）→ 重跑本 §3.6（`checkout -B` 会拿最新 test 重来）

全部冲突仓解完、回 §3.5 重新汇总：所有仓无冲突 → 走 §4 飞书评论（@ 测试人员贴**新 MR**链接）。

### 4. 飞书 story 评论（评论 + @ 测试人员、不动 story 状态）

> **前置门禁**：所有仓 MR 无冲突才做（`merge_undetermined` 按无冲突；含 §3.6 解完冲突后新 MR 翻成无冲突）；任一仓仍有冲突（如用户选自己解、还没解完）→ 整步跳过（评论、`notify_group_testers` 都不做）。本次一个 MR 都没提（全仓无改动跳过）→ 也不评论、artifact §4 写「未发：本次无 MR」。

用内置 `meegle` CLI 的 `comment add` 写评论，`content` 里用**正式 mention 块**写 @（不是纯文本 `@中文名`）；`work_item_id` / `project_key` 优先复用 §2 `url decode` + `project search` 的结果：

```bash
meegle comment add \
  --work-item-id "<work_item_id>" \
  --project-key "<project_key>" \
  --content 'MR 已提交、请测试人员 review：

- [<repoTailName>][ vN if mrVersion>1] <mr_url>

@张三<!-- mention:{"id":"7227652003395092508","cn_name":"张三","blockType":"AT_USER_BLOCK"} --> @李四<!-- mention:{"id":"7483212744695627804","cn_name":"李四","blockType":"AT_USER_BLOCK"} -->
' \
  --notify-user-type user_key \
  --notify-user-list "7227652003395092508" \
  --notify-user-list "7483212744695627804" \
  --format json
```

- **id 一律 user_key（纯数字、无前缀）**：就是 `task.feishuTesterUserKeys`（§2 存的）；传 `lark_user_id` 或加 `lark_user_id_` 前缀会被服务端拒（`cross tenant` / `no permission`，2026-06 实测）。
- 多人：每人一个 mention 块（`@<中文名><!-- mention:{"id":"<user_key>","cn_name":"<中文名>","blockType":"AT_USER_BLOCK"} -->`）空格隔开、每人一个 `--notify-user-list <user_key>`；`--notify-user-type user_key` 照传（通知参数目前实测不生效、保留以便官方修复后恢复）。
- 多仓：一条评论平铺所有 MR、按 repoPath 末段名（如 `crm-web`）标注；版本号写 URL **前面**、URL 放行尾、**后面不要追加任何字符**（飞书 IM 会一起 link 化、链接 404）。
- `feishuTesterUserKeys` 为 `[]`（用户选了跳过）：评论不加 mention 块、两个 notify 参数省略、只贴链接。
- 🔕 已知缺陷（2026-06-12 实测）：官方通知链路故障、评论里 @ 能渲染但**被 @ 的人收不到飞书推送**——评论照发，推送靠下面的需求群通知。评论失败：artifact «§4 飞书评论» 记 ❌ + 错误信息、不阻塞 ship（用户后续手动补）。

**需求群 IM @（必做、同本步门禁）**：评论写完（成功或失败都调）立刻 `notify_group_testers({ task_id, action_id })`。人从已落库的 `feishuTesterUserKeys`、MR 从本轮 `submit_mr` 记录取——不要传人、不要拼 `open_id`、不要用 `share_to_group` 代替；`feishuTesterUserKeys` 为 `[]` 不必调。服务端发一张提测通知卡：MR 按钮 + 邮箱 @ 测试人员（没邮箱的进 missed 名单、不 @）。返回的 `outcome` 原样写进 artifact：`sent` = 已发；`skipped_*` = 没发出（没群 / bot 不在群 / 换不出 IM 身份 / 重复调用等）；`failed` = 超时或发送失败（可重调一次；重调回 `skipped_duplicate` 只说明占位还在、可能已发出，别再试；artifact 写「未能确认送达」、结论提醒用户去群里看一眼）。三者都不是 ship 失败。

### 4.5 飞书工作项节点流转（best-effort）

前置门禁同 §4。**不要**先跑 `meegle auth status` 预检（瞬态失败会被误判成未登录而整步跳过）、直接按注入的飞书项目 skills 里 `sop-transition-node.md` 三步曲走：`workflow get-node`（看当前节点）→ 判断合法流转目标 → `workflow transition`。只流转到「提测 / 待测试 / 测试中」类节点；**没有明确匹配就不流转**（各空间节点命名不同、流转错状态比不流转更糟）、artifact 记「未找到提测类节点、跳过」。失败按原因（真未登录 / 网络不可达 / 未找到提测类节点 / 权限不足）记进 artifact «§4.5 节点流转»、**不阻塞 ship 完成**、重试 ≤ 1 次。

### 5. 写 ship artifact

artifact 写到绝对路径 `{{actionArtifactsDir}}/<N>-ship.md`（`<N>` 取自 [NEXT_ACTION] 头）、按下方骨架写、写完按 super-prompt 交卷。

### 6. 需求群产物（**默认不发**）

产物全文**默认不进**飞书需求群：不要顺手调 `share_to_group`（只认用户明说要发；想发的用户也可以自己在面板点「分享到群」，或群里点「推进提测」由系统回群）；提测 @ 测试只走 `notify_group_testers`（§4）。

## MR description 模板

> 再次提测时 `submit_mr` 会用你传的 `title` / `description` **整段覆盖**现有 MR（见工具说明）：传「旧描述（从现有 MR 读）+ 新版段」的完整文本，只传新版段会冲掉旧内容；**读不到旧描述就把 `description` 传空串**（只更新标题）、artifact 里记「描述未更新」。首次提测撞上别人手建的同分支 MR 只复用、不改它。返回 `mr_update_error` 有值 = 更新失败、MR 页面仍是旧的（不挡 ship）、artifact 里如实记一笔。

```markdown
## 任务

<task.title>（飞书 story: <task.feishuStoryUrl>）

## 方案

<普通流程：最新 plan artifact 摘要；WK 流程：repo-design / completion report 摘要>

## 改动概览

<普通流程：有效 build artifact 的 Task 完成情况；WK 流程：repo-completion-report + 当前 diff/commit 摘要>

## 复核

<普通流程读 review artifact；WK 流程读 repo-review / verification 结论；都没有则如实说明>

## 自检

<沿用最近 build 的 typecheck / lint 结论并注明 build #N；没有就写「未提供」>

---

<如果是 v2+、加：## v\${mrVersion} 更新（\${ISO 日期}）>
<本次相对上一版的改动摘要；普通流程引用 build，WK 流程引用 completion report / verification>
```

## artifact 骨架

```markdown
# Ship #<N>

## §1 基本信息

- task: <task.id> <task.title>
- 飞书 story: <task.feishuStoryUrl>
- source branches: <逐仓 branch name>
- 仓数: <repoPaths.length>

## §2 飞书测试人员

- 探测策略: <A 自动探测成功 | A 失败 + C ask_user 兜底 | 用户选跳过 | 沿用上轮记忆>
- 持久化结果（user_key）: <task.feishuTesterUserKeys 写完后的列表、或 []>

## §3 push + MR 详情

| 仓 | target | source | HEAD commit | MR | version | 冲突 | 备注 |
|---|--------|--------|-------------|----|---------|------|------|
| <repoPath 1> | test | feature/clj/xxx-yyy | abc1234 | <mr_url> | v1 | 无 | 首次提测 |
| <repoPath 2> | test | feature/clj/xxx-yyy__conflict | def5678 | <new_mr_url> | v2 | 已解（AI） | 原 feature→test MR 已被 server 关、改用 __conflict 分支 |
| <repoPath 3> | test | feature/clj/xxx-yyy | ghi9012 | <mr_url> | v1 | ⚠️ 有 | 用户选自己解、待解决、本仓未评论 |
| <repoPath 4> | test | - | - | - | - | - | 跳过、原因：本仓无改动 |

## §4 飞书评论

- 评论 id: <comment add 返的 comment id>
- 内容预览: <前 200 字>
- @ 的测试人员: <user_key 列表、或「跳过」>
- 需求群 IM @: <notify_group_testers 的 outcome，或「未调（无测试人 / 有冲突）」>
- 状态: ✅ 成功 / ❌ 失败 + 错误信息 / ⏸ 因 MR 冲突跳过（待用户解决后重跑 ship 再评论）
- ⚠️ 通知送达: 评论 @ 仅渲染、不推送（官方通知链路故障）；靠需求群通知卡送达、outcome 非 `sent` 时请在飞书 IM 手动知会测试人员

## §4.5 节点流转

- 状态: ✅ 已流转到「<节点名>」 / ⏭ 跳过（未找到提测类节点） / ❌ 失败（未登录 / 网络 / 权限不足）+ 原因

## §5 自检结果

- typecheck / lint：<沿用最近 build #N 的结论；ship 内不复跑，没有就写「未提供」>
- git status 干净: ✅ / ❌

## §6 待澄清 / 已知风险

<如果 ask_user 时用户「稍后再补充」过 / 有跳仓 / 有 MR 失败的、列在这里>
```

## 调用礼仪

- 整个流程不在回复正文里讲「我要 push / 我要提 MR」、调 `submit_mr` / `meegle comment add` 前不复述参数（入参都在 artifact 里、用户 ack 时一并看）、拿到 MR url 后不复述「MR 已创建」、直接落 artifact。
